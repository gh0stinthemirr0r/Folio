import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = (name, file = 'index.ts') => join(here, '..', name, 'src', file);

await build({
  entryPoints: [join(here, 'src/main.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: join(here, 'dist/folio.mjs'),
  banner: { js: '#!/usr/bin/env node\nimport { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  // Packages with native code, wasm, or data files beside them stay on disk.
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
