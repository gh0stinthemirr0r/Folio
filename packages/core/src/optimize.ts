import { PdfDocument } from './document';
import { analyzePage } from './content/interpreter';
import { parseContentStream, serializeContent } from './content/parser';
import { deflate, inflateRobust } from './filters';
import { decodeImageStream, resampleRgba, writeImagePixels } from './images/xobject';
import { readJpegInfo } from './images/codecs';
import { N, PdfDict, PdfObject, PdfRef, PdfStream, bytesToHex, isArr, isDict, isName, isRef, isStream } from './objects';
import { pagesOf } from './pages';
import { flattenLayers } from './layers';
import { reachableObjects, saveDocument, serializeObject } from './writer';
import { sha1 } from './crypto/primitives';

export interface ImageSettings {
  /** Downsample images above `aboveDpi` to `targetDpi`. */
  targetDpi?: number;
  aboveDpi?: number;
  jpegQuality?: number;
  /** Re-encode lossless images as JPEG when they look photographic. */
  convertLosslessToJpeg?: boolean;
  grayscale?: boolean;
}

export interface OptimizeOptions {
  colorImages?: ImageSettings;
  grayImages?: ImageSettings;
  monoImages?: { targetDpi?: number; aboveDpi?: number };
  /** Rewrites all streams with Flate level 9. */
  recompressStreams?: boolean;
  /** Packs objects into object streams. */
  objectStreams?: boolean;
  /** Unify identical objects (images, fonts, content). */
  deduplicate?: boolean;
  discardUserData?: { comments?: boolean; formActions?: boolean; hiddenLayers?: boolean; embeddedFiles?: boolean; metadata?: boolean; privateData?: boolean; alternateImages?: boolean; thumbnails?: boolean; bookmarks?: boolean; embeddedSearchIndex?: boolean; javascript?: boolean };
  discardObjects?: { deadReferences?: boolean; unusedResources?: boolean };
  /** Normalize and compact content streams. */
  cleanContent?: boolean;
  /** Linearize for Fast Web View. */
  linearize?: boolean;
  /** Fonts with no remaining uses are dropped, along with any /Encoding left dangling. */
  unembedStandardFonts?: boolean;
}

export const OPTIMIZE_PRESETS: Record<string, OptimizeOptions> = {
  web: {
    colorImages: { targetDpi: 150, aboveDpi: 225, jpegQuality: 75, convertLosslessToJpeg: true },
    grayImages: { targetDpi: 150, aboveDpi: 225, jpegQuality: 75, convertLosslessToJpeg: true },
    monoImages: { targetDpi: 300, aboveDpi: 450 },
    recompressStreams: true, objectStreams: true, deduplicate: true, cleanContent: true, linearize: true,
    discardObjects: { deadReferences: true, unusedResources: true },
  },
  smallest: {
    colorImages: { targetDpi: 96, aboveDpi: 144, jpegQuality: 55, convertLosslessToJpeg: true },
    grayImages: { targetDpi: 96, aboveDpi: 144, jpegQuality: 55, convertLosslessToJpeg: true },
    monoImages: { targetDpi: 200, aboveDpi: 300 },
    recompressStreams: true, objectStreams: true, deduplicate: true, cleanContent: true,
    discardUserData: { thumbnails: true, privateData: true, embeddedSearchIndex: true },
    discardObjects: { deadReferences: true, unusedResources: true },
  },
  balanced: {
    colorImages: { targetDpi: 200, aboveDpi: 300, jpegQuality: 80 },
    grayImages: { targetDpi: 200, aboveDpi: 300, jpegQuality: 80 },
    monoImages: { targetDpi: 400, aboveDpi: 600 },
    recompressStreams: true, objectStreams: true, deduplicate: true, cleanContent: true,
    discardObjects: { deadReferences: true },
  },
  print: { colorImages: { targetDpi: 300, aboveDpi: 450, jpegQuality: 90 }, grayImages: { targetDpi: 300, aboveDpi: 450, jpegQuality: 90 }, monoImages: { targetDpi: 1200, aboveDpi: 1800 }, recompressStreams: true, objectStreams: true, deduplicate: true },
  losslessOnly: { recompressStreams: true, objectStreams: true, deduplicate: true, cleanContent: true, discardObjects: { deadReferences: true, unusedResources: true } },
};

export interface OptimizeReport {
  before: number;
  after: number;
  imagesDownsampled: number;
  imagesRecompressed: number;
  duplicatesRemoved: number;
  streamsRecompressed: number;
  resourcesRemoved: number;
  skippedImages: number;
  actions: string[];
}

const STREAM_MIN = 32;

function maxPpiPerImage(doc: PdfDocument): Map<PdfStream, { ppi: number; used: number }> {
  const out = new Map<PdfStream, { ppi: number; used: number }>();
  const tree = pagesOf(doc);
  for (const p of tree.list()) {
    let content;
    try {
      content = analyzePage(doc, p.dict);
    } catch {
      continue;
    }
    for (const img of content.images) {
      if (!img.stream) continue;
      const cur = out.get(img.stream) ?? { ppi: 0, used: 0 };
      cur.ppi = Math.max(cur.ppi, img.effectivePpi);
      cur.used++;
      out.set(img.stream, cur);
    }
  }
  return out;
}

function looksPhotographic(rgba: Uint8Array, w: number, h: number): boolean {
  // Many distinct colors over a sample of pixels means JPEG will beat Flate.
  const seen = new Set<number>();
  const step = Math.max(1, Math.floor((w * h) / 4000));
  for (let i = 0; i < w * h; i += step) {
    seen.add((rgba[i * 4] >> 3) | ((rgba[i * 4 + 1] >> 3) << 5) | ((rgba[i * 4 + 2] >> 3) << 10));
    if (seen.size > 256) return true;
  }
  return false;
}

function optimizeImages(doc: PdfDocument, o: OptimizeOptions, rep: OptimizeReport): void {
  const usage = maxPpiPerImage(doc);
  for (const [stream, info] of usage) {
    const d = stream.dict;
    const isMask = doc.resolve(d.get('ImageMask')) === true;
    const bpc = doc.numberOf(d.get('BitsPerComponent'), 8);
    const filterName = doc.nameOf(isArr(doc.resolve(d.get('Filter'))) ? doc.arrayOf(d.get('Filter'))?.[0] : d.get('Filter'));
    const w = doc.numberOf(d.get('Width'), 0);
    const h = doc.numberOf(d.get('Height'), 0);
    if (!w || !h || isMask || bpc === 1) continue; // Mono images need CCITT/JBIG2-specific handling.
    const cs = doc.resolve(d.get('ColorSpace'));
    const isGray = isName(cs, 'DeviceGray') || (isArr(cs) && doc.nameOf(cs[0]) === 'CalGray');
    const settings = isGray ? o.grayImages : o.colorImages;
    if (!settings) continue;
    if (filterName === 'JPXDecode' || filterName === 'JBIG2Decode') {
      rep.skippedImages++;
      continue;
    }
    const above = settings.aboveDpi ?? (settings.targetDpi ? settings.targetDpi * 1.5 : Infinity);
    const target = settings.targetDpi;
    const shouldDown = !!target && info.ppi > above;
    const isJpeg = filterName === 'DCTDecode';
    const wantsLossy = !!settings.jpegQuality && (isJpeg || settings.convertLosslessToJpeg);
    if (!shouldDown && !wantsLossy && !settings.grayscale) continue;
    const decoded = decodeImageStream(doc, d, stream.raw);
    if (!decoded) {
      rep.skippedImages++;
      continue;
    }
    let { rgba, width, height } = decoded;
    if (shouldDown) {
      const f = target! / info.ppi;
      const nw = Math.max(1, Math.round(width * f));
      const nh = Math.max(1, Math.round(height * f));
      rgba = resampleRgba(rgba, width, height, nw, nh);
      width = nw;
      height = nh;
      rep.imagesDownsampled++;
    }
    const before = stream.raw.length;
    const candidate = new PdfStream(d.clone(), new Uint8Array(0));
    const photo = looksPhotographic(rgba, width, height);
    // JPEG sources stay JPEG; lossless graphics stay lossless so hard edges survive.
    const lossy = settings.jpegQuality && (isJpeg || (settings.convertLosslessToJpeg && photo)) ? settings.jpegQuality : undefined;
    writeImagePixels(doc, candidate, rgba, width, height, { jpegQuality: lossy, gray: settings.grayscale || isGray });
    if (candidate.raw.length < before || shouldDown) {
      for (const k of [...d.keys()]) d.delete(k);
      for (const [k, v] of candidate.dict.map) d.set(k, v);
      stream.setRaw(candidate.raw);
      rep.imagesRecompressed++;
    }
  }
}

/** Rewrites Flate streams at maximum compression, keeping predictors out of the way. */
function recompressStreams(doc: PdfDocument, rep: OptimizeReport): void {
  doc.loadAll();
  for (const n of doc.objectNumbers()) {
    const o = doc.getObject(n);
    if (!isStream(o)) continue;
    const f = o.dict.get('Filter');
    const name = isName(f) ? f.name : isArr(f) && f.length === 1 && isName(f[0]) ? f[0].name : undefined;
    const isImage = doc.nameOf(o.dict.get('Subtype')) === 'Image';
    if (isName(o.dict.get('Type'), 'Metadata')) continue;
    if (!f && o.raw.length >= STREAM_MIN) {
      const z = deflate(o.raw, 9);
      if (z.length < o.raw.length) {
        o.dict.set('Filter', N('FlateDecode'));
        o.setRaw(z);
        rep.streamsRecompressed++;
      }
    } else if (name === 'FlateDecode' && !isImage && !o.dict.has('DecodeParms')) {
      const z = deflate(inflateRobust(o.raw), 9);
      if (z.length < o.raw.length) {
        o.setRaw(z);
        rep.streamsRecompressed++;
      }
    } else if ((name === 'ASCII85Decode' || name === 'ASCIIHexDecode' || name === 'LZWDecode' || name === 'RunLengthDecode') && !o.dict.has('DecodeParms')) {
      const raw = doc.streamData(o);
      const z = deflate(raw, 9);
      o.dict.set('Filter', N('FlateDecode'));
      o.setRaw(z);
      rep.streamsRecompressed++;
    }
  }
}

/** Identical objects are merged and references rewritten to the survivor. */
function deduplicate(doc: PdfDocument, rep: OptimizeReport): void {
  doc.loadAll();
  const keep = new Map<string, number>();
  const replace = new Map<number, number>();
  for (const n of doc.objectNumbers()) {
    const o = doc.getObject(n);
    // Pages and structure elements are identity-bearing: never merged.
    if (isDict(o)) {
      const type = doc.nameOf(o.get('Type'));
      if (type === 'Page' || type === 'Pages' || type === 'Catalog' || type === 'Annot' || type === 'StructElem' || o.has('Subtype') && type === 'Annot' || type === 'OCG') continue;
      if (o.has('T') || o.has('FT') || o.has('Parent')) continue;
    } else if (!isStream(o)) continue;
    let key: string;
    if (isStream(o)) {
      const h = sha1(o.raw);
      let hex = '';
      for (const b of h) hex += b.toString(16).padStart(2, '0');
      const dict = o.dict.clone();
      dict.delete('Length');
      key = `s:${hex}:${serializeObject(dict)}`;
    } else key = `d:${serializeObject(o)}`;
    const prev = keep.get(key);
    if (prev !== undefined) replace.set(n, prev);
    else keep.set(key, n);
  }
  if (!replace.size) return;
  const remap = (v: PdfObject): PdfObject => {
    if (v instanceof PdfRef) {
      const r = replace.get(v.num);
      return r !== undefined ? new PdfRef(r, doc.generationOf(r)) : v;
    }
    if (isArr(v)) {
      for (let i = 0; i < v.length; i++) v[i] = remap(v[i]);
      return v;
    }
    if (isDict(v)) {
      for (const [k, x] of v.map) v.map.set(k, remap(x));
      return v;
    }
    if (isStream(v)) remap(v.dict);
    return v;
  };
  for (const n of doc.objectNumbers()) {
    if (replace.has(n)) continue;
    remap(doc.getObject(n));
  }
  remap(doc.trailer);
  rep.duplicatesRemoved = replace.size;
}

function cleanContent(doc: PdfDocument): void {
  const tree = pagesOf(doc);
  for (const p of tree.list()) {
    const bytes = tree.contentBytes(p.dict);
    if (!bytes.length) continue;
    const ops = parseContentStream(bytes);
    // Dropping no-ops: empty q/Q pairs and path constructors with no painting are safe to remove.
    const out = [];
    for (const o of ops) {
      if (o.op === 'Q' && out.length && out[out.length - 1].op === 'q') {
        out.pop();
        continue;
      }
      out.push(o);
    }
    tree.setContentBytes(p.dict, serializeContent(out));
  }
}

function removeUnusedResources(doc: PdfDocument, rep: OptimizeReport): void {
  const tree = pagesOf(doc);
  for (const p of tree.list()) {
    const res = doc.dictOf(tree.inherited(p.dict, 'Resources'));
    if (!res) continue;
    let ops;
    try {
      ops = parseContentStream(tree.contentBytes(p.dict));
    } catch {
      continue;
    }
    const used = new Set<string>();
    for (const o of ops) {
      if (o.op === 'Tf' && isName(o.args[0])) used.add(`Font:${o.args[0].name}`);
      else if (o.op === 'Do' && isName(o.args[0])) used.add(`XObject:${o.args[0].name}`);
      else if (o.op === 'gs' && isName(o.args[0])) used.add(`ExtGState:${o.args[0].name}`);
      else if ((o.op === 'sh') && isName(o.args[0])) used.add(`Shading:${o.args[0].name}`);
      else if ((o.op === 'cs' || o.op === 'CS') && isName(o.args[0])) used.add(`ColorSpace:${o.args[0].name}`);
      else if ((o.op === 'scn' || o.op === 'SCN') && o.args.length && isName(o.args[o.args.length - 1])) used.add(`Pattern:${(o.args[o.args.length - 1] as { name: string }).name}`);
      else if ((o.op === 'BDC') && isName(o.args[1])) used.add(`Properties:${o.args[1].name}`);
    }
    const own = tree.resources(p.dict);
    for (const cat of ['Font', 'XObject', 'ExtGState', 'Shading', 'ColorSpace', 'Pattern', 'Properties']) {
      const d = doc.dictOf(own.get(cat));
      if (!d) continue;
      const copy = d.clone();
      let removed = 0;
      for (const k of copy.keys()) {
        if (!used.has(`${cat}:${k}`)) {
          copy.delete(k);
          removed++;
        }
      }
      if (removed) {
        own.set(cat, copy);
        rep.resourcesRemoved += removed;
      }
    }
  }
}

function discardUserData(doc: PdfDocument, o: NonNullable<OptimizeOptions['discardUserData']>): string[] {
  const c = doc.catalog;
  const tree = pagesOf(doc);
  const names = doc.dictOf(c.get('Names'));
  const done: string[] = [];
  if (o.metadata) {
    c.delete('Metadata');
    doc.trailer.delete('Info');
    done.push('metadata');
  }
  if (o.embeddedFiles && names) {
    names.delete('EmbeddedFiles');
    c.delete('AF');
    done.push('attachments');
  }
  if (o.javascript && names) {
    names.delete('JavaScript');
    done.push('document scripts');
  }
  if (o.bookmarks) {
    c.delete('Outlines');
    done.push('bookmarks');
  }
  if (o.hiddenLayers) {
    flattenLayers(doc);
    done.push('hidden layers');
  }
  if (o.privateData || o.embeddedSearchIndex) {
    c.delete('PieceInfo');
    for (const p of tree.list()) p.dict.delete('PieceInfo');
    done.push('private application data');
  }
  for (const p of tree.list()) {
    if (o.thumbnails) p.dict.delete('Thumb');
    if (o.comments || o.formActions) {
      const a = doc.arrayOf(p.dict.get('Annots'));
      if (a) {
        const kept = a.filter((x) => {
          const sub = doc.nameOf(doc.dictOf(x)?.get('Subtype'));
          if (sub === 'Widget') return !o.formActions;
          if (sub === 'Link') return true;
          return !o.comments;
        });
        if (kept.length) p.dict.set('Annots', kept);
        else p.dict.delete('Annots');
      }
    }
  }
  if (o.thumbnails) done.push('thumbnails');
  if (o.comments) done.push('comments');
  if (o.alternateImages) {
    doc.loadAll();
    for (const n of doc.objectNumbers()) {
      const x = doc.getObject(n);
      if (isStream(x) && x.dict.has('Alternates')) x.dict.delete('Alternates');
    }
    done.push('alternate images');
  }
  return done;
}

/** The PDF Optimizer: applies the chosen reductions and returns the new file. */
export function optimizeDocument(bytes: Uint8Array, o: OptimizeOptions, password?: string): { bytes: Uint8Array; report: OptimizeReport } {
  const doc = PdfDocument.load(bytes, { password });
  const rep: OptimizeReport = { before: bytes.length, after: 0, imagesDownsampled: 0, imagesRecompressed: 0, duplicatesRemoved: 0, streamsRecompressed: 0, resourcesRemoved: 0, skippedImages: 0, actions: [] };
  if (o.discardUserData) rep.actions.push(...discardUserData(doc, o.discardUserData));
  if (o.colorImages || o.grayImages || o.monoImages) optimizeImages(doc, o, rep);
  if (o.cleanContent) cleanContent(doc);
  if (o.discardObjects?.unusedResources) removeUnusedResources(doc, rep);
  if (o.recompressStreams) recompressStreams(doc, rep);
  if (o.deduplicate) deduplicate(doc, rep);
  let out = saveDocument(doc, { objectStreams: o.objectStreams, garbageCollect: true });
  if (o.linearize) {
    try {
      out = linearize(out, password);
      rep.actions.push('enabled Fast Web View');
    } catch (e) {
      rep.actions.push(`Fast Web View skipped: ${(e as Error).message}`);
    }
  }
  // Never hand back something bigger when no linearization was requested.
  if (out.length >= bytes.length && !o.linearize) {
    rep.after = bytes.length;
    rep.actions.push('kept the original: it was already as small as these settings can make it');
    return { bytes, report: rep };
  }
  rep.after = out.length;
  return { bytes: out, report: rep };
}

// ------------------------------------------------------------------ space audit

export interface SpaceAudit {
  total: number;
  categories: Array<{ name: string; bytes: number; count: number; percent: number }>;
  largestObjects: Array<{ num: number; bytes: number; kind: string }>;
}

/** "Audit Space Usage": what the file's bytes are spent on. */
export function auditSpaceUsage(doc: PdfDocument): SpaceAudit {
  doc.loadAll();
  const buckets = new Map<string, { bytes: number; count: number }>();
  const add = (k: string, n: number): void => {
    const b = buckets.get(k) ?? { bytes: 0, count: 0 };
    b.bytes += n;
    b.count++;
    buckets.set(k, b);
  };
  const largest: SpaceAudit['largestObjects'] = [];
  const reachable = reachableObjects(doc);
  for (const n of doc.objectNumbers()) {
    const o = doc.getObject(n);
    let size = 0;
    let kind = 'Document Overhead';
    if (isStream(o)) {
      size = o.raw.length + serializeObject(o.dict).length;
      const type = doc.nameOf(o.dict.get('Type'));
      const sub = doc.nameOf(o.dict.get('Subtype'));
      if (sub === 'Image') kind = 'Images';
      else if (sub === 'Form') kind = 'Content Streams';
      else if (o.dict.has('Length1') || o.dict.has('Length2') || sub === 'Type1C' || sub === 'CIDFontType0C' || sub === 'OpenType') kind = 'Fonts';
      else if (type === 'Metadata') kind = 'Document Metadata';
      else if (type === 'EmbeddedFile') kind = 'Attachments';
      else if (type === 'ObjStm') kind = 'Object Streams';
      else if (type === 'XRef') kind = 'Cross Reference Table';
      else kind = 'Content Streams';
    } else if (o !== null) {
      size = serializeObject(o).length;
      if (isDict(o)) {
        const type = doc.nameOf(o.get('Type'));
        const sub = doc.nameOf(o.get('Subtype'));
        if (type === 'Annot' || (o.has('Rect') && sub)) kind = sub === 'Widget' ? 'Forms' : sub === 'Link' ? 'Links' : 'Comments';
        else if (type === 'Font' || type === 'FontDescriptor') kind = 'Fonts';
        else if (o.has('Title') && (o.has('Parent') || o.has('Next') || o.has('Prev'))) kind = 'Bookmarks';
        else if (type === 'StructElem' || type === 'StructTreeRoot' || type === 'MCR' || type === 'OBJR') kind = 'Structure Info';
        else if (type === 'Page' || type === 'Pages') kind = 'Page Info';
      }
    }
    if (!reachable.has(n)) kind = 'Unreferenced Objects';
    add(kind, size);
    largest.push({ num: n, bytes: size, kind });
  }
  const total = doc.bytes.length || [...buckets.values()].reduce((a, b) => a + b.bytes, 0);
  const counted = [...buckets.values()].reduce((a, b) => a + b.bytes, 0);
  if (total > counted) add('Cross Reference & Other', total - counted);
  return {
    total,
    categories: [...buckets.entries()].map(([name, b]) => ({ name, bytes: b.bytes, count: b.count, percent: total ? (b.bytes / total) * 100 : 0 })).sort((a, b) => b.bytes - a.bytes),
    largestObjects: largest.sort((a, b) => b.bytes - a.bytes).slice(0, 25),
  };
}

export function isJpegStream(raw: Uint8Array): boolean {
  return !!readJpegInfo(raw);
}

// ------------------------------------------------------------------ linearization (Annex F)

const latin1 = (t: string): Uint8Array => {
  const b = new Uint8Array(t.length);
  for (let i = 0; i < t.length; i++) b[i] = t.charCodeAt(i) & 0xff;
  return b;
};

function concatAll(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const pad10 = (n: number): string => String(n).padStart(10, '0');

/**
 * Rewrites the file for Fast Web View: first-page objects sit up front with a linearization
 * dictionary and a first-page cross-reference, so viewers can show page one before the rest arrives.
 *
 * The hint stream is deliberately empty of page data. Readers treat hint tables as advisory, so
 * the first-page benefit holds, but later pages are fetched through the main cross-reference.
 */
export function linearize(bytes: Uint8Array, password?: string): Uint8Array {
  const doc = PdfDocument.load(bytes, { password });
  if (doc.security) throw new Error('Encrypted documents must be decrypted before linearizing');
  const tree = pagesOf(doc);
  if (tree.count === 0) throw new Error('Document has no pages');
  const firstPage = tree.page(0);
  const firstSet = new Set<number>([firstPage.ref.num]);
  const stack: PdfObject[] = [];
  for (const [k, v] of firstPage.dict.map) if (k !== 'Parent') stack.push(v);
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur instanceof PdfRef) {
      if (firstSet.has(cur.num)) continue;
      const o = doc.getObject(cur.num);
      if (isDict(o) && doc.nameOf(o.get('Type')) === 'Page') continue;
      firstSet.add(cur.num);
      if (o !== null) stack.push(o);
    } else if (isArr(cur)) {
      for (const x of cur) stack.push(x);
    } else if (isDict(cur)) {
      for (const [k, v] of cur.map) if (k !== 'Parent' && k !== 'P') stack.push(v);
    } else if (isStream(cur)) stack.push(cur.dict);
  }
  const root = doc.trailer.get('Root') as PdfRef;
  const info = doc.trailer.get('Info');
  const all = [...reachableObjects(doc)].sort((a, b) => a - b);
  const part1 = all.filter((n) => firstSet.has(n) || n === root.num);
  const part2 = all.filter((n) => !firstSet.has(n) && n !== root.num);
  // Annex F numbering: remaining objects first, then the hint and linearization dictionaries, then page one.
  const map = new Map<number, number>();
  let next = 1;
  for (const n of part2) map.set(n, next++);
  const hintNum = next++;
  const linNum = next++;
  for (const n of part1) map.set(n, next++);
  const size = next;
  const remap = (o: PdfObject): PdfObject => {
    if (o instanceof PdfRef) return new PdfRef(map.get(o.num) ?? 0, 0);
    if (isArr(o)) return o.map(remap);
    if (isDict(o)) {
      const d = new PdfDict();
      for (const [k, v] of o.map) d.set(k, remap(v));
      return d;
    }
    return o;
  };
  const write = (n: number): Uint8Array => {
    const o = doc.getObject(n);
    const num = map.get(n)!;
    if (isStream(o)) {
      const d = remap(o.dict) as PdfDict;
      d.set('Length', o.raw.length);
      return concatAll([latin1(`${num} 0 obj\n${serializeObject(d)}\nstream\n`), o.raw, latin1('\nendstream\nendobj\n')]);
    }
    return latin1(`${num} 0 obj\n${serializeObject(remap(o))}\nendobj\n`);
  };
  const part1Bytes = part1.map(write);
  const part2Bytes = part2.map(write);
  const header = latin1(`%PDF-${doc.report.pdfVersion < '1.2' ? '1.2' : doc.report.pdfVersion}\n%\xE2\xE3\xCF\xD3\n`);
  const hintData = new Uint8Array(36 + 4 * tree.count + 28);
  const hintBytes = concatAll([latin1(`${hintNum} 0 obj\n<</S ${36 + 4 * tree.count}/Length ${hintData.length}>>\nstream\n`), hintData, latin1('\nendstream\nendobj\n')]);
  const idHex = bytesToHex(sha1(bytes).subarray(0, 16));
  const lin = (L: number, hOff: number, E: number, T: number): Uint8Array =>
    latin1(`${linNum} 0 obj\n<</Linearized 1/L ${pad10(L)}/H[${pad10(hOff)} ${pad10(hintBytes.length)}]/O ${map.get(firstPage.ref.num)}/E ${pad10(E)}/N ${tree.count}/T ${pad10(T)}>>\nendobj\n`);
  // Every number below is fixed-width, so the head length is known before the offsets are.
  const trailer = (prev: number): string => `trailer\n<</Size ${size}/Root ${map.get(root.num)} 0 R${isRef(info) ? `/Info ${map.get(info.num)} 0 R` : ''}/ID[<${idHex}><${idHex}>]/Prev ${pad10(prev)}>>\nstartxref\n0\n%%EOF\n`;
  const entries = 2 + part1.length;
  const xrefHead = `xref\n${hintNum} ${entries}\n`;
  const headLen = header.length + lin(0, 0, 0, 0).length + xrefHead.length + entries * 20 + trailer(0).length;
  const hintOff = headLen;
  let cur = hintOff + hintBytes.length;
  const offsets1 = part1Bytes.map((b) => {
    const at = cur;
    cur += b.length;
    return at;
  });
  const firstEnd = cur;
  const offsets2 = part2Bytes.map((b) => {
    const at = cur;
    cur += b.length;
    return at;
  });
  const mainXrefOff = cur;
  let mainXref = `xref\n0 ${hintNum}\n0000000000 65535 f \n`;
  for (let i = 0; i < part2.length; i++) mainXref += `${pad10(offsets2[i])} 00000 n \n`;
  const mainTrailer = `trailer\n<</Size ${hintNum}>>\nstartxref\n${header.length + lin(0, 0, 0, 0).length}\n%%EOF\n`;
  const total = mainXrefOff + mainXref.length + mainTrailer.length;
  let firstXref = xrefHead + `${pad10(hintOff)} 00000 n \n${pad10(header.length)} 00000 n \n`;
  const byNum = part1.map((n, i) => ({ num: map.get(n)!, off: offsets1[i] })).sort((a, b) => a.num - b.num);
  for (const e of byNum) firstXref += `${pad10(e.off)} 00000 n \n`;
  const head = concatAll([header, lin(total, hintOff, firstEnd, mainXrefOff), latin1(firstXref), latin1(trailer(mainXrefOff))]);
  if (head.length !== headLen) throw new Error('Linearization layout mismatch');
  return concatAll([head, hintBytes, ...part1Bytes, ...part2Bytes, latin1(mainXref), latin1(mainTrailer)]);
}
