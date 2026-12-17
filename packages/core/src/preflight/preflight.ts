import { PdfDocument } from '../document';
import { analyzePage, ContentInterpreter, ContentItem } from '../content/interpreter';
import { ColorSpaceInfo, parseColorSpace } from '../content/color';
import { readXmp, syncXmp, fontInventory } from '../meta';
import { N, PdfDict, PdfObject, PdfString, Str, isArr, isName, isStream } from '../objects';
import { newStream, setStreamData } from '../filters';
import { pagesOf } from '../pages';
import { saveDocument } from '../writer';
import { Rect } from '../geometry';
import { cmykIccProfile, srgbIccProfile, iccHeaderInfo } from './icc';
import { flattenLayers } from '../layers';
import { flattenAnnotations } from '../annots/annotations';
import { cmykAlternates } from '../production';
import { convertColors } from '../production';
import { loadFont } from '../fonts/loaded';
import { getDefaultFontProvider } from '../fonts/embed';
import { ConformTarget, checkConformance, repairConformance } from './conform';

export type Severity = 'error' | 'warning' | 'info';

export interface PreflightFinding {
  ruleId: string;
  severity: Severity;
  message: string;
  clause?: string;
  pageIndex?: number;
  rect?: Rect;
  objectNum?: number;
  fixable?: boolean;
}

export interface PreflightResult {
  profile: string;
  passed: boolean;
  findings: PreflightFinding[];
  summary: Record<Severity, number>;
  pagesChecked: number;
  durationMs: number;
  /** What this engine deliberately does not verify for this profile. */
  limitations: string[];
}

interface Ctx {
  doc: PdfDocument;
  add(f: Omit<PreflightFinding, 'severity'> & { severity?: Severity }): void;
  /** Items per page, computed once. */
  pageItems: ContentItem[][];
  colorSpacesUsed: Array<{ family: string; pageIndex: number; icc?: PdfObject; forImage: boolean }>;
  transparencyPages: Set<number>;
  overprintUsed: boolean;
  gsWithTransparency: boolean;
}

type Check = (c: Ctx) => void;

// ------------------------------------------------------------------ individual checks

const noEncryption: Check = (c) => {
  if (c.doc.trailer.has('Encrypt')) c.add({ ruleId: 'security.encrypted', message: 'The document is encrypted', fixable: true });
};

const hasFileId: Check = (c) => {
  const id = c.doc.resolve(c.doc.trailer.get('ID'));
  if (!isArr(id) || id.length < 2) c.add({ ruleId: 'file.id-missing', message: 'The file trailer has no /ID entry', fixable: true });
};

const hasXmp: Check = (c) => {
  if (!readXmp(c.doc)) c.add({ ruleId: 'metadata.xmp-missing', message: 'The document has no XMP metadata stream', fixable: true });
};

const xmpMatchesInfo: Check = (c) => {
  const x = readXmp(c.doc);
  const info = c.doc.dictOf(c.doc.trailer.get('Info'));
  if (!x || !info) return;
  const pairs: Array<[string, string]> = [['Title', 'dc:title'], ['Author', 'dc:creator'], ['Subject', 'dc:description'], ['Producer', 'pdf:Producer'], ['Keywords', 'pdf:Keywords'], ['Creator', 'xmp:CreatorTool']];
  for (const [k, xk] of pairs) {
    const a = c.doc.textOf(info.get(k));
    if (!a) continue;
    if ((x.props[xk] ?? '') !== a && k !== 'Author') c.add({ ruleId: 'metadata.xmp-info-mismatch', message: `Document information "${k}" does not match XMP "${xk}"`, fixable: true });
  }
};

function pdfaConformanceDeclared(part: number, conformance?: string): Check {
  return (c) => {
    const props = readXmp(c.doc)?.props;
    if (props?.['pdfaid:part'] !== String(part) || (conformance && props?.['pdfaid:conformance'] !== conformance)) c.add({ ruleId: 'pdfa.identification', message: `XMP does not identify the file as PDF/A-${part}${conformance?.toLowerCase() ?? ''}`, fixable: true });
  };
}

const noJavaScript: Check = (c) => {
  const names = c.doc.dictOf(c.doc.catalog.get('Names'));
  if (names?.has('JavaScript')) c.add({ ruleId: 'action.javascript', message: 'The document contains JavaScript', fixable: true });
  if (c.doc.catalog.has('OpenAction')) {
    const a = c.doc.dictOf(c.doc.catalog.get('OpenAction'));
    if (a && c.doc.nameOf(a.get('S')) === 'JavaScript') c.add({ ruleId: 'action.javascript', message: 'An open action runs JavaScript', fixable: true });
  }
  if (c.doc.catalog.has('AA')) c.add({ ruleId: 'action.additional', message: 'The catalog has additional actions', fixable: true });
};

const FORBIDDEN_ACTIONS = new Set(['Launch', 'Sound', 'Movie', 'ResetForm', 'ImportData', 'JavaScript', 'SetState', 'Hide', 'Rendition', 'Trans', 'GoTo3DView']);

const noForbiddenActions: Check = (c) => {
  pagesOf(c.doc).list().forEach((p, i) => {
    if (p.dict.has('AA')) c.add({ ruleId: 'action.page-additional', message: 'A page has additional actions', pageIndex: i, fixable: true });
    for (const a of c.doc.arrayOf(p.dict.get('Annots')) ?? []) {
      const d = c.doc.dictOf(a);
      const act = d ? c.doc.dictOf(d.get('A')) : undefined;
      const s = act ? c.doc.nameOf(act.get('S')) : undefined;
      if (s && FORBIDDEN_ACTIONS.has(s)) c.add({ ruleId: 'action.forbidden', message: `An annotation uses the forbidden action ${s}`, pageIndex: i, fixable: true });
    }
  });
};

const allFontsEmbedded: Check = (c) => {
  for (const f of fontInventory(c.doc)) {
    if (f.subtype === 'Type3' || f.embedded) continue;
    c.add({ ruleId: 'font.not-embedded', message: `Font "${f.name}" is not embedded`, pageIndex: f.pages[0], fixable: true });
  }
};

const fontsHaveUnicode: Check = (c) => {
  for (const f of fontInventory(c.doc)) {
    if (f.toUnicode) continue;
    if (['WinAnsiEncoding', 'MacRomanEncoding', 'MacExpertEncoding'].includes(f.encoding)) continue;
    if (f.subtype === 'Type0' || f.encoding === 'Built-in' || f.encoding === 'Custom') {
      c.add({ ruleId: 'font.no-tounicode', message: `Font "${f.name}" has no Unicode mapping, so its text cannot be extracted reliably`, pageIndex: f.pages[0] });
    }
  }
};

const noTransparency: Check = (c) => {
  for (const i of c.transparencyPages) c.add({ ruleId: 'graphics.transparency', message: 'Page uses transparency', pageIndex: i });
};

const outputIntentPresent: Check = (c) => {
  const oi = c.doc.arrayOf(c.doc.catalog.get('OutputIntents'));
  if (!oi || !oi.length) {
    c.add({ ruleId: 'color.output-intent-missing', message: 'No output intent is defined', fixable: true });
    return;
  }
  for (const o of oi) {
    const d = c.doc.dictOf(o);
    const prof = d ? c.doc.resolve(d.get('DestOutputProfile')) : undefined;
    if (d && !d.has('OutputConditionIdentifier')) c.add({ ruleId: 'color.output-intent-id', message: 'Output intent has no condition identifier' });
    if (isStream(prof)) {
      const info = iccHeaderInfo(c.doc.streamData(prof));
      if (!info) c.add({ ruleId: 'color.output-intent-profile', message: 'The output intent profile is not a valid ICC profile' });
      else if (info.deviceClass !== 'mntr' && info.deviceClass !== 'prtr' && info.deviceClass !== 'scnr') c.add({ ruleId: 'color.output-intent-profile', message: `Output intent ICC class "${info.deviceClass}" is not allowed` });
    }
  }
};

const noAnnotationsOnPage: Check = (c) => {
  pagesOf(c.doc).list().forEach((p, i) => {
    const box = pagesOf(c.doc).box(p.dict, p.dict.has('BleedBox') ? 'BleedBox' : p.dict.has('TrimBox') ? 'TrimBox' : 'ArtBox');
    for (const a of c.doc.arrayOf(p.dict.get('Annots')) ?? []) {
      const d = c.doc.dictOf(a);
      if (!d || ['PrinterMark', 'TrapNet'].includes(c.doc.nameOf(d.get('Subtype')) ?? '')) continue;
      const r = c.doc.arrayOf(d.get('Rect'))?.map((v) => c.doc.numberOf(v, 0));
      if (r && r.length >= 4 && Math.min(r[0], r[2]) < box.x1 && Math.max(r[0], r[2]) > box.x0 && Math.min(r[1], r[3]) < box.y1 && Math.max(r[1], r[3]) > box.y0) {
        c.add({ ruleId: 'annotation.on-page', message: 'A comment or field sits on the part of the page that prints', pageIndex: i, fixable: true });
      }
    }
  });
};

const noCmykProhibitedRgb: Check = (c) => {
  // PDF/X-1a: CMYK and spot only.
  const seen = new Set<string>();
  for (const u of c.colorSpacesUsed) {
    if (['DeviceRGB', 'CalRGB', 'Lab', 'ICCBased'].includes(u.family) && !seen.has(`${u.family}:${u.pageIndex}`)) {
      seen.add(`${u.family}:${u.pageIndex}`);
      c.add({ ruleId: 'color.not-cmyk', message: `${u.family} color is not allowed: only CMYK and spot colors`, pageIndex: u.pageIndex, fixable: true });
    }
  }
};

const noXfa: Check = (c) => {
  const f = c.doc.dictOf(c.doc.catalog.get('AcroForm'));
  if (f?.has('XFA')) c.add({ ruleId: 'form.xfa', message: 'The document contains an XFA form', fixable: true });
};

const annotationsPrintable: Check = (c) => {
  pagesOf(c.doc).list().forEach((p, i) => {
    for (const a of c.doc.arrayOf(p.dict.get('Annots')) ?? []) {
      const d = c.doc.dictOf(a);
      if (!d) continue;
      const sub = c.doc.nameOf(d.get('Subtype'));
      if (sub === 'Popup' || sub === 'Link') continue;
      const f = c.doc.numberOf(d.get('F'), 0);
      if (!(f & 4) || f & 3 || f & 32) c.add({ ruleId: 'annot.flags', message: `A ${sub} annotation has flags that violate the printing rules`, pageIndex: i, fixable: true });
      if (['Sound', 'Movie', 'FileAttachment', '3D', 'Screen'].includes(sub ?? '')) c.add({ ruleId: 'annot.forbidden-type', message: `${sub} annotations are not allowed`, pageIndex: i, fixable: true });
      else if (!c.doc.dictOf(d.get('AP'))) c.add({ ruleId: 'annot.no-appearance', message: `A ${sub} annotation has no appearance stream`, pageIndex: i });
    }
  });
};

const pageBoxesOk: Check = (c) => {
  const tree = pagesOf(c.doc);
  tree.list().forEach((p, i) => {
    const hasTrim = p.dict.has('TrimBox') || p.dict.has('ArtBox');
    if (!hasTrim) c.add({ ruleId: 'page.no-trimbox', message: 'Page has neither TrimBox nor ArtBox', pageIndex: i, fixable: true });
    if (p.dict.has('TrimBox') && p.dict.has('ArtBox')) c.add({ ruleId: 'page.both-boxes', message: 'Page has both TrimBox and ArtBox', pageIndex: i, fixable: true });
  });
};

const pdfXIdentification = (version: string): Check => (c) => {
  const info = c.doc.dictOf(c.doc.trailer.get('Info'));
  const v = info ? c.doc.textOf(info.get('GTS_PDFXVersion')) : undefined;
  const xmp = readXmp(c.doc)?.props['pdfxid:GTS_PDFXVersion'];
  if (v !== version && xmp !== version) c.add({ ruleId: 'pdfx.identification', message: `Not identified as ${version}`, fixable: true });
  if (!info || !c.doc.nameOf(info.get('Trapped'))) c.add({ ruleId: 'pdfx.trapped', message: 'The Trapped key is missing', fixable: true });
};

function maxVersion(v: string): Check {
  return (c) => {
    if (parseFloat(c.doc.report.pdfVersion) > parseFloat(v)) c.add({ ruleId: 'file.version', message: `PDF ${c.doc.report.pdfVersion} is newer than the allowed ${v}`, fixable: true });
  };
}

const noObjectStreams: Check = (c) => {
  // PDF/A-1 and PDF/X-1a predate compressed object streams.
  for (const n of c.doc.objectNumbers()) {
    const e = c.doc.xref.get(n);
    if (e?.type === 'compressed') {
      c.add({ ruleId: 'file.object-streams', message: 'Cross-reference or object streams are not allowed', fixable: true });
      return;
    }
  }
};

const noLzw: Check = (c) => {
  for (const n of c.doc.objectNumbers()) {
    const o = c.doc.getObject(n);
    if (!isStream(o)) continue;
    const f = c.doc.resolve(o.dict.get('Filter'));
    const names = isArr(f) ? f.map((x) => c.doc.nameOf(x)) : [c.doc.nameOf(f)];
    if (names.includes('LZWDecode')) {
      c.add({ ruleId: 'stream.lzw', message: 'LZW compression is not allowed', objectNum: n, fixable: true });
      return;
    }
  }
};

const noJpx: Check = (c) => {
  for (const n of c.doc.objectNumbers()) {
    const o = c.doc.getObject(n);
    if (!isStream(o)) continue;
    const f = c.doc.resolve(o.dict.get('Filter'));
    const names = isArr(f) ? f.map((x) => c.doc.nameOf(x)) : [c.doc.nameOf(f)];
    if (names.includes('JPXDecode')) {
      c.add({ ruleId: 'stream.jpx', message: 'JPEG 2000 compression is not allowed', objectNum: n });
      return;
    }
  }
};

const noOptionalContent: Check = (c) => {
  if (c.doc.catalog.has('OCProperties')) c.add({ ruleId: 'layers.present', message: 'Optional content (layers) is not allowed', fixable: true });
};

const taggedAndLang: Check = (c) => {
  const mark = c.doc.dictOf(c.doc.catalog.get('MarkInfo'));
  if (!mark || c.doc.resolve(mark.get('Marked')) !== true) c.add({ ruleId: 'tags.not-marked', message: 'The document is not marked as tagged', fixable: true });
  if (!c.doc.catalog.has('StructTreeRoot')) c.add({ ruleId: 'tags.no-structure', message: 'The document has no logical structure tree', fixable: true });
  if (!c.doc.textOf(c.doc.catalog.get('Lang'))) c.add({ ruleId: 'tags.no-lang', message: 'No document language is set', fixable: true });
};

const titleDisplayed: Check = (c) => {
  const x = readXmp(c.doc);
  if (!x?.props['dc:title']) c.add({ ruleId: 'ua.no-title', message: 'XMP has no dc:title', fixable: true });
  const vp = c.doc.dictOf(c.doc.catalog.get('ViewerPreferences'));
  if (!vp || c.doc.resolve(vp.get('DisplayDocTitle')) !== true) c.add({ ruleId: 'ua.display-title', message: 'The viewer is not set to display the document title', fixable: true });
};

const pdfuaIdentified: Check = (c) => {
  if (readXmp(c.doc)?.props['pdfuaid:part'] !== '1') c.add({ ruleId: 'ua.identification', message: 'XMP does not identify the file as PDF/UA-1', fixable: true });
};

const annotationsTagged: Check = (c) => {
  pagesOf(c.doc).list().forEach((p, i) => {
    const annots = c.doc.arrayOf(p.dict.get('Annots')) ?? [];
    for (const a of annots) {
      const d = c.doc.dictOf(a);
      if (!d) continue;
      if (c.doc.nameOf(d.get('Subtype')) === 'Popup') continue;
      if (!d.has('StructParent')) c.add({ ruleId: 'ua.annot-untagged', message: `A ${c.doc.nameOf(d.get('Subtype'))} annotation is not in the structure tree`, pageIndex: i });
      if (!d.has('Contents') && !d.has('TU') && !d.has('Alt')) {
        const sub = c.doc.nameOf(d.get('Subtype'));
        if (sub !== 'Widget' || !d.has('T')) c.add({ ruleId: 'ua.annot-no-description', message: `A ${sub} annotation has no description`, pageIndex: i });
      }
    }
    if (annots.length && c.doc.nameOf(p.dict.get('Tabs')) !== 'S') c.add({ ruleId: 'ua.tab-order', message: 'Tab order does not follow document structure', pageIndex: i, fixable: true });
  });
};

const contentMarked: Check = (c) => {
  c.pageItems.forEach((items, i) => {
    const loose = items.filter((x) => !(x as { artifact?: boolean }).artifact && (x as { mcid?: number }).mcid === undefined);
    if (loose.length) c.add({ ruleId: 'ua.content-not-tagged', message: `${loose.length} item(s) drawn on the page are neither tagged nor marked as artifacts`, pageIndex: i });
  });
};

// ------------------------------------------------------------------ profiles

export interface PreflightProfile {
  id: string;
  name: string;
  group: 'PDF/A' | 'PDF/X' | 'PDF/E' | 'PDF/UA' | 'PDF/VT' | 'General';
  description: string;
  checks: Check[];
  warnings?: Check[];
  limitations?: string[];
}

const A_LIMITS = ['Tested against veraPDF, the reference validator, on real files. Rules it does not implement here include how complete an extension schema is, and whether alternate text is any good, so use a certified validator for archival validation.'];

/** The rules shared with the repair code, so what gets fixed and what gets checked are the same thing. */
const conforming = (target: ConformTarget): Check => (c) => {
  for (const f of checkConformance(c.doc, target)) c.add({ ruleId: f.ruleId, message: f.message, pageIndex: f.pageIndex, fixable: f.fixable });
};

const pdfa = (part: 1 | 2 | 3 | 4, conformance: 'A' | 'B' | 'U', ...more: Check[]): Check[] => [hasFileId, hasXmp, xmpMatchesInfo, pdfaConformanceDeclared(part, conformance), conforming({ part, conformance }), ...more];

export const PROFILES: PreflightProfile[] = [
  { id: 'pdfa-1b', name: 'PDF/A-1b', group: 'PDF/A', description: 'ISO 19005-1 basic conformance: long-term visual preservation', checks: pdfa(1, 'B', noTransparency, noObjectStreams, noLzw, maxVersion('1.4')), limitations: A_LIMITS },
  { id: 'pdfa-1a', name: 'PDF/A-1a', group: 'PDF/A', description: 'ISO 19005-1 accessible conformance: 1b plus tagged structure and Unicode', checks: pdfa(1, 'A', noTransparency, noObjectStreams, noLzw, maxVersion('1.4'), taggedAndLang), limitations: A_LIMITS },
  { id: 'pdfa-2b', name: 'PDF/A-2b', group: 'PDF/A', description: 'ISO 19005-2 basic conformance: allows transparency, JPEG 2000, layers', checks: pdfa(2, 'B', noLzw, maxVersion('1.7')), limitations: A_LIMITS },
  { id: 'pdfa-2u', name: 'PDF/A-2u', group: 'PDF/A', description: 'ISO 19005-2 with Unicode text', checks: pdfa(2, 'U', noLzw, maxVersion('1.7')), limitations: A_LIMITS },
  { id: 'pdfa-2a', name: 'PDF/A-2a', group: 'PDF/A', description: 'ISO 19005-2 accessible conformance', checks: pdfa(2, 'A', noLzw, taggedAndLang, maxVersion('1.7')), limitations: A_LIMITS },
  { id: 'pdfa-3b', name: 'PDF/A-3b', group: 'PDF/A', description: 'ISO 19005-3: as 2b, and any file may be embedded', checks: pdfa(3, 'B', noLzw, maxVersion('1.7')), limitations: A_LIMITS },
  { id: 'pdfa-3u', name: 'PDF/A-3u', group: 'PDF/A', description: 'ISO 19005-3 with Unicode text', checks: pdfa(3, 'U', noLzw, maxVersion('1.7')), limitations: A_LIMITS },
  { id: 'pdfa-3a', name: 'PDF/A-3a', group: 'PDF/A', description: 'ISO 19005-3 accessible conformance', checks: pdfa(3, 'A', noLzw, taggedAndLang, maxVersion('1.7')), limitations: A_LIMITS },
  { id: 'pdfa-4', name: 'PDF/A-4', group: 'PDF/A', description: 'ISO 19005-4, based on PDF 2.0', checks: [noEncryption, hasFileId, hasXmp, noJavaScript, allFontsEmbedded, noXfa, pdfaConformanceDeclared(4), annotationsPrintable], limitations: A_LIMITS },
  { id: 'pdfx-1a', name: 'PDF/X-1a:2001', group: 'PDF/X', description: 'Blind exchange: CMYK and spot only, no transparency, all fonts embedded', checks: [noEncryption, hasFileId, allFontsEmbedded, noTransparency, outputIntentPresent, pageBoxesOk, noAnnotationsOnPage, pdfXIdentification('PDF/X-1:2001'), noCmykProhibitedRgb, noLzw, noJpx, noJavaScript, noForbiddenActions, noOptionalContent, noObjectStreams, maxVersion('1.3')], limitations: ['Trap state and halftone rules are not evaluated.'] },
  { id: 'pdfx-3', name: 'PDF/X-3:2002', group: 'PDF/X', description: 'Color-managed exchange with ICC data', checks: [noEncryption, hasFileId, allFontsEmbedded, noTransparency, outputIntentPresent, pageBoxesOk, noAnnotationsOnPage, pdfXIdentification('PDF/X-3:2002'), noLzw, noJpx, noJavaScript, noForbiddenActions, noOptionalContent, noObjectStreams, maxVersion('1.3')], limitations: ['Trap state and halftone rules are not evaluated.'] },
  { id: 'pdfx-4', name: 'PDF/X-4', group: 'PDF/X', description: 'Modern exchange: live transparency, layers, ICC workflows', checks: [noEncryption, hasFileId, hasXmp, allFontsEmbedded, outputIntentPresent, pageBoxesOk, noAnnotationsOnPage, pdfXIdentification('PDF/X-4'), noJavaScript, noForbiddenActions, maxVersion('1.6')] },
  { id: 'pdfe-1', name: 'PDF/E-1', group: 'PDF/E', description: 'ISO 24517-1: engineering document exchange', checks: [hasFileId, hasXmp, allFontsEmbedded, noJavaScript, noForbiddenActions, noXfa] },
  { id: 'pdfua-1', name: 'PDF/UA-1', group: 'PDF/UA', description: 'ISO 14289-1: universal accessibility', checks: [hasXmp, taggedAndLang, titleDisplayed, pdfuaIdentified, annotationsTagged, contentMarked, conforming({ ua: true })], limitations: ['Whether tags mean the right thing (alternate text quality, reading order, what is a heading) needs a person, as the standard itself says.'] },
  { id: 'pdfvt-1', name: 'PDF/VT-1', group: 'PDF/VT', description: 'ISO 16612-2: variable and transactional printing', checks: [noEncryption, hasFileId, hasXmp, allFontsEmbedded, outputIntentPresent, pageBoxesOk, noJavaScript], limitations: ['DPart structure is not validated.'] },
  { id: 'web', name: 'Web and mobile readiness', group: 'General', description: 'Fonts, Unicode text, image weight, and whether it opens fast', checks: [fontsHaveUnicode, hasXmp, hasFileId] },
  { id: 'syntax', name: 'Basic syntax check', group: 'General', description: 'File structure and integrity problems', checks: [hasFileId, (c) => {
    if (c.doc.report.recovered) c.add({ ruleId: 'file.damaged', message: 'The file was damaged and had to be repaired on open', fixable: true });
    for (const w of c.doc.report.warnings) c.add({ ruleId: 'file.warning', severity: 'warning', message: w });
  }] },
];

// ------------------------------------------------------------------ running

function collect(doc: PdfDocument, maxPages: number): Pick<Ctx, 'pageItems' | 'colorSpacesUsed' | 'transparencyPages' | 'overprintUsed' | 'gsWithTransparency'> {
  const tree = pagesOf(doc);
  const pageItems: ContentItem[][] = [];
  const colorSpacesUsed: Ctx['colorSpacesUsed'] = [];
  const transparencyPages = new Set<number>();
  let overprintUsed = false;
  const n = Math.min(tree.count, maxPages);
  for (let i = 0; i < n; i++) {
    const page = tree.page(i).dict;
    const seen = new Set<string>();
    const note = (cs: ColorSpaceInfo | undefined, forImage = false): void => {
      if (!cs) return;
      const key = `${cs.family}${forImage ? ':i' : ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      colorSpacesUsed.push({ family: cs.family, pageIndex: i, icc: cs.iccRef, forImage });
      if (cs.base && cs.family !== 'ICCBased') note(cs.base, forImage);
    };
    const items: ContentItem[] = [];
    if (doc.dictOf(page.get('Group'))) transparencyPages.add(i);
    const interp = new ContentInterpreter(doc, {
      text(r) {
        items.push(r);
        if (r.renderMode !== 3) {
          note(r.fill.space);
          if (r.renderMode === 1 || r.renderMode === 2) note(r.stroke.space);
        }
        if (r.state.fillAlpha < 1 || r.state.blendMode !== 'Normal' || r.state.softMask) transparencyPages.add(i);
        if (r.state.overprintFill) overprintUsed = true;
      },
      image(im) {
        items.push(im);
        if (im.stream && !im.isMask) {
          const cs = im.stream.dict.get('ColorSpace');
          if (cs !== undefined) note(parseColorSpace(doc, cs, im.scope.resources), true);
          if (im.stream.dict.has('SMask')) transparencyPages.add(i);
        } else if (im.inline) {
          const cs = im.inline.dict.get('ColorSpace');
          if (cs !== undefined) note(parseColorSpace(doc, cs, im.scope.resources), true);
        }
        if (im.state.fillAlpha < 1 || im.state.softMask || im.state.blendMode !== 'Normal') transparencyPages.add(i);
      },
      path(p) {
        if (p.isClipOnly) return;
        items.push(p);
        if (p.fill) note(p.fillColor.space);
        if (p.stroke) note(p.strokeColor.space);
        // A gradient used as a color is in a color space of its own.
        for (const color of [p.fill ? p.fillColor : null, p.stroke ? p.strokeColor : null]) {
          if (!color?.pattern) continue;
          const pattern = doc.resolve(doc.dictOf(p.scope.resources.get('Pattern'))?.get(color.pattern));
          const shading = doc.resolve((isStream(pattern) ? pattern.dict : doc.dictOf(pattern))?.get('Shading'));
          const dict = isStream(shading) ? shading.dict : doc.dictOf(shading);
          if (dict?.has('ColorSpace')) note(parseColorSpace(doc, dict.get('ColorSpace'), p.scope.resources));
        }
        if ((p.fill && p.state.fillAlpha < 1) || (p.stroke && p.state.strokeAlpha < 1) || p.state.blendMode !== 'Normal' || p.state.softMask) transparencyPages.add(i);
        if (p.state.overprintFill || p.state.overprintStroke) overprintUsed = true;
      },
      shading(s) {
        items.push(s);
        const shading = doc.resolve(doc.dictOf(s.scope.resources.get('Shading'))?.get(s.name ?? ''));
        const dict = isStream(shading) ? shading.dict : doc.dictOf(shading);
        if (dict?.has('ColorSpace')) note(parseColorSpace(doc, dict.get('ColorSpace'), s.scope.resources));
      },
      form(f) {
        if (f.hasTransparencyGroup) transparencyPages.add(i);
      },
    });
    try {
      interp.runPage(page);
    } catch {
      /* A page that cannot be read is reported by the syntax rules. */
    }
    pageItems.push(items);
  }
  return { pageItems, colorSpacesUsed, transparencyPages, overprintUsed, gsWithTransparency: transparencyPages.size > 0 };
}

export function runPreflight(doc: PdfDocument, profileId: string, opts: { maxPages?: number } = {}): PreflightResult {
  const profile = PROFILES.find((p) => p.id === profileId);
  if (!profile) throw new Error(`Unknown preflight profile: ${profileId}`);
  const t0 = Date.now();
  doc.loadAll();
  const findings: PreflightFinding[] = [];
  const seen = new Set<string>();
  const ctx: Ctx = {
    doc,
    add: (f) => {
      const key = `${f.ruleId}|${f.message}|${f.pageIndex ?? ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      findings.push({ severity: 'error', ...f });
    },
    ...collect(doc, opts.maxPages ?? 100000),
  };
  for (const c of profile.checks) {
    try {
      c(ctx);
    } catch (e) {
      findings.push({ ruleId: 'internal', severity: 'warning', message: `A check could not complete: ${(e as Error).message}` });
    }
  }
  const summary = { error: 0, warning: 0, info: 0 };
  for (const f of findings) summary[f.severity]++;
  return { profile: profile.name, passed: summary.error === 0, findings, summary, pagesChecked: ctx.pageItems.length, durationMs: Date.now() - t0, limitations: profile.limitations ?? [] };
}

// ------------------------------------------------------------------ inventory, reports

export interface DocumentInventory {
  fonts: ReturnType<typeof fontInventory>;
  images: Array<{ pageIndex: number; width: number; height: number; ppi: number; colorSpace: string; filter: string }>;
  colorSpaces: Array<{ family: string; pages: number[] }>;
  spotColors: string[];
  transparencyPages: number[];
}

export function documentInventory(doc: PdfDocument): DocumentInventory {
  const tree = pagesOf(doc);
  const images: DocumentInventory['images'] = [];
  const spaces = new Map<string, Set<number>>();
  const spot = new Set<string>();
  const transparency = new Set<number>();
  tree.list().forEach((p, i) => {
    const content = analyzePage(doc, p.dict);
    const note = (cs: ColorSpaceInfo): void => {
      const s = spaces.get(cs.family) ?? new Set<number>();
      s.add(i);
      spaces.set(cs.family, s);
      if (cs.colorants) for (const c of cs.colorants) if (c !== 'All' && c !== 'None') spot.add(c);
    };
    for (const im of content.images) {
      const d = im.stream?.dict ?? im.inline?.dict;
      if (!d) continue;
      const cs = d.get('ColorSpace') !== undefined ? parseColorSpace(doc, d.get('ColorSpace'), im.scope.resources) : undefined;
      if (cs) note(cs);
      const f = doc.resolve(d.get('Filter'));
      images.push({ pageIndex: i, width: im.pixelWidth, height: im.pixelHeight, ppi: Math.round(im.effectivePpi), colorSpace: cs?.family ?? (im.isMask ? 'Mask' : 'Unknown'), filter: isName(f) ? f.name : isArr(f) ? f.map((x) => doc.nameOf(x)).join('+') : 'None' });
      if (d.has('SMask')) transparency.add(i);
    }
    for (const t of content.texts) {
      note(t.fill.space);
      if (t.state.fillAlpha < 1) transparency.add(i);
    }
    for (const q of content.paths) {
      if (q.fill) note(q.fillColor.space);
      if (q.stroke) note(q.strokeColor.space);
      if (q.state.fillAlpha < 1 || q.state.blendMode !== 'Normal') transparency.add(i);
    }
  });
  return { fonts: fontInventory(doc), images, colorSpaces: [...spaces.entries()].map(([family, pages]) => ({ family, pages: [...pages].sort((a, b) => a - b) })), spotColors: [...spot], transparencyPages: [...transparency].sort((a, b) => a - b) };
}

/** Puts preflight findings on the page as comments, for reviewing in place. */
export function preflightResultToXml(r: PreflightResult): string {
  const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  const items = r.findings.map((f) => `  <finding rule="${esc(f.ruleId)}" severity="${f.severity}"${f.pageIndex !== undefined ? ` page="${f.pageIndex + 1}"` : ''}>${esc(f.message)}</finding>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<preflight profile="${esc(r.profile)}" passed="${r.passed}" pages="${r.pagesChecked}">\n${items.join('\n')}\n</preflight>\n`;
}

// ------------------------------------------------------------------ conversion and fixups

export interface PdfAConversionOptions {
  part?: 1 | 2 | 3;
  conformance?: 'B' | 'U' | 'A';
}

export interface ConversionReport {
  applied: string[];
  remaining: PreflightFinding[];
  passed: boolean;
}

function ensureOutputIntent(doc: PdfDocument, subtype: 'GTS_PDFA1' | 'GTS_PDFX' = 'GTS_PDFA1', iccOverride?: { bytes: Uint8Array; identifier: string; info?: string }): void {
  const existing = doc.arrayOf(doc.catalog.get('OutputIntents'));
  if (existing?.length && !iccOverride) {
    for (const o of existing) {
      const d = doc.dictOf(o);
      if (d) d.set('S', N(subtype));
    }
    return;
  }
  const icc = iccOverride?.bytes ?? srgbIccProfile();
  const n = iccHeaderInfo(icc)?.components ?? 3;
  const stream = newStream(icc, new PdfDict({ N: n }));
  const intent = new PdfDict({
    Type: N('OutputIntent'),
    S: N(subtype),
    OutputConditionIdentifier: Str(iccOverride?.identifier ?? 'sRGB IEC61966-2.1'),
    Info: Str(iccOverride?.info ?? iccOverride?.identifier ?? 'sRGB IEC61966-2.1'),
    DestOutputProfile: doc.alloc(stream),
  });
  doc.catalog.set('OutputIntents', [intent]);
}

/** Repairs what can be repaired automatically, then checks the file as it will exist on disk. */
export function convertToPdfA(doc: PdfDocument, o: PdfAConversionOptions = {}): ConversionReport {
  const part = o.part ?? 2;
  const conf = o.conformance ?? 'B';
  const { applied } = repairConformance(doc, { part, conformance: conf });
  if (part === 1) {
    doc.report.pdfVersion = '1.4';
    doc.catalog.delete('Version');
  }
  syncXmp(doc, { pdfA: { part, conformance: conf }, strict: true });
  applied.push(`declared PDF/A-${part}${conf.toLowerCase()} in XMP`);
  // Judge the file as it will exist on disk, not the in-memory state that produced it.
  const check = runPreflight(PdfDocument.load(saveDocument(doc)), `pdfa-${part}${conf.toLowerCase()}`);
  return { applied, remaining: check.findings, passed: check.passed };
}

/** Replaces non-embedded standard fonts with embedded equivalents from the host's font provider. */
export function embedMissingFonts(doc: PdfDocument): number {
  const provider = getDefaultFontProvider();
  if (!provider) return 0;
  let count = 0;
  const done = new Set<PdfDict>();
  const tree = pagesOf(doc);
  const visitRes = (res: PdfDict | undefined, depth: number): void => {
    if (!res || depth > 12) return;
    const fonts = doc.dictOf(res.get('Font'));
    if (fonts) {
      for (const k of fonts.keys()) {
        const d = doc.dictOf(fonts.get(k));
        if (!d || done.has(d)) continue;
        done.add(d);
        const f = loadFont(doc, d);
        if (!f || f.embedded || f.isType3 || f.isType0) continue;
        const bytes = provider(f.displayName, { bold: f.isBold, italic: f.isItalic });
        if (!bytes) continue;
        // Simple font with a Latin encoding: embed as TrueType with the same character codes.
        count += embedSimpleFont(doc, d, bytes, f.displayName);
      }
    }
    const xo = doc.dictOf(res.get('XObject'));
    if (xo) for (const k of xo.keys()) {
      const s = doc.resolve(xo.get(k));
      if (isStream(s) && doc.nameOf(s.dict.get('Subtype')) === 'Form') visitRes(doc.dictOf(s.dict.get('Resources')), depth + 1);
    }
  };
  for (const p of tree.list()) visitRes(doc.dictOf(tree.inherited(p.dict, 'Resources')), 0);
  return count;
}

function embedSimpleFont(doc: PdfDocument, fontDict: PdfDict, program: Uint8Array, name: string): number {
  const descriptor = new PdfDict({
    Type: N('FontDescriptor'),
    FontName: N(name.replace(/\s+/g, '')),
    Flags: 32,
    FontBBox: [-200, -300, 1200, 1000],
    ItalicAngle: 0,
    Ascent: 905,
    Descent: -212,
    CapHeight: 716,
    StemV: 80,
    FontFile2: doc.alloc(newStream(program, new PdfDict({ Length1: program.length }))),
  });
  fontDict.set('Subtype', N('TrueType'));
  fontDict.set('FontDescriptor', doc.alloc(descriptor));
  if (!fontDict.has('Encoding')) fontDict.set('Encoding', N('WinAnsiEncoding'));
  if (!fontDict.has('Widths')) {
    const f = loadFont(doc, fontDict);
    const widths: number[] = [];
    for (let c = 32; c < 256; c++) widths.push(f?.widthOfCode(c) ?? 500);
    fontDict.set('FirstChar', 32);
    fontDict.set('LastChar', 255);
    fontDict.set('Widths', widths);
  }
  return 1;
}

const PRESS_ANNOTATIONS = new Set(['PrinterMark', 'TrapNet']);

export function convertToPdfX(doc: PdfDocument, version: 'PDF/X-1:2001' | 'PDF/X-3:2002' | 'PDF/X-4', icc?: { bytes: Uint8Array; identifier: string; info?: string }): string[] {
  const applied: string[] = [];
  if (doc.security) {
    doc.pendingSecurity = null;
    applied.push('removed encryption');
  }
  // Nothing may sit on a page for a press but what prints, so what prints joins the page and the rest goes.
  const tree = pagesOf(doc);
  if (tree.list().some((p) => doc.arrayOf(p.dict.get('Annots'))?.some((a) => !PRESS_ANNOTATIONS.has(doc.nameOf(doc.dictOf(a)?.get('Subtype')) ?? '')))) {
    flattenAnnotations(doc, { forPrint: true, includeForms: true, includeLinks: true });
    applied.push('made comments and fields that print part of the page, and removed the rest');
  }
  for (const p of tree.list()) {
    // A box with no area counts as none, which a reader of the rules should not have to work out.
    const media = tree.mediaBox(p.dict);
    p.dict.set('MediaBox', [media.x0, media.y0, media.x1, media.y1]);
    if (!p.dict.has('TrimBox') && !p.dict.has('ArtBox')) {
      const c = tree.cropBox(p.dict);
      p.dict.set('TrimBox', [c.x0, c.y0, c.x1, c.y1]);
      applied.push('set TrimBox from the crop box');
    }
    if (p.dict.has('TrimBox') && p.dict.has('ArtBox')) p.dict.delete('ArtBox');
    // The press works inside the sheet, so a box reaching past it means no more than the part that is on it.
    for (const key of ['TrimBox', 'BleedBox', 'ArtBox'] as const) {
      if (!p.dict.has(key)) continue;
      const b = tree.box(p.dict, key);
      const fitted = { x0: Math.max(b.x0, media.x0), y0: Math.max(b.y0, media.y0), x1: Math.min(b.x1, media.x1), y1: Math.min(b.y1, media.y1) };
      if (fitted.x1 <= fitted.x0 || fitted.y1 <= fitted.y0) p.dict.set(key, [media.x0, media.y0, media.x1, media.y1]);
      else p.dict.set(key, [fitted.x0, fitted.y0, fitted.x1, fitted.y1]);
    }
    if (p.dict.has('AA')) {
      p.dict.delete('AA');
      applied.push('removed actions on pages');
    }
    for (const a of doc.arrayOf(p.dict.get('Annots')) ?? []) {
      const annot = doc.dictOf(a);
      const name = doc.nameOf(doc.dictOf(annot?.get('A'))?.get('S'));
      if (name && FORBIDDEN_ACTIONS.has(name)) {
        annot!.delete('A');
        applied.push('removed actions the standard does not allow');
      }
    }
  }
  const embedded = embedMissingFonts(doc);
  if (embedded) applied.push(`embedded ${embedded} fonts`);
  if (version !== 'PDF/X-4') {
    if (doc.catalog.has('OCProperties')) applied.push('merged layers into the page, without what was hidden');
    flattenLayers(doc);
    for (const n of doc.objectNumbers()) {
      const s = doc.getObject(n);
      if (!isStream(s)) continue;
      const f = doc.resolve(s.dict.get('Filter'));
      const names = isArr(f) ? f.map((x) => doc.nameOf(x)) : [doc.nameOf(f)];
      if (names.includes('LZWDecode') && names.every((x) => x && ['LZWDecode', 'ASCII85Decode', 'ASCIIHexDecode', 'FlateDecode', 'RunLengthDecode'].includes(x))) {
        setStreamData(s, doc.streamData(s));
        applied.push('replaced LZW compression');
      }
    }
  }
  if (version === 'PDF/X-1:2001') {
    // Everything has to be in the inks of the press, and with no profile given, the built-in one says what those look like.
    const converted = convertColors(doc, { target: 'DeviceCMYK', images: true, preserveBlack: true, profile: icc?.bytes ?? cmykIccProfile() });
    if (converted.colorsChanged || converted.imagesChanged) applied.push(`converted ${converted.colorsChanged} colors and ${converted.imagesChanged} images to CMYK`);
    if (cmykAlternates(doc)) applied.push('gave spot inks a look in CMYK');
  }
  // What a press prints on has to be stated, and the only thing known with no profile given is that it is not a screen.
  const generic = { bytes: cmykIccProfile(), identifier: 'Custom', info: 'A generic CMYK profile made by Folio, which stands for no real press' };
  ensureOutputIntent(doc, 'GTS_PDFX', icc ?? (doc.arrayOf(doc.catalog.get('OutputIntents'))?.length ? undefined : generic));
  const info = doc.info;
  info.set('GTS_PDFXVersion', PdfString.fromLatin1(version));
  if (version === 'PDF/X-1:2001') info.set('GTS_PDFXConformance', PdfString.fromLatin1('PDF/X-1a:2001'));
  const trapped = doc.nameOf(info.get('Trapped'));
  if (trapped !== 'True' && trapped !== 'False') info.set('Trapped', N('False'));
  doc.report.pdfVersion = version === 'PDF/X-4' ? '1.6' : '1.3';
  doc.catalog.delete('Version');
  const names = doc.dictOf(doc.catalog.get('Names'));
  if (names?.has('JavaScript')) names.delete('JavaScript');
  syncXmp(doc, { pdfX: version });
  applied.push(`declared ${version}`);
  return [...new Set(applied)];
}

export function convertToPdfUA(doc: PdfDocument, opts: { title?: string; language?: string } = {}): string[] {
  const { applied } = repairConformance(doc, { ua: true });
  const c = doc.catalog;
  const mark = doc.dictOf(c.get('MarkInfo')) ?? new PdfDict();
  mark.set('Marked', true);
  c.set('MarkInfo', mark);
  if (opts.language) c.set('Lang', Str(opts.language));
  else if (!c.has('Lang')) c.set('Lang', Str('en-US'));
  const vp = doc.dictOf(c.get('ViewerPreferences')) ?? new PdfDict();
  vp.set('DisplayDocTitle', true);
  c.set('ViewerPreferences', vp);
  if (opts.title) doc.info.set('Title', Str(opts.title));
  for (const p of pagesOf(doc).list()) if (p.dict.has('Annots')) p.dict.set('Tabs', N('S'));
  syncXmp(doc, { pdfUA: 1 });
  applied.push('declared PDF/UA-1', 'set the document to show its title', 'set tab order to follow structure');
  return applied;
}

