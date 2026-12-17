import { Asn1, bigIntToBytes, bytesToBigInt, concat, ctx, der, encodeGeneralizedTime, integer, nullDer, octets, oid, oidOf, parseTime, seq, set, tlv, TAG, bitString } from './der';
import { HASH_NAMES, OID, X509Certificate, parseCertificate, signRaw, verifyWithKey } from './x509';
import { sha256, sha384, sha512, sha1 } from '../crypto/primitives';

export type DigestAlg = 'SHA-256' | 'SHA-384' | 'SHA-512';

export const DIGEST_OIDS: Record<string, string> = { 'SHA-1': OID.sha1, 'SHA-256': OID.sha256, 'SHA-384': OID.sha384, 'SHA-512': OID.sha512 };

const DIGEST_SIZES: Record<string, number> = { 'SHA-1': 20, 'SHA-256': 32, 'SHA-384': 48, 'SHA-512': 64 };

export function digest(alg: string, data: Uint8Array): Uint8Array {
  switch (alg) {
    case 'SHA-1':
      return sha1(data);
    case 'SHA-256':
      return sha256(data);
    case 'SHA-384':
      return sha384(data);
    case 'SHA-512':
      return sha512(data);
    default:
      throw new Error(`Unsupported digest ${alg}`);
  }
}

/** Abstracts where the private key lives: a PFX in memory, an OS store, a smart card or a remote HSM. */
export interface Signer {
  certificate: X509Certificate;
  chain: X509Certificate[];
  /** Signs the DER-encoded signed attributes. RSA returns PKCS#1, ECDSA returns a DER SEQUENCE. */
  sign(data: Uint8Array, hash: DigestAlg): Promise<Uint8Array>;
  /** Signature algorithm family. */
  algorithm: string;
  usePss?: boolean;
}

export function pfxSigner(identity: { certificate: X509Certificate; chain: X509Certificate[]; privateKeyPkcs8: Uint8Array; algorithm: string }, opts: { pss?: boolean } = {}): Signer {
  const alg = opts.pss && identity.algorithm.startsWith('RSA') ? identity.algorithm.replace('RSA', 'RSA-PSS') : identity.algorithm;
  return {
    certificate: identity.certificate,
    chain: identity.chain,
    algorithm: alg,
    usePss: alg.startsWith('RSA-PSS'),
    sign: async (data, hash) => {
      const out = await signRaw(identity.privateKeyPkcs8, alg, data, hash);
      return out;
    },
  };
}

function sigAlgId(s: Signer, hash: DigestAlg): Uint8Array {
  if (s.algorithm.startsWith('RSA-PSS')) {
    const h = oid(DIGEST_OIDS[hash]);
    const salt = hash === 'SHA-256' ? 32 : hash === 'SHA-384' ? 48 : 64;
    const hashAlg = seq(h, nullDer());
    const mgf = seq(oid('1.2.840.113549.1.1.8'), hashAlg);
    return seq(oid(OID.rsaPss), seq(ctx(0, hashAlg), ctx(1, mgf), ctx(2, integer(salt))));
  }
  if (s.algorithm.startsWith('RSA')) {
    const o = hash === 'SHA-256' ? OID.sha256WithRSA : hash === 'SHA-384' ? OID.sha384WithRSA : OID.sha512WithRSA;
    return seq(oid(o), nullDer());
  }
  const o = hash === 'SHA-256' ? OID.ecdsaSha256 : hash === 'SHA-384' ? OID.ecdsaSha384 : OID.ecdsaSha512;
  return seq(oid(o));
}

function issuerAndSerial(cert: X509Certificate): Uint8Array {
  return seq(cert.issuerRaw, integer(cert.serialBytes));
}

export interface BuildCmsOptions {
  signer: Signer;
  hash: DigestAlg;
  /** The hash of the signed content. */
  contentDigest: Uint8Array;
  /** PAdES: CAdES-style attributes, no signing-time. Legacy PKCS#7: signing-time included. */
  cades?: boolean;
  signingTime?: Date;
  /** Fetches an RFC 3161 token over the signature value. */
  timestamp?: (messageImprint: Uint8Array, alg: DigestAlg) => Promise<Uint8Array>;
  revocation?: { crls?: Uint8Array[]; ocsps?: Uint8Array[] };
  /** Encapsulated content, for time-stamp tokens. Absent for detached PDF signatures. */
  encap?: { type: string; content: Uint8Array };
}

export async function buildSignedData(o: BuildCmsOptions): Promise<Uint8Array> {
  const { signer, hash } = o;
  const certHash = digest(hash, signer.certificate.raw);
  const signingCertV2 = seq(seq(seq(...(hash === 'SHA-256' ? [] : [seq(oid(DIGEST_OIDS[hash]))]), octets(certHash), seq(seq(ctx(4, signer.certificate.issuerRaw)), integer(signer.certificate.serialBytes)))));
  const contentType = o.encap?.type ?? OID.data;
  const attrs: Uint8Array[] = [
    seq(oid(OID.contentType), set(oid(contentType))),
    seq(oid(OID.messageDigest), set(octets(o.contentDigest))),
    seq(oid(OID.signingCertificateV2), set(signingCertV2)),
  ];
  if (!o.cades && o.signingTime) attrs.push(seq(oid(OID.signingTime), set(timeDer(o.signingTime))));
  if (o.revocation && (o.revocation.crls?.length || o.revocation.ocsps?.length)) {
    const parts: Uint8Array[] = [];
    if (o.revocation.crls?.length) parts.push(ctx(0, seq(...o.revocation.crls)));
    if (o.revocation.ocsps?.length) parts.push(ctx(1, seq(...o.revocation.ocsps)));
    attrs.push(seq(oid(OID.adbeRevocation), set(seq(...parts))));
  }
  const sorted = sortSet(attrs);
  const toSign = set(...sorted);
  const signature = await signer.sign(toSign, hash);
  const signedAttrs = ctx(0, ...sorted);
  const unsigned: Uint8Array[] = [];
  if (o.timestamp) {
    const token = await o.timestamp(digest(hash, signature), hash);
    unsigned.push(seq(oid(OID.timestampToken), set(token)));
  }
  const signerInfo = seq(
    integer(1),
    issuerAndSerial(signer.certificate),
    seq(oid(DIGEST_OIDS[hash]), nullDer()),
    signedAttrs,
    sigAlgId(signer, hash),
    octets(signature),
    ...(unsigned.length ? [ctx(1, ...unsigned)] : []),
  );
  const certs = ctx(0, signer.certificate.raw, ...signer.chain.map((c) => c.raw));
  const encapInfo = o.encap ? seq(oid(o.encap.type), ctx(0, octets(o.encap.content))) : seq(oid(OID.data));
  // Version 3 is required when the encapsulated content is anything but plain data (RFC 5652 5.1).
  const signed = seq(integer(o.encap ? 3 : 1), set(seq(oid(DIGEST_OIDS[hash]), nullDer())), encapInfo, certs, set(signerInfo));
  return seq(oid(OID.signedData), ctx(0, signed));
}

function timeDer(d: Date): Uint8Array {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const s = `${pad(d.getUTCFullYear() % 100)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  return tlv(TAG.UTC_TIME, new TextEncoder().encode(s));
}

/** DER SET OF requires members in ascending encoded order. */
function sortSet(items: Uint8Array[]): Uint8Array[] {
  return [...items].sort((a, b) => {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return a.length - b.length;
  });
}

// ------------------------------------------------------------------ parsing and verification

export interface ParsedSigner {
  certificate?: X509Certificate;
  digestAlg: string;
  signatureAlg: string;
  signatureParams?: Asn1;
  signature: Uint8Array;
  signedAttrsRaw?: Uint8Array;
  messageDigest?: Uint8Array;
  contentTypeOid?: string;
  signingTime?: Date;
  timestampToken?: Uint8Array;
  crls: Uint8Array[];
  ocsps: Uint8Array[];
  hasEssSigningCert: boolean;
}

export interface ParsedSignedData {
  certificates: X509Certificate[];
  signers: ParsedSigner[];
  encapContentType: string;
  encapContent?: Uint8Array;
}

export function parseSignedData(bytes: Uint8Array): ParsedSignedData {
  // Signature containers are padded with zeros; DER reads only the first element.
  const ci = der(bytes);
  if (oidOf(ci.children?.[0]) !== OID.signedData) throw new Error('Not CMS SignedData');
  const sd = ci.children![1].children![0];
  const kids = sd.children!;
  let i = 1;
  i++; // digestAlgorithms
  const encap = kids[i++];
  const encapContentType = oidOf(encap.children?.[0]);
  let encapContent: Uint8Array | undefined;
  const ec = encap.children?.[1]?.children?.[0];
  if (ec) encapContent = ec.children ? concat(...ec.children.map((c) => c.value)) : ec.value;
  const certificates: X509Certificate[] = [];
  let signerSet: Asn1 | undefined;
  for (; i < kids.length; i++) {
    const n = kids[i];
    if (n.tag === 0xa0) {
      for (const c of n.children ?? []) {
        if (c.tag === 0x30) {
          try {
            certificates.push(parseCertificate(c.raw));
          } catch {
            /* attribute certificates are skipped */
          }
        }
      }
    } else if (n.tag === TAG.SET) signerSet = n;
  }
  const signers: ParsedSigner[] = [];
  for (const si of signerSet?.children ?? []) {
    const parts = si.children!;
    let p = 1;
    const sid = parts[p++];
    const digestAlg = HASH_NAMES[oidOf(parts[p++].children?.[0])] ?? 'SHA-256';
    let attrs: Asn1 | undefined;
    if (parts[p].tag === 0xa0) attrs = parts[p++];
    const sigAlgN = parts[p++];
    const signature = parts[p++].value;
    const unsigned = parts[p];
    const signer: ParsedSigner = { digestAlg, signatureAlg: oidOf(sigAlgN.children?.[0]), signatureParams: sigAlgN.children?.[1], signature, crls: [], ocsps: [], hasEssSigningCert: false };
    if (sid.tag === 0x30) {
      const serial = bytesToBigInt(sid.children![1].value);
      const issuerRaw = sid.children![0].raw;
      signer.certificate = certificates.find((c) => c.serial === serial && eqBytes(c.issuerRaw, issuerRaw));
    } else if (sid.tag === 0x80) {
      const ski = [...sid.value].map((x) => x.toString(16).padStart(2, '0')).join('');
      signer.certificate = certificates.find((c) => c.subjectKeyId === ski);
    }
    if (attrs) {
      // The signature covers the attributes re-tagged as SET OF.
      signer.signedAttrsRaw = concat(Uint8Array.of(TAG.SET), attrs.raw.subarray(1));
      for (const a of attrs.children ?? []) {
        const at = oidOf(a.children?.[0]);
        const v = a.children?.[1]?.children?.[0];
        if (!v) continue;
        switch (at) {
          case OID.messageDigest:
            signer.messageDigest = v.value;
            break;
          case OID.contentType:
            signer.contentTypeOid = oidOf(v);
            break;
          case OID.signingTime:
            signer.signingTime = parseTime(v);
            break;
          case OID.signingCertificateV2:
          case OID.signingCertificate:
            signer.hasEssSigningCert = true;
            break;
          case OID.adbeRevocation:
            for (const rev of v.children ?? []) {
              if (rev.tag === 0xa0) for (const c of rev.children?.[0]?.children ?? []) signer.crls.push(c.raw);
              if (rev.tag === 0xa1) for (const c of rev.children?.[0]?.children ?? []) signer.ocsps.push(c.raw);
            }
            break;
        }
      }
    }
    if (unsigned?.tag === 0xa1) {
      for (const a of unsigned.children ?? []) {
        if (oidOf(a.children?.[0]) === OID.timestampToken) signer.timestampToken = a.children?.[1]?.children?.[0]?.raw;
      }
    }
    signers.push(signer);
  }
  return { certificates, signers, encapContentType, encapContent };
}

export const eqBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

export interface CmsVerification {
  digestOk: boolean;
  signatureOk: boolean;
  signer?: X509Certificate;
  digestAlg: string;
  signingTime?: Date;
}

export async function verifySignedData(parsed: ParsedSignedData, contentDigest: (alg: string) => Uint8Array): Promise<CmsVerification> {
  const s = parsed.signers[0];
  if (!s) return { digestOk: false, signatureOk: false, digestAlg: 'SHA-256' };
  const computed = contentDigest(s.digestAlg);
  const digestOk = s.signedAttrsRaw ? !!s.messageDigest && eqBytes(s.messageDigest, computed) : true;
  if (!s.certificate) return { digestOk, signatureOk: false, digestAlg: s.digestAlg, signingTime: s.signingTime };
  const data = s.signedAttrsRaw;
  let signatureOk = false;
  if (data) {
    signatureOk = await verifyWithKey(s.certificate.spki, s.certificate.publicKeyAlg, s.certificate.curve, s.signatureAlg, s.signatureParams, data, s.signature, s.digestAlg);
  }
  return { digestOk: digestOk, signatureOk, signer: s.certificate, digestAlg: s.digestAlg, signingTime: s.signingTime };
}

// ------------------------------------------------------------------ RFC 3161 time stamps

export function buildTimestampRequest(imprint: Uint8Array, alg: string, nonce?: bigint): Uint8Array {
  const n = nonce ?? bytesToBigInt(globalThis.crypto.getRandomValues(new Uint8Array(8)));
  return seq(integer(1), seq(seq(oid(DIGEST_OIDS[alg]), nullDer()), octets(imprint)), integer(n), Uint8Array.of(0x01, 0x01, 0xff));
}

export interface TimestampInfo {
  time: Date;
  imprint: Uint8Array;
  imprintAlg: string;
  policy: string;
  serial: bigint;
  nonce?: bigint;
  tsaName?: string;
  cms: ParsedSignedData;
}

export function parseTimestampToken(token: Uint8Array): TimestampInfo {
  const cms = parseSignedData(token);
  if (cms.encapContentType !== OID.tstInfo || !cms.encapContent) throw new Error('Not a time-stamp token');
  const info = der(cms.encapContent);
  const k = info.children!;
  const mi = k[2];
  return {
    policy: oidOf(k[1]),
    imprintAlg: HASH_NAMES[oidOf(mi.children?.[0].children?.[0])] ?? 'SHA-256',
    imprint: mi.children![1].value,
    serial: bytesToBigInt(k[3].value),
    time: parseTime(k[4]),
    nonce: k.slice(5).find((n) => n.tag === TAG.INTEGER) ? bytesToBigInt(k.slice(5).find((n) => n.tag === TAG.INTEGER)!.value) : undefined,
    tsaName: cms.certificates[0]?.subject.CN,
    cms,
  };
}

export interface IssueTimestampOptions {
  signer: Signer;
  policy?: string;
  hash?: DigestAlg;
  now?: Date;
  serial?: bigint;
  /** Echoes the requester's nonce, which RFC 3161 requires when one was sent. */
  nonce?: bigint;
}

/** Issues an RFC 3161 token: an in-house time-stamp authority for the server and for tests. */
export async function issueTimestampToken(imprint: Uint8Array, alg: string, o: IssueTimestampOptions): Promise<Uint8Array> {
  const serial = o.serial ?? bytesToBigInt(globalThis.crypto.getRandomValues(new Uint8Array(12)));
  const time = encodeGeneralizedTime(o.now ?? new Date());
  const tstInfo = seq(integer(1), oid(o.policy ?? '1.3.6.1.4.1.57264.1.1'), seq(seq(oid(DIGEST_OIDS[alg]), nullDer()), octets(imprint)), integer(serial), time, ...(o.nonce !== undefined ? [integer(o.nonce)] : []));
  const hash = o.hash ?? 'SHA-256';
  return buildSignedData({ signer: o.signer, hash, contentDigest: digest(hash, tstInfo), cades: true, encap: { type: OID.tstInfo, content: tstInfo } });
}

export interface ParsedTimestampRequest {
  alg: string;
  imprint: Uint8Array;
  nonce?: bigint;
  policy?: string;
  certReq: boolean;
}

export function parseTimestampRequest(req: Uint8Array): ParsedTimestampRequest {
  const k = der(req).children;
  const mi = k?.[1]?.children;
  const alg = HASH_NAMES[oidOf(mi?.[0]?.children?.[0])];
  const imprint = mi?.[1]?.value;
  if (!k || !alg || !imprint) throw new Error('This is not a time-stamp request');
  const out: ParsedTimestampRequest = { alg, imprint, certReq: false };
  for (const n of k.slice(2)) {
    if (n.tag === TAG.OID) out.policy = oidOf(n);
    else if (n.tag === TAG.INTEGER) out.nonce = bytesToBigInt(n.value);
    else if (n.tag === 0x01) out.certReq = n.value[0] !== 0;
  }
  return out;
}

/** Answers a time-stamp request with a complete TimeStampResp, granted or refused. */
export async function answerTimestampRequest(req: Uint8Array, o: Omit<IssueTimestampOptions, 'nonce'>): Promise<Uint8Array> {
  let parsed: ParsedTimestampRequest;
  try {
    parsed = parseTimestampRequest(req);
  } catch {
    // status rejection, failInfo badDataFormat
    return seq(seq(integer(2), bitString(Uint8Array.of(0x80 >> 5), 2)));
  }
  const expected = DIGEST_SIZES[parsed.alg];
  if (expected !== parsed.imprint.length) return seq(seq(integer(2), bitString(Uint8Array.of(0x80), 7)));
  const token = await issueTimestampToken(parsed.imprint, parsed.alg, { ...o, policy: parsed.policy ?? o.policy, nonce: parsed.nonce });
  return seq(seq(integer(0)), token);
}

export type TsaFetcher = (req: Uint8Array) => Promise<Uint8Array>;

/** Requests a token from an RFC 3161 server. */
export function timestampClient(url: string, fetcher?: TsaFetcher, opts: { username?: string; password?: string } = {}): (imprint: Uint8Array, alg: DigestAlg) => Promise<Uint8Array> {
  const transport: TsaFetcher =
    fetcher ??
    (async (req) => {
      const headers: Record<string, string> = { 'Content-Type': 'application/timestamp-query' };
      if (opts.username) headers.Authorization = `Basic ${btoa(`${opts.username}:${opts.password ?? ''}`)}`;
      const r = await fetch(url, { method: 'POST', headers, body: req as unknown as BodyInit });
      if (!r.ok) throw new Error(`Time-stamp server responded ${r.status}`);
      return new Uint8Array(await r.arrayBuffer());
    });
  return async (imprint, alg) => {
    const nonce = bytesToBigInt(globalThis.crypto.getRandomValues(new Uint8Array(8)));
    const res = der(await transport(buildTimestampRequest(imprint, alg, nonce)));
    const status = res.children?.[0].children?.[0];
    const statusVal = status ? Number(bytesToBigInt(status.value)) : 2;
    if (statusVal > 1) throw new Error(`Time-stamp request rejected (status ${statusVal})`);
    const token = res.children?.[1];
    if (!token) throw new Error('Time-stamp response has no token');
    // The answer must be for this request, or a stale or swapped token could be replayed.
    const info = parseTimestampToken(token.raw);
    if (!eqBytes(info.imprint, imprint)) throw new Error('The time-stamp answers a different document');
    if (info.nonce !== undefined && info.nonce !== nonce) throw new Error('The time-stamp nonce does not match the request');
    return token.raw;
  };
}

// ------------------------------------------------------------------ EnvelopedData for certificate security

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let r = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return r;
}

export function rsaPublicParams(spki: Uint8Array): { n: bigint; e: bigint; size: number } {
  const root = der(spki);
  const key = der(root.children![1].value.subarray(1));
  const m = key.children![0].value;
  return { n: bytesToBigInt(m), e: bytesToBigInt(key.children![1].value), size: m[0] === 0 ? m.length - 1 : m.length };
}

/** RSAES-PKCS1-v1_5, the key transport certificate-secured PDFs use. */
export function rsaPkcs1Encrypt(spki: Uint8Array, data: Uint8Array): Uint8Array {
  const { n, e, size } = rsaPublicParams(spki);
  const padLen = size - data.length - 3;
  if (padLen < 8) throw new Error('Data too large for RSA key');
  const pad = new Uint8Array(padLen);
  for (let i = 0; i < padLen; ) {
    const r = globalThis.crypto.getRandomValues(new Uint8Array(padLen));
    for (const v of r) if (v !== 0 && i < padLen) pad[i++] = v;
  }
  const block = concat(Uint8Array.of(0, 2), pad, Uint8Array.of(0), data);
  return bigIntToBytes(modPow(bytesToBigInt(block), e, n), size);
}

export function rsaPkcs1Decrypt(pkcs8: Uint8Array, cipher: Uint8Array): Uint8Array {
  const p8 = der(pkcs8);
  const key = der(p8.children![2].value);
  const n = bytesToBigInt(key.children![1].value);
  const d = bytesToBigInt(key.children![3].value);
  const size = key.children![1].value[0] === 0 ? key.children![1].value.length - 1 : key.children![1].value.length;
  const block = bigIntToBytes(modPow(bytesToBigInt(cipher), d, n), size);
  if (block[0] !== 0 || block[1] !== 2) throw new Error('RSA decryption failed');
  const sep = block.indexOf(0, 2);
  if (sep < 10) throw new Error('RSA decryption failed');
  return block.subarray(sep + 1);
}

