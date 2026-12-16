'use strict';
// Offline IP to place lookup for the globe. Nothing leaves the device: the table is built by
// tools/build-geo.js from DB-IP's city data and shipped in the image.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const DIR = path.join(__dirname, 'geo');
let table = null;

try {
  const buf = zlib.gunzipSync(fs.readFileSync(path.join(DIR, 'ip-place.bin.gz')));
  if (buf.toString('latin1', 0, 6) !== 'AVGEO2') throw new Error('unknown IP table format');
  let o = 6;
  const nCodes = buf.readUInt16BE(o); o += 2;
  const codes = [];
  for (let i = 0; i < nCodes; i++, o += 2) codes.push(buf.toString('latin1', o, o + 2));
  const nPlaces = buf.readUInt32BE(o); o += 4;
  const country = new Uint8Array(nPlaces), lat = new Int16Array(nPlaces), lng = new Int16Array(nPlaces);
  for (let i = 0; i < nPlaces; i++, o += 5) {
    country[i] = buf.readUInt8(o);
    lat[i] = buf.readInt16BE(o + 1);
    lng[i] = buf.readInt16BE(o + 3);
  }
  // IPv4 keys are /24s, IPv6 keys /48s, which need more than 32 bits
  const family = (Starts) => {
    const n = buf.readUInt32BE(o), len = buf.readUInt32BE(o + 4); o += 8;
    const starts = new Starts(n);
    let v = 0, p = o;
    for (let i = 0; i < n; i++) {
      let d = 0, mul = 1, b;
      do { b = buf[p++]; d += (b & 127) * mul; mul *= 128; } while (b & 128);
      starts[i] = v += d;
    }
    o += len;
    const ids = new Uint16Array(n);
    for (let i = 0; i < n; i++, o += 2) ids[i] = buf.readUInt16BE(o);
    return { starts, ids };
  };
  table = { codes, country, lat, lng, v4: family(Uint32Array), v6: family(Float64Array) };
} catch (e) {
  console.error(`Peer map disabled: ${e.message}`);
}

function find({ starts, ids }, key) {
  let lo = 0, hi = starts.length - 1, at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid] <= key) { at = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return at < 0 ? 0 : ids[at];
}

// "1.2.3.4:7895" or "[2001:db8::1]:7895" -> place index, or 0 for Tor, I2P, CJDNS and private ranges
function placeIndex(addr) {
  let m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)(?::\d+)?$/.exec(addr);
  if (m) return find(table.v4, (+m[1] << 16) + (+m[2] << 8) + +m[3]);
  m = /^\[?([0-9a-f:]+)\]?(?::\d+)?$/i.exec(addr);
  if (!m || !m[1].includes(':')) return 0;
  const s = m[1];
  const [head, tail = ''] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  if (h.length + t.length > 8) return 0;
  const groups = s.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  if (groups.length !== 8) return 0;
  const g = (i) => parseInt(groups[i] || '0', 16);
  return find(table.v6, g(0) * 2 ** 32 + g(1) * 65536 + g(2));
}

// The nearest city DB-IP knows, rounded to a quarter of a degree
function placeOf(addr) {
  if (!table || !addr) return null;
  const i = placeIndex(addr);
  if (!i) return null;
  return { country: table.codes[table.country[i]], lat: table.lat[i] / 100, lng: table.lng[i] / 100 };
}

module.exports = { placeOf, enabled: () => table !== null };
