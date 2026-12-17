// Runs one of the TypeScript tools here, with the engine from source.
// Usage: node tools/run-ts.mjs tools/something.ts [arguments]
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = resolve(import.meta.dirname, '..');
const entry = resolve(process.argv[2]);
const folder = join(root, '.folio-cache');
mkdirSync(folder, { recursive: true });
const outfile = join(folder, `run-${entry.replace(/[^\w]+/g, '_').slice(-60)}.mjs`);
await build({
  entryPoints: [entry],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
  logLevel: 'error',
  external: ['pdfjs-dist', '@napi-rs/canvas', 'tesseract.js', 'quickjs-emscripten'],
  alias: { '@folio/core/barcode': join(root, 'packages/core/src/barcode.ts'), '@folio/core': join(root, 'packages/core/src/index.ts'), '@folio/render': join(root, 'packages/render/src/index.ts'), '@folio/commands': join(root, 'packages/commands/src/index.ts') },
  banner: { js: "import { createRequire as _cr } from 'node:module'; const require = _cr(import.meta.url);" },
});
await import(pathToFileURL(outfile).href);
