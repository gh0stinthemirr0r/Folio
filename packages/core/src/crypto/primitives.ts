import { cbc, ecb } from '@noble/ciphers/aes';
import { sha256 as nobleSha256, sha384 as nobleSha384, sha512 as nobleSha512 } from '@noble/hashes/sha2';
import { md5 as nobleMd5, sha1 as nobleSha1 } from '@noble/hashes/legacy';
import { hmac } from '@noble/hashes/hmac';
import { pbkdf2 } from '@noble/hashes/pbkdf2';
import { randomBytes as nobleRandom } from '@noble/ciphers/webcrypto';

export type HashName = 'md5' | 'sha1' | 'sha256' | 'sha384' | 'sha512';

/**
 * Where the arithmetic comes from. The built-in one is JavaScript. A host can put a validated cryptographic module in its place,
 * which is what running under an OpenSSL FIPS provider comes to, and everything below then goes through that module.
 */
export interface CryptoEngine {
  name: string;
  /** The module has said it is running in FIPS mode, which also rules out RC4 and MD5. */
  fips: boolean;
  hash(name: HashName, data: Uint8Array): Uint8Array;
  hmac(name: HashName, key: Uint8Array, data: Uint8Array): Uint8Array;
  pbkdf2(name: HashName, password: Uint8Array, salt: Uint8Array, iterations: number, length: number): Uint8Array;
  aesCbc(key: Uint8Array, iv: Uint8Array, data: Uint8Array, encrypt: boolean, padding: boolean): Uint8Array;
  aesEcb(key: Uint8Array, data: Uint8Array, encrypt: boolean): Uint8Array;
  randomBytes(n: number): Uint8Array;
}

const NOBLE_HASHES = { md5: nobleMd5, sha1: nobleSha1, sha256: nobleSha256, sha384: nobleSha384, sha512: nobleSha512 };

let engine: CryptoEngine | null = null;

export function setCryptoEngine(next: CryptoEngine | null): void {
  engine = next;
}

export const cryptoEngine = (): { name: string; fips: boolean } => (engine ? { name: engine.name, fips: engine.fips } : { name: 'built-in JavaScript', fips: false });

export const hashWith = (name: HashName, d: Uint8Array): Uint8Array => (engine ? engine.hash(name, d) : NOBLE_HASHES[name](d));
export const hmacWith = (name: HashName, key: Uint8Array, data: Uint8Array): Uint8Array => (engine ? engine.hmac(name, key, data) : hmac(NOBLE_HASHES[name] as Parameters<typeof hmac>[0], key, data));
export const pbkdf2With = (name: HashName, password: Uint8Array, salt: Uint8Array, iterations: number, length: number): Uint8Array => (engine ? engine.pbkdf2(name, password, salt, iterations, length) : pbkdf2(NOBLE_HASHES[name] as Parameters<typeof pbkdf2>[0], password, salt, { c: iterations, dkLen: length }));
/** AES-CBC with its padding, on data with no IV in front of it. */
export const aesCbcPadded = (key: Uint8Array, iv: Uint8Array, data: Uint8Array, encrypt: boolean): Uint8Array => {
  if (engine) return engine.aesCbc(key, iv, data, encrypt, true);
  const c = cbc(key, iv);
  return encrypt ? c.encrypt(data) : c.decrypt(data);
};

export const md5 = (d: Uint8Array): Uint8Array => hashWith('md5', d);
export const sha1 = (d: Uint8Array): Uint8Array => hashWith('sha1', d);
export const sha256 = (d: Uint8Array): Uint8Array => hashWith('sha256', d);
export const sha384 = (d: Uint8Array): Uint8Array => hashWith('sha384', d);
export const sha512 = (d: Uint8Array): Uint8Array => hashWith('sha512', d);
export const randomBytes = (n: number): Uint8Array => (engine ? engine.randomBytes(n) : nobleRandom(n));

export function rc4(key: Uint8Array, data: Uint8Array): Uint8Array {
  if (engine?.fips) throw new Error('RC4 is not allowed in FIPS mode, and this file is protected with it.');
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 0xff;
    const t = s[i];
    s[i] = s[j];
    s[j] = t;
  }
  const out = new Uint8Array(data.length);
  let a = 0;
  let b = 0;
  for (let k = 0; k < data.length; k++) {
    a = (a + 1) & 0xff;
    b = (b + s[a]) & 0xff;
    const t = s[a];
    s[a] = s[b];
    s[b] = t;
    out[k] = data[k] ^ s[(s[a] + s[b]) & 0xff];
  }
  return out;
}

/** AES-CBC with PKCS#7 padding; IV is prepended to the ciphertext, per ISO 32000 §7.6.3. */
export function aesCbcEncrypt(key: Uint8Array, data: Uint8Array, iv: Uint8Array = randomBytes(16)): Uint8Array {
  const ct = aesCbcPadded(key, iv, data, true);
  const out = new Uint8Array(16 + ct.length);
  out.set(iv);
  out.set(ct, 16);
  return out;
}

export function aesCbcDecrypt(key: Uint8Array, data: Uint8Array): Uint8Array {
  if (data.length < 32) return new Uint8Array(0);
  const iv = data.subarray(0, 16);
  // Some writers leave trailing bytes; only whole blocks can be decrypted.
  const len = (data.length - 16) & ~15;
  const body = data.subarray(16, 16 + len);
  const pt = aesCbcNoPad(key, iv, body, false);
  const pad = pt[pt.length - 1];
  if (pad >= 1 && pad <= 16) {
    let ok = true;
    for (let i = pt.length - pad; i < pt.length; i++) if (pt[i] !== pad) ok = false;
    if (ok) return pt.subarray(0, pt.length - pad);
  }
  return pt;
}

export function aesCbcNoPad(key: Uint8Array, iv: Uint8Array, data: Uint8Array, encrypt: boolean): Uint8Array {
  if (engine) return engine.aesCbc(key, iv, data, encrypt, false);
  const c = cbc(key, iv, { disablePadding: true });
  return encrypt ? c.encrypt(data) : c.decrypt(data);
}

export function aesEcbNoPad(key: Uint8Array, data: Uint8Array, encrypt: boolean): Uint8Array {
  if (engine) return engine.aesEcb(key, data, encrypt);
  const c = ecb(key, { disablePadding: true });
  return encrypt ? c.encrypt(data) : c.decrypt(data);
}
