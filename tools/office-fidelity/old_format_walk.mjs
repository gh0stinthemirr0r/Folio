// Walks the old Office collection in one process, writing progress as it goes, to find what is slow or too large.
import { readdirSync, readFileSync, appendFileSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const [dir, log, kinds = 'doc,xls,ppt', startAt = '0'] = process.argv.slice(2);
await build({
  stdin: { contents: "export * from '@folio/core';", resolveDir: `${process.cwd()}/.folio-cache`, loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: '.folio-cache/walk_built.mjs',
  logLevel: 'error',
  external: ['pdfjs-dist', '@napi-rs/canvas', 'tesseract.js'],
  alias: { '@folio/core': `${process.cwd()}/packages/core/src/index.ts` },
  banner: { js: "import { createRequire as _cr } from 'node:module'; const require = _cr(import.meta.url);" },
});
const m = await import(pathToFileURL(`${process.cwd()}/.folio-cache/walk_built.mjs`).href);
const wanted = new RegExp(`\\.(${kinds.replace(/,/g, '|')})$`, 'i');
const files = [];
const walk = (d) => {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p);
    else if (wanted.test(n)) files.push(p);
  }
};
walk(dir);
files.sort();
writeFileSync(log, '');
let converted = 0;
let refused = 0;
let slowest = 0;
let slowestName = '';
for (let i = Number(startAt); i < files.length; i++) {
  const f = files[i];
  appendFileSync(log, `start ${i} ${f}\n`);
  const started = Date.now();
  try {
    const { doc } = m[`${f.split('.').pop().toLowerCase()}ToPdf`](new Uint8Array(readFileSync(f)));
    const bytes = m.saveDocument(doc);
    converted++;
    const ms = Date.now() - started;
    if (ms > slowest) {
      slowest = ms;
      slowestName = f;
    }
    appendFileSync(log, `ok ${ms} ms, ${m.pagesOf(doc).count} pages, ${bytes.length} bytes, heap ${Math.round(process.memoryUsage().heapUsed / 1e6)}\n`);
  } catch (e) {
    refused++;
    appendFileSync(log, `refused ${String(e).slice(0, 120)}\n`);
  }
}
console.log({ converted, refused, slowest, slowestName });
