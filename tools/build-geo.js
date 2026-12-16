'use strict';
// Builds the globe's data from public sources. Run by hand when the IP data is refreshed:
//   node tools/build-geo.js <dbip-city-lite-YYYY-MM.csv.gz> [ne_110m_land.geojson]
// Sources: DB-IP IP to City Lite (CC BY 4.0, https://db-ip.com) and Natural Earth (public domain).
// Writes geo/ip-place.bin.gz, and public/globe-land.json when the land file is given.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const readline = require('node:readline');

const [dbipPath, landPath] = process.argv.slice(2);
if (!dbipPath) {
  console.error('usage: node tools/build-geo.js <dbip-city-lite.csv.gz> [ne_110m_land.geojson]');
  process.exit(1);
}
const ROOT = path.join(__dirname, '..');

// Places are rounded to this many degrees, about a pixel on the globe, so a city's ranges share one
const STEP = 0.25;
// IPv4 is keyed by /24 and IPv6 by /48. Both put about 98% of addresses where DB-IP does;
// IPv6 by /32 would save 2.7 MB but places only half of them.
const V6_BITS = 48n;

const polygonsOf = (geom) => (geom.type === 'Polygon' ? [geom.coordinates] : geom.type === 'MultiPolygon' ? geom.coordinates : []);

function inRing(lng, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Land as a grid of dots with about equal spacing on the sphere
function buildLand() {
  const land = JSON.parse(fs.readFileSync(landPath, 'utf8'));
  const polys = land.features.flatMap((f) => polygonsOf(f.geometry)).map((rings) => {
    const xs = rings[0].map((p) => p[0]);
    const ys = rings[0].map((p) => p[1]);
    return { rings, minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
  });
  const STEP_LAND = 1.25;
  const out = [];
  for (let lat = -90 + STEP_LAND / 2; lat < 90; lat += STEP_LAND) {
    const n = Math.max(1, Math.round((360 * Math.cos((lat * Math.PI) / 180)) / STEP_LAND));
    for (let k = 0; k < n; k++) {
      const lng = -180 + (k + 0.5) * (360 / n);
      // Antarctica's outline in this dataset wraps the pole, which ray casting gets wrong
      let hit = lat < -78;
      for (const p of polys) {
        if (hit) break;
        if (lng < p.minX || lng > p.maxX || lat < p.minY || lat > p.maxY) continue;
        hit = p.rings.reduce((acc, ring) => (inRing(lng, lat, ring) ? !acc : acc), false);
      }
      if (hit) out.push(Math.round(lat * 10), Math.round(lng * 10));
    }
  }
  fs.writeFileSync(path.join(ROOT, 'public', 'globe-land.json'), JSON.stringify(out));
  console.log(`land: ${out.length / 2} dots`);
}

const v4ToInt = (s) => s.split('.').reduce((acc, o) => acc * 256 + Number(o), 0);
function v6ToBig(s) {
  const [head, tail = ''] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = s.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  return groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g || '0', 16)), 0n);
}
const UNIT_BITS = { 4: 8n, 6: 128n - V6_BITS };
const addrOf = (f, ip) => (f === 4 ? BigInt(v4ToInt(ip)) : v6ToBig(ip));

function varints(values) {
  const out = [];
  let prev = 0;
  for (const v of values) {
    let n = v - prev;
    prev = v;
    while (n >= 128) { out.push((n % 128) | 128); n = Math.floor(n / 128); }
    out.push(n);
  }
  return Buffer.from(out);
}

// Format "AVGEO2", gzipped:
//   u16 country count, 2-byte codes
//   u32 place count, per place u8 country index, i16 lat*100, i16 lng*100 (place 0 is unknown)
//   per family (v4 then v6): u32 range count, u32 byte length of the starts, the starts as
//   varint deltas, then a u16 place per range. A range runs until the next one starts.
async function buildIpTable() {
  const codes = ['ZZ'];
  const codeIndex = new Map([['ZZ', 0]]);
  const places = [[0, 0, 0]];
  const placeIndex = new Map([['ZZ', 0]]);
  // A /24 or /32 shared by several places goes to the one covering most of it
  const fam = { 4: { keys: [], ids: [], next: 0, unit: -1, share: new Map() }, 6: { keys: [], ids: [], next: 0, unit: -1, share: new Map() } };
  const emit = (t, key, id) => {
    if (key > t.next && t.ids[t.ids.length - 1] !== 0) { t.keys.push(t.next); t.ids.push(0); }
    if (t.ids[t.ids.length - 1] !== id) { t.keys.push(key); t.ids.push(id); }
    t.next = key + 1;
  };
  const settle = (t) => {
    if (t.unit < 0) return;
    let best = 0, most = -1n;
    for (const [id, n] of t.share) if (n > most) { most = n; best = id; }
    emit(t, t.unit, best);
    t.unit = -1;
    t.share.clear();
  };
  const add = (t, unit, id, n) => {
    if (unit !== t.unit) { settle(t); t.unit = unit; }
    t.share.set(id, (t.share.get(id) || 0n) + n);
  };
  const rl = readline.createInterface({ input: fs.createReadStream(dbipPath).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    // start,end,continent,country,region,city,lat,lng; region and city may hold quoted commas
    const parts = line.split(',');
    const [from, to, , cc] = parts;
    const lat = Math.round(Number(parts[parts.length - 2]) / STEP) * STEP;
    const lng = Math.round(Number(parts[parts.length - 1]) / STEP) * STEP;
    let id = 0;
    if (cc !== 'ZZ' && /^[A-Z]{2}$/.test(cc)) {
      const key = `${cc}:${lat}:${lng}`;
      if (!placeIndex.has(key)) {
        if (!codeIndex.has(cc)) { codeIndex.set(cc, codes.length); codes.push(cc); }
        placeIndex.set(key, places.length);
        places.push([codeIndex.get(cc), Math.round(lat * 100), Math.round(lng * 100)]);
      }
      id = placeIndex.get(key);
    }
    const f = from.includes(':') ? 6 : 4;
    const t = fam[f];
    const bits = UNIT_BITS[f], a = addrOf(f, from), b = addrOf(f, to);
    const s = Number(a >> bits), e = Number(b >> bits);
    if (s === e) { add(t, s, id, b - a + 1n); continue; }
    add(t, s, id, (BigInt(s + 1) << bits) - a);
    settle(t);
    if (e > s + 1) emit(t, s + 1, id);
    t.next = e;
    add(t, e, id, b - (BigInt(e) << bits) + 1n);
  }
  settle(fam[4]);
  settle(fam[6]);
  if (places.length > 65535) throw new Error(`${places.length} places do not fit a u16`);

  const head = Buffer.alloc(2);
  head.writeUInt16BE(codes.length);
  const placeBuf = Buffer.alloc(4 + places.length * 5);
  placeBuf.writeUInt32BE(places.length);
  places.forEach(([c, la, ln], i) => { placeBuf.writeUInt8(c, 4 + i * 5); placeBuf.writeInt16BE(la, 5 + i * 5); placeBuf.writeInt16BE(ln, 7 + i * 5); });
  const parts = [Buffer.from('AVGEO2'), head, Buffer.from(codes.join(''), 'latin1'), placeBuf];
  for (const f of [4, 6]) {
    const t = fam[f];
    const starts = varints(t.keys);
    const counts = Buffer.alloc(8);
    counts.writeUInt32BE(t.keys.length);
    counts.writeUInt32BE(starts.length, 4);
    const ids = Buffer.alloc(t.ids.length * 2);
    t.ids.forEach((v, i) => ids.writeUInt16BE(v, i * 2));
    parts.push(counts, starts, ids);
    console.log(`IPv${f}: ${t.keys.length} ranges`);
  }
  const gz = zlib.gzipSync(Buffer.concat(parts), { level: 9 });
  fs.mkdirSync(path.join(ROOT, 'geo'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'geo', 'ip-place.bin.gz'), gz);
  console.log(`ip table: ${codes.length} countries, ${places.length} places, ${gz.length} bytes gzipped`);
}

if (landPath) buildLand();
buildIpTable().catch((e) => { console.error(e); process.exit(1); });
