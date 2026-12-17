import { PdfDocument } from './document';
import { N, PdfDict, PdfString, Str, isStream } from './objects';
import { newStream } from './filters';
import { pdfDate, parsePdfDate } from './nav';
import { pagesOf } from './pages';
import { XmlNode, escapeXml, parseXml, xmlDescend, xmlText } from './xml';
import { loadFont } from './fonts/loaded';

export interface DocumentInfo {
  title?: string;
  author?: string;
  subject?: string;
  keywords?: string;
  creator?: string;
  producer?: string;
  creationDate?: string;
  modDate?: string;
  trapped?: string;
  custom: Record<string, string>;
}

const STD_KEYS = new Set(['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer', 'CreationDate', 'ModDate', 'Trapped']);

export function readInfo(doc: PdfDocument): DocumentInfo {
  const i = doc.dictOf(doc.trailer.get('Info'));
  const x = readXmp(doc);
  const pick = (k: string, xk?: string): string | undefined => {
    const v = i ? doc.textOf(i.get(k)) : undefined;
    return v || (xk && x ? x.props[xk] : undefined) || undefined;
  };
  const custom: Record<string, string> = {};
  if (i) for (const k of i.keys()) if (!STD_KEYS.has(k)) {
    const v = doc.textOf(i.get(k));
    if (v !== undefined) custom[k] = v;
  }
  return {
    title: pick('Title', 'dc:title'),
    author: pick('Author', 'dc:creator'),
    subject: pick('Subject', 'dc:description'),
    keywords: pick('Keywords', 'pdf:Keywords'),
    creator: pick('Creator', 'xmp:CreatorTool'),
    producer: pick('Producer', 'pdf:Producer'),
    creationDate: pick('CreationDate', 'xmp:CreateDate'),
    modDate: pick('ModDate', 'xmp:ModifyDate'),
    trapped: i ? doc.nameOf(i.get('Trapped')) : undefined,
    custom,
  };
}

/** Writes metadata to both Info and XMP so the two never disagree. */
export function writeInfo(doc: PdfDocument, p: Partial<DocumentInfo>): void {
  const i = doc.info;
  const set = (k: string, v: string | undefined): void => {
    if (v === undefined) return;
    if (v === '') i.delete(k);
    else i.set(k, Str(v));
  };
  set('Title', p.title);
  set('Author', p.author);
  set('Subject', p.subject);
  set('Keywords', p.keywords);
  set('Creator', p.creator);
  set('Producer', p.producer);
  if (p.trapped) i.set('Trapped', N(p.trapped));
  if (p.custom) for (const [k, v] of Object.entries(p.custom)) set(k, v);
  i.set('ModDate', PdfString.fromLatin1(pdfDate()));
  syncXmp(doc);
}

export interface XmpData {
  raw: string;
  props: Record<string, string>;
  root: XmlNode;
}

export function readXmp(doc: PdfDocument): XmpData | null {
  const m = doc.resolve(doc.catalog.get('Metadata'));
  if (!isStream(m)) return null;
  const data = doc.streamData(m);
  let raw: string;
  try {
    raw = new TextDecoder('utf-8').decode(data);
  } catch {
    return null;
  }
  try {
    const root = parseXml(raw);
    const props: Record<string, string> = {};
    for (const desc of xmlDescend(root, 'Description')) {
      for (const [k, v] of Object.entries(desc.attrs)) {
        if (k.includes(':') && !k.startsWith('xmlns:') && !k.startsWith('rdf:')) props[k] = v;
      }
      for (const c of desc.children) {
        if (typeof c === 'string') continue;
        const li = xmlDescend(c, 'li');
        const value = li.length ? li.map(xmlText).join(', ') : xmlText(c);
        props[c.name] = value.trim();
      }
    }
    return { raw, props, root };
  } catch {
    return null;
  }
}

function isoDate(s: string | undefined): string {
  const d = parsePdfDate(s) ?? new Date();
  return d.toISOString().replace(/\.\d+Z$/, 'Z');
}

export interface XmpOptions {
  pdfA?: { part: number; conformance: string };
  pdfUA?: number;
  pdfX?: string;
  pdfE?: string;
  extra?: string;
  /**
   * For archiving: PDF/A allows only certain schemas, wants one author, and wants Info and XMP to match
   * exactly. Anything Info holds that XMP could not match is dropped from Info.
   */
  strict?: boolean;
}

const XML_ILLEGAL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;

const UA_EXTENSION = `<pdfaExtension:schemas xmlns:pdfaExtension="http://www.aiim.org/pdfa/ns/extension/" xmlns:pdfaSchema="http://www.aiim.org/pdfa/ns/schema#" xmlns:pdfaProperty="http://www.aiim.org/pdfa/ns/property#"><rdf:Bag><rdf:li rdf:parseType="Resource"><pdfaSchema:namespaceURI>http://www.aiim.org/pdfua/ns/id/</pdfaSchema:namespaceURI><pdfaSchema:prefix>pdfuaid</pdfaSchema:prefix><pdfaSchema:schema>PDF/UA identification schema</pdfaSchema:schema><pdfaSchema:property><rdf:Seq><rdf:li rdf:parseType="Resource"><pdfaProperty:category>internal</pdfaProperty:category><pdfaProperty:description>PDF/UA version identifier</pdfaProperty:description><pdfaProperty:name>part</pdfaProperty:name><pdfaProperty:valueType>Integer</pdfaProperty:valueType></rdf:li></rdf:Seq></pdfaSchema:property></rdf:li></rdf:Bag></pdfaExtension:schemas>`;

/** Regenerates the XMP packet from Info, preserving declared conformance markers already in the file. */
export function syncXmp(doc: PdfDocument, opts: XmpOptions = {}): void {
  const i = doc.dictOf(doc.trailer.get('Info'));
  const existing = readXmp(doc);
  const t = (k: string): string | undefined => (i ? doc.textOf(i.get(k)) : undefined);
  if (opts.strict && i) {
    for (const k of ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer']) {
      if (!i.has(k)) continue;
      const v = t(k);
      if (v === undefined || !v.trim() || XML_ILLEGAL.test(v)) i.delete(k);
      XML_ILLEGAL.lastIndex = 0;
    }
    for (const k of ['CreationDate', 'ModDate']) {
      if (!i.has(k)) continue;
      const when = parsePdfDate(t(k));
      // Readers forgive a date written loosely. Those comparing it with XMP do not.
      if (when) i.set(k, PdfString.fromLatin1(pdfDate(when)));
      else i.delete(k);
    }
    // Trapped is a name in Info and a text in XMP. Nothing in the file relies on it here.
    i.delete('Trapped');
  }
  const part = opts.pdfA?.part ?? (existing?.props['pdfaid:part'] ? Number(existing.props['pdfaid:part']) : undefined);
  const conf = opts.pdfA?.conformance ?? existing?.props['pdfaid:conformance'];
  const ua = opts.pdfUA ?? (existing?.props['pdfuaid:part'] ? Number(existing.props['pdfuaid:part']) : undefined);
  const pdfx = opts.strict ? opts.pdfX : (opts.pdfX ?? existing?.props['pdfxid:GTS_PDFXVersion']);
  const pdfe = opts.strict ? opts.pdfE : (opts.pdfE ?? existing?.props['pdfe:ISO_PDFEVersion']);
  const docId = existing?.props['xmpMM:DocumentID'] ?? `uuid:${uuid()}`;
  const instanceId = `uuid:${uuid()}`;
  const seq = (values: string[], kind: 'Seq' | 'Bag' | 'Alt'): string =>
    `<rdf:${kind}>${values.map((v) => (kind === 'Alt' ? `<rdf:li xml:lang="x-default">${escapeXml(v)}</rdf:li>` : `<rdf:li>${escapeXml(v)}</rdf:li>`)).join('')}</rdf:${kind}>`;
  const lines: string[] = [];
  const title = t('Title');
  const author = t('Author');
  const subject = t('Subject');
  const keywords = t('Keywords');
  lines.push(`<dc:format>application/pdf</dc:format>`);
  if (title) lines.push(`<dc:title>${seq([title], 'Alt')}</dc:title>`);
  if (author) lines.push(`<dc:creator>${seq(opts.strict ? [author] : author.split(/\s*;\s*/), 'Seq')}</dc:creator>`);
  if (subject) lines.push(`<dc:description>${seq([subject], 'Alt')}</dc:description>`);
  if (keywords) {
    lines.push(`<dc:subject>${seq(keywords.split(/\s*[,;]\s*/).filter(Boolean), 'Bag')}</dc:subject>`);
    lines.push(`<pdf:Keywords>${escapeXml(keywords)}</pdf:Keywords>`);
  }
  const producer = t('Producer');
  if (producer) lines.push(`<pdf:Producer>${escapeXml(producer)}</pdf:Producer>`);
  const creator = t('Creator');
  if (creator) lines.push(`<xmp:CreatorTool>${escapeXml(creator)}</xmp:CreatorTool>`);
  lines.push(`<xmp:CreateDate>${isoDate(t('CreationDate'))}</xmp:CreateDate>`);
  lines.push(`<xmp:ModifyDate>${isoDate(t('ModDate'))}</xmp:ModifyDate>`);
  lines.push(`<xmp:MetadataDate>${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</xmp:MetadataDate>`);
  lines.push(`<xmpMM:DocumentID>${docId}</xmpMM:DocumentID><xmpMM:InstanceID>${instanceId}</xmpMM:InstanceID>`);
  if (part && conf) lines.push(`<pdfaid:part>${part}</pdfaid:part><pdfaid:conformance>${escapeXml(conf)}</pdfaid:conformance>`);
  if (ua) lines.push(`<pdfuaid:part>${ua}</pdfuaid:part>`);
  if (ua && part && conf) lines.push(UA_EXTENSION);
  if (pdfx) lines.push(`<pdfxid:GTS_PDFXVersion>${escapeXml(pdfx)}</pdfxid:GTS_PDFXVersion>`);
  if (pdfe) lines.push(`<pdfe:ISO_PDFEVersion>${escapeXml(pdfe)}</pdfe:ISO_PDFEVersion>`);
  if (opts.extra) lines.push(opts.extra);
  const packet = `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about=""
 xmlns:dc="http://purl.org/dc/elements/1.1/"
 xmlns:xmp="http://ns.adobe.com/xap/1.0/"
 xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
 xmlns:pdf="http://ns.adobe.com/pdf/1.3/"
 xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/"
 xmlns:pdfuaid="http://www.aiim.org/pdfua/ns/id/"
 xmlns:pdfxid="http://www.npes.org/pdfx/ns/id/"
 xmlns:pdfe="http://www.aiim.org/pdfe/ns/id/">
${lines.join('\n')}
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>
${' '.repeat(2000)}
<?xpacket end="w"?>`;
  writeRawXmp(doc, packet);
}

export function writeRawXmp(doc: PdfDocument, xml: string): void {
  const bytes = new TextEncoder().encode(xml);
  const cur = doc.resolve(doc.catalog.get('Metadata'));
  if (isStream(cur)) {
    cur.dict.delete('Filter');
    cur.dict.delete('DecodeParms');
    cur.dict.set('Type', N('Metadata'));
    cur.dict.set('Subtype', N('XML'));
    cur.setRaw(bytes);
    return;
  }
  const s = newStream(bytes, new PdfDict({ Type: N('Metadata'), Subtype: N('XML') }), { compress: false });
  doc.catalog.set('Metadata', doc.alloc(s));
}

function uuid(): string {
  const b = globalThis.crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ------------------------------------------------------------------ document properties panel data

export interface FontInventoryEntry {
  name: string;
  subtype: string;
  encoding: string;
  embedded: boolean;
  subset: boolean;
  pages: number[];
  toUnicode: boolean;
}

/** Every font used on any page, including inside form XObjects. */
export function fontInventory(doc: PdfDocument): FontInventoryEntry[] {
  const out = new Map<PdfDict, FontInventoryEntry>();
  const tree = pagesOf(doc);
  const seenRes = new Set<PdfDict>();
  const scan = (res: PdfDict | undefined, pageIndex: number, depth: number): void => {
    if (!res || depth > 12) return;
    const fonts = doc.dictOf(res.get('Font'));
    if (fonts) {
      for (const k of fonts.keys()) {
        const d = doc.dictOf(fonts.get(k));
        if (!d) continue;
        let e = out.get(d);
        if (!e) {
          const f = loadFont(doc, d);
          const encObj = doc.resolve(d.get('Encoding'));
          e = {
            name: f?.displayName ?? k,
            subtype: doc.nameOf(d.get('Subtype')) ?? '',
            encoding: encObj instanceof Object && 'name' in encObj ? (encObj as { name: string }).name : encObj ? 'Custom' : 'Built-in',
            embedded: f?.embedded ?? false,
            subset: f?.isSubset ?? false,
            pages: [],
            toUnicode: d.has('ToUnicode'),
          };
          out.set(d, e);
        }
        if (!e.pages.includes(pageIndex)) e.pages.push(pageIndex);
      }
    }
    if (seenRes.has(res)) return;
    seenRes.add(res);
    const xo = doc.dictOf(res.get('XObject'));
    if (xo) {
      for (const k of xo.keys()) {
        const s = doc.resolve(xo.get(k));
        if (isStream(s) && doc.nameOf(s.dict.get('Subtype')) === 'Form') scan(doc.dictOf(s.dict.get('Resources')), pageIndex, depth + 1);
      }
    }
  };
  tree.list().forEach((p, i) => {
    seenRes.clear();
    scan(doc.dictOf(tree.inherited(p.dict, 'Resources')), i, 0);
  });
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export interface DocumentSummary {
  version: string;
  pageCount: number;
  linearized: boolean;
  tagged: boolean;
  encrypted: boolean;
  encryption?: { handler: string; cipher: string; keyBits: number; authenticatedAs: string; permissions: Record<string, boolean> };
  hasForms: boolean;
  hasXfa: boolean;
  hasJavaScript: boolean;
  hasAttachments: boolean;
  hasLayers: boolean;
  signatureCount: number;
  pageSize: { width: number; height: number };
  fileSize: number;
  incrementalUpdates: number;
  recovered: boolean;
  warnings: string[];
  conformance: string[];
}

export function summarize(doc: PdfDocument): DocumentSummary {
  const tree = pagesOf(doc);
  const c = doc.catalog;
  const form = doc.dictOf(c.get('AcroForm'));
  const fields = form ? doc.arrayOf(form.get('Fields')) ?? [] : [];
  const names = doc.dictOf(c.get('Names'));
  const xmp = readXmp(doc);
  const conf: string[] = [];
  if (xmp?.props['pdfaid:part']) conf.push(`PDF/A-${xmp.props['pdfaid:part']}${(xmp.props['pdfaid:conformance'] ?? '').toLowerCase()}`);
  if (xmp?.props['pdfuaid:part']) conf.push(`PDF/UA-${xmp.props['pdfuaid:part']}`);
  if (xmp?.props['pdfxid:GTS_PDFXVersion']) conf.push(xmp.props['pdfxid:GTS_PDFXVersion']);
  if (xmp?.props['pdfe:ISO_PDFEVersion']) conf.push(xmp.props['pdfe:ISO_PDFEVersion']);
  const mark = doc.dictOf(c.get('MarkInfo'));
  const sec = doc.security;
  let sigCount = 0;
  const countSig = (ref: unknown, depth: number): void => {
    const d = doc.dictOf(ref as never);
    if (!d || depth > 32) return;
    if (doc.nameOf(d.get('FT')) === 'Sig' && doc.resolve(d.get('V'))) sigCount++;
    const kids = doc.arrayOf(d.get('Kids'));
    if (kids) kids.forEach((k) => countSig(k, depth + 1));
  };
  fields.forEach((f) => countSig(f, 0));
  const first = tree.count ? tree.displaySize(tree.page(0).dict) : { width: 0, height: 0 };
  return {
    version: doc.report.pdfVersion,
    pageCount: tree.count,
    linearized: doc.report.linearized,
    tagged: !!(mark && doc.resolve(mark.get('Marked')) === true) || c.has('StructTreeRoot'),
    encrypted: !!sec,
    encryption: sec
      ? {
          handler: sec.filterName,
          cipher: sec.stmCipher === 'aes256' ? 'AES-256' : sec.stmCipher === 'aes128' ? 'AES-128' : sec.stmCipher === 'rc4' ? `RC4-${sec.keyBytes * 8}` : 'None',
          keyBits: sec.keyBytes * 8,
          authenticatedAs: sec.authenticatedAs,
          permissions: { ...sec.permissions },
        }
      : undefined,
    hasForms: fields.length > 0,
    hasXfa: !!form && form.has('XFA'),
    hasJavaScript: !!(names && names.has('JavaScript')) || c.has('OpenAction') && doc.nameOf(doc.dictOf(c.get('OpenAction'))?.get('S')) === 'JavaScript' || c.has('AA'),
    hasAttachments: !!(names && names.has('EmbeddedFiles')),
    hasLayers: c.has('OCProperties'),
    signatureCount: sigCount,
    pageSize: first,
    fileSize: doc.bytes.length,
    incrementalUpdates: Math.max(0, doc.report.revisions - 1),
    recovered: doc.report.recovered,
    warnings: doc.report.warnings,
    conformance: conf,
  };
}

export interface SensitivityLabel {
  id: string;
  name?: string;
  enabled?: boolean;
  /** Microsoft's word for how it was set: Standard, Privileged or Automatic. */
  method?: string;
  setDate?: string;
  site?: string;
}

/**
 * The sensitivity labels Microsoft 365 writes into files as metadata: what the file says about how it
 * should be handled. Reading them enforces nothing, and they can be written by anyone.
 */
export function readSensitivityLabels(doc: PdfDocument): SensitivityLabel[] {
  const found = new Map<string, SensitivityLabel>();
  const note = (key: string, value: string): void => {
    const m = /^MSIP_Label_([0-9a-fA-F-]{36})_(\w+)$/.exec(key);
    if (!m) return;
    const label = found.get(m[1]) ?? { id: m[1] };
    found.set(m[1], label);
    const part = m[2].toLowerCase();
    if (part === 'name') label.name = value;
    else if (part === 'enabled') label.enabled = /^(true|1)$/i.test(value);
    else if (part === 'method') label.method = value;
    else if (part === 'setdate') label.setDate = value;
    else if (part === 'siteid') label.site = value;
  };
  const info = doc.dictOf(doc.trailer.get('Info'));
  for (const k of info?.keys() ?? []) note(k, doc.textOf(info!.get(k)) ?? '');
  const xmp = readXmp(doc);
  for (const m of (xmp?.raw ?? '').matchAll(/(MSIP_Label_[0-9a-fA-F-]{36}_\w+)\s*(?:=\s*"([^"]*)"|>([^<]*)<)/g)) note(m[1], m[2] ?? m[3] ?? '');
  return [...found.values()];
}
