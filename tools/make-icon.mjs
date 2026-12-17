// Draws Folio's icon and writes it as PNG and ICO for packaging. Usage: node tools/make-icon.mjs
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';

const out = join(resolve(import.meta.dirname, '..'), 'apps', 'desktop', 'build');
mkdirSync(out, { recursive: true });

const svg = readFileSync(join(out, '..', 'public', 'folio.svg'), 'utf8');
async function draw(size) {
  // Rasterize the same vector at each native display scale.
  const source = svg.replace('width="512" height="512"', 'width="' + size + '" height="' + size + '"');
  const icon = await loadImage(Buffer.from(source));
  const canvas = createCanvas(size, size);
  canvas.getContext('2d').drawImage(icon, 0, 0, size, size);
  return canvas.toBuffer('image/png');
}

writeFileSync(join(out, 'icon.png'), await draw(512));
// An ICO file is a small directory followed by the images, which may be PNGs.
const sizes = [256, 128, 96, 64, 48, 40, 32, 24, 20, 16];
const images = await Promise.all(sizes.map(draw));
const header = Buffer.alloc(6 + 16 * sizes.length);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
let offset = header.length;
sizes.forEach((size, i) => {
  const at = 6 + i * 16;
  header.writeUInt8(size === 256 ? 0 : size, at);
  header.writeUInt8(size === 256 ? 0 : size, at + 1);
  header.writeUInt16LE(1, at + 4);
  header.writeUInt16LE(32, at + 6);
  header.writeUInt32LE(images[i].length, at + 8);
  header.writeUInt32LE(offset, at + 12);
  offset += images[i].length;
});
writeFileSync(join(out, 'icon.ico'), Buffer.concat([header, ...images]));
console.log(`Wrote icons to ${out}`);
