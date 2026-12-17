import { build } from 'esbuild';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
for (const name of ['debug', 'debug2', 'debug3']) {
  await build({
    entryPoints: [join(here, `${name}.ts`)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: join(root, '.folio-cache', `hardening-${name}.mjs`),
    external: ['pdfjs-dist', 'pdfjs-dist/*', '@napi-rs/canvas', 'jpeg-js'],
    alias: { '@folio/core': join(root, 'packages/core/src/index.ts') },
    logLevel: 'error',
  });
}
