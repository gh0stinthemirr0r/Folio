import { build } from 'esbuild';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = (name, file = 'index.ts') => join(here, '..', name, 'src', file);

export const options = (outdir = join(here, 'dist')) => ({
  entryPoints: { main: join(here, 'src/main.ts'), 'ops-worker': join(here, 'src/ops-worker.ts') },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outdir,
  outExtension: { '.js': '.mjs' },
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  external: ['pdfjs-dist', 'pdfjs-dist/*', '@napi-rs/canvas', 'tesseract.js', 'quickjs-emscripten', '@tesseract.js-data/*', 'dictionary-en', 'jpeg-js', '@cornerstonejs/codec-openjpeg', '@cornerstonejs/codec-openjpeg/*'],
  alias: {
    '@folio/core/barcode': pkg('core', 'barcode.ts'),
    '@folio/core': pkg('core'),
    '@folio/commands': pkg('commands'),
    '@folio/render': pkg('render'),
    '@folio/ocr/node': pkg('ocr', 'node.ts'),
    '@folio/ocr': pkg('ocr'),
    '@folio/script': pkg('script'),
    '@folio/spell': pkg('spell'),
  },
  logLevel: 'warning',
});

if (process.argv[1] === fileURLToPath(import.meta.url)) await build(options());
