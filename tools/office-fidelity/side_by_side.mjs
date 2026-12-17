// Converts a file with Folio, with the system's fonts, and renders pages next to another PDF. Usage: conv.mjs file out.pdf [other.pdf out.png dpi pages...]
import { readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const entry = `export * from '@folio/core'; export { openPdf, renderPage } from '../packages/render/src/index'; export { createCanvas, loadImage } from '@napi-rs/canvas';`;
await build({
  stdin: { contents: entry, resolveDir: `${process.cwd()}/.folio-cache`, loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: '.folio-cache/mf_built.mjs',
  logLevel: 'error',
  external: ['pdfjs-dist', '@napi-rs/canvas', 'tesseract.js'],
  alias: { '@folio/core': `${process.cwd()}/packages/core/src/index.ts` },
  banner: { js: "import { createRequire as _cr } from 'node:module'; const require = _cr(import.meta.url);" },
});
const m = await import(pathToFileURL(`${process.cwd()}/.folio-cache/mf_built.mjs`).href);
const access = {
  list: (d) => {
    try {
      return readdirSync(d).map((name) => {
        let folder = false;
        try {
          folder = statSync(`${d}/${name}`).isDirectory();
        } catch {}
        return { name, folder };
      });
    } catch {
      return [];
    }
  },
  read: (p, o, l) => {
    const b = readFileSync(p);
    return new Uint8Array(b.subarray(o, o + l));
  },
  size: (p) => statSync(p).size,
  readAll: (p) => new Uint8Array(readFileSync(p)),
};
const fonts = new m.InstalledFonts(access, m.fontFolders(process.platform, process.env));
m.setNamedFontProvider((family, o) => fonts.find(family, o));
m.setDefaultFontProvider((family, o) => fonts.find(family, o));
const [file, out, other, png, dpi, ...pages] = process.argv.slice(2);
const bytes = new Uint8Array(readFileSync(file));
const started = Date.now();
const name = file.split(/[\\/]/).pop();
let doc;
let notes = [];
if (/\.xlsx$/i.test(name) && m.readXlsx) {
  const r = m.readXlsx(bytes);
  doc = r.doc;
  notes = r.notes;
} else if (/\.pptx$/i.test(name) && m.readPptx) {
  const r = m.readPptx(bytes);
  doc = r.doc;
  notes = r.notes;
} else if (/\.docx$/i.test(name) && m.readDocx) {
  const r = m.readDocx(bytes);
  doc = r.doc;
  notes = r.notes;
} else if (/.(doc|xls|ppt)$/i.test(name)) { const r = name.endsWith('doc') ? m.docToPdf(bytes) : name.endsWith('xls') ? m.xlsToPdf(bytes) : m.pptToPdf(bytes); doc = r.doc; notes = r.notes; } else doc = m.convertToPdf(name, bytes);
const pdf = m.saveDocument(doc);
writeFileSync(out, pdf);
console.log('pages', m.pagesOf(doc).count, 'bytes', pdf.length, 'ms', Date.now() - started, 'notes', JSON.stringify(notes));
if (other && png) {
  const a = await m.openPdf(pdf);
  const b = await m.openPdf(new Uint8Array(readFileSync(other)));
  console.log('other pages', b.numPages);
  const list = pages.length ? pages.map(Number) : [1];
  const shots = [];
  for (const n of list) {
    if (n <= a.numPages) shots.push(await m.renderPage(a, n - 1, Number(dpi)));
    if (n <= b.numPages) shots.push(await m.renderPage(b, n - 1, Number(dpi)));
  }
  const canvas = m.createCanvas(shots.reduce((x, r) => x + r.width + 8, 0), Math.max(...shots.map((r) => r.height)));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#888';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  let x = 0;
  for (const r of shots) {
    const id = ctx.createImageData(r.width, r.height);
    id.data.set(r.data);
    ctx.putImageData(id, x, 0);
    x += r.width + 8;
  }
  writeFileSync(png, canvas.toBuffer('image/png'));
  await a.close();
  await b.close();
}
