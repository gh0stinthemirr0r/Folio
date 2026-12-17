// Updates come from an address an administrator names, and are only believed if they are signed with the key named
// alongside it. The file's hash is in what is signed, so the download can come from anywhere and still be checked.
import { createHash, createPublicKey, verify } from 'node:crypto';

export interface UpdateManifest {
  version: string;
  /** Where the installer is. */
  url: string;
  sha256: string;
  size: number;
  notes?: string;
}

/** What is published: the manifest as text, exactly as signed, and its signature. */
export interface SignedManifest {
  manifest: string;
  signature: string;
}

const VERSION = /^\d+\.\d+\.\d+$/;

/** Whether one version is later than another. Anything that is not plain x.y.z is never later. */
export function isNewer(candidate: string, current: string): boolean {
  if (!VERSION.test(candidate) || !VERSION.test(current)) return false;
  const a = candidate.split('.').map(Number);
  const b = current.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

/** Checks the signature, then what it says. Throws with a reason a person can read. */
export function verifyManifest(published: SignedManifest, publicKeyBase64: string): UpdateManifest {
  if (typeof published?.manifest !== 'string' || typeof published?.signature !== 'string') throw new Error('The update information is not in the expected form');
  const key = createPublicKey({ key: Buffer.from(publicKeyBase64, 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('The update key is not an Ed25519 key');
  if (!verify(null, Buffer.from(published.manifest, 'utf8'), key, Buffer.from(published.signature, 'base64'))) throw new Error('The update is not signed with the key set for this app');
  const m = JSON.parse(published.manifest) as UpdateManifest;
  if (!VERSION.test(String(m.version))) throw new Error('The update has no usable version');
  if (!/^[0-9a-f]{64}$/.test(String(m.sha256))) throw new Error('The update has no usable hash');
  if (!Number.isSafeInteger(m.size) || m.size <= 0) throw new Error('The update has no usable size');
  return m;
}

/** Only encrypted addresses, apart from this machine, which is how the checks run. */
export function checkUpdateAddress(url: string, allowLocal: boolean): URL {
  const u = new URL(url);
  const local = (u.hostname === 'localhost' || u.hostname === '127.0.0.1') && u.protocol === 'http:';
  if (u.protocol !== 'https:' && !(allowLocal && local)) throw new Error('Updates are only taken over https');
  return u;
}

/** Throws unless a download is exactly what the signed information said it would be. */
export function checkDownload(data: Uint8Array, m: UpdateManifest): void {
  if (data.length !== m.size) throw new Error('The downloaded update is not the expected size');
  if (createHash('sha256').update(data).digest('hex') !== m.sha256) throw new Error('The downloaded update does not match its signed hash');
}

/** The file type the installer may be, by platform, so that an update cannot be a way to open anything else. */
export function installerName(m: UpdateManifest, platform: string): string {
  const name = new URL(m.url).pathname.split('/').pop() ?? '';
  const ext = /\.[a-z0-9]+$/i.exec(name)?.[0].toLowerCase() ?? '';
  const allowed = platform === 'win32' ? ['.exe', '.msi'] : platform === 'darwin' ? ['.dmg'] : ['.appimage', '.deb'];
  if (!allowed.includes(ext)) throw new Error('The update is not an installer for this system');
  return `Folio-${m.version}${ext}`;
}
