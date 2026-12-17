// The fixups of an Acrobat preflight profile, those Folio can make. Each of Acrobat's fixup features is mapped to a change here, many of
// them to what Folio already does for its own conversions. What has no counterpart is named in the report, never skipped in silence.
import {
  KfpFixup, N, PdfDict, PdfDocument, PdfObject, PdfStream, convertColors, deflate, deleteAnnotation, embedMissingFonts, flattenAnnotations, flattenForm, flattenLayers, isDict, isName, isRef, isStream,
  linearize, listAnnotations, listFields, newStream, optimizeDocument, pagesOf, readKfp, removeField, removeHiddenInfo, saveDocument, setStreamData, srgbIccProfile, streamBytes, versionNeeded,
} from '@folio/core';
import type { OptimizeOptions } from '@folio/core';
import { RunContext, UsageError, asBytes, custom, loadOptions, runCommand } from './registry';

interface Ran {
  fixup: string;
  feature: string;
  did: string;
}

interface NotRun {
  fixup: string;
  feature: string;
  why: string;
}

/** Annotation kinds the PDF standard names. Anything else is what Acrobat calls unknown or custom. */
const KNOWN_ANNOTATIONS = new Set(['Text', 'Link', 'FreeText', 'Line', 'Square', 'Circle', 'Polygon', 'PolyLine', 'Highlight', 'Underline', 'Squiggly', 'StrikeOut', 'Stamp', 'Caret', 'Ink', 'Popup', 'FileAttachment', 'Sound', 'Movie', 'Widget', 'Screen', 'PrinterMark', 'TrapNet', 'Watermark', '3D', 'Redact', 'Projection', 'RichMedia']);
const MULTIMEDIA = new Set(['Movie', 'Sound', 'Screen', 'RichMedia', '3D']);

function annotationMatches(selector: string, type: string): boolean {
  if (type === 'Widget') return false; // Fields are what the Forms fixups are for.
  if (selector === 'All') return true;
  if (selector === 'AllMultimedia') return MULTIMEDIA.has(type);
  if (selector === 'Unknown' || selector === 'Custom') return !KNOWN_ANNOTATIONS.has(type);
  return selector.toLowerCase() === type.toLowerCase();
}

/** Every dictionary in the file, and those written directly inside one, which is where graphics states and resources can sit. */
function* dictionaries(doc: PdfDocument): Generator<PdfDict> {
  for (const n of doc.objectNumbers()) {
    let o: PdfObject | undefined;
    try {
      o = doc.getObject(n);
    } catch {
      continue;
    }
    const d = isStream(o) ? o.dict : isDict(o) ? o : null;
    if (!d) continue;
    yield d;
    for (const v of d.map.values()) if (isDict(v)) yield v;
  }
}

/** Graphics states, wherever they are kept. */
function* graphicsStates(doc: PdfDocument): Generator<PdfDict> {
  const seen = new Set<PdfDict>();
  for (const d of dictionaries(doc)) {
    const states = doc.dictOf(d.get('ExtGState'));
    if (!states) continue;
    for (const v of states.map.values()) {
      const gs = doc.dictOf(v);
      if (gs && !seen.has(gs)) {
        seen.add(gs);
        yield gs;
      }
    }
  }
}

function* streams(doc: PdfDocument): Generator<PdfStream> {
  for (const n of doc.objectNumbers()) {
    try {
      const o = doc.getObject(n);
      if (isStream(o)) yield o;
    } catch {
      /* a broken object is left as it is */
    }
  }
}

const removeKeys = (doc: PdfDocument, keys: string[], what: string): string => {
  let n = 0;
  for (const gs of graphicsStates(doc)) {
    for (const k of keys) {
      if (gs.has(k)) {
        gs.delete(k);
        n++;
      }
    }
  }
  return n ? `took ${what} out of ${n} graphics ${n === 1 ? 'state' : 'states'}` : `found no ${what}`;
};

const removeFromXObjects = (doc: PdfDocument, key: string, what: string, subtype?: string): string => {
  let n = 0;
  for (const s of streams(doc)) {
    if (doc.nameOf(s.dict.get('Type')) !== 'XObject' && !s.dict.has('Subtype')) continue;
    if (subtype && doc.nameOf(s.dict.get('Subtype')) !== subtype) continue;
    if (s.dict.has(key)) {
      s.dict.delete(key);
      n++;
    }
  }
  return n ? `took ${what} out of ${n} ${n === 1 ? 'object' : 'objects'}` : `found no ${what}`;
};

const removeFromCatalogAndPages = (doc: PdfDocument, key: string, what: string): string => {
  let n = 0;
  if (doc.catalog.has(key)) {
    doc.catalog.delete(key);
    n++;
  }
  for (const p of pagesOf(doc).list()) {
    if (p.dict.has(key)) {
      p.dict.delete(key);
      n++;
    }
  }
  return n ? `took out ${n} ${what}` : `found no ${what}`;
};

const VERSIONS: Record<string, string> = { Acrobat3: '1.2', Acrobat4: '1.3', Acrobat5: '1.4', Acrobat6: '1.5', Acrobat7: '1.6', Acrobat8: '1.7', Acrobat9: '1.7' };

const clip = (r: number[], to: number[]): number[] => [Math.max(r[0], to[0]), Math.max(r[1], to[1]), Math.min(r[2], to[2]), Math.min(r[3], to[3])];
const normal = (r: number[]): number[] => [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];
const boxOf = (doc: PdfDocument, v: PdfObject | undefined): number[] | null => {
  const a = doc.arrayOf(v);
  return a && a.length === 4 ? a.map((x) => Number(doc.resolve(x as PdfObject))) : null;
};

type DocStep = (doc: PdfDocument, params: string[], fixup: KfpFixup) => string;

/** An annotation's own dictionary, found by the id the annotation list gives it: its NM, or its object number. */
function annotationDict(doc: PdfDocument, id: string, pageIndex: number): PdfDict | null {
  for (const a of doc.arrayOf(pagesOf(doc).page(pageIndex).dict.get('Annots')) ?? []) {
    const d = doc.dictOf(a);
    if (!d) continue;
    const own = doc.textOf(d.get('NM')) ?? (isRef(a) ? `${a.num}R` : '');
    if (own === id) return d;
  }
  return null;
}

/** Changes made to the document itself. Each returns what it did, or throws a reason it could not. */
const DOC_STEPS: Record<string, DocStep> = {
  Annotation: (doc, [selector, action]) => {
    const matching = listAnnotations(doc).filter((a) => annotationMatches(selector, a.type));
    if (action === 'Remove') {
      for (const a of matching) deleteAnnotation(doc, a.id);
      return `removed ${matching.length} ${selector === 'All' ? '' : `${selector} `}annotations`.replace('  ', ' ');
    }
    if (action === 'Flatten') {
      if (selector !== 'All') throw new Error('Folio flattens all comments at once, not one kind');
      return `drew ${flattenAnnotations(doc, { forPrint: true })} annotations into the pages`;
    }
    if (action === 'MoveOutOfBleedBox') {
      // Out of the area that prints, to the right of it, where a viewer still shows them.
      const tree = pagesOf(doc);
      let moved = 0;
      for (const a of matching) {
        const page = tree.page(a.pageIndex).dict;
        const box = boxOf(doc, page.get('BleedBox')) ?? boxOf(doc, tree.inherited(page, 'CropBox')) ?? boxOf(doc, tree.inherited(page, 'MediaBox'));
        if (!box) continue;
        const r = a.rect;
        if (r.x1 <= box[0] || r.x0 >= box[2] || r.y1 <= box[1] || r.y0 >= box[3]) continue;
        const target = annotationDict(doc, a.id, a.pageIndex);
        if (!target) continue;
        const w = r.x1 - r.x0;
        target.set('Rect', [box[2] + 4, r.y0, box[2] + 4 + w, r.y1]);
        moved++;
      }
      return `moved ${moved} annotations out of the area that prints`;
    }
    throw new Error(`Folio has no "${action}" for annotations`);
  },

  Forms: (doc, [, action, when]) => {
    if (action === 'Flatten') return `drew ${flattenForm(doc)} form fields into the pages`;
    if (action === 'Remove') {
      const names = listFields(doc).map((f) => f.name);
      let n = 0;
      for (const name of names) if (removeField(doc, name)) n++;
      return `removed ${n} form fields`;
    }
    if (action === 'RemoveNeedAppFlag') {
      const form = doc.dictOf(doc.catalog.get('AcroForm'));
      if (form?.has('NeedAppearances')) {
        form.delete('NeedAppearances');
        return 'took out the request that viewers draw the fields afresh';
      }
      return 'found no such request';
    }
    if (action === 'SetToPrint') {
      let n = 0;
      for (const a of listAnnotations(doc).filter((x) => x.type === 'Widget')) {
        if (when === 'IfNoPrinting' && a.flags & 4) continue;
        const d = annotationDict(doc, a.id, a.pageIndex);
        if (!d) continue;
        d.set('F', (a.flags | 4) & ~2);
        n++;
      }
      return `set ${n} fields to print`;
    }
    throw new Error(`Folio has no "${action}" for form fields`);
  },

  PDFVersion: (doc, [which]) => {
    const target = VERSIONS[(which ?? '').replace('OrHigher', '')];
    if (!target) throw new Error(`Folio does not know ${which}`);
    const needs = versionNeeded(doc);
    if (needs > Number(target) + 1e-9) throw new Error(`the file uses what PDF ${target} does not have, and needs ${needs.toFixed(1)}`);
    doc.report.pdfVersion = target;
    const v = doc.nameOf(doc.catalog.get('Version'));
    if (v && Number(v) > Number(target)) doc.catalog.delete('Version');
    return `marked the file PDF ${target}`;
  },

  CorrectPageBoxes: (doc) => {
    const tree = pagesOf(doc);
    let changed = 0;
    for (const p of tree.list()) {
      const media = boxOf(doc, tree.inherited(p.dict, 'MediaBox'));
      if (!media) continue;
      const m = normal(media);
      let touched = m.some((v, i) => v !== media[i]);
      if (touched) p.dict.set('MediaBox', m);
      const crop0 = boxOf(doc, tree.inherited(p.dict, 'CropBox'));
      const crop = crop0 ? clip(normal(crop0), m) : null;
      if (crop0 && crop && crop.some((v, i) => v !== crop0[i])) {
        p.dict.set('CropBox', crop);
        touched = true;
      }
      for (const key of ['BleedBox', 'TrimBox', 'ArtBox']) {
        const b = boxOf(doc, p.dict.get(key));
        if (!b) continue;
        const fixed = clip(normal(b), crop ?? m);
        if (fixed[2] <= fixed[0] || fixed[3] <= fixed[1]) {
          p.dict.delete(key);
          touched = true;
        } else if (fixed.some((v, i) => v !== b[i])) {
          p.dict.set(key, fixed);
          touched = true;
        }
      }
      if (touched) changed++;
    }
    return `put the boxes of ${changed} ${changed === 1 ? 'page' : 'pages'} inside one another`;
  },

  SetTransparencyBlendCS: (doc, [space, when]) => {
    let cs: PdfObject;
    if (/^Device(CMYK|RGB|Gray)$/.test(space)) cs = N(space);
    else if (/sRGB/i.test(space)) cs = [N('ICCBased'), doc.alloc(newStream(srgbIccProfile(), new PdfDict({ N: 3, Alternate: N('DeviceRGB') })))];
    else throw new Error(`Folio has no copy of the profile ${space}`);
    let n = 0;
    for (const p of pagesOf(doc).list()) {
      const g = doc.dictOf(p.dict.get('Group'));
      if (!g || doc.nameOf(g.get('S')) !== 'Transparency') continue;
      if (when === 'IfMissing' && g.has('CS')) continue;
      g.set('CS', cs);
      n++;
    }
    return `set the blending space of ${n} ${n === 1 ? 'page' : 'pages'}`;
  },

  Halftones: (doc) => removeKeys(doc, ['HT'], 'halftones'),
  TransferCurves: (doc) => removeKeys(doc, ['TR', 'TR2'], 'transfer functions'),
  RemoveBG: (doc) => removeKeys(doc, ['BG', 'BG2'], 'black generation'),
  RemoveUCR: (doc) => removeKeys(doc, ['UCR', 'UCR2'], 'undercolor removal'),
  RemoveFlatness: (doc) => removeKeys(doc, ['FL'], 'flatness settings'),
  RemoveSmoothness: (doc) => removeKeys(doc, ['SM'], 'smoothness settings'),
  RemoveRenderingIntents: (doc) => `${removeKeys(doc, ['RI'], 'rendering intents')}, and ${removeFromXObjects(doc, 'Intent', 'rendering intents', 'Image')} among the pictures`,
  RemoveOPI: (doc) => removeFromXObjects(doc, 'OPI', 'OPI links'),
  RemoveAlternateImages: (doc) => removeFromXObjects(doc, 'Alternates', 'alternate pictures', 'Image'),
  RemoveJobTickets: (doc) => removeFromCatalogAndPages(doc, 'JT', 'job tickets'),
  DscrdEmbdddThmbnls: (doc) => removeFromCatalogAndPages(doc, 'Thumb', 'thumbnails'),
  DscrdPrvtDtOfOthrApps: (doc) => {
    let n = 0;
    for (const d of dictionaries(doc)) {
      if (d.has('PieceInfo')) {
        d.delete('PieceInfo');
        n++;
      }
    }
    return n ? `took out the private data of other programs in ${n} places` : 'found no private data of other programs';
  },
  RemoveOutputIntent: (doc) => removeFromCatalogAndPages(doc, 'OutputIntents', 'output intents'),
  RemoveEmbeddedFiles: (doc) => (removeHiddenInfo(doc, { attachments: true }).length ? 'took out the attached files' : 'found no attached files'),
  RemoveJavaScript: (doc) => (removeHiddenInfo(doc, { javascript: true }).length ? 'took out the JavaScript' : 'found no JavaScript'),
  DscdHdnLyCntFltnVsblLyrs: (doc) => {
    flattenLayers(doc);
    return 'took out what was hidden in layers, and merged the rest into the page';
  },
  EmbedFonts: (doc) => {
    const n = embedMissingFonts(doc);
    return n ? `embedded ${n} ${n === 1 ? 'font' : 'fonts'}` : 'found no font to embed that this machine has';
  },
  RemoveEmbeddedPostScript: (doc) => {
    // A PostScript object becomes an empty drawing, so that what calls on it finds something, and nothing is drawn.
    let n = 0;
    for (const s of streams(doc)) {
      if (doc.nameOf(s.dict.get('Subtype')) !== 'PS') continue;
      s.dict.set('Subtype', N('Form'));
      s.dict.set('BBox', [0, 0, 0, 0]);
      for (const k of ['Level1', 'Filter', 'DecodeParms']) s.dict.delete(k);
      setStreamData(s, new Uint8Array(0));
      n++;
    }
    return n ? `emptied ${n} PostScript ${n === 1 ? 'object' : 'objects'}` : 'found no PostScript objects';
  },
  UsFltTEncdNnEncddStrms: (doc) => {
    let n = 0;
    for (const s of streams(doc)) {
      // Metadata stays readable as it is, as PDF/A asks.
      if (s.dict.has('Filter') || doc.nameOf(s.dict.get('Type')) === 'Metadata') continue;
      const data = streamBytes(s, (x) => doc.resolve(x));
      if (data.length < 64) continue;
      setStreamData(s, deflate(data));
      s.dict.set('Filter', N('FlateDecode'));
      n++;
    }
    return `compressed ${n} ${n === 1 ? 'stream' : 'streams'}`;
  },
  RcmprssLZWTFlt: (doc) => {
    let n = 0;
    for (const s of streams(doc)) {
      const f = s.dict.get('Filter');
      const only = isName(f) ? f.name : null;
      if (only !== 'LZWDecode') continue;
      const data = streamBytes(s, (x) => doc.resolve(x));
      setStreamData(s, deflate(data));
      s.dict.set('Filter', N('FlateDecode'));
      s.dict.delete('DecodeParms');
      n++;
    }
    return `recompressed ${n} LZW ${n === 1 ? 'stream' : 'streams'} with Flate`;
  },
  SetTabOrderToDocStruct: (doc) => {
    const pages = pagesOf(doc).list();
    for (const p of pages) p.dict.set('Tabs', N('S'));
    return `set the tab order of ${pages.length} pages to follow the tags`;
  },
  SetDocLangFromTagging: (doc) => {
    if (doc.catalog.has('Lang')) return 'the document already says its language';
    const root = doc.dictOf(doc.catalog.get('StructTreeRoot'));
    const stack: PdfObject[] = root ? [root.get('K') as PdfObject] : [];
    for (let i = 0; i < 2000 && stack.length; i++) {
      const v = doc.resolve(stack.shift());
      if (Array.isArray(v)) stack.push(...v);
      else if (isDict(v)) {
        const lang = doc.textOf(v.get('Lang'));
        if (lang) {
          doc.catalog.set('Lang', doc.catalog.get('Lang') ?? (v.get('Lang') as PdfObject));
          return `set the document's language to ${lang}, from its tags`;
        }
        if (v.has('K')) stack.push(v.get('K') as PdfObject);
      }
    }
    throw new Error('no tag says which language it is in');
  },
};

/** Colors, which come as a destination and settings, turned into the conversion Folio has. */
function colorStep(doc: PdfDocument, fixup: KfpFixup): string {
  const dest = fixup.features.find((f) => f.feature === 'CCDestination')?.params[0] ?? '';
  const settings = fixup.features.filter((f) => f.feature === 'CCSettings');
  if (!settings.some((s) => s.params.includes('ConvertToDest'))) throw new Error('its settings convert nothing');
  const target: 'DeviceCMYK' | 'DeviceRGB' | 'DeviceGray' = /RGB/i.test(dest) ? 'DeviceRGB' : /gray|dot gain|black/i.test(dest) ? 'DeviceGray' : 'DeviceCMYK';
  // A press profile by name is one Folio has no copy of. The file's own output intent is used if it has one, and said so if not.
  let profile: Uint8Array | undefined;
  for (const oi of doc.arrayOf(doc.catalog.get('OutputIntents')) ?? []) {
    const s = doc.resolve(doc.dictOf(oi)?.get('DestOutputProfile'));
    if (isStream(s)) profile = streamBytes(s, (x) => doc.resolve(x));
  }
  const spots = !/convertspot/i.test(fixup.name);
  const r = convertColors(doc, { target, images: true, preserveSpots: target === 'DeviceCMYK' ? spots : false, profile: target === 'DeviceCMYK' ? profile : undefined });
  const how = target === 'DeviceRGB' ? 'sRGB' : target === 'DeviceGray' ? 'gray' : profile ? 'the file\'s own output profile' : 'Folio\'s plain CMYK, as Folio has no copy of that profile';
  return `converted ${r.colorsChanged} colors and ${r.imagesChanged} pictures to ${how}${dest && target !== 'DeviceRGB' ? `, for ${dest}` : ''}`;
}

/** Pictures, which come as settings for color, gray and one-bit ones. */
function pictureSettings(feature: string, params: string[]): Partial<OptimizeOptions> | null {
  const [method, target, above, , quality] = params;
  if (method === 'Off') return {};
  const targetDpi = Number(target);
  const aboveDpi = Number(above);
  if (!(targetDpi > 0)) return null;
  const jpegQuality = quality === 'Hgh' || quality === 'High' ? 85 : quality === 'Med' || quality === 'Medium' ? 70 : quality === 'Lw' || quality === 'Low' ? 50 : undefined;
  const s = { targetDpi, aboveDpi: aboveDpi > 0 ? aboveDpi : targetDpi * 1.5, jpegQuality };
  if (feature === 'DsRcmpClrImgs') return { colorImages: s };
  if (feature === 'DsRcmpGscImgs') return { grayImages: s };
  return { monoImages: { targetDpi: s.targetDpi, aboveDpi: s.aboveDpi } };
}

const BYTE_FEATURES = new Set(['DsRcmpClrImgs', 'DsRcmpGscImgs', 'DsRcmpMchImgs', 'OptmzeFrFstWbVw', 'FlattenTransparency', 'ObjctCmprssnOptns']);

/** The features Folio can run, for saying how much of a profile it covers. */
export const FIXUP_FEATURES = new Set([...Object.keys(DOC_STEPS), ...BYTE_FEATURES, 'CCSettings', 'CCDestination']);

export async function runFixups(bytes: Uint8Array, steps: KfpFixup[], ctx: RunContext): Promise<{ bytes: Uint8Array; ran: Ran[]; notRun: NotRun[] }> {
  const ran: Ran[] = [];
  const notRun: NotRun[] = [];
  const doc = PdfDocument.load(bytes, loadOptions(ctx));
  let optimize: OptimizeOptions = {};
  let flatten: KfpFixup | null = null;
  let objectStreams = false;
  let fastWeb = false;
  for (const fixup of steps) {
    // Colors are one change made of two features, a destination and its settings.
    if (fixup.features.some((f) => f.feature === 'CCDestination')) {
      try {
        ran.push({ fixup: fixup.name, feature: 'CCDestination', did: colorStep(doc, fixup) });
      } catch (e) {
        notRun.push({ fixup: fixup.name, feature: 'CCDestination', why: (e as Error).message });
      }
    }
    for (const { feature, params } of fixup.features) {
      if (feature === 'CCDestination' || feature === 'CCSettings') continue;
      const step = DOC_STEPS[feature];
      if (step) {
        try {
          ran.push({ fixup: fixup.name, feature, did: step(doc, params, fixup) });
        } catch (e) {
          notRun.push({ fixup: fixup.name, feature, why: (e as Error).message });
        }
      } else if (feature.startsWith('DsRcmp')) {
        const s = pictureSettings(feature, params);
        if (s) {
          optimize = { ...optimize, ...s };
          ran.push({ fixup: fixup.name, feature, did: params[0] === 'Off' ? 'leaves these pictures as they are' : `downsamples pictures above ${params[2]} ppi to ${params[1]}` });
        } else notRun.push({ fixup: fixup.name, feature, why: 'its settings were not understood' });
      } else if (feature === 'FlattenTransparency') flatten = fixup;
      else if (feature === 'ObjctCmprssnOptns') {
        objectStreams = !/off|no/i.test(params[0] ?? '');
        ran.push({ fixup: fixup.name, feature, did: objectStreams ? 'packs objects into object streams' : 'leaves objects unpacked' });
      } else if (feature === 'OptmzeFrFstWbVw') {
        fastWeb = true;
        ran.push({ fixup: fixup.name, feature, did: 'arranges the file for fast web view' });
      } else notRun.push({ fixup: fixup.name, feature, why: 'Folio has no counterpart for this' });
    }
  }
  let out = saveDocument(doc, { objectStreams });
  if (flatten) {
    try {
      const r = await runCommand('production.flatten', { bytes: out, params: {}, fileName: ctx.fileName, password: ctx.password, host: ctx.host });
      out = r.bytes ?? out;
      ran.push({ fixup: flatten.name, feature: 'FlattenTransparency', did: r.message ?? 'flattened transparency' });
    } catch (e) {
      notRun.push({ fixup: flatten.name, feature: 'FlattenTransparency', why: (e as Error).message });
    }
  }
  if (optimize.colorImages || optimize.grayImages || optimize.monoImages) out = optimizeDocument(out, optimize, ctx.password).bytes;
  if (fastWeb) out = linearize(out, ctx.password);
  return { bytes: out, ran, notRun };
}

custom({
  mutates: true,
  id: 'preflight.fixKfp',
  title: 'Run an Acrobat profile\'s fixups',
  group: 'Standards',
  summary: 'Makes the changes a profile from an Acrobat .kfp file asks for, those Folio can make, and names those it cannot.',
  needs: ['rasterize'],
  params: [
    { name: 'file', type: 'file', label: 'Profile file', required: true, accept: '.kfp,.xml' },
    { name: 'profile', type: 'string', label: 'Profile', required: true, help: 'Its name or id, as the profiles in the file list them' },
  ],
}, async (bytes, p, ctx) => {
  let file;
  try {
    file = readKfp(asBytes(p.file));
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const wanted = String(p.profile);
  const profile = file.profiles.find((x) => x.id === wanted || x.name === wanted || x.name.toLowerCase() === wanted.toLowerCase());
  if (!profile) throw new UsageError(`No profile "${wanted}" in this file. It has: ${file.profiles.map((x) => x.name).join(', ')}`);
  if (!profile.fixupSteps.length) throw new UsageError(`The profile "${profile.name}" makes no changes`);
  const r = await runFixups(bytes, profile.fixupSteps, ctx);
  return { bytes: r.bytes, report: { profile: profile.name, ran: r.ran, notRun: r.notRun }, message: `${r.ran.length} changes made, ${r.notRun.length} not` };
});
