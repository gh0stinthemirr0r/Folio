import { build } from 'esbuild';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const app = join(here, '..');
const pkg = (p) => join(app, '..', '..', 'packages', p);

await build({
  entryPoints: { main: join(app, 'src/main/main.ts'), preload: join(app, 'src/main/preload.ts') },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outdir: join(app, 'dist/main'),
  outExtension: { '.js': '.cjs' },
  external: ['electron'],
  alias: { '@folio/core': pkg('core/src/index.ts') },
  logLevel: 'warning',
});

// The hand-testing sample is for the dev server only.
rmSync(join(app, 'dist/renderer/test'), { recursive: true, force: true });
