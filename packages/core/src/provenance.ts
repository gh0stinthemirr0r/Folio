/**
 * Content Credentials: the C2PA standard's signed statement of who made a file and how. Reads,
 * checks and writes the manifest store that a PDF carries as an associated file. Results are checked
 * against the C2PA project's own reference library.
 */
import { PdfDocument } from './document';
import { N, PdfDict, PdfStream, PdfString, Str, isStream } from './objects';
import { nameTreeEntries, writeNameTree } from './assemble';
import { saveDocument } from './writer';
import { sha256, sha384, sha512, randomBytes } from './crypto/primitives';
import { X509Certificate, ecdsaDerToRaw, parseCertificate, verifyCertSignature, OID, CURVE_NAMES, signRaw } from './sign/x509';
import { parseTimestampToken } from './sign/cms';

// ------------------------------------------------------------------ CBOR

export class CborTag {
  constructor(
    readonly tag: number,
    readonly value: unknown,
  ) {}
}

/** An integer written at full width, so that its size does not depend on its value. */
class Wide32 {
  constructor(readonly value: number) {}
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((a, x) => a + x.length, 0));
  let p = 0;
  for (const x of parts) {
    out.set(x, p);
    p += x.length;
  }
  return out;
}

function cborHead(major: number, n: number): Uint8Array {
  const m = major << 5;
  if (n < 24) return Uint8Array.of(m | n);
  if (n < 256) return Uint8Array.of(m | 24, n);
  if (n < 65536) return Uint8Array.of(m | 25, n >> 8, n & 255);
  if (n < 4294967296) return Uint8Array.of(m | 26, (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
  const out = new Uint8Array(9);
  out[0] = m | 27;
  new DataView(out.buffer).setBigUint64(1, BigInt(n));
  return out;
}

export function encodeCbor(v: unknown): Uint8Array {
  if (v === null || v === undefined) return Uint8Array.of(0xf6);
  if (v === true) return Uint8Array.of(0xf5);
  if (v === false) return Uint8Array.of(0xf4);
  if (v instanceof Wide32) return Uint8Array.of(0x1a, (v.value >>> 24) & 255, (v.value >>> 16) & 255, (v.value >>> 8) & 255, v.value & 255);
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v);
    const out = new Uint8Array(9);
    out[0] = 0xfb;
    new DataView(out.buffer).setFloat64(1, v);
    return out;
  }
  if (typeof v === 'string') {
    const b = new TextEncoder().encode(v);
    return concat(cborHead(3, b.length), b);
  }
  if (v instanceof Uint8Array) return concat(cborHead(2, v.length), v);
  if (Array.isArray(v)) return concat(cborHead(4, v.length), ...v.map(encodeCbor));
  if (v instanceof CborTag) return concat(cborHead(6, v.tag), encodeCbor(v.value));
  const entries = v instanceof Map ? [...v.entries()] : Object.entries(v as object);
  const defined = entries.filter(([, x]) => x !== undefined);
  return concat(cborHead(5, defined.length), ...defined.flatMap(([k, x]) => [encodeCbor(k), encodeCbor(x)]));
}

/** Maps with integer keys, as COSE uses, come back as Map. All others as plain objects. */
export function decodeCbor(bytes: Uint8Array): unknown {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = 0;
  const read = (depth: number): unknown => {
    if (depth > 64 || p >= bytes.length) throw new Error('Damaged CBOR');
    const first = bytes[p++];
    const major = first >> 5;
    const info = first & 31;
    let n = info;
    if (info === 24) n = bytes[p++];
    else if (info === 25) {
      n = v.getUint16(p);
      p += 2;
    } else if (info === 26) {
      n = v.getUint32(p);
      p += 4;
    } else if (info === 27) {
      n = Number(v.getBigUint64(p));
      p += 8;
    } else if (info === 31 && major >= 2 && major <= 5) n = -1;
    else if (info > 27) throw new Error('Damaged CBOR');
    switch (major) {
      case 0:
        return n;
      case 1:
        return -1 - n;
      case 2:
      case 3: {
        if (n < 0 || p + n > bytes.length) throw new Error('Damaged CBOR');
        const s = bytes.subarray(p, p + n);
        p += n;
        return major === 2 ? s.slice() : new TextDecoder().decode(s);
      }
      case 4: {
        if (n > bytes.length) throw new Error('Damaged CBOR');
        const out: unknown[] = [];
        if (n < 0) {
          while (bytes[p] !== 0xff) out.push(read(depth + 1));
          p++;
        } else for (let i = 0; i < n; i++) out.push(read(depth + 1));
        return out;
      }
      case 5: {
        if (n > bytes.length) throw new Error('Damaged CBOR');
        const pairs: Array<[unknown, unknown]> = [];
        const one = (): void => {
          const k = read(depth + 1);
          pairs.push([k, read(depth + 1)]);
        };
        if (n < 0) {
          while (bytes[p] !== 0xff) one();
          p++;
        } else for (let i = 0; i < n; i++) one();
        if (pairs.every(([k]) => typeof k === 'string')) {
          const o: Record<string, unknown> = Object.create(null);
          for (const [k, x] of pairs) o[k as string] = x;
          return o;
        }
        return new Map(pairs);
      }
      case 6:
        return new CborTag(n, read(depth + 1));
      default:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22 || info === 23) return null;
        if (info === 25) {
          // Half precision.
          const h = n;
          const e = (h >> 10) & 31;
          const f = h & 1023;
          const s = h & 0x8000 ? -1 : 1;
          return e === 0 ? s * f * 2 ** -24 : e === 31 ? (f ? NaN : s * Infinity) : s * (1 + f / 1024) * 2 ** (e - 15);
        }
        if (info === 26) return v.getFloat32(p - 4);
        if (info === 27) return v.getFloat64(p - 8);
        return n;
    }
  };
  return read(0);
}

// ------------------------------------------------------------------ JUMBF

const uuidOf = (tag: string): Uint8Array => {
  const out = new Uint8Array(16);
  for (let i = 0; i < 4; i++) out[i] = tag.charCodeAt(i);
  out.set([0x00, 0x11, 0x00, 0x10, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71], 4);
  return out;
};

function box(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  new DataView(out.buffer).setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function superbox(tag: string, label: string, children: Uint8Array[]): Uint8Array {
  const name = new TextEncoder().encode(label);
  // Requestable, and with a label.
  const description = box('jumd', concat(uuidOf(tag), Uint8Array.of(0x03), name, Uint8Array.of(0)));
  return box('jumb', concat(description, ...children));
}

interface Jumb {
  tag: string;
  label: string;
  /** Everything after the superbox's own eight-byte header, which is what hashes cover. */
  payload: Uint8Array;
  children: Jumb[];
  /** Content boxes: type and bytes. */
  content: Array<{ type: string; data: Uint8Array }>;
}

function parseJumb(bytes: Uint8Array): Jumb[] {
  const out: Jumb[] = [];
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = 0;
  while (p + 8 <= bytes.length) {
    const len = v.getUint32(p);
    const type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
    if (len < 8 || p + len > bytes.length) throw new Error('Damaged JUMBF box');
    if (type === 'jumb') {
      const body = bytes.subarray(p + 8, p + len);
      const dlen = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0);
      const dtype = String.fromCharCode(body[4], body[5], body[6], body[7]);
      if (dtype !== 'jumd' || dlen < 25) throw new Error('Damaged JUMBF description');
      const tag = String.fromCharCode(body[8], body[9], body[10], body[11]);
      const toggles = body[24];
      let label = '';
      if (toggles & 2) {
        let e = 25;
        while (e < dlen && body[e] !== 0) e++;
        label = new TextDecoder().decode(body.subarray(25, e));
      }
      const rest = body.subarray(dlen);
      const j: Jumb = { tag, label, payload: body, children: [], content: [] };
      const rv = new DataView(rest.buffer, rest.byteOffset, rest.byteLength);
      let q = 0;
      while (q + 8 <= rest.length) {
        const l = rv.getUint32(q);
        const t = String.fromCharCode(rest[q + 4], rest[q + 5], rest[q + 6], rest[q + 7]);
        if (l < 8 || q + l > rest.length) throw new Error('Damaged JUMBF box');
        if (t === 'jumb') j.children.push(...parseJumb(rest.subarray(q, q + l)));
        else j.content.push({ type: t, data: rest.subarray(q + 8, q + l) });
        q += l;
      }
      out.push(j);
    }
    p += len;
  }
  return out;
}

const hashOf = (alg: string, data: Uint8Array): Uint8Array => (alg === 'sha384' ? sha384(data) : alg === 'sha512' ? sha512(data) : sha256(data));
const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

// ------------------------------------------------------------------ where a PDF keeps it

const MIME = 'application/x-c2pa-manifest-store';
const RELATIONSHIP = 'C2PA_Manifest';
const NAME_IN_TREE = 'Content Credentials';

function manifestFileSpec(doc: PdfDocument): PdfDict | undefined {
  for (const a of doc.arrayOf(doc.catalog.get('AF')) ?? []) {
    const d = doc.dictOf(a);
    if (d && doc.nameOf(d.get('AFRelationship')) === RELATIONSHIP) return d;
  }
  return undefined;
}

function readStore(doc: PdfDocument): Uint8Array | null {
  const spec = manifestFileSpec(doc);
  const ef = spec ? doc.dictOf(spec.get('EF')) : undefined;
  const s = ef ? doc.resolve(ef.get('F') ?? ef.get('UF')) : undefined;
  return isStream(s) ? doc.streamData(s) : null;
}

// ------------------------------------------------------------------ reading and checking

export interface ProvenanceAction {
  action: string;
  when?: string;
  softwareAgent?: string;
  digitalSourceType?: string;
}

export interface ProvenanceManifest {
  label: string;
  title?: string;
  generator?: string;
  signedBy?: string;
  issuer?: string;
  actions: ProvenanceAction[];
  ingredients: Array<{ title?: string; relationship?: string }>;
  /** Assertions by label, for anyone who wants more than the summary. */
  assertions: string[];
  /** When a time stamp in the signature says it existed, with who says so. Nothing here vouches for that server. */
  timeStamp?: { time: string; authority?: string };
  /** The manifest's own signature and contents, leaving aside whether the signer is trusted. */
  intact: boolean;
  problems: string[];
}

export interface ProvenanceReport {
  present: boolean;
  /**
   * valid: intact, and the signer is on a trusted list. untrusted: intact, but nobody here vouches for
   * the signer. changed: the file is not the one that was signed. invalid: the credentials themselves fail.
   */
  status: 'none' | 'valid' | 'untrusted' | 'changed' | 'invalid';
  summary: string;
  active?: ProvenanceManifest;
  /** Oldest first. The last one speaks for the file. */
  manifests: ProvenanceManifest[];
  problems: string[];
}

function assertionsOf(manifest: Jumb): Map<string, Jumb> {
  const store = manifest.children.find((c) => c.tag === 'c2as');
  return new Map((store?.children ?? []).map((a) => [a.label, a]));
}

function contentOf(j: Jumb | undefined): unknown {
  const c = j?.content.find((x) => x.type === 'cbor');
  if (c) return decodeCbor(c.data);
  const t = j?.content.find((x) => x.type === 'json');
  return t ? JSON.parse(new TextDecoder().decode(t.data)) : undefined;
}

const COSE_ALG: Record<number, { name: string; hash: 'SHA-256' | 'SHA-384' | 'SHA-512'; kind: 'ec' | 'pss' | 'ed' }> = {
  [-7]: { name: 'ES256', hash: 'SHA-256', kind: 'ec' },
  [-35]: { name: 'ES384', hash: 'SHA-384', kind: 'ec' },
  [-36]: { name: 'ES512', hash: 'SHA-512', kind: 'ec' },
  [-37]: { name: 'PS256', hash: 'SHA-256', kind: 'pss' },
  [-38]: { name: 'PS384', hash: 'SHA-384', kind: 'pss' },
  [-39]: { name: 'PS512', hash: 'SHA-512', kind: 'pss' },
  [-8]: { name: 'Ed25519', hash: 'SHA-512', kind: 'ed' },
};

const asView = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

async function verifyCose(cert: X509Certificate, alg: { hash: string; kind: string }, data: Uint8Array, signature: Uint8Array): Promise<boolean> {
  const subtle = globalThis.crypto.subtle;
  try {
    if (alg.kind === 'ec') {
      const namedCurve = CURVE_NAMES[cert.curve ?? ''];
      const key = await subtle.importKey('spki', asView(cert.spki), { name: 'ECDSA', namedCurve }, false, ['verify']);
      return await subtle.verify({ name: 'ECDSA', hash: alg.hash }, key, asView(signature), asView(data));
    }
    if (alg.kind === 'pss') {
      const key = await subtle.importKey('spki', asView(cert.spki), { name: 'RSA-PSS', hash: alg.hash }, false, ['verify']);
      const saltLength = alg.hash === 'SHA-256' ? 32 : alg.hash === 'SHA-384' ? 48 : 64;
      return await subtle.verify({ name: 'RSA-PSS', saltLength }, key, asView(signature), asView(data));
    }
    const key = await subtle.importKey('spki', asView(cert.spki), { name: 'Ed25519' }, false, ['verify']);
    return await subtle.verify({ name: 'Ed25519' }, key, asView(signature), asView(data));
  } catch {
    return false;
  }
}

interface CheckedManifest extends ProvenanceManifest {
  chain: X509Certificate[];
  jumb: Jumb;
}

async function checkManifest(j: Jumb): Promise<CheckedManifest> {
  const problems: string[] = [];
  const assertions = assertionsOf(j);
  const claimBox = j.children.find((c) => c.tag === 'c2cl');
  const claimBytes = claimBox?.content.find((x) => x.type === 'cbor')?.data;
  const out: CheckedManifest = { label: j.label, actions: [], ingredients: [], assertions: [...assertions.keys()], intact: false, problems, chain: [], jumb: j };
  if (!claimBytes) {
    problems.push('The manifest has no claim.');
    return out;
  }
  const claim = decodeCbor(claimBytes) as Record<string, unknown>;
  out.title = claim['dc:title'] as string | undefined;
  const info = (Array.isArray(claim.claim_generator_info) ? claim.claim_generator_info[0] : claim.claim_generator_info) as { name?: string; version?: string } | undefined;
  out.generator = info?.name ? `${info.name}${info.version ? ` ${info.version}` : ''}` : (claim.claim_generator as string | undefined);
  // Every assertion the claim names must still be what was signed.
  const alg = (claim.alg as string | undefined) ?? 'sha256';
  const refs = [...((claim.assertions as unknown[]) ?? []), ...((claim.created_assertions as unknown[]) ?? []), ...((claim.gathered_assertions as unknown[]) ?? [])] as Array<{ url: string; hash: Uint8Array; alg?: string }>;
  for (const ref of refs) {
    const label = ref.url.replace(/^self#jumbf=/, '').split('/').pop() ?? '';
    const a = assertions.get(label);
    if (!a) {
      problems.push(`The claim names an assertion that is missing: ${label}.`);
      continue;
    }
    if (!same(hashOf(ref.alg ?? alg, a.payload), ref.hash)) problems.push(`The assertion ${label} was changed after signing.`);
  }
  // The claim itself is what the signature covers.
  const sigBox = j.children.find((c) => c.tag === 'c2cs');
  const coseBytes = sigBox?.content.find((x) => x.type === 'cbor')?.data;
  if (!coseBytes) problems.push('The manifest has no signature.');
  else {
    try {
      const raw = decodeCbor(coseBytes);
      const cose = (raw instanceof CborTag ? raw.value : raw) as [Uint8Array, unknown, unknown, Uint8Array];
      const [protectedBytes, unprotectedHeader, , signature] = cose;
      const header = decodeCbor(protectedBytes) as Map<unknown, unknown> | Record<string, unknown>;
      const fromHeader = (k: number | string): unknown => (header instanceof Map ? header.get(k) : (header as Record<string, unknown>)[String(k)]) ?? (unprotectedHeader instanceof Map ? unprotectedHeader.get(k) : undefined);
      const algorithm = COSE_ALG[fromHeader(1) as number];
      const x5 = fromHeader(33) ?? fromHeader('x5chain');
      const certs = (Array.isArray(x5) ? x5 : x5 ? [x5] : []) as Uint8Array[];
      if (!algorithm) problems.push('The signature uses an algorithm this check does not know.');
      if (!certs.length) problems.push('The signature carries no certificate.');
      if (algorithm && certs.length) {
        out.chain = certs.map((c) => parseCertificate(c));
        const leaf = out.chain[0];
        out.signedBy = leaf.subject.CN ?? leaf.subject.O ?? leaf.subjectDN;
        out.issuer = leaf.issuer.CN ?? leaf.issuer.O ?? leaf.issuerDN;
        const toBeSigned = encodeCbor(['Signature1', protectedBytes, new Uint8Array(0), claimBytes]);
        if (!(await verifyCose(leaf, algorithm, toBeSigned, signature))) problems.push('The signature does not match the claim.');
        const stamp = (unprotectedHeader instanceof Map ? unprotectedHeader.get('sigTst') : (unprotectedHeader as Record<string, unknown> | undefined)?.sigTst) as { tstTokens?: Array<{ val?: Uint8Array }> } | undefined;
        const token = stamp?.tstTokens?.[0]?.val;
        if (token?.length) {
          const info = parseTimestampToken(token);
          if (!same(hashOf(info.imprintAlg.replace('-', '').toLowerCase(), counterSignatureInput(protectedBytes, claimBytes)), info.imprint)) problems.push('The time stamp does not match the signature.');
          out.timeStamp = { time: info.time.toISOString(), authority: info.tsaName };
        }
      }
    } catch (e) {
      problems.push(`The signature cannot be read: ${(e as Error).message}`);
    }
  }
  const actions = (contentOf(assertions.get('c2pa.actions.v2')) ?? contentOf(assertions.get('c2pa.actions'))) as { actions?: Array<Record<string, unknown>> } | undefined;
  out.actions = (actions?.actions ?? []).map((a) => ({
    action: String(a.action),
    when: a.when as string | undefined,
    softwareAgent: typeof a.softwareAgent === 'string' ? a.softwareAgent : (a.softwareAgent as { name?: string } | undefined)?.name,
    digitalSourceType: a.digitalSourceType as string | undefined,
  }));
  for (const [label, a] of assertions) {
    if (!label.startsWith('c2pa.ingredient')) continue;
    const i = contentOf(a) as { title?: string; relationship?: string } | undefined;
    out.ingredients.push({ title: i?.title, relationship: i?.relationship });
  }
  out.intact = problems.length === 0;
  return out;
}

async function chainTrusted(chain: X509Certificate[], anchors: X509Certificate[]): Promise<boolean> {
  if (!chain.length || !anchors.length) return false;
  const pool = [...chain, ...anchors];
  let cur = chain[0];
  for (let hops = 0; hops < 16; hops++) {
    if (anchors.some((a) => same(a.raw, cur.raw))) return true;
    const candidates = pool.filter((c) => c !== cur && c.subjectDN === cur.issuerDN);
    let next: X509Certificate | undefined;
    for (const c of candidates) {
      if (await verifyCertSignature(cur, c)) {
        next = c;
        break;
      }
    }
    if (!next) return false;
    cur = next;
  }
  return false;
}

/** Reads a file's Content Credentials and checks them. A file with none is not a failure. */
export async function readProvenance(bytes: Uint8Array, opts: { password?: string; trustAnchors?: X509Certificate[] } = {}): Promise<ProvenanceReport> {
  const doc = PdfDocument.load(bytes, { password: opts.password });
  const raw = readStore(doc);
  if (!raw) return { present: false, status: 'none', summary: 'This file has no Content Credentials.', manifests: [], problems: [] };
  let store: Jumb | undefined;
  try {
    store = parseJumb(raw)[0];
  } catch (e) {
    return { present: true, status: 'invalid', summary: 'The Content Credentials cannot be read.', manifests: [], problems: [(e as Error).message] };
  }
  const list = (store?.children ?? []).filter((c) => c.tag === 'c2ma');
  if (!store || !list.length) return { present: true, status: 'invalid', summary: 'The Content Credentials hold no manifest.', manifests: [], problems: ['No manifest found.'] };
  const manifests: CheckedManifest[] = [];
  for (const m of list) manifests.push(await checkManifest(m));
  const active = manifests[manifests.length - 1];
  const problems = [...active.problems];
  // Only the newest manifest vouches for these exact bytes.
  const binding = contentOf(assertionsOf(active.jumb).get('c2pa.hash.data')) as { exclusions?: Array<{ start: number; length: number }>; hash?: Uint8Array; alg?: string } | undefined;
  let changed = false;
  if (!binding?.hash) problems.push('The credentials do not bind to the file.');
  else {
    const skip = [...(binding.exclusions ?? [])].sort((a, b) => a.start - b.start);
    const parts: Uint8Array[] = [];
    let at = 0;
    for (const e of skip) {
      parts.push(bytes.subarray(at, e.start));
      at = e.start + e.length;
    }
    parts.push(bytes.subarray(at));
    changed = !same(hashOf(binding.alg ?? 'sha256', concat(...parts)), binding.hash);
  }
  const trusted = active.intact && (await chainTrusted(active.chain, opts.trustAnchors ?? []));
  const clean = (m: CheckedManifest): ProvenanceManifest => {
    const { chain: _c, jumb: _j, ...rest } = m;
    return rest;
  };
  const who = active.signedBy ?? 'an unknown signer';
  const status: ProvenanceReport['status'] = !active.intact || problems.length ? 'invalid' : changed ? 'changed' : trusted ? 'valid' : 'untrusted';
  const summary = {
    valid: `Signed by ${who}, whom you trust. The file has not changed since.`,
    untrusted: `Signed by ${who}. The file has not changed since, but nothing here vouches for the signer.`,
    changed: `Signed by ${who}, but the file has changed since it was signed.`,
    invalid: 'These Content Credentials do not hold up.',
    none: '',
  }[status];
  return { present: true, status, summary, active: clean(active), manifests: manifests.map(clean), problems };
}

// ------------------------------------------------------------------ writing

export interface ProvenanceSigner {
  certificate: X509Certificate;
  chain: X509Certificate[];
  privateKeyPkcs8: Uint8Array;
  algorithm: string;
}

export interface AddProvenanceOptions {
  signer: ProvenanceSigner;
  password?: string;
  title?: string;
  softwareVersion?: string;
  /** How the content came about, from the IPTC list. Used when the file has no earlier credentials. */
  digitalSourceType?: 'digitalCreation' | 'trainedAlgorithmicMedia' | 'compositeWithTrainedAlgorithmicMedia';
  /** More actions to state, such as c2pa.edited or c2pa.redacted. */
  actions?: string[];
  when?: Date;
  /** Gets a time stamp token for the signature, as from a server, so that it can be trusted after the certificate expires. */
  timestamp?: (imprint: Uint8Array, alg: 'SHA-256') => Promise<Uint8Array>;
  /** Bytes held for the token. */
  timestampRoom?: number;
}

const uuid = (): string => {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

function coseAlgorithmOf(cert: X509Certificate, algorithm: string): { id: number; hash: 'SHA-256' | 'SHA-384' | 'SHA-512'; signing: string; bits?: number } {
  if (cert.publicKeyAlg === OID.ecPublicKey) {
    const curve = CURVE_NAMES[cert.curve ?? ''];
    if (curve === 'P-384') return { id: -35, hash: 'SHA-384', signing: 'ECDSA-P384', bits: 384 };
    if (curve === 'P-521') return { id: -36, hash: 'SHA-512', signing: 'ECDSA-P521', bits: 521 };
    return { id: -7, hash: 'SHA-256', signing: 'ECDSA-P256', bits: 256 };
  }
  if (algorithm.startsWith('RSA')) return { id: -37, hash: 'SHA-256', signing: algorithm.startsWith('RSA-PSS') ? algorithm : algorithm.replace('RSA', 'RSA-PSS') };
  throw new Error(`Content Credentials cannot use this kind of key: ${algorithm}`);
}

/** What makes a certificate one that C2PA validators accept. Empty when it will do. */
export function provenanceCertificateProblems(cert: X509Certificate): string[] {
  const problems: string[] = [];
  if (cert.subjectDN === cert.issuerDN) problems.push('The certificate is self-signed. Validators require one issued by a certificate authority.');
  if (cert.isCA) problems.push('The certificate is a certificate authority.');
  if (!cert.keyUsage.includes('digitalSignature')) problems.push('The certificate is not marked for digital signatures.');
  const usable = ['1.3.6.1.5.5.7.3.36', '1.3.6.1.5.5.7.3.4', '1.3.6.1.5.5.7.3.8', '1.3.6.1.5.5.7.3.9', '1.3.6.1.4.1.62558.2.1'];
  if (!cert.extKeyUsage.some((e) => usable.includes(e))) problems.push('The certificate has no extended key usage that validators accept, such as document signing.');
  return problems;
}

/**
 * Adds a signed manifest as an update to the file, leaving what was there untouched. Digital signatures
 * on the file still verify, and report the update as a change since signing, which it is. Anything
 * that changes the file afterward shows up against the manifest too.
 */
export async function addProvenance(bytes: Uint8Array, o: AddProvenanceOptions): Promise<{ bytes: Uint8Array; warnings: string[] }> {
  const doc = PdfDocument.load(bytes, { password: o.password });
  if (doc.security) throw new Error('Content Credentials cannot be added to an encrypted file. Add them first, then encrypt.');
  const warnings = provenanceCertificateProblems(o.signer.certificate);
  const cose = coseAlgorithmOf(o.signer.certificate, o.signer.algorithm);
  const version = o.softwareVersion ?? '0.1.0';
  const title = o.title ?? doc.textOf(doc.info.get('Title')) ?? 'Document';
  const when = (o.when ?? new Date()).toISOString().replace(/\.\d+Z$/, 'Z');
  const label = `urn:c2pa:${uuid()}`;
  const instance = `xmp:iid:${uuid()}`;

  // Manifests already in the file stay, and the new one names the newest as what it came from.
  const previous = (() => {
    const raw = readStore(doc);
    if (!raw) return { boxes: [] as Uint8Array[], last: undefined as Jumb | undefined };
    const store = parseJumb(raw)[0];
    const list = (store?.children ?? []).filter((c) => c.tag === 'c2ma');
    // Each child is copied back byte for byte, since hashes in other manifests refer to these bytes.
    return { boxes: list.map((c) => box('jumb', c.payload)), last: list[list.length - 1] };
  })();

  const softwareAgent = { name: 'Folio', version };
  const cborAssertion = (name: string, value: unknown): Uint8Array => superbox('cbor', name, [box('cbor', encodeCbor(value))]);
  const payloadOf = (superBox: Uint8Array): Uint8Array => superBox.subarray(8);
  const hashed = (urlPath: string, superBox: Uint8Array): Record<string, unknown> => ({ url: `self#jumbf=${urlPath}`, hash: sha256(payloadOf(superBox)) });

  const others: Array<{ name: string; bytes: Uint8Array }> = [];
  const actions: Array<Record<string, unknown>> = [];
  if (previous.last) {
    const sig = previous.last.children.find((c) => c.tag === 'c2cs');
    const ingredient = cborAssertion('c2pa.ingredient.v3', {
      title,
      'dc:format': 'application/pdf',
      relationship: 'parentOf',
      active_manifest: { url: `self#jumbf=/c2pa/${previous.last.label}`, hash: sha256(previous.last.payload) },
      claimSignature: sig ? { url: `self#jumbf=/c2pa/${previous.last.label}/c2pa.signature`, hash: sha256(sig.payload) } : undefined,
      validationResults: { activeManifest: { success: [], informational: [], failure: [] } },
    });
    others.push({ name: 'c2pa.ingredient.v3', bytes: ingredient });
    actions.push({ action: 'c2pa.opened', softwareAgent, when, parameters: { ingredients: [hashed('c2pa.assertions/c2pa.ingredient.v3', ingredient)] } });
  } else {
    actions.push({ action: 'c2pa.created', softwareAgent, when, digitalSourceType: `http://cv.iptc.org/newscodes/digitalsourcetype/${o.digitalSourceType ?? 'digitalCreation'}` });
  }
  for (const a of o.actions ?? []) actions.push({ action: a, softwareAgent, when });
  others.push({ name: 'c2pa.actions.v2', bytes: cborAssertion('c2pa.actions.v2', { actions }) });

  const dataHash = (start: number, length: number, hash: Uint8Array): Uint8Array => cborAssertion('c2pa.hash.data', { exclusions: [{ start: new Wide32(start), length: new Wide32(length) }], name: 'jumbf manifest', alg: 'sha256', hash, pad: new Uint8Array(0) });

  const certificates = [o.signer.certificate, ...o.signer.chain.filter((c) => !same(c.raw, o.signer.certificate.raw) && c.subjectDN !== c.issuerDN)];
  const protectedBytes = encodeCbor(new Map<number, unknown>([[1, cose.id], [33, certificates.length === 1 ? certificates[0].raw : certificates.map((c) => c.raw)]]));
  const signatureSize = cose.bits ? Math.ceil(cose.bits / 8) * 2 : o.signer.certificate.publicKeyBits / 8;

  // A time stamp is made once the signature is known, and the room for it must be held ahead of time.
  const stampRoom = o.timestamp ? (o.timestampRoom ?? 12288) : 0;
  const stampHeader = (token: Uint8Array | null): Map<string, unknown> => {
    if (!o.timestamp) return new Map();
    const body = token ?? new Uint8Array(0);
    if (body.length > stampRoom) throw new Error('The time stamp is larger than the room held for it.');
    const list = { tstTokens: [{ val: body }] };
    const header = new Map<string, unknown>([['sigTst', list]]);
    // Whatever room the token leaves goes into padding, which the standard allows for just this.
    const used = encodeCbor(new Map<string, unknown>([['sigTst', list], ['pad', new Uint8Array(0)]])).length;
    const full = encodeCbor(new Map<string, unknown>([['sigTst', { tstTokens: [{ val: new Uint8Array(stampRoom) }] }], ['pad', new Uint8Array(32)]])).length;
    let pad = new Uint8Array(Math.max(0, full - used));
    const measure = (p: Uint8Array): number => encodeCbor(new Map<string, unknown>([['sigTst', list], ['pad', p]])).length;
    // The length of the padding has a size of its own, so it is brought to the mark in a step or two.
    for (let i = 0; i < 4 && measure(pad) !== full; i++) pad = new Uint8Array(Math.max(0, pad.length + full - measure(pad)));
    header.set('pad', pad);
    return header;
  };

  const assemble = (start: number, length: number, hash: Uint8Array, signature: Uint8Array | null, token: Uint8Array | null = null): { store: Uint8Array; claim: Uint8Array } => {
    const binding = dataHash(start, length, hash);
    const assertionBoxes = [...others, { name: 'c2pa.hash.data', bytes: binding }];
    const claim = encodeCbor({
      instanceID: instance,
      claim_generator_info: softwareAgent,
      signature: `self#jumbf=/c2pa/${label}/c2pa.signature`,
      created_assertions: assertionBoxes.map((a) => hashed(`c2pa.assertions/${a.name}`, a.bytes)),
      gathered_assertions: [],
      'dc:title': title,
      alg: 'sha256',
    });
    const coseBytes = encodeCbor(new CborTag(18, [protectedBytes, stampHeader(token), null, signature ?? new Uint8Array(signatureSize)]));
    const manifest = superbox('c2ma', label, [superbox('c2as', 'c2pa.assertions', assertionBoxes.map((a) => a.bytes)), superbox('c2cl', 'c2pa.claim.v2', [box('cbor', claim)]), superbox('c2cs', 'c2pa.signature', [box('cbor', coseBytes)])]);
    return { store: superbox('c2pa', 'c2pa', [...previous.boxes, manifest]), claim };
  };

  // First with blanks, to learn the size, which everything after this depends on.
  const blankHash = new Uint8Array(32);
  const size = assemble(0, 0, blankHash, null).store.length;
  const marker = randomBytes(32);
  const placeholder = new Uint8Array(size);
  placeholder.set(marker);

  const stream = new PdfStream(new PdfDict({ Type: N('EmbeddedFile'), Subtype: N(MIME), Length: size }), placeholder);
  const streamRef = doc.alloc(stream);
  const spec = new PdfDict({ Type: N('Filespec'), AFRelationship: N(RELATIONSHIP), Desc: Str('C2PA Manifest Store'), F: PdfString.fromLatin1('manifest.c2pa'), UF: Str('manifest.c2pa'), EF: new PdfDict({ F: streamRef }) });
  const specRef = doc.alloc(spec);
  const old = manifestFileSpec(doc);
  const af = (doc.arrayOf(doc.catalog.get('AF')) ?? []).filter((x) => doc.dictOf(x) !== old);
  doc.catalog.set('AF', [...af, specRef]);
  const names = doc.catalogDict('Names');
  const entries = nameTreeEntries(doc, doc.dictOf(names.get('EmbeddedFiles'))).filter(([k]) => k !== NAME_IN_TREE);
  entries.push([NAME_IN_TREE, specRef]);
  names.set('EmbeddedFiles', doc.alloc(writeNameTree(doc, entries)));

  const out = saveDocument(doc, { incremental: true, compressStreams: false });
  const start = findLast(out, marker);
  if (start < 0) throw new Error('Could not place the Content Credentials in the file.');

  const hash = sha256(concat(out.subarray(0, start), out.subarray(start + size)));
  const { claim } = assemble(start, size, hash, null);
  const toBeSigned = encodeCbor(['Signature1', protectedBytes, new Uint8Array(0), claim]);
  const signed = await signRaw(o.signer.privateKeyPkcs8, cose.signing, toBeSigned, cose.hash);
  const signature = cose.bits ? ecdsaDerToRaw(signed, cose.bits) : signed;
  const token = o.timestamp ? await o.timestamp(sha256(counterSignatureInput(protectedBytes, claim)), 'SHA-256') : null;
  const final = assemble(start, size, hash, signature, token).store;
  if (final.length !== size) throw new Error('The Content Credentials changed size while being signed.');
  out.set(final, start);
  return { bytes: out, warnings };
}

/** The bytes a C2PA time stamp covers: the claim signature's own header and what it signed, as a COSE counter-signature. */
function counterSignatureInput(protectedBytes: Uint8Array, claim: Uint8Array): Uint8Array {
  return encodeCbor(['CounterSignature', protectedBytes, new Uint8Array(0), claim]);
}

function findLast(hay: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = hay.length - needle.length; i >= 0; i--) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** Takes the credentials off. The file then says nothing about where it came from. */
export function removeProvenance(doc: PdfDocument): boolean {
  const spec = manifestFileSpec(doc);
  if (!spec) return false;
  const af = (doc.arrayOf(doc.catalog.get('AF')) ?? []).filter((x) => doc.dictOf(x) !== spec);
  if (af.length) doc.catalog.set('AF', af);
  else doc.catalog.delete('AF');
  const names = doc.dictOf(doc.catalog.get('Names'));
  const tree = names ? doc.dictOf(names.get('EmbeddedFiles')) : undefined;
  if (names && tree) {
    const entries = nameTreeEntries(doc, tree).filter(([, v]) => doc.dictOf(v) !== spec);
    if (entries.length) names.set('EmbeddedFiles', doc.alloc(writeNameTree(doc, entries)));
    else names.delete('EmbeddedFiles');
  }
  return true;
}
