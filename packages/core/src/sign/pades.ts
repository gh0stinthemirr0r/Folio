import { PdfDocument, indexOfBytes, lastIndexOfBytes } from '../document';
import { buildAppearance, colorOp, defaultFont, hexString, wrapText } from '../annots/appearance';
import { addField, ensureAcroForm, fieldIsLocked, getField, listFields, updateFieldProperties } from '../forms/fields';
import { Rect } from '../geometry';
import { imageXObjectFromFile } from '../images/xobject';
import { pdfDate } from '../nav';
import { N, PdfArray, PdfDict, PdfRef, PdfStream, PdfString, Str, bytesToHex, formatNumber as fmt, latin1Bytes } from '../objects';
import { saveDocument } from '../writer';
import { BuildCmsOptions, DigestAlg, Signer, buildSignedData, digest } from './cms';
import { concat, integer, nullDer, octets, oid, seq } from './der';
import { OID } from './x509';

export type CertificationLevel = 1 | 2 | 3;

export interface SignatureAppearance {
  /** Lines of text; defaults to signer name, date, reason and location. */
  text?: string[];
  /** Hand-drawn or scanned signature shown on the left. */
  image?: Uint8Array;
  fontSize?: number;
  showLabels?: boolean;
  background?: number[];
  border?: number[];
}

export interface SignOptions {
  signer: Signer;
  /** Use an existing empty field by name, or name a new one. */
  fieldName?: string;
  /** Visible signature placement; omit for an invisible signature. */
  pageIndex?: number;
  rect?: Rect;
  reason?: string;
  location?: string;
  contactInfo?: string;
  signerName?: string;
  /** Certify the document: 1 no changes, 2 form fill and signing, 3 also annotations. */
  certify?: CertificationLevel;
  /** Field locking on signature (FieldMDP). */
  lock?: { action: 'All' | 'Include' | 'Exclude'; fields?: string[] };
  subFilter?: 'ETSI.CAdES.detached' | 'adbe.pkcs7.detached';
  hash?: DigestAlg;
  timestamp?: (imprint: Uint8Array, alg: DigestAlg) => Promise<Uint8Array>;
  appearance?: SignatureAppearance;
  signingTime?: Date;
  /** The statement about the content a certifying signer makes, where the field offers some. */
  attestation?: string;
  /** Bytes reserved for the CMS container, before hex doubling. */
  reservedSize?: number;
  revocation?: BuildCmsOptions['revocation'];
  password?: string;
}

const BR_PLACEHOLDER = 9999999999;

function appDict(): PdfDict {
  return new PdfDict({ App: new PdfDict({ Name: N('Folio'), REx: PdfString.fromLatin1('1.0') }), Filter: new PdfDict({ Name: N('Adobe.PPKLite') }) });
}

function setupSignatureDict(o: SignOptions, subFilter: string, reserved: number, kind: 'Sig' | 'DocTimeStamp' = 'Sig'): PdfDict {
  const d = new PdfDict({
    Type: N(kind),
    Filter: N('Adobe.PPKLite'),
    SubFilter: N(subFilter),
    ByteRange: [0, BR_PLACEHOLDER, BR_PLACEHOLDER, BR_PLACEHOLDER],
    Contents: PdfString.hexOf(new Uint8Array(reserved)),
  });
  if (kind === 'Sig') {
    d.set('M', PdfString.fromLatin1(pdfDate(o.signingTime)));
    const name = o.signerName ?? o.signer.certificate.subject.CN;
    if (name) d.set('Name', Str(name));
    if (o.reason) d.set('Reason', Str(o.reason));
    if (o.location) d.set('Location', Str(o.location));
    if (o.contactInfo) d.set('ContactInfo', Str(o.contactInfo));
    d.set('Prop_Build', appDict());
  }
  return d;
}

function buildAppearanceStream(doc: PdfDocument, rect: Rect, o: SignOptions): PdfRef {
  const w = rect.x1 - rect.x0;
  const h = rect.y1 - rect.y0;
  const a = o.appearance ?? {};
  const name = o.signerName ?? o.signer.certificate.subject.CN ?? 'Signer';
  const when = (o.signingTime ?? new Date()).toISOString().replace('T', ' ').replace(/\.\d+Z/, ' UTC');
  const lines = a.text ?? [
    `Digitally signed by ${name}`,
    `Date: ${when}`,
    ...(o.reason ? [`Reason: ${o.reason}`] : []),
    ...(o.location ? [`Location: ${o.location}`] : []),
    ...(o.certify ? ['Certified document'] : []),
  ];
  let body = '';
  const xobjects: Record<string, PdfRef> = {};
  if (a.background) body += `${colorOp(a.background, false)}0 0 ${fmt(w)} ${fmt(h)} re f\n`;
  if (a.border) body += `${colorOp(a.border, true)}1 w 0.5 0.5 ${fmt(w - 1)} ${fmt(h - 1)} re S\n`;
  let textX = 3;
  let textW = w - 6;
  if (a.image) {
    const img = imageXObjectFromFile(doc, a.image);
    const boxW = w * 0.45;
    const s = Math.min(boxW / img.width, (h - 4) / img.height);
    const iw = img.width * s;
    const ih = img.height * s;
    xobjects.Sig = img.ref;
    body += `q ${fmt(iw)} 0 0 ${fmt(ih)} ${fmt((boxW - iw) / 2)} ${fmt((h - ih) / 2)} cm /Sig Do Q\n`;
    textX = boxW + 4;
    textW = w - boxW - 8;
  }
  const font = defaultFont(doc, 'Helvetica', lines.join(' '));
  let size = a.fontSize ?? Math.min(9, h / Math.max(lines.length, 1) / 1.25);
  let wrapped = lines.flatMap((l) => wrapText(l, font, size, textW));
  while (wrapped.length * size * 1.15 > h - 4 && size > 4) {
    size -= 0.5;
    wrapped = lines.flatMap((l) => wrapText(l, font, size, textW));
  }
  let y = h - 3 - size;
  body += `BT\n0 g\n/F0 ${fmt(size)} Tf\n`;
  for (const l of wrapped) {
    body += `1 0 0 1 ${fmt(textX)} ${fmt(y)} Tm\n${hexString(font.encodeString(l.text))} Tj\n`;
    y -= size * 1.15;
  }
  body += 'ET\n';
  // Signature appearances conventionally wrap a nested /FRM form holding layers n0 and n2.
  return buildAppearance(doc, { bbox: { x0: 0, y0: 0, x1: w, y1: h }, content: body, fonts: { F0: font.ref }, xobjects });
}

function findSignatureWidget(doc: PdfDocument, fieldName: string): { field: PdfDict; widget: PdfDict } | null {
  const f = getField(doc, fieldName);
  if (!f || f.type !== 'signature') return null;
  if (f.isSigned) throw new Error(`Signature field "${fieldName}" is already signed`);
  return { field: f.dict, widget: f.widgets[0]?.dict ?? f.dict };
}

function uniqueSigName(doc: PdfDocument): string {
  const names = new Set(listFields(doc).map((f) => f.name));
  let i = 1;
  while (names.has(`Signature${i}`)) i++;
  return `Signature${i}`;
}

/** Current certification restriction, if the document carries a DocMDP signature. */
export function docMdpLevel(doc: PdfDocument): CertificationLevel | null {
  const perms = doc.dictOf(doc.catalog.get('Perms'));
  const sig = perms ? doc.dictOf(perms.get('DocMDP')) : undefined;
  if (!sig) return null;
  for (const r of doc.arrayOf(sig.get('Reference')) ?? []) {
    const ref = doc.dictOf(r);
    if (ref && doc.nameOf(ref.get('TransformMethod')) === 'DocMDP') {
      const params = doc.dictOf(ref.get('TransformParams'));
      return (params ? doc.numberOf(params.get('P'), 2) : 2) as CertificationLevel;
    }
  }
  return null;
}

async function injectCms(bytes: Uint8Array, reserved: number, sign: (dig: (alg: string) => Uint8Array) => Promise<Uint8Array>): Promise<Uint8Array> {
  const brNeedle = latin1Bytes(`/ByteRange [0 ${BR_PLACEHOLDER} ${BR_PLACEHOLDER} ${BR_PLACEHOLDER}]`);
  const brPos = lastIndexOfBytes(bytes, brNeedle);
  if (brPos < 0) throw new Error('Signature placeholder not found in output');
  const contentsKey = latin1Bytes('/Contents <');
  const cPos = indexOfBytes(bytes, contentsKey, brPos);
  if (cPos < 0) throw new Error('Signature contents placeholder not found');
  const hexStart = cPos + contentsKey.length;
  const hexLen = reserved * 2;
  const a = hexStart - 1;
  const b = hexStart + hexLen + 1;
  const c = bytes.length - b;
  const out = bytes.slice();
  const text = `/ByteRange [0 ${a} ${b} ${c}]`;
  const padded = text + ' '.repeat(brNeedle.length - text.length);
  out.set(latin1Bytes(padded), brPos);
  const cms = await sign((alg) => digest(alg, concat(out.subarray(0, a), out.subarray(b))));
  if (cms.length > reserved) throw new Error(`Signature needs ${cms.length} bytes but only ${reserved} were reserved`);
  const hex = bytesToHex(cms);
  out.set(latin1Bytes(hex), hexStart);
  return out;
}

/** Signs a PDF, appending an incremental update so earlier signatures stay intact. */
export async function signPdf(bytes: Uint8Array, o: SignOptions): Promise<Uint8Array> {
  const doc = PdfDocument.load(bytes, { password: o.password });
  const level = docMdpLevel(doc);
  if (level === 1) throw new Error('This document is certified and does not allow further changes, including signatures');
  if (o.certify) {
    if (level) throw new Error('A document can only be certified once');
    if (listFields(doc).some((f) => f.type === 'signature' && f.isSigned)) throw new Error('A certification signature must be the first signature in a document');
  }
  const subFilter = o.subFilter ?? 'ETSI.CAdES.detached';
  const hash = o.hash ?? 'SHA-256';
  const chainSize = [o.signer.certificate, ...o.signer.chain].reduce((n, c) => n + c.raw.length, 0);
  const revSize = (o.revocation?.crls ?? []).concat(o.revocation?.ocsps ?? []).reduce((n, c) => n + c.length, 0);
  const reserved = o.reservedSize ?? 8192 + chainSize + revSize + (o.timestamp ? 12288 : 0);
  const sigDict = setupSignatureDict(o, subFilter, reserved);
  const sigRef = doc.alloc(sigDict);
  const form = ensureAcroForm(doc);
  form.set('SigFlags', doc.numberOf(form.get('SigFlags'), 0) | 3);

  const name = o.fieldName ?? uniqueSigName(doc);
  let target = findSignatureWidget(doc, name);
  if (!target) {
    if (getField(doc, name)) throw new Error(`Field "${name}" is not a signature field`);
    const pageIndex = o.pageIndex ?? 0;
    const rect = o.rect ?? { x0: 0, y0: 0, x1: 0, y1: 0 };
    addField(doc, { name, type: 'signature', pageIndex, rect, borderColor: null });
    target = findSignatureWidget(doc, name)!;
    if (!o.rect) target.widget.set('F', 132); // Hidden from view yet locked: an invisible signature.
  }
  checkSeedValue(doc, target.field, o, subFilter, hash);
  target.field.set('V', sigRef);
  const rectArr = doc.arrayOf(target.widget.get('Rect'))?.map((x) => doc.numberOf(x, 0));
  if (rectArr && rectArr[2] - rectArr[0] > 1 && rectArr[3] - rectArr[1] > 1) {
    const r: Rect = { x0: rectArr[0], y0: rectArr[1], x1: rectArr[2], y1: rectArr[3] };
    target.widget.set('AP', new PdfDict({ N: buildAppearanceStream(doc, r, o) }));
    target.widget.set('F', 132);
  }
  const refs: PdfArray = [];
  if (o.certify) {
    refs.push(new PdfDict({
      Type: N('SigRef'),
      TransformMethod: N('DocMDP'),
      TransformParams: new PdfDict({ Type: N('TransformParams'), P: o.certify, V: N('1.2') }),
    }));
    const perms = doc.dictOf(doc.catalog.get('Perms')) ?? new PdfDict();
    perms.set('DocMDP', sigRef);
    doc.catalog.set('Perms', perms);
    if (o.attestation) doc.catalog.set('Legal', new PdfDict({ Attestation: Str(o.attestation) }));
  }
  const lock = o.lock ?? lockFromField(doc, target.field);
  if (lock) {
    applyLock(doc, lock, name);
    const params = new PdfDict({ Type: N('TransformParams'), Action: N(lock.action), V: N('1.2') });
    if (lock.fields?.length) params.set('Fields', lock.fields.map((f) => Str(f)));
    refs.push(new PdfDict({ Type: N('SigRef'), TransformMethod: N('FieldMDP'), TransformParams: params }));
  }
  if (refs.length) sigDict.set('Reference', refs);

  const prepared = saveDocument(doc, { incremental: true });
  return injectCms(prepared, reserved, (dig) =>
    buildSignedData({
      signer: o.signer,
      hash,
      contentDigest: dig(hash),
      cades: subFilter === 'ETSI.CAdES.detached',
      signingTime: o.signingTime ?? new Date(),
      timestamp: o.timestamp,
      revocation: o.revocation,
    }),
  );
}

/**
 * A signature field can say how it may be signed. Where its seed value marks something as required, signing
 * any other way is refused here, and not just left for a validator to notice afterwards.
 */
function checkSeedValue(doc: PdfDocument, field: PdfDict, o: SignOptions, subFilter: string, hash: DigestAlg): void {
  const sv = doc.dictOf(field.get('SV'));
  if (!sv) return;
  const flags = doc.numberOf(sv.get('Ff'), 0);
  const names = (key: string): string[] => (doc.arrayOf(sv.get(key)) ?? []).map((x) => doc.nameOf(x) ?? doc.textOf(x) ?? '');
  const reasons = names('Reasons');
  if (flags & 8 && reasons.length && !reasons.includes(o.reason ?? '')) throw new Error(`This field requires one of these reasons: ${reasons.join(', ')}`);
  const digests = names('DigestMethod');
  if (flags & 64 && digests.length && !digests.includes(hash.replace('-', ''))) throw new Error(`This field requires one of these hash methods: ${digests.join(', ')}`);
  const formats = names('SubFilter');
  if (flags & 2 && formats.length && !formats.includes(subFilter)) throw new Error(`This field requires one of these signature formats: ${formats.join(', ')}`);
  const stamp = doc.dictOf(sv.get('TimeStamp'));
  if (stamp && doc.numberOf(stamp.get('Ff'), 0) & 1 && !o.timestamp) throw new Error(`This field requires a time stamp, from ${doc.textOf(stamp.get('URL')) ?? 'a time stamp server'}`);
  const attestations = names('LegalAttestation');
  if (flags & 16 && attestations.length && !attestations.includes(o.attestation ?? '')) throw new Error(`This field requires one of these statements: ${attestations.join(', ')}`);
  const certify = doc.numberOf(doc.dictOf(sv.get('MDP'))?.get('P'), 0);
  if (certify && o.certify !== certify) throw new Error(`This field can only be signed to certify the document, at level ${certify}`);
  const cert = doc.dictOf(sv.get('Cert'));
  const allowed = cert ? doc.arrayOf(cert.get('Subject'))?.map((x) => (doc.resolve(x) as PdfString).bytes) : undefined;
  if (cert && allowed?.length && doc.numberOf(cert.get('Ff'), 0) & 1) {
    const mine = o.signer.certificate.raw;
    if (!allowed.some((c) => c.length === mine.length && c.every((b, i) => b === mine[i]))) throw new Error('This field can only be signed with a particular certificate, and this is not it');
  }
}

/** The time stamp server a signature field names, for a signer who gave none. */
export function seedTimeStampUrl(doc: PdfDocument, fieldName: string | undefined): string | undefined {
  if (!fieldName) return undefined;
  const field = listFields(doc).find((f) => f.name === fieldName)?.dict;
  const sv = field && doc.dictOf(field.get('SV'));
  const stamp = sv && doc.dictOf(sv.get('TimeStamp'));
  return stamp ? doc.textOf(stamp.get('URL')) ?? undefined : undefined;
}

/** Fields a lock covers become read-only as the signature is applied, so that viewers stop offering to change them. */
function applyLock(doc: PdfDocument, lock: { action: 'All' | 'Include' | 'Exclude'; fields?: string[] }, own: string): void {
  for (const f of listFields(doc)) {
    if (f.name !== own && f.type !== 'signature' && fieldIsLocked(lock, f.name)) updateFieldProperties(doc, f.name, { readOnly: true });
  }
}

function lockFromField(doc: PdfDocument, field: PdfDict): { action: 'All' | 'Include' | 'Exclude'; fields?: string[] } | null {
  const lock = doc.dictOf(field.get('Lock'));
  if (!lock) return null;
  return {
    action: (doc.nameOf(lock.get('Action')) as 'All') ?? 'All',
    fields: doc.arrayOf(lock.get('Fields'))?.map((x) => doc.textOf(x) ?? ''),
  };
}

/** Adds a PAdES document time-stamp (ETSI.RFC3161), covering everything up to this point. */
export async function addDocumentTimestamp(bytes: Uint8Array, tsa: (imprint: Uint8Array, alg: DigestAlg) => Promise<Uint8Array>, o: { hash?: DigestAlg; reservedSize?: number; password?: string } = {}): Promise<Uint8Array> {
  const doc = PdfDocument.load(bytes, { password: o.password });
  const reserved = o.reservedSize ?? 16384;
  const hash = o.hash ?? 'SHA-256';
  const sigDict = new PdfDict({
    Type: N('DocTimeStamp'),
    Filter: N('Adobe.PPKLite'),
    SubFilter: N('ETSI.RFC3161'),
    ByteRange: [0, BR_PLACEHOLDER, BR_PLACEHOLDER, BR_PLACEHOLDER],
    Contents: PdfString.hexOf(new Uint8Array(reserved)),
  });
  const sigRef = doc.alloc(sigDict);
  const form = ensureAcroForm(doc);
  form.set('SigFlags', doc.numberOf(form.get('SigFlags'), 0) | 3);
  const names = new Set(listFields(doc).map((f) => f.name));
  let i = 1;
  while (names.has(`DocTimeStamp${i}`)) i++;
  addField(doc, { name: `DocTimeStamp${i}`, type: 'signature', pageIndex: 0, rect: { x0: 0, y0: 0, x1: 0, y1: 0 }, borderColor: null });
  const f = getField(doc, `DocTimeStamp${i}`)!;
  f.dict.set('V', sigRef);
  (f.widgets[0]?.dict ?? f.dict).set('F', 132);
  if (!doc.catalog.has('Extensions')) {
    doc.catalog.set('Extensions', new PdfDict({ ADBE: new PdfDict({ BaseVersion: N('1.7'), ExtensionLevel: 8 }) }));
  }
  const prepared = saveDocument(doc, { incremental: true });
  return injectCms(prepared, reserved, (dig) => tsa(dig(hash), hash));
}

// ------------------------------------------------------------------ Document Security Store (LTV)

export interface DssData {
  certs: Uint8Array[];
  ocsps: Uint8Array[];
  crls: Uint8Array[];
  /** VRI key: uppercase hex SHA-1 of the signature contents. */
  vri?: Record<string, { certs?: Uint8Array[]; ocsps?: Uint8Array[]; crls?: Uint8Array[]; time?: Date }>;
}

export function writeDss(doc: PdfDocument, data: DssData): void {
  let dss = doc.dictOf(doc.catalog.get('DSS'));
  if (!dss) {
    dss = new PdfDict({ Type: N('DSS') });
    doc.catalog.set('DSS', doc.alloc(dss));
  }
  const cache = new Map<string, PdfRef>();
  const streamRef = (b: Uint8Array): PdfRef => {
    const k = bytesToHex(digest('SHA-1', b));
    let r = cache.get(k);
    if (!r) {
      r = doc.newStream(b);
      cache.set(k, r);
    }
    return r;
  };
  const merge = (key: string, items: Uint8Array[]): void => {
    if (!items.length) return;
    const arr = doc.arrayOf(dss!.get(key)) ?? [];
    for (const it of items) arr.push(streamRef(it));
    dss!.set(key, arr);
  };
  merge('Certs', data.certs);
  merge('OCSPs', data.ocsps);
  merge('CRLs', data.crls);
  if (data.vri) {
    const vri = doc.dictOf(dss.get('VRI')) ?? new PdfDict();
    for (const [k, v] of Object.entries(data.vri)) {
      const entry = new PdfDict({ Type: N('VRI') });
      if (v.certs?.length) entry.set('Cert', v.certs.map(streamRef));
      if (v.ocsps?.length) entry.set('OCSP', v.ocsps.map(streamRef));
      if (v.crls?.length) entry.set('CRL', v.crls.map(streamRef));
      if (v.time) entry.set('TU', PdfString.fromLatin1(pdfDate(v.time)));
      vri.set(k.toUpperCase(), entry);
    }
    dss.set('VRI', vri);
  }
}

export function readDss(doc: PdfDocument): DssData {
  const out: DssData = { certs: [], ocsps: [], crls: [] };
  const dss = doc.dictOf(doc.catalog.get('DSS'));
  if (!dss) return out;
  const read = (o: PdfDict, key: string): Uint8Array[] => (doc.arrayOf(o.get(key)) ?? []).flatMap((r) => {
    const st = doc.resolve(r);
    return st instanceof PdfStream ? [doc.streamData(st)] : [];
  });
  out.certs = read(dss, 'Certs');
  out.ocsps = read(dss, 'OCSPs');
  out.crls = read(dss, 'CRLs');
  const vri = doc.dictOf(dss.get('VRI'));
  if (vri) {
    out.vri = {};
    for (const key of vri.keys()) {
      const e = doc.dictOf(vri.get(key));
      if (e) out.vri[key] = { certs: read(e, 'Cert'), ocsps: read(e, 'OCSP'), crls: read(e, 'CRL') };
    }
  }
  return out;
}

export function buildOcspRequest(certSerial: Uint8Array, issuerNameRaw: Uint8Array, issuerSpki: Uint8Array): Uint8Array {
  const spkiBits = (() => {
    // BIT STRING value inside the SubjectPublicKeyInfo.
    const parsed = parseSpkiBits(issuerSpki);
    return parsed;
  })();
  const nameHash = digest('SHA-1', issuerNameRaw);
  const keyHash = digest('SHA-1', spkiBits);
  const certId = seq(seq(oid(OID.sha1), nullDer()), octets(nameHash), octets(keyHash), integer(certSerial));
  return seq(seq(seq(seq(certId))));
}

function parseSpkiBits(spki: Uint8Array): Uint8Array {
  let p = 1;
  const readLen = (): number => {
    let l = spki[p++];
    if (l & 0x80) {
      const n = l & 0x7f;
      l = 0;
      for (let i = 0; i < n; i++) l = l * 256 + spki[p++];
    }
    return l;
  };
  readLen();
  p++; // Algorithm SEQUENCE tag
  const algLen = readLen();
  p += algLen;
  p++; // BIT STRING tag
  const bitLen = readLen();
  return spki.subarray(p + 1, p + bitLen);
}

