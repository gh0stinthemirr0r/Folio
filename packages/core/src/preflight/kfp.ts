// Preflight profiles in the .kfp form Acrobat keeps them in: a file of conditions, rules, rule sets and profiles, each referring to the
// others by id. What a condition asks is evaluated where Folio can answer it. A rule that asks anything else is listed as not evaluated,
// since saying it passed would not be true.
import { unzipSync } from 'fflate';
import { PdfDict, PdfObject, PdfStream, isName, isStream } from '../objects';
import type { PdfDocument } from '../document';
import { pagesOf } from '../pages';
import { streamBytes } from '../filters';
import { XmlNode, parseXml, xmlChild, xmlChildren, xmlText } from '../xml';
import { ContentItem, PaintColor, analyzePage } from '../content/interpreter';
import { ColorSpaceInfo, parseColorSpace } from '../content/color';
import { readXmp } from '../meta';

export interface KfpAtom {
  group: string;
  token: string;
  operator: string;
  /** What it is compared with: a number, some text, or a list of them. */
  value: number | string | string[] | null;
  tolerance: number;
}

export interface KfpRule {
  id: string;
  name: string;
  /** All of its conditions, or any one of them. */
  any: boolean;
  atoms: KfpAtom[];
}

/** One change a profile can make: what Acrobat calls its features, each with the settings written beside it. */
export interface KfpFixup {
  name: string;
  features: Array<{ feature: string; params: string[] }>;
}

export interface KfpProfile {
  id: string;
  name: string;
  rules: Array<{ rule: KfpRule; severity: 'info' | 'warning' | 'error' }>;
  /** How many changes it can make. */
  fixups: number;
  /** The changes themselves, in the order the profile lists them. */
  fixupSteps: KfpFixup[];
}

export interface KfpFile {
  version: string;
  profiles: KfpProfile[];
}

export interface KfpFinding {
  rule: string;
  severity: 'info' | 'warning' | 'error';
  count: number;
  pages: number[];
}

export interface KfpResult {
  profile: string;
  passed: boolean;
  findings: KfpFinding[];
  evaluated: number;
  notEvaluated: Array<{ rule: string; asks: string[] }>;
  fixupsNotRun: number;
}

const text = (n: XmlNode | undefined): string => (n ? xmlText(n).trim() : '');

/** What people read for a name written as Acrobat keeps them, such as P_6_ConverttoPDFX4 or RR_SomeThing. */
function plainName(name: string): string {
  return name.replace(/^[A-Z]+_(?:\d+_)?/, '') || name;
}

/** Reads a profile file, whether it is the XML or the package it can come in. */
export function readKfp(input: Uint8Array | string): KfpFile {
  let source: string;
  if (typeof input === 'string') source = input;
  else if (input[0] === 0x50 && input[1] === 0x4b) {
    const files = unzipSync(input);
    const name = Object.keys(files).find((n) => /\.kfp$|\.xml$/i.test(n) && new TextDecoder().decode(files[n].subarray(0, 400)).includes('<pdfpreflight'));
    if (!name) throw new Error('This package holds no preflight profile.');
    source = new TextDecoder().decode(files[name]);
  } else source = new TextDecoder().decode(input);
  const root = parseXml(source);
  const top = root.name === 'pdfpreflight' ? root : xmlChild(root, 'pdfpreflight');
  if (!top) throw new Error('This is not a preflight profile file.');
  const pack = xmlChild(top, 'package');
  if (!pack) throw new Error('This is not a preflight profile file.');
  const ids = (n: XmlNode): string[] => ['id1', 'id2', 'id5'].map((k) => text(xmlChild(n, k))).filter(Boolean);

  const conditions = new Map<string, KfpAtom[]>();
  for (const c of xmlChildren(xmlChild(pack, 'conditions') ?? { name: '', attrs: {}, children: [] }, 'condition')) {
    const atoms: KfpAtom[] = [];
    for (const a of xmlChildren(c, 'atom')) {
      const data = xmlChild(a, 'data');
      let value: KfpAtom['value'] = null;
      let tolerance = 0;
      const num = data && xmlChild(data, 'num');
      const str = data && xmlChild(data, 'text');
      const list = data && xmlChild(data, 'list');
      if (num) {
        value = Number(text(xmlChild(num, 'value')));
        tolerance = Number(text(xmlChild(num, 'tolerance'))) || 0;
      } else if (str) value = text(xmlChild(str, 'value'));
      else if (list) value = xmlChildren(list, 'item').map(text);
      atoms.push({ group: text(xmlChild(a, 'group')).replace('Group::', ''), token: text(xmlChild(a, 'token')).replace(/^.*::/, ''), operator: text(xmlChild(a, 'operator')).replace('OP::', ''), value, tolerance });
    }
    for (const id of ids(c)) conditions.set(id, atoms);
  }

  const rules = new Map<string, KfpRule>();
  for (const r of xmlChildren(xmlChild(pack, 'rules') ?? { name: '', attrs: {}, children: [] }, 'rule')) {
    const atoms: KfpAtom[] = [];
    for (const c of xmlChildren(xmlChild(r, 'conditions') ?? { name: '', attrs: {}, children: [] }, 'condition')) atoms.push(...(conditions.get(text(c)) ?? []));
    const rule: KfpRule = { id: text(xmlChild(r, 'id1')), name: plainName(text(xmlChild(r, 'name'))), any: xmlChild(r, 'flags')?.attrs.condition_logic === '1', atoms };
    for (const id of ids(r)) rules.set(id, rule);
  }

  const severities: Array<'info' | 'warning' | 'error'> = ['info', 'info', 'warning', 'error'];
  const sets = new Map<string, KfpProfile['rules']>();
  for (const s of xmlChildren(xmlChild(pack, 'rulesets') ?? { name: '', attrs: {}, children: [] }, 'ruleset')) {
    const list: KfpProfile['rules'] = [];
    for (const r of xmlChildren(xmlChild(s, 'rules') ?? { name: '', attrs: {}, children: [] }, 'rule')) {
      const rule = rules.get(text(r));
      if (rule) list.push({ rule, severity: severities[Number(r.attrs.check_severity ?? 3)] ?? 'error' });
    }
    for (const id of ids(s)) sets.set(id, list);
  }
  const fixupsById = new Map<string, KfpFixup>();
  for (const f of xmlChildren(xmlChild(pack, 'fixups') ?? { name: '', attrs: {}, children: [] }, 'fixup')) {
    const features: KfpFixup['features'] = [];
    for (const c of xmlChildren(xmlChild(f, 'fcfgs') ?? { name: '', attrs: {}, children: [] }, 'fcfg')) {
      const feature = text(xmlChild(c, 'ffeat'));
      if (feature) features.push({ feature, params: xmlChildren(xmlChild(c, 'fparams') ?? { name: '', attrs: {}, children: [] }, 'fparam').map(text) });
    }
    const fixup: KfpFixup = { name: plainName(text(xmlChild(f, 'name'))), features };
    for (const id of ids(f)) fixupsById.set(id, fixup);
  }
  const fixupSets = new Map<string, KfpFixup[]>();
  for (const s of xmlChildren(xmlChild(pack, 'fixupsets') ?? { name: '', attrs: {}, children: [] }, 'fixupset')) {
    const members = xmlChildren(xmlChild(s, 'fixups') ?? { name: '', attrs: {}, children: [] }, 'fixup').map((m) => fixupsById.get(text(m))).filter((m): m is KfpFixup => !!m);
    for (const id of ids(s)) fixupSets.set(id, members);
  }

  const profiles: KfpProfile[] = [];
  for (const p of xmlChildren(xmlChild(pack, 'profiles') ?? { name: '', attrs: {}, children: [] }, 'profile')) {
    const list: KfpProfile['rules'] = [];
    for (const s of xmlChildren(xmlChild(p, 'rulesets') ?? { name: '', attrs: {}, children: [] }, 'ruleset')) list.push(...(sets.get(text(s)) ?? []));
    const steps: KfpFixup[] = [];
    for (const s of xmlChildren(xmlChild(p, 'fixupsets') ?? { name: '', attrs: {}, children: [] }, 'fixupset')) steps.push(...(fixupSets.get(text(s)) ?? []));
    profiles.push({ id: text(xmlChild(p, 'id1')), name: plainName(text(xmlChild(p, 'name'))), rules: list, fixups: steps.length, fixupSteps: steps });
  }
  return { version: top.attrs.version ?? '', profiles };
}

// ------------------------------------------------------------------ what a condition can ask about

/** The answer to a question Folio has no way to answer. */
const UNKNOWN = Symbol('unknown');
type Answer = number | string | boolean | string[] | null | typeof UNKNOWN;

interface Where {
  doc: PdfDocument;
  size: number;
  pageIndex?: number;
  page?: PdfDict;
  items?: ContentItem[];
  item?: ContentItem;
  color?: PaintColor;
  stroke?: boolean;
  annot?: PdfDict;
  field?: PdfDict;
}

const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-4;

function cmykOf(c: PaintColor | undefined): number[] | null {
  if (!c?.space) return null;
  if (c.space.family === 'DeviceCMYK' || (c.space.family === 'ICCBased' && c.space.components === 4)) return c.comps;
  return null;
}

function isWhite(c: PaintColor | undefined): boolean {
  if (!c?.space) return false;
  const f = c.space.family;
  if (f === 'DeviceGray' || f === 'CalGray' || (f === 'ICCBased' && c.space.components === 1)) return near(c.comps[0], 1);
  if (f === 'DeviceRGB' || f === 'CalRGB' || (f === 'ICCBased' && c.space.components === 3)) return c.comps.every((v) => near(v, 1));
  const cmyk = cmykOf(c);
  if (cmyk) return cmyk.every((v) => near(v, 0));
  return f === 'Separation' || f === 'DeviceN' ? c.comps.every((v) => near(v, 0)) : false;
}

function isBlack100(c: PaintColor | undefined): boolean {
  if (!c?.space) return false;
  const cmyk = cmykOf(c);
  if (cmyk) return near(cmyk[0], 0) && near(cmyk[1], 0) && near(cmyk[2], 0) && near(cmyk[3], 1);
  return c.space.family === 'DeviceGray' ? near(c.comps[0], 0) : c.space.family === 'Separation' && c.space.colorants?.[0] === 'Black' && near(c.comps[0], 1);
}

function usesBlackOnly(c: PaintColor | undefined): boolean {
  if (!c?.space) return false;
  const cmyk = cmykOf(c);
  if (cmyk) return near(cmyk[0], 0) && near(cmyk[1], 0) && near(cmyk[2], 0) && cmyk[3] > 0;
  return c.space.family === 'DeviceGray' ? c.comps[0] < 1 : c.space.family === 'Separation' && c.space.colorants?.[0] === 'Black';
}

function spotNames(sp: ColorSpaceInfo | undefined): string[] {
  if (!sp) return [];
  if (sp.family === 'Separation' || sp.family === 'DeviceN') return (sp.colorants ?? []).filter((n) => n !== 'None');
  if (sp.family === 'Indexed') return spotNames(sp.base);
  return [];
}

const PROCESS = new Set(['Cyan', 'Magenta', 'Yellow', 'Black']);

function isSpot(sp: ColorSpaceInfo | undefined): boolean {
  return spotNames(sp).some((n) => !PROCESS.has(n) && n !== 'All');
}

function spaceOfImage(w: Where): ColorSpaceInfo | undefined {
  const item = w.item;
  if (item?.kind !== 'image' || !item.stream || item.isMask) return undefined;
  const cs = item.stream.dict.get('ColorSpace');
  if (cs === undefined) return undefined;
  try {
    return parseColorSpace(w.doc, cs, item.scope.resources);
  } catch {
    return undefined;
  }
}

function colorAnswer(token: string, w: Where): Answer {
  const space = w.color?.space ?? spaceOfImage(w);
  if (!space) return token.startsWith('is') || token.startsWith('Object') || token.startsWith('has') || token.startsWith('Uses') ? false : null;
  const f = space.family;
  const cmyk = cmykOf(w.color);
  const comps = w.color?.comps ?? [];
  switch (token) {
    case 'isDeviceCMYK':
      return f === 'DeviceCMYK';
    case 'isDeviceRGB':
      return f === 'DeviceRGB';
    case 'isDeviceGray':
      return f === 'DeviceGray';
    case 'isDeviceN':
    case 'UsesNChannColor':
      return f === 'DeviceN';
    case 'IsSeparaColorSpace':
      return f === 'Separation';
    case 'isPattern':
      return f === 'Pattern';
    case 'isLabColorSpace':
      return f === 'Lab';
    case 'isCalColorSpace':
      return f === 'CalGray' || f === 'CalRGB';
    case 'isICCBasedColorSpace':
      return f === 'ICCBased';
    case 'isCIEBasedColorSpace':
      return f === 'Lab' || f === 'CalGray' || f === 'CalRGB' || f === 'ICCBased';
    case 'UsesICCbasedCMYK':
      return f === 'ICCBased' && space.components === 4;
    case 'UsesICCbasedRGB':
      return f === 'ICCBased' && space.components === 3;
    case 'isSpotColor':
      return isSpot(space);
    case 'isRegistrationColor':
      return spotNames(space).includes('All');
    case 'SpotColorName':
      return spotNames(space);
    case 'SpotColorNameHasPantoneSuffix':
      return spotNames(space).some((n) => /\b(C|U|M|CV|CVC|CVU|CVP|EC|UP|TCX|TPX)$/.test(n) && /pantone/i.test(n));
    case 'hasProcessColorAsSeparation':
      return f === 'Separation' && PROCESS.has(space.colorants?.[0] ?? '');
    case 'hasProcessColorsAsDeviceN':
      return f === 'DeviceN' && (space.colorants ?? []).some((n) => PROCESS.has(n));
    case 'AltBaseColorSpaceName':
    case 'BaseColorSpaceName':
      return space.base?.family ?? null;
    case 'DirectColorSpaceName':
      return f;
    case 'NrOfComponents':
      return space.components;
    case 'NumberOfNonZeroComponents':
      return comps.filter((v) => !near(v, 0)).length;
    case 'NumberOfNonZeroCMYKComponents':
      return cmyk ? cmyk.filter((v) => !near(v, 0)).length : 0;
    case 'ObjectIsWhite':
      return isWhite(w.color);
    case 'ObjectIs100_Black':
      return isBlack100(w.color);
    case 'ObjectUsesBlackOnly':
      return usesBlackOnly(w.color);
    case 'ObjectUsesBlackWithAPercenOf':
      if (cmyk && near(cmyk[0], 0) && near(cmyk[1], 0) && near(cmyk[2], 0)) return cmyk[3] * 100;
      return f === 'DeviceGray' ? (1 - comps[0]) * 100 : null;
    case 'BlackObjUsesCMYwithAPercentageOf':
      return cmyk && near(cmyk[3], 1) ? Math.max(cmyk[0], cmyk[1], cmyk[2]) * 100 : null;
    case 'ObjUsesCMYwithAPercentageOf':
      return cmyk ? Math.max(cmyk[0], cmyk[1], cmyk[2]) * 100 : null;
    case 'ObjectHasNonZeroValuesAndLowe': {
      const lit = comps.filter((v) => !near(v, 0));
      return lit.length ? Math.min(...lit) * 100 : null;
    }
    case 'ObjectUsesCMYKOnly_noSpotColo':
      return !!cmyk;
    case 'ObjectUsesCMYKOrSpotColorsOnl':
      return !!cmyk || isSpot(space) || f === 'DeviceGray';
    case 'ObjectUsesSpotColor_Only_noCM':
      return isSpot(space);
    default:
      return UNKNOWN;
  }
}

function inkOf(c: PaintColor | undefined): number | null {
  if (!c?.space) return null;
  const f = c.space.family;
  if (f === 'DeviceGray') return (1 - c.comps[0]) * 100;
  if (f === 'DeviceCMYK' || f === 'Separation' || f === 'DeviceN' || (f === 'ICCBased' && c.space.components === 4)) return c.comps.reduce((a, b) => a + b, 0) * 100;
  return null;
}

function filtersOf(w: Where, s: PdfStream): string[] {
  const f = w.doc.resolve(s.dict.get('Filter'));
  if (isName(f)) return [f.name];
  return Array.isArray(f) ? f.map((x) => w.doc.resolve(x)).filter((x) => isName(x)).map((x) => (x as { name: string }).name) : [];
}

function imageAnswer(token: string, w: Where): Answer {
  const item = w.item;
  if (item?.kind !== 'image') return token === 'ImageIsNotValid' || token.startsWith('has') || token.startsWith('Has') ? false : null;
  const d = item.stream?.dict;
  switch (token) {
    case 'Resolution':
      return item.effectivePpi;
    case 'Width':
      return item.pixelWidth;
    case 'Height':
      return item.pixelHeight;
    case 'BitsPerColourComponent':
      return item.isMask ? 1 : w.doc.numberOf(d?.get('BitsPerComponent')) ?? 8;
    case 'CompressionFilter':
      return item.stream ? filtersOf(w, item.stream) : [];
    case 'isCompressed':
      return item.stream ? filtersOf(w, item.stream).some((n) => !/^ASCII/.test(n)) : false;
    case 'HasSMaskEntry':
      return !!d?.has('SMask');
    case 'hasAltImage':
      return !!d?.has('Alternates');
    case 'hasOPIInfo':
      return !!d?.has('OPI');
    case 'InterpEntryIsSetTo':
      return w.doc.resolve(d?.get('Interpolate')) === true;
    case 'ImageIsNotValid':
      return false;
    default:
      return UNKNOWN;
  }
}

function fontAnswer(token: string, w: Where): Answer {
  const item = w.item;
  if (item?.kind !== 'text') return token === 'BaseFontName' ? null : false;
  const font = item.font;
  const dict = font.dict;
  const subtype = w.doc.nameOf(dict.get('Subtype'));
  switch (token) {
    case 'isEmbedded':
      return font.embedded;
    case 'isSubset':
      return font.isSubset;
    case 'BaseFontName':
      return font.displayName;
    case 'FontTypeIsCID':
      return subtype === 'Type0';
    case 'FontTypeIsTrueType':
      return subtype === 'TrueType';
    case 'FontTypeIsType3':
      return subtype === 'Type3';
    case 'FontTypeIsMultipMasterType1':
      return subtype === 'MMType1';
    case 'FontTypeIsOpenType': {
      const descriptor = w.doc.dictOf(dict.get('FontDescriptor'));
      const file = descriptor ? w.doc.resolve(descriptor.get('FontFile3')) : undefined;
      return isStream(file) && w.doc.nameOf(file.dict.get('Subtype')) === 'OpenType';
    }
    case 'AllTextCanBeMappedToUnicode':
      return dict.has('ToUnicode') || !/�/.test(item.text);
    case 'FlagKeyisSympolic': {
      const descriptor = w.doc.dictOf(dict.get('FontDescriptor'));
      return ((w.doc.numberOf(descriptor?.get('Flags')) ?? 0) & 4) !== 0;
    }
    case 'FontIsNotValid':
      return false;
    default:
      return UNKNOWN;
  }
}

function textAnswer(token: string, w: Where): Answer {
  const item = w.item;
  if (item?.kind !== 'text') return token === 'Textsize' || token === 'TextRenderMode' || token === 'EffectiveTextxHeight_mm' ? null : false;
  const mode = item.renderMode;
  switch (token) {
    case 'Textsize':
      return item.renderedSize;
    case 'TextRenderMode':
      return mode;
    case 'TextIsStroked':
      return mode === 1 || mode === 2 || mode === 5 || mode === 6;
    case 'TextIsFilledAndStroked':
      return mode === 2 || mode === 6;
    case 'TextIsUsedAsClippiPath':
      return mode >= 4;
    case 'TextIsNotRenderAndNotUsedAsCl':
      return mode === 3;
    case 'GlyphIsWhitespace':
      return !item.text.trim();
    case 'GlyphHasContour':
      return !!item.text.trim();
    case 'TextIsSlanted': {
      const t = item.trm;
      const dot = t[0] * t[2] + t[1] * t[3];
      return Math.abs(dot) > 1e-3 * Math.abs(t[0] * t[3] - t[1] * t[2]);
    }
    default:
      return UNKNOWN;
  }
}

/** A page's box. Only some kinds come down from the page's parents. */
function boxOf(doc: PdfDocument, page: PdfDict, key: string): PdfObject | undefined {
  return key === 'MediaBox' || key === 'CropBox' ? pagesOf(doc).inherited(page, key) : page.get(key);
}

function shapeAnswer(token: string, w: Where): Answer {
  const item = w.item;
  const kind = item?.kind;
  const box = item && item.kind !== 'shading' ? item.bbox : item?.bbox ?? null;
  const tree = w.page ? pagesOf(w.doc) : null;
  const media = w.page && tree ? tree.mediaBox(w.page) : null;
  const named = (key: string): { x0: number; y0: number; x1: number; y1: number } | null => {
    const r = w.page ? w.doc.arrayOf(boxOf(w.doc, w.page, key)) : null;
    return r && r.length === 4 ? { x0: Math.min(Number(w.doc.resolve(r[0])), Number(w.doc.resolve(r[2]))), y0: Math.min(Number(w.doc.resolve(r[1])), Number(w.doc.resolve(r[3]))), x1: Math.max(Number(w.doc.resolve(r[0])), Number(w.doc.resolve(r[2]))), y1: Math.max(Number(w.doc.resolve(r[1])), Number(w.doc.resolve(r[3]))) } : null;
  };
  const outside = (r: { x0: number; y0: number; x1: number; y1: number } | null): boolean => !!box && !!r && (box.x1 < r.x0 || box.x0 > r.x1 || box.y1 < r.y0 || box.y0 > r.y1);
  switch (token) {
    case 'IsAnyPageObject':
      return !!item;
    case 'IsText':
      return kind === 'text';
    case 'IsImage':
      return kind === 'image';
    case 'IsImageMask':
      return kind === 'image' && item!.isMask;
    case 'IsBitmapImage': {
      if (kind !== 'image' || item!.isMask) return false;
      return (w.doc.numberOf(item!.stream?.dict.get('BitsPerComponent')) ?? 8) === 1;
    }
    case 'IsBitmapImageOrImageMask':
      return kind === 'image' && (item!.isMask || (w.doc.numberOf(item!.stream?.dict.get('BitsPerComponent')) ?? 8) === 1);
    case 'IsGrayscImage':
    case 'IsColorImage':
    case 'IsDuotonImage': {
      if (kind !== 'image' || item!.isMask) return false;
      const sp = spaceOfImage(w);
      const family = sp?.family === 'Indexed' ? sp.base?.family : sp?.family;
      const comps = sp?.family === 'Indexed' ? sp.base?.components : sp?.components;
      if (token === 'IsDuotonImage') return family === 'DeviceN' && comps === 2;
      return token === 'IsGrayscImage' ? comps === 1 && (w.doc.numberOf(item!.stream?.dict.get('BitsPerComponent')) ?? 8) > 1 : (comps ?? 0) > 1;
    }
    case 'IsFilledArea':
      return kind === 'path' && item!.fill;
    case 'IsLine':
      return kind === 'path' && item!.stroke;
    case 'IsVectorObject':
      return kind === 'path' || kind === 'shading';
    case 'IsSmoothShade':
      return kind === 'shading';
    case 'NumberOfNodesInPath':
      return kind === 'path' ? item!.segments.filter((s) => s.type !== 'h').length : null;
    case 'ObjectIsOutsidMediaBox':
      return outside(media);
    case 'ObjectIsOutsidBleedBox':
      return outside(named('BleedBox') ?? named('CropBox') ?? media);
    case 'ObjectIsInsideTrimBoAndArtBox': {
      const inner = named('TrimBox') ?? named('ArtBox');
      return !!box && !!inner && box.x0 >= inner.x0 && box.y0 >= inner.y0 && box.x1 <= inner.x1 && box.y1 <= inner.y1;
    }
    case 'SmallestDistFromTrimBox': {
      const trim = named('TrimBox');
      if (!trim || !box) return null;
      return Math.min(Math.abs(box.x0 - trim.x0), Math.abs(box.x1 - trim.x0), Math.abs(box.x0 - trim.x1), Math.abs(box.x1 - trim.x1), Math.abs(box.y0 - trim.y0), Math.abs(box.y1 - trim.y0), Math.abs(box.y0 - trim.y1), Math.abs(box.y1 - trim.y1));
    }
    default:
      return UNKNOWN;
  }
}

function stateAnswer(group: string, token: string, w: Where): Answer {
  const item = w.item;
  const state = item?.state;
  if (!state) return typeof token === 'string' && /^(is|Has|Belongs)/.test(token) ? false : null;
  const fill = w.color && !w.stroke ? w.color : item.kind === 'path' ? item.fillColor : item.kind === 'text' ? item.fill : undefined;
  const stroke = w.stroke ? w.color : item.kind === 'path' ? item.strokeColor : item.kind === 'text' ? item.stroke : undefined;
  const strokes = item.kind === 'path' ? item.stroke : item.kind === 'text' ? [1, 2, 5, 6].includes(item.renderMode) : false;
  const fills = item.kind === 'path' ? item.fill : item.kind === 'text' ? [0, 2, 4, 6].includes(item.renderMode) : item.kind === 'image';
  switch (`${group}:${token}`) {
    case 'CSGST_F:isOverPrintEnabledFill':
      return state.overprintFill && fills;
    case 'CSGST_S:isOverPrintEnabledStroke':
      return state.overprintStroke && strokes;
    case 'CSGST_F:TotalAmountOfInk':
      return fills ? inkOf(fill) : null;
    case 'CSGST_S:TotalAmountOfInk':
      return strokes ? inkOf(stroke) : null;
    case 'CSGST_F:NumberOfColoraWhichAreNonZero':
      return fills && fill ? fill.comps.filter((v) => !near(v, 0)).length : null;
    case 'CSGST_S:NumberOfColoraWhichAreNonZero':
      return strokes && stroke ? stroke.comps.filter((v) => !near(v, 0)).length : null;
    case 'CSGST_S:LineWidth':
    case 'CSGST_S:LineWidthColorIndependent':
      return strokes && item.kind === 'path' ? item.pageLineWidth : null;
    case 'CSGST_F:ConstantAlphaFill':
      return state.fillAlpha;
    case 'CSGST_S:ConstantAlphaStroke':
      return state.strokeAlpha;
    case 'CSGST_G:HasTransparency':
      return state.fillAlpha < 1 || state.strokeAlpha < 1 || state.softMask || !['Normal', 'Compatible'].includes(state.blendMode);
    case 'CSGST_G:HasNullTransparency':
      return state.fillAlpha === 0 && state.strokeAlpha === 0;
    case 'CSGST_G:BlendMode':
      return state.blendMode;
    case 'CSGST_G:HasSMaskEntry':
      return state.softMask;
    case 'CSGST_G:RenderingIntent':
      return state.renderingIntent;
    case 'CSGST_G:BlendColorSpace': {
      const group = w.page ? w.doc.dictOf(w.page.get('Group')) : undefined;
      const cs = group ? w.doc.resolve(group.get('CS')) : undefined;
      if (isName(cs)) return cs.name;
      return Array.isArray(cs) && isName(w.doc.resolve(cs[0])) ? (w.doc.resolve(cs[0]) as { name: string }).name : null;
    }
    default:
      return UNKNOWN;
  }
}

function pageAnswer(token: string, w: Where): Answer {
  const { doc, page, pageIndex } = w;
  if (!page || pageIndex === undefined) return UNKNOWN;
  const tree = pagesOf(doc);
  const has = (k: string): boolean => boxOf(doc, page, k) !== undefined;
  const visible = (w.items ?? []).filter((x) => !(x.kind === 'path' && x.isClipOnly));
  const box = (k: string): number[] | null => {
    const r = doc.arrayOf(boxOf(doc, page, k));
    return r && r.length === 4 ? r.map((v) => Number(doc.resolve(v))) : null;
  };
  switch (token) {
    case 'HasCropBox':
      return has('CropBox');
    case 'HasArtBox':
      return has('ArtBox');
    case 'HasTrimBox':
      return has('TrimBox');
    case 'HasMediaBox':
      return has('MediaBox');
    case 'CropBoIsSameAsMediaBox': {
      const a = box('CropBox');
      const b = box('MediaBox');
      return !a || (!!b && a.every((v, i) => near(v, b[i])));
    }
    case 'BoxesNestedProperly': {
      const media = box('MediaBox');
      if (!media) return false;
      const inside = (r: number[] | null, o: number[] | null): boolean => !r || !o || (r[0] >= o[0] - 1e-3 && r[1] >= o[1] - 1e-3 && r[2] <= o[2] + 1e-3 && r[3] <= o[3] + 1e-3);
      return inside(box('CropBox'), media) && inside(box('BleedBox'), media) && inside(box('TrimBox'), box('BleedBox') ?? media) && inside(box('ArtBox'), box('BleedBox') ?? media);
    }
    case 'IsRotated':
      return (doc.numberOf(tree.inherited(page, 'Rotate')) ?? 0) % 360 !== 0;
    case 'PageIsEmpty':
      return visible.length === 0;
    case 'PageNo':
      return pageIndex + 1;
    case 'PageIsAnOddPage':
      return pageIndex % 2 === 0;
    case 'PageIsAnEvenPage':
      return pageIndex % 2 === 1;
    case 'PageIsScaled':
      return (doc.numberOf(page.get('UserUnit')) ?? 1) !== 1;
    case 'PageHasOnlyOneImage':
      return visible.length === 1 && visible[0].kind === 'image';
    case 'HasPagelevelOI':
      return page.has('OutputIntents');
    case 'HasSeparationInfo':
      return page.has('SeparationInfo');
    case 'HasPrivateIllustratorInfo':
      return page.has('PieceInfo');
    case 'IsContentsStreamCompressed': {
      const c = doc.resolve(page.get('Contents'));
      const first = Array.isArray(c) ? doc.resolve(c[0]) : c;
      return isStream(first) && first.dict.has('Filter');
    }
    case 'TransGroupHasTransObj':
      return page.has('Group') && (w.items ?? []).some((x) => x.state.fillAlpha < 1 || x.state.strokeAlpha < 1 || x.state.softMask || !['Normal', 'Compatible'].includes(x.state.blendMode));
    case 'AspectRatioOfTrimBox': {
      const t = box('TrimBox');
      return t ? Math.abs(t[2] - t[0]) / Math.max(1e-6, Math.abs(t[3] - t[1])) : null;
    }
    default:
      return UNKNOWN;
  }
}

function allObjects(doc: PdfDocument, look: (o: PdfObject) => boolean): boolean {
  for (const num of doc.objectNumbers()) if (look(doc.getObject(num))) return true;
  return false;
}

function docAnswer(token: string, w: Where): Answer {
  const { doc, size } = w;
  const names = doc.dictOf(doc.catalog.get('Names'));
  switch (token) {
    case 'PDFVersion':
      return Number(doc.report.pdfVersion);
    case 'Filesize':
      return size / 1048576;
    case 'IsEncrypted':
    case 'FileTraileHasEncrypEntry':
      return doc.trailer.has('Encrypt');
    case 'IsDamaged':
    case 'ErrorInStructPDF':
      return doc.report.recovered;
    case 'HasXMPMetadata':
      return doc.catalog.has('Metadata');
    case 'XMPMetadaIsPlainText': {
      const m = doc.resolve(doc.catalog.get('Metadata'));
      return isStream(m) && !m.dict.has('Filter');
    }
    case 'HasDocumeID':
    case 'FileTraileHasIDArrayWithTwoHe':
      return (doc.arrayOf(doc.trailer.get('ID')) ?? []).length === 2;
    case 'HasJavaScripts':
      return !!names?.has('JavaScript');
    case 'HasEmbeddFileEntrieInNamesDic':
      return !!names?.has('EmbeddedFiles');
    case 'HasEF_embedFile_Entry':
      return allObjects(doc, (o) => o instanceof PdfDict && o.has('EF'));
    case 'HasAdditiActions':
      return doc.catalog.has('AA');
    case 'isOptContPresent':
      return doc.catalog.has('OCProperties');
    case 'AStreamObjectContaiFEntry':
      return allObjects(doc, (o) => isStream(o) && o.dict.has('F'));
    case 'AStreamObjectContaiFDecodEntr':
      return allObjects(doc, (o) => isStream(o) && o.dict.has('FDecodeParms'));
    case 'AStreamObjectContaiFFilteEntr':
      return allObjects(doc, (o) => isStream(o) && o.dict.has('FFilter'));
    case 'StreamUsesLZWCompression':
      return allObjects(doc, (o) => {
        if (!isStream(o)) return false;
        const f = doc.resolve(o.dict.get('Filter'));
        return (isName(f) && f.name === 'LZWDecode') || (Array.isArray(f) && f.some((x) => isName(doc.resolve(x)) && (doc.resolve(x) as { name: string }).name === 'LZWDecode'));
      });
    case 'UseObjectStream':
      return allObjects(doc, (o) => isStream(o) && isName(o.dict.get('Type')) && (o.dict.get('Type') as { name: string }).name === 'ObjStm');
    case 'HasPDF_ALabel':
      return !!readXmp(doc)?.props['pdfaid:part'];
    case 'PDF_AVersion':
      return readXmp(doc)?.props['pdfaid:part'] ?? null;
    case 'PDF_AConforLevel':
      return readXmp(doc)?.props['pdfaid:conformance'] ?? null;
    case 'NumberOfSpotPlates': {
      const spots = new Set<string>();
      const tree = pagesOf(doc);
      for (let i = 0; i < tree.count; i++) {
        try {
          for (const it of analyzePage(doc, tree.page(i).dict).items) {
            const colors = it.kind === 'text' ? [it.fill, it.stroke] : it.kind === 'path' ? [it.fillColor, it.strokeColor] : [];
            for (const c of colors) for (const n of spotNames(c?.space)) if (!PROCESS.has(n) && n !== 'All') spots.add(n);
          }
        } catch {
          // A page that cannot be read has no plates to count.
        }
      }
      return spots.size;
    }
    default:
      return UNKNOWN;
  }
}

function infoAnswer(token: string, w: Where): Answer {
  const { doc } = w;
  const info = doc.dictOf(doc.trailer.get('Info'));
  const text2 = (k: string): string | null => doc.textOf(info?.get(k)) ?? null;
  switch (token) {
    case 'Title':
      return text2('Title');
    case 'Creator':
      return text2('Creator');
    case 'Producer':
      return text2('Producer');
    case 'Created':
      return text2('CreationDate');
    case 'Modified':
      return text2('ModDate');
    case 'Trapped': {
      const v = doc.resolve(info?.get('Trapped'));
      return isName(v) ? v.name : doc.textOf(v) ?? null;
    }
    case 'TrappedKeyIsName':
      return isName(doc.resolve(info?.get('Trapped')));
    case 'HasPDF_XFields':
      return !!info?.has('GTS_PDFXVersion');
    default:
      return UNKNOWN;
  }
}

function intents(doc: PdfDocument): PdfDict[] {
  return (doc.arrayOf(doc.catalog.get('OutputIntents')) ?? []).map((x) => doc.dictOf(x)).filter((x): x is PdfDict => !!x);
}

function intentAnswer(token: string, w: Where): Answer {
  const list = intents(w.doc);
  const pdfx = list.filter((d) => w.doc.nameOf(d.get('S')) === 'GTS_PDFX');
  const first = pdfx[0] ?? list[0];
  switch (token) {
    case 'HasOutputIntent':
      return list.length > 0;
    case 'HasOutputProfile':
      return list.some((d) => d.has('DestOutputProfile'));
    case 'NumberOfPDFXOutputIntentEntries':
      return pdfx.length;
    case 'OutputConditionIdentifier':
      return first ? w.doc.textOf(first.get('OutputConditionIdentifier')) ?? null : null;
    case 'HasRegistryName':
      return !!first?.has('RegistryName');
    case 'RegistryNameIsString':
      return first ? typeof w.doc.textOf(first.get('RegistryName')) === 'string' : false;
    case 'OIHasMixingHintsEntry':
      return list.some((d) => d.has('MixingHints'));
    default:
      return UNKNOWN;
  }
}

/** What the header of an ICC profile says. */
function iccAnswer(token: string, profile: PdfObject | undefined, w: Where): Answer {
  const s = w.doc.resolve(profile);
  if (!isStream(s)) return null;
  const b = streamBytes(s, (x) => w.doc.resolve(x));
  if (b.length < 128) return token === 'icICCProfileIsNotValid' ? true : null;
  const latin = (at: number, n: number): string => String.fromCharCode(...b.subarray(at, at + n));
  switch (token) {
    case 'icColorSpace':
      return latin(16, 4).trim();
    case 'icVersion':
      return b[8] + (b[9] >> 4) / 10;
    case 'icISO15076ProfileID':
      return [...b.subarray(84, 100)].map((v) => v.toString(16).padStart(2, '0')).join('');
    case 'icICCProfileIsNotValid':
      return latin(36, 4) !== 'acsp';
    case 'icSigProfileDescription': {
      const count = (b[128] << 24) | (b[129] << 16) | (b[130] << 8) | b[131];
      for (let i = 0; i < count && 132 + i * 12 + 12 <= b.length; i++) {
        const at = 132 + i * 12;
        if (latin(at, 4) !== 'desc') continue;
        const offset = (b[at + 4] << 24) | (b[at + 5] << 16) | (b[at + 6] << 8) | b[at + 7];
        const type = latin(offset, 4);
        if (type === 'desc') {
          const n = (b[offset + 8] << 24) | (b[offset + 9] << 16) | (b[offset + 10] << 8) | b[offset + 11];
          return latin(offset + 12, Math.max(0, n - 1));
        }
        if (type === 'mluc') {
          const len = (b[offset + 20] << 24) | (b[offset + 21] << 16) | (b[offset + 22] << 8) | b[offset + 23];
          const start = offset + ((b[offset + 24] << 24) | (b[offset + 25] << 16) | (b[offset + 26] << 8) | b[offset + 27]);
          let out = '';
          for (let k = 0; k + 1 < len; k += 2) out += String.fromCharCode((b[start + k] << 8) | b[start + k + 1]);
          return out;
        }
      }
      return null;
    }
    default:
      return UNKNOWN;
  }
}

function annotAnswer(token: string, w: Where): Answer {
  const a = w.annot;
  if (!a) return UNKNOWN;
  const flags = w.doc.numberOf(a.get('F')) ?? 0;
  const subtype = w.doc.nameOf(a.get('Subtype')) ?? '';
  switch (token) {
    case 'Type':
    case 'AnnotaIsOfType':
      return subtype;
    case 'Flag1IsSet_Invisible':
      return (flags & 1) !== 0;
    case 'Flag2IsSet_Hidden':
      return (flags & 2) !== 0;
    case 'Flag3IsSet_Print':
      return (flags & 4) !== 0;
    case 'Flag6IsSet_NoView':
      return (flags & 32) !== 0;
    case 'AnnotaHasCAEntry':
      return a.has('CA');
    case 'ValueForCAEntryInAnnotation':
      return w.doc.numberOf(a.get('CA')) ?? 1;
    case 'TypeOfAnnotaIsNotDefinePDFSpe':
      return !/^(Text|Link|FreeText|Line|Square|Circle|Polygon|PolyLine|Highlight|Underline|Squiggly|StrikeOut|Caret|Stamp|Ink|Popup|FileAttachment|Sound|Movie|Screen|Widget|PrinterMark|TrapNet|Watermark|3D|Redact|RichMedia)$/.test(subtype);
    case 'InsideBleedOrTrimBox': {
      const rect = w.doc.arrayOf(a.get('Rect'));
      if (!rect || !w.page) return false;
      const r = rect.map((v) => Number(w.doc.resolve(v)));
      const box = w.doc.arrayOf(boxOf(w.doc, w.page, 'TrimBox') ?? boxOf(w.doc, w.page, 'BleedBox'));
      if (!box) return false;
      const b = box.map((v) => Number(w.doc.resolve(v)));
      return Math.max(r[0], r[2]) > b[0] && Math.min(r[0], r[2]) < b[2] && Math.max(r[1], r[3]) > b[1] && Math.min(r[1], r[3]) < b[3];
    }
    default:
      return UNKNOWN;
  }
}

function answer(atom: KfpAtom, w: Where): Answer {
  const t = atom.token;
  switch (atom.group) {
    case 'CSCOLOR':
      return colorAnswer(t, w);
    case 'CSIMAGE':
      return imageAnswer(t, w);
    case 'CSFONT':
      return fontAnswer(t, w);
    case 'CSTEXT':
      return textAnswer(t, w);
    case 'CONTSTM':
      return shapeAnswer(t, w);
    case 'CSGST_F':
    case 'CSGST_S':
    case 'CSGST_G':
      return stateAnswer(atom.group, t, w);
    case 'PAGE':
      return pageAnswer(t, w);
    case 'DOC':
      return docAnswer(t, w);
    case 'DOCINFO':
      return infoAnswer(t, w);
    case 'OUTINTENTS':
      return intentAnswer(t, w);
    case 'OUTINTENTS_ICC': {
      const list = intents(w.doc);
      const d = list.find((x) => w.doc.nameOf(x.get('S')) === 'GTS_PDFX') ?? list[0];
      return iccAnswer(t, d?.get('DestOutputProfile'), w);
    }
    case 'OUTINTENTSA_ICC': {
      const d = intents(w.doc).find((x) => w.doc.nameOf(x.get('S')) === 'GTS_PDFA1');
      return iccAnswer(t, d?.get('DestOutputProfile'), w);
    }
    case 'CSICC': {
      const c = w.color?.space ?? spaceOfImage(w);
      return c?.iccRef ? iccAnswer(t, c.iccRef, w) : null;
    }
    case 'ANNOT':
      return annotAnswer(t, w);
    case 'SIGNATURES':
      if (t === 'DocumentHasSignatureFields') {
        const form = w.doc.dictOf(w.doc.catalog.get('AcroForm'));
        return ((w.doc.numberOf(form?.get('SigFlags')) ?? 0) & 1) !== 0;
      }
      return UNKNOWN;
    case 'OPTIONALCONT':
      if (t === 'BelongsToALayer') return !!w.item && (w.item as { oc?: string }).oc !== undefined;
      if (t === 'OCPropertiesHasConfigsKey') return !!w.doc.dictOf(w.doc.catalog.get('OCProperties'))?.has('Configs');
      return UNKNOWN;
    case 'POSTSCRIPT':
      if (t === 'UsesPSXObj' || t === 'UsesPostScriptFormXObject') return allObjects(w.doc, (o) => isStream(o) && isName(o.dict.get('Subtype')) && (o.dict.get('Subtype') as { name: string }).name === 'PS');
      return UNKNOWN;
    default:
      return UNKNOWN;
  }
}

function compare(atom: KfpAtom, got: Exclude<Answer, typeof UNKNOWN>): boolean {
  const want = atom.value;
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v === null || v === undefined ? [] : [String(v)]);
  switch (atom.operator) {
    case 'is_true':
    case 'is_embedded':
      return got === true;
    case 'is_not_true':
    case 'is_not_embedded':
      return got === false || got === null;
    case 'greater':
      return typeof got === 'number' && got > Number(want) + atom.tolerance;
    case 'less':
      return typeof got === 'number' && got < Number(want) - atom.tolerance;
    case 'greater_or_equal':
      return typeof got === 'number' && got >= Number(want) - atom.tolerance;
    case 'less_or_equal':
      return typeof got === 'number' && got <= Number(want) + atom.tolerance;
    case 'equal':
      if (typeof got === 'number') return Math.abs(got - Number(want)) <= atom.tolerance + 1e-6;
      return strings(got).some((g) => strings(want).includes(g));
    case 'unequal':
      if (got === null) return false;
      if (typeof got === 'number') return Math.abs(got - Number(want)) > atom.tolerance + 1e-6;
      return !strings(got).some((g) => strings(want).includes(g));
    case 'contains':
      return strings(got).some((g) => strings(want).some((w) => g.toLowerCase().includes(w.toLowerCase())));
    case 'not_contains':
      return !strings(got).some((g) => strings(want).some((w) => g.toLowerCase().includes(w.toLowerCase())));
    case 'begins':
      return strings(got).some((g) => strings(want).some((w) => g.toLowerCase().startsWith(w.toLowerCase())));
    case 'ends':
      return strings(got).some((g) => strings(want).some((w) => g.toLowerCase().endsWith(w.toLowerCase())));
    case 'not_ends':
      return !strings(got).some((g) => strings(want).some((w) => g.toLowerCase().endsWith(w.toLowerCase())));
    case 'is_contained_in':
    case 'is_include':
      return strings(got).some((g) => strings(want).includes(g));
    case 'is_not_contained_in':
    case 'not_is_include':
      return got !== null && !strings(got).some((g) => strings(want).includes(g));
    default:
      return false;
  }
}

const OBJECT_GROUPS = new Set(['CSCOLOR', 'CSIMAGE', 'CSFONT', 'CSTEXT', 'CONTSTM', 'CSGST_F', 'CSGST_S', 'CSGST_G', 'CSICC', 'OPTIONALCONT']);
const KNOWN_OPERATORS = new Set(['is_true', 'is_not_true', 'is_embedded', 'is_not_embedded', 'greater', 'less', 'greater_or_equal', 'less_or_equal', 'equal', 'unequal', 'contains', 'not_contains', 'begins', 'ends', 'not_ends', 'is_contained_in', 'is_not_contained_in', 'is_include', 'not_is_include']);

/** What can be asked of an object on a page. Those of a document or a page show by being asked. */
const KNOWN_OBJECT_TOKENS = new Set(
  Object.entries({
    CSCOLOR: 'SpotColorNameHasPantoneSuffix isDeviceCMYK isDeviceRGB isDeviceGray isDeviceN UsesNChannColor IsSeparaColorSpace isPattern isLabColorSpace isCalColorSpace isICCBasedColorSpace isCIEBasedColorSpace UsesICCbasedCMYK UsesICCbasedRGB isSpotColor isRegistrationColor SpotColorName hasProcessColorAsSeparation hasProcessColorsAsDeviceN AltBaseColorSpaceName BaseColorSpaceName DirectColorSpaceName NrOfComponents NumberOfNonZeroComponents NumberOfNonZeroCMYKComponents ObjectIsWhite ObjectIs100_Black ObjectUsesBlackOnly ObjectUsesBlackWithAPercenOf BlackObjUsesCMYwithAPercentageOf ObjUsesCMYwithAPercentageOf ObjectHasNonZeroValuesAndLowe ObjectUsesCMYKOnly_noSpotColo ObjectUsesCMYKOrSpotColorsOnl ObjectUsesSpotColor_Only_noCM',
    CSIMAGE: 'Resolution Width Height BitsPerColourComponent CompressionFilter isCompressed HasSMaskEntry hasAltImage hasOPIInfo InterpEntryIsSetTo ImageIsNotValid',
    CSFONT: 'isEmbedded isSubset BaseFontName FontTypeIsCID FontTypeIsTrueType FontTypeIsType3 FontTypeIsMultipMasterType1 FontTypeIsOpenType AllTextCanBeMappedToUnicode FlagKeyisSympolic FontIsNotValid',
    CSTEXT: 'Textsize TextRenderMode TextIsStroked TextIsFilledAndStroked TextIsUsedAsClippiPath TextIsNotRenderAndNotUsedAsCl GlyphIsWhitespace GlyphHasContour TextIsSlanted',
    CONTSTM: 'IsAnyPageObject IsText IsImage IsImageMask IsBitmapImage IsBitmapImageOrImageMask IsGrayscImage IsColorImage IsDuotonImage IsFilledArea IsLine IsVectorObject IsSmoothShade NumberOfNodesInPath ObjectIsOutsidMediaBox ObjectIsOutsidBleedBox ObjectIsInsideTrimBoAndArtBox SmallestDistFromTrimBox',
    CSGST_F: 'isOverPrintEnabledFill TotalAmountOfInk NumberOfColoraWhichAreNonZero ConstantAlphaFill',
    CSGST_S: 'isOverPrintEnabledStroke TotalAmountOfInk NumberOfColoraWhichAreNonZero LineWidth LineWidthColorIndependent ConstantAlphaStroke',
    CSGST_G: 'BlendColorSpace HasTransparency HasNullTransparency BlendMode HasSMaskEntry RenderingIntent',
    CSICC: 'icColorSpace icVersion',
    OPTIONALCONT: 'BelongsToALayer OCPropertiesHasConfigsKey',
  }).flatMap(([group, tokens]) => tokens.split(' ').map((t) => `${group}:${t}`)),
);

/** Whether a rule can be answered at all, tried against an empty page of a document. */
function unanswered(rule: KfpRule, doc: PdfDocument): string[] {
  const probe: Where = { doc, size: 0, pageIndex: 0, page: pagesOf(doc).count ? pagesOf(doc).page(0).dict : new PdfDict(), items: [], annot: new PdfDict() };
  const out: string[] = [];
  for (const a of rule.atoms) {
    if (OBJECT_GROUPS.has(a.group) ? !KNOWN_OBJECT_TOKENS.has(`${a.group}:${a.token}`) : answer(a, probe) === UNKNOWN || !KNOWN_OPERATORS.has(a.operator)) out.push(`${a.group}::${a.token}`);
    else if (!KNOWN_OPERATORS.has(a.operator)) out.push(`${a.group}::${a.token}`);
  }
  return out;
}

function matches(rule: KfpRule, w: Where): boolean {
  const results = rule.atoms.map((a) => {
    const got = answer(a, w);
    return got === UNKNOWN ? false : compare(a, got);
  });
  return rule.any ? results.some(Boolean) : results.every(Boolean);
}

/** Runs one profile of a file, on a document. Fixes that a profile has are not made. */
export function runKfpProfile(doc: PdfDocument, file: KfpFile, name: string, o: { size?: number } = {}): KfpResult {
  const profile = file.profiles.find((p) => p.name === name || p.id === name);
  if (!profile) throw new Error(`There is no profile called ${name} in this file. It has ${file.profiles.length}.`);
  const tree = pagesOf(doc);
  const pages: Array<{ index: number; dict: PdfDict; items: ContentItem[] }> = [];
  const pageData = (): typeof pages => {
    if (!pages.length) {
      for (let i = 0; i < tree.count; i++) {
        let items: ContentItem[] = [];
        try {
          items = analyzePage(doc, tree.page(i).dict).items;
        } catch {
          items = [];
        }
        pages.push({ index: i, dict: tree.page(i).dict, items });
      }
    }
    return pages;
  };
  const findings: KfpFinding[] = [];
  const notEvaluated: KfpResult['notEvaluated'] = [];
  let evaluated = 0;
  for (const { rule, severity } of profile.rules) {
    const asks = rule.atoms.length ? unanswered(rule, doc) : ['an empty rule'];
    if (asks.length) {
      notEvaluated.push({ rule: rule.name, asks: [...new Set(asks)] });
      continue;
    }
    evaluated++;
    const groups = new Set(rule.atoms.map((a) => a.group));
    const hit: number[] = [];
    let count = 0;
    const note = (pageIndex?: number): void => {
      count++;
      if (pageIndex !== undefined && !hit.includes(pageIndex)) hit.push(pageIndex);
    };
    const size = o.size ?? 0;
    if ([...groups].some((g) => OBJECT_GROUPS.has(g) && g !== 'OPTIONALCONT') || rule.atoms.some((a) => a.token === 'BelongsToALayer')) {
      for (const p of pageData()) {
        for (const item of p.items) {
          if (item.kind === 'path' && item.isClipOnly) continue;
          // An object painted two ways answers for each of them.
          const colors: Array<{ color?: PaintColor; stroke?: boolean }> = item.kind === 'text' ? [...([0, 2, 4, 6].includes(item.renderMode) ? [{ color: item.fill }] : []), ...([1, 2, 5, 6].includes(item.renderMode) ? [{ color: item.stroke, stroke: true }] : []), ...(item.renderMode === 3 || item.renderMode === 7 ? [{}] : [])] : item.kind === 'path' ? [...(item.fill ? [{ color: item.fillColor }] : []), ...(item.stroke ? [{ color: item.strokeColor, stroke: true }] : [])] : [{}];
          for (const c of colors) {
            if (matches(rule, { doc, size, pageIndex: p.index, page: p.dict, items: p.items, item, ...c })) {
              note(p.index);
              break;
            }
          }
        }
      }
    } else if (groups.has('ANNOT')) {
      for (const p of pageData()) {
        for (const a of doc.arrayOf(p.dict.get('Annots')) ?? []) {
          const annot = doc.dictOf(a);
          if (annot && matches(rule, { doc, size, pageIndex: p.index, page: p.dict, items: p.items, annot })) note(p.index);
        }
      }
    } else if (groups.has('PAGE')) {
      for (const p of pageData()) if (matches(rule, { doc, size, pageIndex: p.index, page: p.dict, items: p.items })) note(p.index);
    } else if (matches(rule, { doc, size })) note();
    if (count) findings.push({ rule: rule.name, severity, count, pages: hit });
  }
  return { profile: profile.name, passed: !findings.some((f) => f.severity === 'error'), findings, evaluated, notEvaluated, fixupsNotRun: profile.fixups };
}
