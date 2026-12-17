import { PdfDocument } from '../document';
import { fieldIsLocked, fullFieldName, listFields } from '../forms/fields';
import { parsePdfDate } from '../nav';
import { PdfDict, PdfObject, PdfStream, hexToBytes, isDict, isName, isRef, isStream, latin1String } from '../objects';
import { pagesOf } from '../pages';
import { serializeObject } from '../writer';
import { CmsVerification, ParsedSignedData, digest, eqBytes, parseSignedData, parseTimestampToken, verifySignedData } from './cms';
import { Asn1, bytesToBigInt, der, oidOf, parseTime } from './der';
import { CertificationLevel, buildOcspRequest, readDss } from './pades';
import { OID, X509Certificate, parseCertificate, verifyCertSignature, verifyWithKey } from './x509';

export type IdentityStatus = 'trusted' | 'unknown' | 'expired' | 'revoked' | 'invalid-chain';

export interface ModificationSummary {
  /** No bytes follow the signed range at all. */
  none: boolean;
  /** Object-level classification of later revisions. */
  formFill: number;
  annotations: number;
  signatures: number;
  dss: number;
  pagesAddedOrRemoved: number;
  contentChanged: number;
  other: number;
  /** Plain-language notes, for the signature panel. */
  details: string[];
  allowedByCertification: boolean;
}

export interface SignatureValidation {
  fieldName: string;
  signerName?: string;
  signer?: X509Certificate;
  chain: X509Certificate[];
  subFilter: string;
  kind: 'approval' | 'certification' | 'timestamp';
  certificationLevel?: CertificationLevel;
  /** Hash and signature value check out against the signed bytes. */
  integrityOk: boolean;
  coversWholeDocument: boolean;
  signedRevisionLength: number;
  modifications: ModificationSummary;
  identity: IdentityStatus;
  identityDetail: string;
  trustAnchor?: X509Certificate;
  signingTime?: Date;
  timeSource: 'timestamp' | 'signature-dict' | 'cms-attribute' | 'none';
  timestamp?: { time: Date; tsa?: string; valid: boolean };
  revocation: { status: 'good' | 'revoked' | 'unknown'; source: 'embedded-ocsp' | 'embedded-crl' | 'dss' | 'online' | 'none'; checkedAt?: Date };
  ltvEnabled: boolean;
  reason?: string;
  location?: string;
  contactInfo?: string;
  digestAlg: string;
  /** The overall verdict the UI shows. */
  verdict: 'valid' | 'valid-unknown-identity' | 'invalid' | 'modified';
  summary: string;
  warnings: string[];
}

export interface ValidationOptions {
  /** Trust anchors. Self-signed certificates listed here become trusted identities. */
  trustAnchors?: X509Certificate[];
  /** Validate as of this date; defaults to the proved signing time, then now. */
  at?: Date;
  password?: string;
  /** When set, missing revocation data may be fetched online. */
  fetcher?: (url: string, body?: Uint8Array, contentType?: string) => Promise<Uint8Array>;
}

export function signatureFields(doc: PdfDocument): Array<{ name: string; field: PdfDict; sig: PdfDict }> {
  const out: Array<{ name: string; field: PdfDict; sig: PdfDict }> = [];
  const form = doc.dictOf(doc.catalog.get('AcroForm'));
  if (!form) return out;
  const seen = new Set<PdfDict>();
  const visit = (o: PdfObject, depth: number): void => {
    const d = doc.dictOf(o);
    if (!d || seen.has(d) || depth > 64) return;
    seen.add(d);
    const kids = doc.arrayOf(d.get('Kids'));
    if (kids) kids.forEach((k) => visit(k, depth + 1));
    let ft: PdfDict | undefined = d;
    let isSig = false;
    let n = 0;
    while (ft && n++ < 16) {
      if (isName(doc.resolve(ft.get('FT')), 'Sig')) {
        isSig = true;
        break;
      }
      ft = doc.dictOf(ft.get('Parent'));
    }
    if (!isSig) return;
    const sig = doc.dictOf(d.get('V'));
    if (sig) out.push({ name: fullFieldName(doc, d), field: d, sig });
  };
  for (const f of doc.arrayOf(form.get('Fields')) ?? []) visit(f, 0);
  return out;
}

function extractContents(bytes: Uint8Array, br: number[]): Uint8Array {
  const start = br[0] + br[1];
  const end = br[2];
  // The gap holds "<hex>": read straight from the file so encryption can never interfere.
  return hexToBytes(latin1String(bytes, start + 1, end - 1));
}

function allows(level: CertificationLevel | undefined, m: ModificationSummary): boolean {
  if (m.contentChanged || m.pagesAddedOrRemoved || m.other) return false;
  if (level === undefined) return true;
  if (level === 1) return m.formFill === 0 && m.annotations === 0 && m.signatures === 0;
  if (level === 2) return m.annotations === 0;
  return true;
}

function canon(doc: PdfDocument, o: PdfObject | undefined): string {
  if (isStream(o)) return serializeStreamId(doc, o);
  return serializeObject(o);
}

function serializeStreamId(doc: PdfDocument, s: PdfStream): string {
  const dict = s.dict.clone();
  dict.delete('Length');
  dict.delete('Filter');
  dict.delete('DecodeParms');
  let bytes: Uint8Array;
  try {
    bytes = doc.streamData(s);
  } catch {
    bytes = s.raw;
  }
  return serializeObject(dict) + ':' + [...digest('SHA-256', bytes)].join(',');
}

/** Classifies what changed between a signed revision and the final file. */
export function analyzeModifications(signed: PdfDocument, final: PdfDocument, level: CertificationLevel | undefined): ModificationSummary {
  const m: ModificationSummary = { none: false, formFill: 0, annotations: 0, signatures: 0, dss: 0, pagesAddedOrRemoved: 0, contentChanged: 0, other: 0, details: [], allowedByCertification: true };
  const oldTree = pagesOf(signed);
  const newTree = pagesOf(final);
  if (oldTree.count !== newTree.count) {
    m.pagesAddedOrRemoved = Math.abs(oldTree.count - newTree.count);
    m.details.push(`Page count changed from ${oldTree.count} to ${newTree.count}`);
  }
  const pageNums = new Set(oldTree.list().map((p) => p.ref.num));
  const contentNums = new Set<number>();
  for (const p of oldTree.list()) {
    const c = p.dict.get('Contents');
    if (isRef(c)) contentNums.add(c.num);
    const arr = signed.arrayOf(c);
    if (arr) for (const x of arr) if (isRef(x)) contentNums.add(x.num);
  }
  const typeOf = (d: PdfDict | undefined, doc: PdfDocument): string | undefined => (d ? doc.nameOf(d.get('Type')) : undefined);
  const nums = new Set<number>([...signed.objectNumbers(), ...final.objectNumbers()]);
  for (const n of nums) {
    const a = signed.getObject(n);
    const b = final.getObject(n);
    if (a === null && b === null) continue;
    if (canon(signed, a) === canon(final, b)) continue;
    const bd = isStream(b) ? b.dict : isDict(b) ? b : undefined;
    const ad = isStream(a) ? a.dict : isDict(a) ? a : undefined;
    const d = bd ?? ad;
    const type = typeOf(d, final);
    const sub = d ? final.nameOf(d.get('Subtype')) : undefined;
    // Widgets and form-field dictionaries with a value change are form filling.
    if (sub === 'Widget' || (d && d.has('FT') && !d.has('Subtype')) || (d && d.has('T') && d.has('V'))) {
      if (d && final.nameOf(d.get('FT')) === 'Sig') m.signatures++;
      else m.formFill++;
      continue;
    }
    if (type === 'Annot' || (sub && !['Form', 'Image', 'XML'].includes(sub) && d?.has('Rect'))) {
      m.annotations++;
      continue;
    }
    if (type === 'Sig' || type === 'DocTimeStamp') {
      m.signatures++;
      continue;
    }
    if (type === 'DSS' || type === 'VRI' || (d && (d.has('Certs') || d.has('OCSPs') || d.has('CRLs') || d.has('VRI')))) {
      m.dss++;
      continue;
    }
    if (type === 'Catalog') {
      const changed = diffKeys(a as PdfDict, b as PdfDict);
      const benign = changed.every((k) => ['DSS', 'AcroForm', 'Perms', 'Extensions', 'Metadata', 'Names'].includes(k));
      if (!benign) {
        m.other++;
        m.details.push(`Document catalog changed: ${changed.join(', ')}`);
      }
      continue;
    }
    if (type === 'Pages') continue;
    if (d && d.has('SigFlags') || (d && d.has('Fields'))) continue;
    if (pageNums.has(n)) {
      const changed = isDict(a) && isDict(b) ? diffKeys(a, b) : ['*'];
      if (changed.every((k) => k === 'Annots')) {
        m.annotations++;
        continue;
      }
      m.contentChanged++;
      m.details.push(`Page object ${n} changed: ${changed.join(', ')}`);
      continue;
    }
    if (contentNums.has(n)) {
      m.contentChanged++;
      m.details.push(`Page content stream ${n} changed`);
      continue;
    }
    // Appearance streams and fonts accompany form filling and comments.
    if (isStream(b) && a === null && (sub === 'Form' || sub === 'Image' || bd?.has('Length1') || type === 'XObject' || !bd?.has('Type'))) continue;
    if (a === null && d && (type === 'Font' || type === 'FontDescriptor' || type === 'ExtGState' || type === 'XObject' || type === 'Border')) continue;
    if (a === null) continue;
    m.other++;
    m.details.push(`Object ${n}${type ? ` (${type})` : ''} changed`);
  }
  if (m.formFill) m.details.push(`${m.formFill} form field change(s)`);
  if (m.annotations) m.details.push(`${m.annotations} comment change(s)`);
  if (m.signatures) m.details.push(`${m.signatures} later signature object(s)`);
  if (m.dss) m.details.push('Validation data was added');
  m.allowedByCertification = allows(level, m);
  return m;
}

/** What a signature locked, from its FieldMDP transform. */
function fieldLockOf(doc: PdfDocument, sig: PdfDict): { action: string; fields: string[] } | null {
  for (const r of doc.arrayOf(sig.get('Reference')) ?? []) {
    const ref = doc.dictOf(r);
    if (!ref || doc.nameOf(ref.get('TransformMethod')) !== 'FieldMDP') continue;
    const params = doc.dictOf(ref.get('TransformParams'));
    return { action: doc.nameOf(params?.get('Action')) ?? 'All', fields: (doc.arrayOf(params?.get('Fields')) ?? []).map((x) => doc.textOf(x) ?? '') };
  }
  return null;
}

function diffKeys(a: PdfDict, b: PdfDict): string[] {
  const keys = new Set([...a.keys(), ...b.keys()]);
  const out: string[] = [];
  for (const k of keys) if (serializeObject(a.get(k)) !== serializeObject(b.get(k))) out.push(k);
  return out;
}

async function buildChain(leaf: X509Certificate, pool: X509Certificate[], anchors: X509Certificate[]): Promise<{ chain: X509Certificate[]; anchor?: X509Certificate; broken: boolean }> {
  const chain: X509Certificate[] = [];
  let cur = leaf;
  const visited = new Set<string>([leaf.sha1Fingerprint]);
  const directAnchor = anchors.find((a) => a.sha1Fingerprint === leaf.sha1Fingerprint);
  if (directAnchor) return { chain, anchor: directAnchor, broken: false };
  for (let depth = 0; depth < 16; depth++) {
    const candidates = [...anchors, ...pool].filter((c) => c.subjectDN === cur.issuerDN && !visited.has(c.sha1Fingerprint) && (!cur.authorityKeyId || !c.subjectKeyId || c.subjectKeyId === cur.authorityKeyId));
    let issuer: X509Certificate | undefined;
    for (const c of candidates) {
      if (await verifyCertSignature(cur, c)) {
        issuer = c;
        break;
      }
    }
    if (!issuer) {
      const selfSigned = cur.issuerDN === cur.subjectDN && (await verifyCertSignature(cur, cur));
      return { chain, broken: !selfSigned && candidates.length > 0 };
    }
    visited.add(issuer.sha1Fingerprint);
    if (anchors.some((a) => a.sha1Fingerprint === issuer!.sha1Fingerprint)) return { chain, anchor: issuer, broken: false };
    chain.push(issuer);
    cur = issuer;
  }
  return { chain, broken: false };
}

interface RevocationHit {
  status: 'good' | 'revoked';
  source: 'embedded-ocsp' | 'embedded-crl' | 'dss' | 'online';
  at?: Date;
}

/** Checks OCSP responses for the serial, verifying the response against its issuer or a delegated responder. */
async function checkOcsp(response: Uint8Array, cert: X509Certificate, issuer: X509Certificate | undefined): Promise<{ status: 'good' | 'revoked' | null; at?: Date }> {
  try {
    let root: Asn1 = der(response);
    // An OCSPResponse wrapper or a bare BasicOCSPResponse may be stored.
    if (root.children?.[0]?.tag === 0x0a) {
      if (root.children[0].value[0] !== 0) return { status: null };
      const inner = root.children[1].children![0];
      if (oidOf(inner.children?.[0]) !== OID.ocspBasic) return { status: null };
      root = der(inner.children![1].value);
    }
    const tbs = root.children![0];
    const sigAlg = root.children![1];
    const signature = root.children![2].value.subarray(1);
    const certsWrap = root.children![3];
    const embedded = (certsWrap?.children?.[0]?.children ?? []).map((c) => parseCertificate(c.raw));
    const signerCandidates = [...embedded, ...(issuer ? [issuer] : [])];
    let sigOk = false;
    for (const c of signerCandidates) {
      if (await verifyWithKey(c.spki, c.publicKeyAlg, c.curve, oidOf(sigAlg.children?.[0]), sigAlg.children?.[1], tbs.raw, signature)) {
        sigOk = true;
        break;
      }
    }
    if (!sigOk) return { status: null };
    const kids = tbs.children!;
    let i = 0;
    if (kids[0].tag === 0xa0) i++;
    i += 2; // responderID, producedAt
    const responses = kids[i];
    for (const single of responses.children ?? []) {
      const certId = single.children![0];
      const serial = bytesToBigInt(certId.children![3].value);
      if (serial !== cert.serial) continue;
      const statusNode = single.children![1];
      const at = parseTime(single.children![2]);
      if (statusNode.tag === 0x80) return { status: 'good', at };
      if (statusNode.tag === 0xa1) return { status: 'revoked', at };
      return { status: null, at };
    }
  } catch {
    /* unusable response */
  }
  return { status: null };
}

async function checkCrl(crl: Uint8Array, cert: X509Certificate, issuer: X509Certificate | undefined): Promise<{ status: 'good' | 'revoked' | null; at?: Date }> {
  try {
    const root = der(crl);
    const tbs = root.children![0];
    const sigAlg = root.children![1];
    const signature = root.children![2].value.subarray(1);
    if (issuer && !(await verifyWithKey(issuer.spki, issuer.publicKeyAlg, issuer.curve, oidOf(sigAlg.children?.[0]), sigAlg.children?.[1], tbs.raw, signature))) return { status: null };
    const kids = tbs.children!;
    let i = 0;
    if (kids[0].tag === 0x02) i++;
    i++; // signature algorithm
    const issuerName = kids[i++];
    if (!eqBytes(issuerName.raw, cert.issuerRaw)) return { status: null };
    const thisUpdate = parseTime(kids[i++]);
    if (kids[i] && (kids[i].tag === 0x17 || kids[i].tag === 0x18)) i++;
    const revoked = kids[i]?.tag === 0x30 ? kids[i] : undefined;
    for (const r of revoked?.children ?? []) {
      if (bytesToBigInt(r.children![0].value) === cert.serial) return { status: 'revoked', at: parseTime(r.children![1]) };
    }
    return { status: 'good', at: thisUpdate };
  } catch {
    return { status: null };
  }
}

async function revocationFor(cert: X509Certificate, issuer: X509Certificate | undefined, parsed: ParsedSignedData, dss: { ocsps: Uint8Array[]; crls: Uint8Array[] }, o: ValidationOptions): Promise<RevocationHit | null> {
  const s = parsed.signers[0];
  for (const r of s?.ocsps ?? []) {
    const c = await checkOcsp(r, cert, issuer);
    if (c.status) return { status: c.status, source: 'embedded-ocsp', at: c.at };
  }
  for (const r of s?.crls ?? []) {
    const c = await checkCrl(r, cert, issuer);
    if (c.status) return { status: c.status, source: 'embedded-crl', at: c.at };
  }
  for (const r of dss.ocsps) {
    const c = await checkOcsp(r, cert, issuer);
    if (c.status) return { status: c.status, source: 'dss', at: c.at };
  }
  for (const r of dss.crls) {
    const c = await checkCrl(r, cert, issuer);
    if (c.status) return { status: c.status, source: 'dss', at: c.at };
  }
  if (o.fetcher && issuer) {
    for (const url of cert.ocspUrls) {
      try {
        const res = await o.fetcher(url, buildOcspRequest(cert.serialBytes, issuer.subjectRaw, issuer.spki), 'application/ocsp-request');
        const c = await checkOcsp(res, cert, issuer);
        if (c.status) return { status: c.status, source: 'online', at: c.at };
      } catch {
        /* try the next responder */
      }
    }
    for (const url of cert.crlUrls) {
      try {
        const c = await checkCrl(await o.fetcher(url), cert, issuer);
        if (c.status) return { status: c.status, source: 'online', at: c.at };
      } catch {
        /* try the next distribution point */
      }
    }
  }
  return null;
}

/** Verifies every signature in a document against the bytes each one covers. */
export async function validateSignatures(bytes: Uint8Array, o: ValidationOptions = {}): Promise<SignatureValidation[]> {
  const final = PdfDocument.load(bytes, { password: o.password });
  const fields = signatureFields(final);
  const anchors = o.trustAnchors ?? [];
  const dss = readDss(final);
  const dssCerts = dss.certs.flatMap((c) => {
    try {
      return [parseCertificate(c)];
    } catch {
      return [];
    }
  });
  const results: SignatureValidation[] = [];
  const perms = final.dictOf(final.catalog.get('Perms'));
  const mdpSig = perms ? final.dictOf(perms.get('DocMDP')) : undefined;
  for (const { name, sig } of fields) {
    const warnings: string[] = [];
    const subFilter = final.nameOf(sig.get('SubFilter')) ?? '';
    const brArr = final.arrayOf(sig.get('ByteRange'))?.map((x) => final.numberOf(x, -1)) ?? [];
    const res: SignatureValidation = {
      fieldName: name,
      chain: [],
      subFilter,
      kind: subFilter === 'ETSI.RFC3161' ? 'timestamp' : sig === mdpSig ? 'certification' : 'approval',
      integrityOk: false,
      coversWholeDocument: false,
      signedRevisionLength: 0,
      modifications: { none: true, formFill: 0, annotations: 0, signatures: 0, dss: 0, pagesAddedOrRemoved: 0, contentChanged: 0, other: 0, details: [], allowedByCertification: true },
      identity: 'unknown',
      identityDetail: '',
      timeSource: 'none',
      revocation: { status: 'unknown', source: 'none' },
      ltvEnabled: false,
      reason: final.textOf(sig.get('Reason')),
      location: final.textOf(sig.get('Location')),
      contactInfo: final.textOf(sig.get('ContactInfo')),
      signerName: final.textOf(sig.get('Name')),
      digestAlg: '',
      verdict: 'invalid',
      summary: '',
      warnings,
    };
    results.push(res);
    if (brArr.length !== 4 || brArr[0] !== 0 || brArr.some((v) => v < 0) || brArr[1] + brArr[0] > brArr[2] || brArr[2] + brArr[3] > bytes.length) {
      res.summary = 'The signature has a malformed byte range';
      continue;
    }
    if (sig.has('Reference') && sig === mdpSig) {
      for (const r of final.arrayOf(sig.get('Reference')) ?? []) {
        const rd = final.dictOf(r);
        if (rd && final.nameOf(rd.get('TransformMethod')) === 'DocMDP') {
          const params = final.dictOf(rd.get('TransformParams'));
          res.certificationLevel = (params ? final.numberOf(params.get('P'), 2) : 2) as CertificationLevel;
        }
      }
    }
    const signedEnd = brArr[2] + brArr[3];
    res.signedRevisionLength = signedEnd;
    res.coversWholeDocument = signedEnd === bytes.length;
    const signedPart = (): Uint8Array => {
      const out = new Uint8Array(brArr[1] + brArr[3]);
      out.set(bytes.subarray(0, brArr[1]));
      out.set(bytes.subarray(brArr[2], brArr[2] + brArr[3]), brArr[1]);
      return out;
    };
    let contents: Uint8Array;
    try {
      contents = extractContents(bytes, brArr);
    } catch {
      res.summary = 'The signature value could not be read';
      continue;
    }
    let parsed: ParsedSignedData;
    let verification: CmsVerification;
    try {
      if (subFilter === 'ETSI.RFC3161') {
        const tsi = parseTimestampToken(contents);
        const imprintOk = eqBytes(digest(tsi.imprintAlg, signedPart()), tsi.imprint);
        parsed = tsi.cms;
        const v = await verifySignedData(tsi.cms, (alg) => digest(alg, tsi.cms.encapContent!));
        verification = { ...v, digestOk: imprintOk && v.digestOk };
        res.signingTime = tsi.time;
        res.timeSource = 'timestamp';
        res.timestamp = { time: tsi.time, tsa: tsi.tsaName, valid: imprintOk && v.signatureOk };
      } else {
        parsed = parseSignedData(contents);
        const data = signedPart();
        verification = await verifySignedData(parsed, (alg) => digest(alg, data));
      }
    } catch (e) {
      res.summary = `The signature could not be parsed: ${(e as Error).message}`;
      continue;
    }
    res.digestAlg = verification.digestAlg;
    res.signer = verification.signer;
    res.integrityOk = verification.digestOk && verification.signatureOk;
    if (res.signer && !res.signerName) res.signerName = res.signer.subject.CN;
    if (verification.digestAlg === 'SHA-1') warnings.push('This signature uses SHA-1, which is no longer considered secure');
    if (res.signer && res.signer.publicKeyAlg === OID.rsaEncryption && res.signer.publicKeyBits < 2048) warnings.push(`The signer's RSA key is only ${res.signer.publicKeyBits} bits`);

    const s = parsed.signers[0];
    // Trustworthy time first: an embedded RFC 3161 token, then the unauthenticated claims.
    if (s?.timestampToken) {
      try {
        const tsi = parseTimestampToken(s.timestampToken);
        const imprintOk = eqBytes(digest(tsi.imprintAlg, s.signature), tsi.imprint);
        const v = await verifySignedData(tsi.cms, (alg) => digest(alg, tsi.cms.encapContent!));
        const valid = imprintOk && v.digestOk && v.signatureOk;
        res.timestamp = { time: tsi.time, tsa: tsi.tsaName, valid };
        if (valid) {
          res.signingTime = tsi.time;
          res.timeSource = 'timestamp';
        } else warnings.push('The embedded time stamp does not verify');
      } catch {
        warnings.push('The embedded time stamp could not be read');
      }
    }
    if (!res.signingTime) {
      const m = parsePdfDate(final.textOf(sig.get('M')));
      if (m) {
        res.signingTime = m;
        res.timeSource = 'signature-dict';
      } else if (verification.signingTime) {
        res.signingTime = verification.signingTime;
        res.timeSource = 'cms-attribute';
      }
    }

    // Modification analysis against the revision this signature actually covers.
    if (!res.coversWholeDocument) {
      try {
        const signedDoc = PdfDocument.load(bytes.subarray(0, signedEnd), { password: o.password });
        res.modifications = analyzeModifications(signedDoc, final, res.certificationLevel);
        res.modifications.none = false;
        // Changing a field this signature locked breaks the signer's intent, whatever else is allowed.
        const lock = fieldLockOf(final, sig);
        if (lock) {
          const before = new Map(listFields(signedDoc).map((f) => [f.name, JSON.stringify(f.value)]));
          for (const f of listFields(final)) {
            if (f.type === 'signature' || !before.has(f.name) || before.get(f.name) === JSON.stringify(f.value)) continue;
            if (fieldIsLocked(lock, f.name)) {
              res.modifications.details.push(`The field "${f.name}" was locked by this signature, and has changed`);
              res.modifications.allowedByCertification = false;
            }
          }
        }
      } catch (e) {
        res.modifications.none = false;
        res.modifications.other = 1;
        res.modifications.details.push(`The signed revision could not be compared: ${(e as Error).message}`);
        res.modifications.allowedByCertification = false;
      }
    }

    // Identity.
    if (res.signer) {
      const when = o.at ?? (res.timeSource === 'timestamp' ? res.signingTime! : new Date());
      const pool = [...parsed.certificates, ...dssCerts];
      const built = await buildChain(res.signer, pool, anchors);
      res.chain = built.chain;
      res.trustAnchor = built.anchor;
      const issuer = built.chain[0] ?? built.anchor ?? (res.signer.issuerDN === res.signer.subjectDN ? res.signer : undefined);
      const rev = res.kind === 'timestamp' ? null : await revocationFor(res.signer, issuer, parsed, dss, o);
      if (rev) res.revocation = { status: rev.status, source: rev.source, checkedAt: rev.at };
      res.ltvEnabled = !!rev && rev.source !== 'online' && res.timeSource === 'timestamp';
      if (built.broken) {
        res.identity = 'invalid-chain';
        res.identityDetail = "The signer's certificate chain does not verify";
      } else if (rev?.status === 'revoked') {
        res.identity = 'revoked';
        res.identityDetail = "The signer's certificate has been revoked";
      } else if (when < res.signer.notBefore || when > res.signer.notAfter) {
        res.identity = 'expired';
        res.identityDetail = `The signer's certificate was not valid on ${when.toISOString().slice(0, 10)}`;
      } else if (built.anchor) {
        res.identity = 'trusted';
        res.identityDetail = `Trusted through ${built.anchor.subject.CN ?? built.anchor.subjectDN}`;
      } else {
        res.identity = 'unknown';
        res.identityDetail = 'The signer is not in your list of trusted identities';
      }
      if (res.signer.keyUsage.length && !res.signer.keyUsage.includes('digitalSignature') && !res.signer.keyUsage.includes('nonRepudiation')) {
        warnings.push("The signer's certificate does not permit digital signatures");
      }
    } else {
      res.identityDetail = "The signer's certificate is missing from the signature";
    }

    // Verdict.
    const modifiedBadly = !res.modifications.none && !res.modifications.allowedByCertification;
    if (!res.integrityOk) {
      res.verdict = 'invalid';
      res.summary = 'The document has been altered or corrupted since it was signed';
    } else if (res.identity === 'revoked' || res.identity === 'invalid-chain') {
      res.verdict = 'invalid';
      res.summary = res.identityDetail;
    } else if (modifiedBadly) {
      res.verdict = 'modified';
      res.summary = 'The document has changed in ways this signature does not allow';
    } else if (res.identity === 'trusted') {
      res.verdict = 'valid';
      res.summary = res.modifications.none ? 'The signature is valid and the document is unchanged' : 'The signature is valid; later changes are permitted';
    } else {
      res.verdict = 'valid-unknown-identity';
      res.summary = `The document is unchanged since signing, but ${res.identity === 'expired' ? 'the certificate was not valid at that time' : 'the signer is not trusted yet'}`;
    }
  }
  return results;
}

/** The exact bytes of the revision a signature covers: "View Signed Version". */
export function signedRevision(bytes: Uint8Array, validation: Pick<SignatureValidation, 'signedRevisionLength'>): Uint8Array {
  return bytes.subarray(0, validation.signedRevisionLength);
}

