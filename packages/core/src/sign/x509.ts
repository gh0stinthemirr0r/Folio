import { Asn1, TAG, bytesToBigInt, der, oidOf, parseTime, seq, set, oid, utf8, printable, integer, bitString, ctx, octets, bool, nullDer, encodeUtcTime, encodeGeneralizedTime, ia5, ctxPrim, stringValue } from './der';
import { sha1 } from '../crypto/primitives';
import { bytesToHex } from '../objects';

export const OID = {
  rsaEncryption: '1.2.840.113549.1.1.1',
  rsaPss: '1.2.840.113549.1.1.10',
  sha1WithRSA: '1.2.840.113549.1.1.5',
  sha256WithRSA: '1.2.840.113549.1.1.11',
  sha384WithRSA: '1.2.840.113549.1.1.12',
  sha512WithRSA: '1.2.840.113549.1.1.13',
  ecPublicKey: '1.2.840.10045.2.1',
  ecdsaSha1: '1.2.840.10045.4.1',
  ecdsaSha256: '1.2.840.10045.4.3.2',
  ecdsaSha384: '1.2.840.10045.4.3.3',
  ecdsaSha512: '1.2.840.10045.4.3.4',
  p256: '1.2.840.10045.3.1.7',
  p384: '1.3.132.0.34',
  p521: '1.3.132.0.35',
  md5: '1.2.840.113549.2.5',
  sha1: '1.3.14.3.2.26',
  sha256: '2.16.840.1.101.3.4.2.1',
  sha384: '2.16.840.1.101.3.4.2.2',
  sha512: '2.16.840.1.101.3.4.2.3',
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  envelopedData: '1.2.840.113549.1.7.3',
  encryptedData: '1.2.840.113549.1.7.6',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
  timestampToken: '1.2.840.113549.1.9.16.2.14',
  signingCertificate: '1.2.840.113549.1.9.16.2.12',
  signingCertificateV2: '1.2.840.113549.1.9.16.2.47',
  tstInfo: '1.2.840.113549.1.9.16.1.4',
  adbeRevocation: '1.2.840.113583.1.1.8',
  aes128cbc: '2.16.840.1.101.3.4.1.2',
  aes256cbc: '2.16.840.1.101.3.4.1.42',
  cn: '2.5.4.3', sn: '2.5.4.4', c: '2.5.4.6', l: '2.5.4.7', st: '2.5.4.8', o: '2.5.4.10', ou: '2.5.4.11', email: '1.2.840.113549.1.9.1',
  subjectKeyId: '2.5.29.14', keyUsage: '2.5.29.15', subjectAltName: '2.5.29.17', basicConstraints: '2.5.29.19', crlDistribution: '2.5.29.31', certPolicies: '2.5.29.32', authorityKeyId: '2.5.29.35', extKeyUsage: '2.5.29.37',
  aia: '1.3.6.1.5.5.7.1.1', ocsp: '1.3.6.1.5.5.7.48.1', caIssuers: '1.3.6.1.5.5.7.48.2', ocspBasic: '1.3.6.1.5.5.7.48.1.1',
  ekuTimeStamping: '1.3.6.1.5.5.7.3.8', ekuEmailProtection: '1.3.6.1.5.5.7.3.4', ekuOcspSigning: '1.3.6.1.5.5.7.3.9', ekuDocSigning: '1.3.6.1.4.1.311.10.3.12', ekuAdobeAuthentic: '1.2.840.113583.1.1.5',
};

export const HASH_NAMES: Record<string, 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512'> = {
  [OID.sha1]: 'SHA-1', [OID.sha256]: 'SHA-256', [OID.sha384]: 'SHA-384', [OID.sha512]: 'SHA-512',
};

export interface X509Certificate {
  raw: Uint8Array;
  tbs: Uint8Array;
  serial: bigint;
  serialBytes: Uint8Array;
  issuerRaw: Uint8Array;
  subjectRaw: Uint8Array;
  issuer: Record<string, string>;
  subject: Record<string, string>;
  issuerDN: string;
  subjectDN: string;
  notBefore: Date;
  notAfter: Date;
  spki: Uint8Array;
  publicKeyAlg: string;
  curve?: string;
  publicKeyBits: number;
  sigAlg: string;
  sigAlgParams?: Asn1;
  signature: Uint8Array;
  isCA: boolean;
  pathLen?: number;
  keyUsage: string[];
  extKeyUsage: string[];
  subjectKeyId?: string;
  authorityKeyId?: string;
  ocspUrls: string[];
  caIssuerUrls: string[];
  crlUrls: string[];
  sha1Fingerprint: string;
  policies: string[];
  emails: string[];
}

const ATTR_NAMES: Record<string, string> = {
  [OID.cn]: 'CN', [OID.sn]: 'SN', [OID.c]: 'C', [OID.l]: 'L', [OID.st]: 'ST', [OID.o]: 'O', [OID.ou]: 'OU', [OID.email]: 'E', '2.5.4.5': 'serialNumber', '2.5.4.42': 'GN', '2.5.4.12': 'T', '2.5.4.97': 'organizationIdentifier', '2.5.4.65': 'pseudonym', '0.9.2342.19200300.100.1.25': 'DC', '0.9.2342.19200300.100.1.1': 'UID',
};

function parseName(n: Asn1): { map: Record<string, string>; dn: string } {
  const map: Record<string, string> = {};
  const parts: string[] = [];
  for (const rdn of n.children ?? []) {
    for (const atv of rdn.children ?? []) {
      const key = ATTR_NAMES[oidOf(atv.children?.[0])] ?? oidOf(atv.children?.[0]);
      const value = atv.children?.[1] ? stringValue(atv.children[1]) : '';
      map[key] = map[key] ? `${map[key]}, ${value}` : value;
      parts.push(`${key}=${value}`);
    }
  }
  return { map, dn: parts.join(', ') };
}

const KEY_USAGE_BITS = ['digitalSignature', 'nonRepudiation', 'keyEncipherment', 'dataEncipherment', 'keyAgreement', 'keyCertSign', 'cRLSign', 'encipherOnly', 'decipherOnly'];

export function parseCertificate(raw: Uint8Array): X509Certificate {
  const root = der(raw);
  const [tbsN, sigAlgN, sigN] = root.children ?? [];
  if (!tbsN?.children || !sigAlgN || !sigN) throw new Error('Not an X.509 certificate');
  let i = 0;
  if (tbsN.children[0].tag === 0xa0) i = 1;
  const serialN = tbsN.children[i++];
  i++; // signature algorithm, repeated
  const issuerN = tbsN.children[i++];
  const validity = tbsN.children[i++];
  const subjectN = tbsN.children[i++];
  const spkiN = tbsN.children[i++];
  const issuer = parseName(issuerN);
  const subject = parseName(subjectN);
  const pkAlg = oidOf(spkiN.children?.[0].children?.[0]);
  const pkBits = spkiN.children?.[1].value.subarray(1) ?? new Uint8Array(0);
  let publicKeyBits = pkBits.length * 8;
  let curve: string | undefined;
  if (pkAlg === OID.rsaEncryption || pkAlg === OID.rsaPss) {
    const rsa = der(pkBits);
    const mod = rsa.children?.[0].value ?? new Uint8Array(0);
    publicKeyBits = (mod[0] === 0 ? mod.length - 1 : mod.length) * 8;
  } else if (pkAlg === OID.ecPublicKey) {
    curve = oidOf(spkiN.children?.[0].children?.[1]);
    publicKeyBits = curve === OID.p256 ? 256 : curve === OID.p384 ? 384 : curve === OID.p521 ? 521 : publicKeyBits;
  }
  const cert: X509Certificate = {
    raw,
    tbs: tbsN.raw,
    serial: bytesToBigInt(serialN.value),
    serialBytes: serialN.value,
    issuerRaw: issuerN.raw,
    subjectRaw: subjectN.raw,
    issuer: issuer.map,
    subject: subject.map,
    issuerDN: issuer.dn,
    subjectDN: subject.dn,
    notBefore: parseTime(validity.children![0]),
    notAfter: parseTime(validity.children![1]),
    spki: spkiN.raw,
    publicKeyAlg: pkAlg,
    curve,
    publicKeyBits,
    sigAlg: oidOf(sigAlgN.children?.[0]),
    sigAlgParams: sigAlgN.children?.[1],
    signature: sigN.value.subarray(1),
    isCA: false,
    keyUsage: [],
    extKeyUsage: [],
    ocspUrls: [],
    caIssuerUrls: [],
    crlUrls: [],
    sha1Fingerprint: bytesToHex(sha1(raw)),
    policies: [],
    emails: [],
  };
  const extWrapper = tbsN.children.find((c) => c.tag === 0xa3);
  for (const ext of extWrapper?.children?.[0].children ?? []) {
    const id = oidOf(ext.children?.[0]);
    const valueN = ext.children?.[ext.children.length - 1];
    if (!valueN) continue;
    let v: Asn1;
    try {
      v = der(valueN.value);
    } catch {
      continue;
    }
    switch (id) {
      case OID.basicConstraints:
        cert.isCA = v.children?.[0]?.tag === TAG.BOOLEAN && v.children[0].value[0] !== 0;
        if (v.children?.some((c) => c.tag === TAG.INTEGER)) cert.pathLen = Number(bytesToBigInt(v.children.find((c) => c.tag === TAG.INTEGER)!.value));
        break;
      case OID.keyUsage: {
        const unused = v.value[0];
        const bits = v.value.subarray(1);
        for (let b = 0; b < KEY_USAGE_BITS.length; b++) {
          const byte = bits[b >> 3];
          if (byte === undefined) break;
          if (b >> 3 === bits.length - 1 && 7 - (b & 7) < unused) continue;
          if (byte & (0x80 >> (b & 7))) cert.keyUsage.push(KEY_USAGE_BITS[b]);
        }
        break;
      }
      case OID.extKeyUsage:
        cert.extKeyUsage = (v.children ?? []).map(oidOf);
        break;
      case OID.subjectKeyId:
        cert.subjectKeyId = bytesToHex(v.value);
        break;
      case OID.authorityKeyId: {
        const k = v.children?.find((c) => c.tag === 0x80);
        if (k) cert.authorityKeyId = bytesToHex(k.value);
        break;
      }
      case OID.aia:
        for (const ad of v.children ?? []) {
          const method = oidOf(ad.children?.[0]);
          const loc = ad.children?.[1];
          if (loc?.tag === 0x86) {
            const url = new TextDecoder().decode(loc.value);
            if (method === OID.ocsp) cert.ocspUrls.push(url);
            else if (method === OID.caIssuers) cert.caIssuerUrls.push(url);
          }
        }
        break;
      case OID.crlDistribution:
        for (const dp of v.children ?? []) {
          const dpn = dp.children?.find((c) => c.tag === 0xa0);
          const full = dpn?.children?.find((c) => c.tag === 0xa0);
          for (const gn of full?.children ?? []) if (gn.tag === 0x86) cert.crlUrls.push(new TextDecoder().decode(gn.value));
        }
        break;
      case OID.certPolicies:
        cert.policies = (v.children ?? []).map((p) => oidOf(p.children?.[0]));
        break;
      case OID.subjectAltName:
        for (const gn of v.children ?? []) if (gn.tag === 0x81) cert.emails.push(new TextDecoder().decode(gn.value));
        break;
    }
  }
  if (cert.subject.E) cert.emails.push(cert.subject.E);
  return cert;
}

// ------------------------------------------------------------------ WebCrypto bridging

const subtle = (): SubtleCrypto => globalThis.crypto.subtle;
const buf = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

export const CURVE_NAMES: Record<string, string> = { [OID.p256]: 'P-256', [OID.p384]: 'P-384', [OID.p521]: 'P-521' };

export function hashForSigAlg(alg: string): 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512' | null {
  switch (alg) {
    case OID.sha1WithRSA:
    case OID.ecdsaSha1:
      return 'SHA-1';
    case OID.sha256WithRSA:
    case OID.ecdsaSha256:
      return 'SHA-256';
    case OID.sha384WithRSA:
    case OID.ecdsaSha384:
      return 'SHA-384';
    case OID.sha512WithRSA:
    case OID.ecdsaSha512:
      return 'SHA-512';
    default:
      return null;
  }
}

/** Converts a DER ECDSA signature to the fixed-width r||s form WebCrypto wants. */
export function ecdsaDerToRaw(sig: Uint8Array, curveBits: number): Uint8Array {
  const n = der(sig);
  const size = Math.ceil(curveBits / 8);
  const out = new Uint8Array(size * 2);
  const put = (v: Uint8Array, o: number): void => {
    let s = v;
    while (s.length > size && s[0] === 0) s = s.subarray(1);
    out.set(s, o + size - s.length);
  };
  put(n.children![0].value, 0);
  put(n.children![1].value, size);
  return out;
}

export function ecdsaRawToDer(raw: Uint8Array): Uint8Array {
  const half = raw.length / 2;
  return seq(integer(raw.subarray(0, half)), integer(raw.subarray(half)));
}

function pssParams(params: Asn1 | undefined): { hash: 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512'; saltLength: number } {
  let hash: 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512' = 'SHA-1';
  let saltLength = 20;
  for (const c of params?.children ?? []) {
    if (c.tag === 0xa0) hash = HASH_NAMES[oidOf(c.children?.[0].children?.[0])] ?? hash;
    if (c.tag === 0xa2) saltLength = Number(bytesToBigInt(c.children![0].value));
  }
  return { hash, saltLength };
}

/** Verifies a signature over `data` made by the holder of the given subject public key. */
export async function verifyWithKey(spki: Uint8Array, pkAlg: string, curve: string | undefined, sigAlg: string, sigAlgParams: Asn1 | undefined, data: Uint8Array, signature: Uint8Array, digestHint?: string): Promise<boolean> {
  try {
    if (pkAlg === OID.ecPublicKey) {
      const named = CURVE_NAMES[curve ?? ''];
      if (!named) return false;
      const hash = hashForSigAlg(sigAlg) ?? (digestHint as 'SHA-256') ?? 'SHA-256';
      const key = await subtle().importKey('spki', buf(spki), { name: 'ECDSA', namedCurve: named }, false, ['verify']);
      const bits = named === 'P-256' ? 256 : named === 'P-384' ? 384 : 521;
      return await subtle().verify({ name: 'ECDSA', hash }, key, buf(ecdsaDerToRaw(signature, bits)), buf(data));
    }
    if (sigAlg === OID.rsaPss) {
      const { hash, saltLength } = pssParams(sigAlgParams);
      const key = await subtle().importKey('spki', buf(normalizeRsaSpki(spki)), { name: 'RSA-PSS', hash }, false, ['verify']);
      return await subtle().verify({ name: 'RSA-PSS', saltLength }, key, buf(signature), buf(data));
    }
    // PKCS#7 often lists plain rsaEncryption as the signature algorithm: the digest OID picks the hash.
    const hash = hashForSigAlg(sigAlg) ?? (digestHint as 'SHA-256') ?? 'SHA-256';
    const key = await subtle().importKey('spki', buf(normalizeRsaSpki(spki)), { name: 'RSASSA-PKCS1-v1_5', hash }, false, ['verify']);
    return await subtle().verify({ name: 'RSASSA-PKCS1-v1_5' }, key, buf(signature), buf(data));
  } catch {
    return false;
  }
}

/** RSASSA-PSS with a hash and salt given directly, as XML signatures give them (RFC 6931). */
export async function verifyRsaPss(spki: Uint8Array, hash: 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512', saltLength: number, data: Uint8Array, signature: Uint8Array): Promise<boolean> {
  try {
    const key = await subtle().importKey('spki', buf(normalizeRsaSpki(spki)), { name: 'RSA-PSS', hash }, false, ['verify']);
    return await subtle().verify({ name: 'RSA-PSS', saltLength }, key, buf(signature), buf(data));
  } catch {
    return false;
  }
}

/** WebCrypto rejects RSA keys labelled id-RSASSA-PSS; relabel them as rsaEncryption for verification. */
function normalizeRsaSpki(spki: Uint8Array): Uint8Array {
  const n = der(spki);
  const alg = oidOf(n.children?.[0].children?.[0]);
  if (alg !== OID.rsaPss) return spki;
  return seq(seq(oid(OID.rsaEncryption), nullDer()), n.children![1].raw);
}

export async function verifyCertSignature(cert: X509Certificate, issuer: X509Certificate): Promise<boolean> {
  return verifyWithKey(issuer.spki, issuer.publicKeyAlg, issuer.curve, cert.sigAlg, cert.sigAlgParams, cert.tbs, cert.signature);
}

// ------------------------------------------------------------------ issuing certificates (self-signed digital IDs)

export interface NameSpec {
  commonName: string;
  organization?: string;
  organizationalUnit?: string;
  country?: string;
  email?: string;
}

function encodeName(n: NameSpec): Uint8Array {
  const rdn = (o: string, v: Uint8Array): Uint8Array => set(seq(oid(o), v));
  const parts: Uint8Array[] = [];
  if (n.country) parts.push(rdn(OID.c, printable(n.country.toUpperCase().slice(0, 2))));
  if (n.organization) parts.push(rdn(OID.o, utf8(n.organization)));
  if (n.organizationalUnit) parts.push(rdn(OID.ou, utf8(n.organizationalUnit)));
  parts.push(rdn(OID.cn, utf8(n.commonName)));
  if (n.email) parts.push(rdn(OID.email, ia5(n.email)));
  return seq(...parts);
}

export interface NewIdentityOptions {
  name: NameSpec;
  algorithm?: 'RSA-2048' | 'RSA-3072' | 'RSA-4096' | 'ECDSA-P256' | 'ECDSA-P384';
  validYears?: number;
  usage?: 'signing' | 'encryption' | 'both';
  /** Sign with this CA instead of self-signing. */
  issuer?: { cert: X509Certificate; privateKeyPkcs8: Uint8Array; algorithm: string };
  isCA?: boolean;
  extKeyUsage?: string[];
  /** Marks the extended key usage critical, which RFC 3161 requires of a time-stamping certificate. */
  extKeyUsageCritical?: boolean;
  /** Where relying parties find revocation status and the issuer's certificate. */
  crlUrls?: string[];
  ocspUrls?: string[];
  caIssuerUrls?: string[];
}

export interface GeneratedIdentity {
  certificate: Uint8Array;
  privateKeyPkcs8: Uint8Array;
  algorithm: string;
}

const encodeTime = (d: Date): Uint8Array => (d.getUTCFullYear() >= 2050 ? encodeGeneralizedTime(d) : encodeUtcTime(d));

function validity(d0: Date, d1: Date): Uint8Array {
  const enc = encodeTime;
  return seq(enc(d0), enc(d1));
}

async function generateKey(alg: string): Promise<CryptoKeyPair> {
  if (alg.startsWith('RSA')) {
    const modulusLength = parseInt(alg.split('-')[1], 10);
    return subtle().generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as Promise<CryptoKeyPair>;
  }
  const namedCurve = alg === 'ECDSA-P384' ? 'P-384' : 'P-256';
  return subtle().generateKey({ name: 'ECDSA', namedCurve }, true, ['sign', 'verify']) as Promise<CryptoKeyPair>;
}

export async function signRaw(privateKeyPkcs8: Uint8Array, algorithm: string, data: Uint8Array, hash: 'SHA-256' | 'SHA-384' | 'SHA-512' = 'SHA-256'): Promise<Uint8Array> {
  if (algorithm.startsWith('RSA-PSS')) {
    const key = await subtle().importKey('pkcs8', buf(privateKeyPkcs8), { name: 'RSA-PSS', hash }, false, ['sign']);
    return new Uint8Array(await subtle().sign({ name: 'RSA-PSS', saltLength: hash === 'SHA-256' ? 32 : hash === 'SHA-384' ? 48 : 64 }, key, buf(data)));
  }
  if (algorithm.startsWith('RSA')) {
    const key = await subtle().importKey('pkcs8', buf(privateKeyPkcs8), { name: 'RSASSA-PKCS1-v1_5', hash }, false, ['sign']);
    return new Uint8Array(await subtle().sign({ name: 'RSASSA-PKCS1-v1_5' }, key, buf(data)));
  }
  const namedCurve = algorithm === 'ECDSA-P384' ? 'P-384' : algorithm === 'ECDSA-P521' ? 'P-521' : 'P-256';
  const key = await subtle().importKey('pkcs8', buf(privateKeyPkcs8), { name: 'ECDSA', namedCurve }, false, ['sign']);
  const raw = new Uint8Array(await subtle().sign({ name: 'ECDSA', hash }, key, buf(data)));
  return ecdsaRawToDer(raw);
}

function sigAlgFor(algorithm: string): { oidValue: string; der: Uint8Array } {
  if (algorithm.startsWith('RSA')) return { oidValue: OID.sha256WithRSA, der: seq(oid(OID.sha256WithRSA), nullDer()) };
  if (algorithm === 'ECDSA-P384') return { oidValue: OID.ecdsaSha384, der: seq(oid(OID.ecdsaSha384)) };
  return { oidValue: OID.ecdsaSha256, der: seq(oid(OID.ecdsaSha256)) };
}

const hashFor = (algorithm: string): 'SHA-256' | 'SHA-384' => (algorithm === 'ECDSA-P384' ? 'SHA-384' : 'SHA-256');

/** Creates a key pair and certificate: self-signed by default, or issued by the supplied CA. */
export async function generateIdentity(o: NewIdentityOptions): Promise<GeneratedIdentity> {
  const algorithm = o.algorithm ?? 'RSA-2048';
  const keys = await generateKey(algorithm);
  const spki = new Uint8Array(await subtle().exportKey('spki', keys.publicKey));
  const pkcs8 = new Uint8Array(await subtle().exportKey('pkcs8', keys.privateKey));
  const now = new Date(Date.now() - 60_000);
  const end = new Date(now.getTime());
  end.setUTCFullYear(end.getUTCFullYear() + (o.validYears ?? 5));
  const serialBytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  serialBytes[0] &= 0x7f;
  const skid = sha1(der(spki).children![1].value.subarray(1));
  const signerAlg = o.issuer?.algorithm ?? algorithm;
  const sa = sigAlgFor(signerAlg);
  const usage = o.usage ?? 'both';
  const kuBits: number[] = [];
  if (usage !== 'encryption') kuBits.push(0, 1);
  if (usage !== 'signing') kuBits.push(2, 3);
  if (o.isCA) kuBits.push(5, 6);
  let kuByte0 = 0;
  for (const b of kuBits) kuByte0 |= 0x80 >> b;
  const kuUnused = (() => {
    let u = 0;
    while (u < 7 && !(kuByte0 & (1 << u))) u++;
    return u;
  })();
  const exts: Uint8Array[] = [
    seq(oid(OID.basicConstraints), bool(true), octets(seq(...(o.isCA ? [bool(true)] : [])))),
    seq(oid(OID.keyUsage), bool(true), octets(bitString(Uint8Array.of(kuByte0), kuUnused))),
    seq(oid(OID.subjectKeyId), octets(octets(skid))),
  ];
  const eku = o.extKeyUsage ?? (o.isCA ? [] : usage !== 'encryption' ? [OID.ekuEmailProtection, OID.ekuDocSigning] : [OID.ekuEmailProtection]);
  if (eku.length) exts.push(seq(oid(OID.extKeyUsage), ...(o.extKeyUsageCritical ? [bool(true)] : []), octets(seq(...eku.map((x) => oid(x))))));
  if (o.name.email) exts.push(seq(oid(OID.subjectAltName), octets(seq(ctxPrim(1, new TextEncoder().encode(o.name.email))))));
  const uri = (u: string): Uint8Array => ctxPrim(6, new TextEncoder().encode(u));
  if (o.crlUrls?.length) exts.push(seq(oid(OID.crlDistribution), octets(seq(seq(ctx(0, ctx(0, ...o.crlUrls.map(uri))))))));
  const access = [...(o.ocspUrls ?? []).map((u) => seq(oid(OID.ocsp), uri(u))), ...(o.caIssuerUrls ?? []).map((u) => seq(oid(OID.caIssuers), uri(u)))];
  if (access.length) exts.push(seq(oid(OID.aia), octets(seq(...access))));
  if (o.issuer?.cert.subjectKeyId) {
    const ki = o.issuer.cert.subjectKeyId.match(/../g)!.map((h) => parseInt(h, 16));
    exts.push(seq(oid(OID.authorityKeyId), octets(seq(ctxPrim(0, Uint8Array.from(ki))))));
  }
  const subject = encodeName(o.name);
  const issuerName = o.issuer ? o.issuer.cert.subjectRaw : subject;
  const tbs = seq(ctx(0, integer(2)), integer(serialBytes), sa.der, issuerName, validity(now, end), subject, spki, ctx(3, seq(...exts)));
  const sig = await signRaw(o.issuer?.privateKeyPkcs8 ?? pkcs8, signerAlg, tbs, hashFor(signerAlg));
  const certificate = seq(tbs, sa.der, bitString(sig));
  return { certificate, privateKeyPkcs8: pkcs8, algorithm };
}

export function algorithmOfCert(cert: X509Certificate): string {
  if (cert.publicKeyAlg === OID.ecPublicKey) return cert.curve === OID.p384 ? 'ECDSA-P384' : cert.curve === OID.p521 ? 'ECDSA-P521' : 'ECDSA-P256';
  return `RSA-${cert.publicKeyBits}`;
}

export interface CrlOptions {
  issuer: { cert: X509Certificate; privateKeyPkcs8: Uint8Array; algorithm: string };
  revoked?: Array<{ serial: Uint8Array; at: Date }>;
  thisUpdate?: Date;
  nextUpdate?: Date;
}

/** Issues an X.509 v2 CRL, for an in-house CA. */
export async function buildCrl(o: CrlOptions): Promise<Uint8Array> {
  const sa = sigAlgFor(o.issuer.algorithm);
  const now = o.thisUpdate ?? new Date();
  const next = o.nextUpdate ?? new Date(now.getTime() + 7 * 86400000);
  const entries = (o.revoked ?? []).map((r) => seq(integer(r.serial), encodeTime(r.at)));
  const tbs = seq(integer(1), sa.der, o.issuer.cert.subjectRaw, encodeTime(now), encodeTime(next), ...(entries.length ? [seq(...entries)] : []));
  const sig = await signRaw(o.issuer.privateKeyPkcs8, o.issuer.algorithm, tbs);
  return seq(tbs, sa.der, bitString(sig));
}
