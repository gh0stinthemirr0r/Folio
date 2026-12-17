// Prepares a release for the app's update check.
//   node tools/sign-update.mjs keygen <folder>
//       Makes a signing key. Keep update-key.pem offline. The base64 in update-key.pub is the updatePublicKey policy.
//   node tools/sign-update.mjs sign <installer> --version 1.2.3 --url https://updates.example.com/Folio-1.2.3-x64.exe --key update-key.pem [--notes "What changed"] [-o latest.json]
//       Writes the signed file that the updateUrl policy points at.
import { createHash, createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [command, target, ...rest] = process.argv.slice(2);
const option = (name) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};

if (command === 'keygen' && target) {
  mkdirSync(target, { recursive: true });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  writeFileSync(join(target, 'update-key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync(join(target, 'update-key.pub'), `${publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}\n`);
  console.log(`Wrote ${join(target, 'update-key.pem')} (keep it offline) and ${join(target, 'update-key.pub')}`);
} else if (command === 'sign' && target && option('version') && option('url') && option('key')) {
  const data = readFileSync(target);
  const manifest = JSON.stringify({ version: option('version'), url: option('url'), sha256: createHash('sha256').update(data).digest('hex'), size: data.length, notes: option('notes') });
  const key = createPrivateKey(readFileSync(option('key')));
  const published = { manifest, signature: sign(null, Buffer.from(manifest, 'utf8'), key).toString('base64') };
  const out = rest[rest.indexOf('-o') + 1] && rest.includes('-o') ? rest[rest.indexOf('-o') + 1] : 'latest.json';
  writeFileSync(out, JSON.stringify(published, null, 2));
  console.log(`Wrote ${out}`);
} else {
  console.error('Usage: sign-update.mjs keygen <folder> | sign <installer> --version x.y.z --url <address> --key <key.pem> [--notes <text>] [-o latest.json]');
  process.exitCode = 2;
}
