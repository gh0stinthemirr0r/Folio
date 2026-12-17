import { aesCbcPadded, HashName, hashWith, hmacWith, pbkdf2With } from '../crypto/primitives';
import { randomBytes, rc4 } from '../crypto/primitives';
import { Asn1, bytesToBigInt, bigIntToBytes, concat, ctx, der, integer, nullDer, octets, oid, oidOf, seq, set } from './der';
import { OID, X509Certificate, algorithmOfCert, parseCertificate } from './x509';
import { des3CbcDecrypt, rc2CbcDecrypt } from './legacy-ciphers';

const P12 = {
  keyBag: '1.2.840.113549.1.12.10.1.1',
  shroudedKeyBag: '1.2.840.113549.1.12.10.1.2',
  certBag: '1.2.840.113549.1.12.10.1.3',
  x509Cert: '1.2.840.113549.1.9.22.1',
  pbeSha3Des: '1.2.840.113549.1.12.1.3',
  pbeSha2Des: '1.2.840.113549.1.12.1.4',
  pbeShaRc2128: '1.2.840.113549.1.12.1.5',
  pbeShaRc240: '1.2.840.113549.1.12.1.6',
  pbeShaRc4128: '1.2.840.113549.1.12.1.1',
  pbeShaRc440: '1.2.840.113549.1.12.1.2',
  pbes2: '1.2.840.113549.1.5.13',
  pbkdf2: '1.2.840.113549.1.5.12',
  hmacSha1: '1.2.840.113549.2.7',
  hmacSha256: '1.2.840.113549.2.9',
  hmacSha384: '1.2.840.113549.2.10',
  hmacSha512: '1.2.840.113549.2.11',
  des3Cbc: '1.2.840.113549.3.7',
  friendlyName: '1.2.840.113549.1.9.20',
  localKeyId: '1.2.840.113549.1.9.21',
};

function bmpPassword(pw: string): Uint8Array {
  const out = new Uint8Array((pw.length + 1) * 2);
  for (let i = 0; i < pw.length; i++) {
    const c = pw.charCodeAt(i);
    out[i * 2] = c >> 8;
    out[i * 2 + 1] = c & 0xff;
  }
  return out;
}

type HashFn = (d: Uint8Array) => Uint8Array;
const HASHES: Record<string, { fn: HashFn; size: number; block: number }> = {
  [OID.sha1]: { fn: (d) => hashWith('sha1', d), size: 20, block: 64 },
  [OID.sha256]: { fn: (d) => hashWith('sha256', d), size: 32, block: 64 },
  [OID.sha384]: { fn: (d) => hashWith('sha384', d), size: 48, block: 128 },
  [OID.sha512]: { fn: (d) => hashWith('sha512', d), size: 64, block: 128 },
};

/** PKCS#12 key derivation (RFC 7292 Appendix B). */
function p12Kdf(hashOid: string, passBmp: Uint8Array, salt: Uint8Array, iterations: number, id: number, size: number): Uint8Array {
  const { fn, size: u, block: v } = HASHES[hashOid];
  const D = new Uint8Array(v).fill(id);
  const fill = (x: Uint8Array): Uint8Array => {
    if (!x.length) return new Uint8Array(0);
    const n = v * Math.ceil(x.length / v);
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = x[i % x.length];
    return out;
  };
  const I = concat(fill(salt), fill(passBmp));
  const out = new Uint8Array(size);
  let produced = 0;
  const parts = Math.ceil(size / u);
  for (let i = 0; i < parts; i++) {
    let A = fn(concat(D, I));
    for (let r = 1; r < iterations; r++) A = fn(A);
    out.set(A.subarray(0, Math.min(u, size - produced)), produced);
    produced += u;
    if (i + 1 === parts) break;
    const B = new Uint8Array(v);
    for (let j = 0; j < v; j++) B[j] = A[j % u];
    const Bn = bytesToBigInt(B) + 1n;
    for (let j = 0; j < I.length; j += v) {
      const Ij = bytesToBigInt(I.subarray(j, j + v));
      const sum = (Ij + Bn) & ((1n << BigInt(v * 8)) - 1n);
      I.set(bigIntToBytes(sum, v), j);
    }
  }
  return out;
}

const hmacHashes: Record<string, HashName> = {
  [P12.hmacSha1]: 'sha1', [P12.hmacSha256]: 'sha256', [P12.hmacSha384]: 'sha384', [P12.hmacSha512]: 'sha512',
};

function pkcs7Unpad(d: Uint8Array): Uint8Array {
  const n = d[d.length - 1];
  if (n < 1 || n > 16 || n > d.length) throw new Error('Bad padding');
  for (let i = d.length - n; i < d.length; i++) if (d[i] !== n) throw new Error('Bad padding');
  return d.subarray(0, d.length - n);
}

function decryptPbe(algo: Asn1, data: Uint8Array, password: string): Uint8Array {
  const id = oidOf(algo.children?.[0]);
  const params = algo.children?.[1];
  if (id === P12.pbes2) {
    const kdf = params!.children![0];
    const enc = params!.children![1];
    if (oidOf(kdf.children?.[0]) !== P12.pbkdf2) throw new Error('Unsupported PBES2 key derivation');
    const kp = kdf.children![1];
    const salt = kp.children![0].value;
    const iterations = Number(bytesToBigInt(kp.children![1].value));
    let prf = P12.hmacSha1;
    for (const c of kp.children!.slice(2)) if (c.tag === 0x30) prf = oidOf(c.children?.[0]);
    const encOid = oidOf(enc.children?.[0]);
    const iv = enc.children![1].value;
    const pass = new TextEncoder().encode(password);
    const hash = hmacHashes[prf];
    if (!hash) throw new Error('Unsupported PBES2 hash');
    const keyLen = encOid === OID.aes256cbc ? 32 : encOid === OID.aes128cbc ? 16 : encOid === '2.16.840.1.101.3.4.1.22' ? 24 : encOid === P12.des3Cbc ? 24 : 0;
    if (!keyLen) throw new Error(`Unsupported cipher ${encOid}`);
    const key = pbkdf2With(hash, pass, salt, iterations, keyLen);
    if (encOid === P12.des3Cbc) return pkcs7Unpad(des3CbcDecrypt(key, iv, data));
    return aesCbcPadded(key, iv, data, false);
  }
  const salt = params!.children![0].value;
  const iterations = Number(bytesToBigInt(params!.children![1].value));
  const pw = bmpPassword(password);
  const kdf = (which: number, n: number): Uint8Array => p12Kdf(OID.sha1, pw, salt, iterations, which, n);
  switch (id) {
    case P12.pbeSha3Des:
      return pkcs7Unpad(des3CbcDecrypt(kdf(1, 24), kdf(2, 8), data));
    case P12.pbeSha2Des: {
      const k = kdf(1, 16);
      return pkcs7Unpad(des3CbcDecrypt(concat(k, k.subarray(0, 8)), kdf(2, 8), data));
    }
    case P12.pbeShaRc240:
      return pkcs7Unpad(rc2CbcDecrypt(kdf(1, 5), 40, kdf(2, 8), data));
    case P12.pbeShaRc2128:
      return pkcs7Unpad(rc2CbcDecrypt(kdf(1, 16), 128, kdf(2, 8), data));
    case P12.pbeShaRc4128:
      return rc4(kdf(1, 16), data);
    case P12.pbeShaRc440:
      return rc4(kdf(1, 5), data);
    default:
      throw new Error(`Unsupported PKCS#12 encryption ${id}`);
  }
}

export interface DigitalIdentity {
  friendlyName?: string;
  certificate: X509Certificate;
  chain: X509Certificate[];
  privateKeyPkcs8: Uint8Array;
  algorithm: string;
}

export class WrongPasswordError extends Error {
  constructor() {
    super('The password for this digital ID is incorrect');
    this.name = 'WrongPasswordError';
  }
}

/** Reads a .pfx/.p12 file, legacy 3DES/RC2 and modern PBES2/AES alike. */
export function parsePkcs12(bytes: Uint8Array, password: string): DigitalIdentity {
  const root = der(bytes);
  const [version, authSafe, macData] = root.children ?? [];
  if (!version || !authSafe) throw new Error('Not a PKCS#12 file');
  if (oidOf(authSafe.children?.[0]) !== OID.data) throw new Error('PKCS#12 with public-key integrity is not supported');
  const content = authSafe.children![1].children![0];
  const contentBytes = octetValue(content);
  if (macData?.children) {
    const digestInfo = macData.children[0];
    const algo = oidOf(digestInfo.children?.[0].children?.[0]);
    const expected = digestInfo.children![1].value;
    const salt = macData.children[1].value;
    const iters = macData.children[2] ? Number(bytesToBigInt(macData.children[2].value)) : 1;
    const info = HASHES[algo];
    if (info) {
      const key = p12Kdf(algo, bmpPassword(password), salt, iters, 3, info.size);
      const hashName = ({ [OID.sha1]: 'sha1', [OID.sha256]: 'sha256', [OID.sha384]: 'sha384', [OID.sha512]: 'sha512' } as Record<string, HashName>)[algo];
      const mac = hmacWith(hashName, key, contentBytes);
      if (!equal(mac, expected)) throw new WrongPasswordError();
    }
  }
  const safes = der(contentBytes);
  const certs: Array<{ cert: X509Certificate; keyId?: string; name?: string }> = [];
  const keys: Array<{ pkcs8: Uint8Array; keyId?: string; name?: string }> = [];
  const readBags = (data: Uint8Array): void => {
    const bags = der(data);
    for (const bag of bags.children ?? []) {
      const type = oidOf(bag.children?.[0]);
      const value = bag.children?.[1]?.children?.[0];
      const attrs = bag.children?.[2];
      let keyId: string | undefined;
      let name: string | undefined;
      for (const attr of attrs?.children ?? []) {
        const at = oidOf(attr.children?.[0]);
        const v = attr.children?.[1]?.children?.[0];
        if (at === P12.localKeyId && v) keyId = hex(v.value);
        if (at === P12.friendlyName && v) {
          name = '';
          for (let i = 0; i + 1 < v.value.length; i += 2) name += String.fromCharCode((v.value[i] << 8) | v.value[i + 1]);
        }
      }
      if (type === P12.certBag && value) {
        if (oidOf(value.children?.[0]) === P12.x509Cert) {
          const certDer = octetValue(value.children![1].children![0]);
          certs.push({ cert: parseCertificate(certDer), keyId, name });
        }
      } else if (type === P12.keyBag && value) {
        keys.push({ pkcs8: value.raw, keyId, name });
      } else if (type === P12.shroudedKeyBag && value) {
        const algo = value.children![0];
        const enc = value.children![1].value;
        let plain: Uint8Array;
        try {
          plain = decryptPbe(algo, enc, password);
          der(plain);
        } catch {
          throw new WrongPasswordError();
        }
        keys.push({ pkcs8: plain, keyId, name });
      }
    }
  };
  for (const ci of safes.children ?? []) {
    const type = oidOf(ci.children?.[0]);
    if (type === OID.data) readBags(octetValue(ci.children![1].children![0]));
    else if (type === OID.encryptedData) {
      const encInfo = ci.children![1].children![0].children![1];
      const algo = encInfo.children![1];
      const encContent = encInfo.children![2];
      const data = encContent.children ? concat(...encContent.children.map((c) => c.value)) : encContent.value;
      let plain: Uint8Array;
      try {
        plain = decryptPbe(algo, data, password);
        der(plain);
      } catch {
        throw new WrongPasswordError();
      }
      readBags(plain);
    }
  }
  if (!keys.length) throw new Error('This file holds no private key');
  const key = keys[0];
  const leaf = certs.find((c) => key.keyId && c.keyId === key.keyId) ?? certs.find((c) => !c.cert.isCA) ?? certs[0];
  if (!leaf) throw new Error('This file holds no certificate');
  const others = certs.filter((c) => c !== leaf).map((c) => c.cert);
  return {
    friendlyName: leaf.name ?? key.name,
    certificate: leaf.cert,
    chain: orderChain(leaf.cert, others),
    privateKeyPkcs8: key.pkcs8,
    algorithm: algorithmOfCert(leaf.cert),
  };
}

function orderChain(leaf: X509Certificate, others: X509Certificate[]): X509Certificate[] {
  const out: X509Certificate[] = [];
  let cur = leaf;
  const pool = [...others];
  for (;;) {
    const i = pool.findIndex((c) => c.subjectDN === cur.issuerDN);
    if (i < 0) break;
    cur = pool.splice(i, 1)[0];
    out.push(cur);
  }
  return [...out, ...pool];
}

function octetValue(n: Asn1): Uint8Array {
  return n.children && n.children.length ? concat(...n.children.map(octetValue)) : n.value;
}

const hex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const equal = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

function encodeBmp(s: string): Uint8Array {
  const out = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) {
    out[i * 2] = s.charCodeAt(i) >> 8;
    out[i * 2 + 1] = s.charCodeAt(i) & 0xff;
  }
  return out;
}

function pbes2Encrypt(data: Uint8Array, password: string, iterations: number): { algo: Uint8Array; cipher: Uint8Array } {
  const salt = randomBytes(16);
  const iv = randomBytes(16);
  const key = pbkdf2With('sha256', new TextEncoder().encode(password), salt, iterations, 32);
  const cipher = aesCbcPadded(key, iv, data, true);
  const algo = seq(
    oid(P12.pbes2),
    seq(
      seq(oid(P12.pbkdf2), seq(octets(salt), integer(iterations), seq(oid(P12.hmacSha256), nullDer()))),
      seq(oid(OID.aes256cbc), octets(iv)),
    ),
  );
  return { algo, cipher };
}

/** Writes a modern PKCS#12: PBKDF2-SHA256 + AES-256-CBC, HMAC-SHA256 integrity (as OpenSSL 3 does by default). */
export function writePkcs12(id: { privateKeyPkcs8: Uint8Array; certificate: Uint8Array; chain?: Uint8Array[]; friendlyName?: string }, password: string, iterations = 100_000): Uint8Array {
  const keyId = hashWith('sha1', id.certificate);
  const attrs = set(
    ...(id.friendlyName ? [seq(oid(P12.friendlyName), set(new Uint8Array([0x1e, ...lenBytes(id.friendlyName.length * 2)]).length ? bmpNode(id.friendlyName) : bmpNode(id.friendlyName)))] : []),
    seq(oid(P12.localKeyId), set(octets(keyId))),
  );
  const certBag = (c: Uint8Array, withAttrs: boolean): Uint8Array =>
    seq(oid(P12.certBag), ctx(0, seq(oid(P12.x509Cert), ctx(0, octets(c)))), ...(withAttrs ? [attrs] : []));
  const certContents = seq(certBag(id.certificate, true), ...(id.chain ?? []).map((c) => certBag(c, false)));
  const certEnc = pbes2Encrypt(certContents, password, iterations);
  const encryptedCerts = seq(
    oid(OID.encryptedData),
    ctx(0, seq(integer(0), seq(oid(OID.data), certEnc.algo, implicitOctets(certEnc.cipher)))),
  );
  const keyEnc = pbes2Encrypt(id.privateKeyPkcs8, password, iterations);
  const shrouded = seq(oid(P12.shroudedKeyBag), ctx(0, seq(keyEnc.algo, octets(keyEnc.cipher))), attrs);
  const keyContents = seq(shrouded);
  const dataKeys = seq(oid(OID.data), ctx(0, octets(keyContents)));
  const safe = seq(encryptedCerts, dataKeys);
  const salt = randomBytes(16);
  const macKey = p12Kdf(OID.sha256, bmpPassword(password), salt, iterations, 3, 32);
  const mac = hmacWith('sha256', macKey, safe);
  const macData = seq(seq(seq(oid(OID.sha256), nullDer()), octets(mac)), octets(salt), integer(iterations));
  return seq(integer(3), seq(oid(OID.data), ctx(0, octets(safe))), macData);
}

function implicitOctets(v: Uint8Array): Uint8Array {
  // EncryptedContentInfo.encryptedContent is [0] IMPLICIT OCTET STRING.
  const n = lenBytes(v.length);
  return concat(Uint8Array.of(0x80), n, v);
}

function lenBytes(n: number): Uint8Array {
  if (n < 0x80) return Uint8Array.of(n);
  const b: number[] = [];
  let v = n;
  while (v > 0) {
    b.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return Uint8Array.of(0x80 | b.length, ...b);
}

function bmpNode(s: string): Uint8Array {
  const v = encodeBmp(s);
  return concat(Uint8Array.of(0x1e), lenBytes(v.length), v);
}
