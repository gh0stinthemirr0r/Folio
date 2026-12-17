// folio-server: reads configuration from a JSON file and environment, then serves.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from './app';
import { ServerConfig } from './core';
import { loadPlugins } from '../../cli/src/plugins';

function loadConfig(): ServerConfig {
  const path = process.env.FOLIO_CONFIG ?? process.argv[2];
  const fromFile = path && existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Partial<ServerConfig>) : {};
  const port = Number(process.env.PORT ?? 8080);
  const bootstrap = process.env.FOLIO_ADMIN_EMAIL && process.env.FOLIO_ADMIN_PASSWORD ? { email: process.env.FOLIO_ADMIN_EMAIL, password: process.env.FOLIO_ADMIN_PASSWORD } : undefined;
  // The environment wins over the file, so that secrets can stay out of the file.
  const mail = fromFile.mail?.smtp && process.env.FOLIO_SMTP_PASSWORD ? { ...fromFile.mail, smtp: { ...fromFile.mail.smtp, password: process.env.FOLIO_SMTP_PASSWORD } } : fromFile.mail;
  return {
    ...fromFile,
    mail,
    dataDir: resolve(process.env.FOLIO_DATA ?? fromFile.dataDir ?? 'folio-data'),
    baseUrl: process.env.FOLIO_BASE_URL ?? fromFile.baseUrl ?? `http://localhost:${port}`,
    masterKey: process.env.FOLIO_MASTER_KEY ?? fromFile.masterKey,
    bootstrapAdmin: bootstrap ?? fromFile.bootstrapAdmin,
    uiDir: process.env.FOLIO_UI_DIR ?? fromFile.uiDir,
    addinDir: process.env.FOLIO_ADDIN_DIR ?? fromFile.addinDir,
    sms: fromFile.sms && process.env.FOLIO_SMS_TOKEN ? { ...fromFile.sms, token: process.env.FOLIO_SMS_TOKEN } : fromFile.sms,
    // The secret shared with an identity service stays out of the configuration file too.
    identity: fromFile.identity && process.env.FOLIO_IDENTITY_SECRET ? { ...fromFile.identity, secret: process.env.FOLIO_IDENTITY_SECRET } : fromFile.identity,
    // The two secrets stay out of the configuration file.
    payments: fromFile.payments && process.env.FOLIO_PAYMENT_KEY ? { ...fromFile.payments, secretKey: process.env.FOLIO_PAYMENT_KEY, webhookSecret: process.env.FOLIO_PAYMENT_WEBHOOK_SECRET ?? fromFile.payments.webhookSecret } : fromFile.payments,
    trustProxy: process.env.FOLIO_TRUST_PROXY ? process.env.FOLIO_TRUST_PROXY === 'true' : fromFile.trustProxy,
  } as ServerConfig;
}

for (const p of await loadPlugins(process.env.FOLIO_PLUGIN_DIR)) {
  console.log(p.error ? `The plug-in ${p.name} did not load: ${p.error}` : `Loaded plug-in ${p.name} ${p.version}: ${p.commands.join(', ')}`);
}

const config = loadConfig();
const app = createApp(config);
const port = await app.listen(Number(process.env.PORT ?? 8080), process.env.HOST ?? '127.0.0.1');
console.log(`Folio server listening on port ${port}. Data is in ${config.dataDir}.`);
if (!config.mail) console.warn('No mail settings are given, so signing links and invitations wait in the outbox. See docs/deployment.md.');
if (!config.masterKey) console.warn('No master key is set, so stored documents are not encrypted. Set FOLIO_MASTER_KEY to 64 hex digits.');

const stop = (): void => {
  void app.close().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
