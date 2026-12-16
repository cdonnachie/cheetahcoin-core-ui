'use strict';
// Checks public/qr.js against two independent libraries, which are not dependencies of the app:
//   node tools/qr-check.js <path to the jsqr package> <path to the qrcode package>
// Each sample must decode with jsQR, and at every mask must match the qrcode package's
// matrix module for module (byte mode, level M, same version).
const path = require('node:path');
const { qrMatrix } = require('../public/qr.js');

const [jsqrDir, qrcodeDir] = process.argv.slice(2);
if (!jsqrDir || !qrcodeDir) {
  console.error('usage: node tools/qr-check.js <jsqr package dir> <qrcode package dir>');
  process.exit(2);
}
const jsQR = require(path.resolve(jsqrDir));
const QRCode = require(path.resolve(qrcodeDir));

function decode(m) {
  const scale = 4, quiet = 4, n = (m.length + quiet * 2) * scale;
  const px = new Uint8ClampedArray(n * n * 4).fill(255);
  m.forEach((r, y) => r.forEach((dark, x) => {
    if (!dark) return;
    for (let dy = 0; dy < scale; dy++) {
      for (let dx = 0; dx < scale; dx++) {
        const i = (((y + quiet) * scale + dy) * n + (x + quiet) * scale + dx) * 4;
        px[i] = px[i + 1] = px[i + 2] = 0;
      }
    }
  }));
  const r = jsQR(px, n, n, { inversionAttempts: 'dontInvert' });
  return r && r.data;
}

const samples = [
  'CGTta3M4t3yXu8uRgkKvaWd2d8DQvDPnpL', 'mfWxJ45yp2SFn7UciZyNpvDKrzbhyfKrY8', 'a', 'HELLO WORLD',
  'cheetahcoin:CGTta3M4t3yXu8uRgkKvaWd2d8DQvDPnpL?amount=1.5', 'x'.repeat(60), 'y'.repeat(100), 'z'.repeat(140), 'q'.repeat(180),
];
let fail = 0;
for (const s of samples) {
  const best = qrMatrix(s);
  const ver = (best.length - 17) / 4;
  let same = 0;
  for (let mask = 0; mask < 8; mask++) {
    const mine = qrMatrix(s, mask);
    const ref = QRCode.create([{ data: s, mode: 'byte' }], { errorCorrectionLevel: 'M', maskPattern: mask, version: ver });
    const size = ref.modules.size;
    let eq = size === mine.length;
    for (let y = 0; eq && y < size; y++) for (let x = 0; x < size; x++) if (!!ref.modules.get(y, x) !== mine[y][x]) { eq = false; break; }
    if (eq) same++;
    if (decode(mine) !== s) { fail++; console.log(`  mask ${mask} does not decode`); }
  }
  const ok = decode(best) === s && same === 8;
  if (!ok) fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} version ${ver}, ${s.length} bytes: identical at ${same}/8 masks`);
}
let refused = false;
try { qrMatrix('w'.repeat(181)); } catch { refused = true; }
console.log(refused ? 'ok   181 bytes refused' : 'FAIL 181 bytes accepted');
process.exit(fail || !refused ? 1 : 0);
