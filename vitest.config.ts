import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const src = (p: string): string => fileURLToPath(new URL(`./packages/${p}`, import.meta.url));

export default defineConfig({
  resolve: {
    // Longer names first: an alias also matches names that begin with it.
    alias: {
      '@folio/core/barcode': src('core/src/barcode.ts'),
      '@folio/core': src('core/src/index.ts'),
      '@folio/render': src('render/src/index.ts'),
      '@folio/commands': src('commands/src/index.ts'),
      '@folio/script': src('script/src/index.ts'),
      '@folio/spell': src('spell/src/index.ts'),
      '@folio/ocr/node': src('ocr/src/node.ts'),
      '@folio/ocr': src('ocr/src/index.ts'),
    },
  },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/desktop/test/**/*.test.ts'],
    setupFiles: ['./vitest.setup.ts'],
    exclude: ['**/*.corpus.test.ts', '**/node_modules/**'],
    testTimeout: 60000,
  },
});
