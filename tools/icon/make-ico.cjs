'use strict';
// Builds a PNG-in-ICO container (Windows Vista+): ICONDIR (6 bytes) + one ICONDIRENTRY (16 bytes) per image + the PNG
// bytes as they are. No dependency. Used by render.cjs; also a CLI:
//   node tools/icon/make-ico.cjs out.ico a-256.png b-48.png c-32.png
const fs = require('node:fs');

/** Width/height from a PNG's IHDR (bytes 16..24); throws on anything that is not a PNG. */
function pngSize(buf) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(sig) || buf.toString('latin1', 12, 16) !== 'IHDR') throw new Error('not a PNG');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** @param {Buffer[]} pngs square PNGs of at most 256 px (largest first is customary). */
function buildIco(pngs) {
  if (pngs.length === 0 || pngs.length > 16) throw new Error('1..16 images');
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = icon
  header.writeUInt16LE(pngs.length, 4);
  const entries = [];
  let offset = 6 + 16 * pngs.length;
  for (const png of pngs) {
    const { width, height } = pngSize(png);
    if (width !== height || width < 1 || width > 256) throw new Error(`unsupported size ${width}x${height}`);
    const e = Buffer.alloc(16);
    e.writeUInt8(width === 256 ? 0 : width, 0); // 0 means 256
    e.writeUInt8(height === 256 ? 0 : height, 1);
    e.writeUInt8(0, 2); // no palette
    e.writeUInt8(0, 3); // reserved
    e.writeUInt16LE(1, 4); // colour planes
    e.writeUInt16LE(32, 6); // bits per pixel
    e.writeUInt32LE(png.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += png.length;
    entries.push(e);
  }
  return Buffer.concat([header, ...entries, ...pngs]);
}

module.exports = { buildIco, pngSize };

if (require.main === module) {
  const [out, ...inputs] = process.argv.slice(2);
  if (!out || inputs.length === 0) {
    process.stderr.write('usage: node make-ico.cjs out.ico in-256.png [in-48.png ...]\n');
    process.exit(2);
  }
  fs.writeFileSync(out, buildIco(inputs.map((p) => fs.readFileSync(p))));
}
