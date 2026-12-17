// The certificates the operating system trusts as roots, and where Acrobat keeps its trusted identities, for the
// command line and the desktop app's main process alike.
import { getCACertificates } from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const pemToDer = (pem: string): Uint8Array => new Uint8Array(Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64'));

/**
 * The system's root store, as Node reads it: on Windows, the stores Chromium reads, for roots trusted for any purpose or
 * for web sites; on macOS, the keychains; on Linux, the bundle. Only roots are kept, certificates that issued themselves,
 * with keys no one can break: on Windows, Node also gives the intermediate CAs the system has stored, which vouch for
 * nothing on their own, and among them an old self-signed certificate with a 512-bit key, which anyone could forge.
 */
export function systemRootCertificates(): Uint8Array[] {
  const seen = new Set<string>();
  const out: Uint8Array[] = [];
  for (const pem of getCACertificates('system')) {
    if (seen.has(pem)) continue;
    seen.add(pem);
    try {
      const cert = new X509Certificate(pem);
      if (!cert.checkIssued(cert)) continue;
      const key = cert.publicKey;
      const type = key.asymmetricKeyType;
      if (type === 'rsa' || type === 'rsa-pss') {
        if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) continue;
      } else if (type !== 'ec' && type !== 'ed25519' && type !== 'ed448') continue;
    } catch {
      continue;
    }
    out.push(pemToDer(pem));
  }
  return out;
}

/**
 * Acrobat's own files of trusted identities on this machine, where it keeps them: its address book and exported settings
 * in each version's Security folder. Only these names in these places are read.
 */
export function acrobatTrustFiles(): Array<{ name: string; path: string; data: Uint8Array }> {
  const roots: string[] = [];
  if (process.platform === 'win32' && process.env.APPDATA) roots.push(join(process.env.APPDATA, 'Adobe', 'Acrobat'));
  if (process.platform === 'darwin') roots.push(join(homedir(), 'Library', 'Application Support', 'Adobe', 'Acrobat'));
  const out: Array<{ name: string; path: string; data: Uint8Array }> = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const version of readdirSync(root)) {
      const security = join(root, version, 'Security');
      if (!existsSync(security) || !statSync(security).isDirectory()) continue;
      for (const f of readdirSync(security)) {
        if (!/^addressbook\.acrodata$|\.(fdf|acrobatsecuritysettings)$/i.test(f)) continue;
        const path = join(security, f);
        if (statSync(path).size > 50 * 1024 * 1024) continue;
        out.push({ name: `${version}/${f}`, path, data: new Uint8Array(readFileSync(path)) });
      }
    }
  }
  return out;
}
