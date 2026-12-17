// Puts Node's cryptography, which is OpenSSL, behind the engine's primitives. Under an OpenSSL FIPS provider this is how the
// work reaches the validated module. Folio does not ship such a provider, and cannot make a build compliant by itself.
import { createCipheriv, createDecipheriv, createHash, createHmac, getFips, pbkdf2Sync, randomBytes } from 'node:crypto';
import { CryptoEngine, HashName, cryptoEngine, setCryptoEngine } from '@folio/core';

const SIZE: Record<number, string> = { 16: '128', 24: '192', 32: '256' };

const bytes = (b: Buffer): Uint8Array => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

const named = <T>(what: string, run: () => T): T => {
  try {
    return run();
  } catch (e) {
    if (getFips() && /md5|unsupported|disabled|not supported/i.test((e as Error).message)) throw new Error(`${what} is not allowed in FIPS mode. This file or digital ID uses an older method.`);
    throw e;
  }
};

export const nodeCryptoEngine = (): CryptoEngine => ({
  name: `OpenSSL ${process.versions.openssl}`,
  fips: getFips() === 1,
  hash: (name: HashName, data) => named(name.toUpperCase(), () => bytes(createHash(name).update(data).digest())),
  hmac: (name: HashName, key, data) => named(`HMAC with ${name.toUpperCase()}`, () => bytes(createHmac(name, key).update(data).digest())),
  pbkdf2: (name: HashName, password, salt, iterations, length) => named(`PBKDF2 with ${name.toUpperCase()}`, () => bytes(pbkdf2Sync(password, salt, iterations, length, name))),
  aesCbc: (key, iv, data, encrypt, padding) => {
    const c = (encrypt ? createCipheriv : createDecipheriv)(`aes-${SIZE[key.length]}-cbc`, key, iv);
    c.setAutoPadding(padding);
    return bytes(Buffer.concat([c.update(data), c.final()]));
  },
  aesEcb: (key, data, encrypt) => {
    const c = (encrypt ? createCipheriv : createDecipheriv)(`aes-${SIZE[key.length]}-ecb`, key, null);
    c.setAutoPadding(false);
    return bytes(Buffer.concat([c.update(data), c.final()]));
  },
  randomBytes: (n) => bytes(randomBytes(n)),
});

/** Goes through OpenSSL when it is running in FIPS mode, or when someone asks with FOLIO_CRYPTO=openssl. */
export function chooseCryptoEngine(): void {
  if (getFips() === 1 || process.env.FOLIO_CRYPTO === 'openssl') setCryptoEngine(nodeCryptoEngine());
}

export function cryptoStatus(): Record<string, unknown> {
  const now = cryptoEngine();
  return {
    engine: now.name,
    opensslFipsMode: getFips() === 1,
    fipsInUse: now.fips,
    signatures: 'The platform (WebCrypto), which is this same OpenSSL here',
    note: now.fips ? 'Everything goes through the OpenSSL FIPS provider. Whether that build is a validated module is for its supplier and your assessor to say.' : 'Not in FIPS mode. Run Node with an OpenSSL FIPS provider and --force-fips for this to change.',
  };
}
