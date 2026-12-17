// A throwaway server for trying the app by hand or in end-to-end checks. Each run starts with empty data.
// These are test values only. Real deployments are described in docs/deployment.md.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const port = process.env.PORT ?? '8099';
Object.assign(process.env, {
  PORT: port,
  FOLIO_DATA: join(mkdtempSync(join(tmpdir(), 'folio-e2e-'))),
  FOLIO_BASE_URL: `http://localhost:${port}`,
  FOLIO_ADMIN_EMAIL: 'admin@folio.test',
  FOLIO_ADMIN_PASSWORD: 'folio-e2e-admin-password',
  FOLIO_MASTER_KEY: 'ab'.repeat(32),
  FOLIO_UI_DIR: join(root, 'apps', 'desktop', 'dist', 'renderer'),
  FOLIO_ADDIN_DIR: join(root, 'apps', 'office-addin'),
});
await import(pathToFileURL(join(root, 'packages', 'server', 'dist', 'main.mjs')).href);
