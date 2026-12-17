import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

const pkg = (p: string): string => fileURLToPath(new URL(`../../packages/${p}`, import.meta.url));

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  plugins: [react()],
  resolve: {
    alias: {
      '@folio/core/barcode': pkg('core/src/barcode.ts'),
      '@folio/core': pkg('core/src/index.ts'),
      '@folio/commands': pkg('commands/src/index.ts'),
      '@folio/ocr': pkg('ocr/src/index.ts'),
      '@folio/script': pkg('script/src/index.ts'),
      '@folio/spell': pkg('spell/src/index.ts'),
    },
  },
  worker: { format: 'es' },
  build: { outDir: 'dist/renderer', emptyOutDir: true, target: 'es2022', chunkSizeWarningLimit: 8000 },
  server: {
    fs: { allow: [fileURLToPath(new URL('../..', import.meta.url))] },
    // In development, the app is served from here and the Folio server from elsewhere. In production the server serves both.
    proxy: { '/v1': process.env.FOLIO_SERVER ?? 'http://localhost:8080' },
  },
  optimizeDeps: { exclude: ['@jitl/quickjs-singlefile-browser-release-sync'] },
});
