// Everything about OCR except the recognizer itself: which pages need it, skew detection, scan
// cleanup, and writing recognized words back into the page as an invisible, selectable text layer.
import type { PdfDocument } from './document';
import { ByteWriter, N, PdfDict, PdfRef, PdfStream, Str, isStream, latin1Bytes, formatNumber as fmt } from './objects';
import { deflate, setStreamData, streamBytes } from './filters';
import { pagesOf } from './pages';
import { analyzePage } from './content/interpreter';
import { fontsOf } from './fonts/embed';
import { writeImagePixels } from './images/xobject';

/** One letter of a word, where the recognizer says so. */
export interface OcrSymbol {
  text: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  confidence: number;
}

export interface OcrWord {
  /** Its letters, which only some uses need. */
  symbols?: OcrSymbol[];
  text: string;
  /** Pixel box in the rendered image, origin at the top left. */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Baseline y in image pixels; falls back to the bottom of the box. */
  baseline?: number;
  confidence: number;
  /** Words on the same recognized line share a line number. */
  line: number;
}

export interface OcrPageResult {
  width: number;
  height: number;
  words: OcrWord[];
  /** Mean word confidence, 0-100. */
  confidence: number;
}

export interface OcrNeed {
  needed: boolean;
  reason: 'no-text' | 'has-text' | 'hidden-text-only' | 'empty';
  visibleChars: number;
  hiddenChars: number;
  imageCoverage: number;
}

/** A page needs OCR when it shows images but carries no real text. */
export function pageOcrNeed(doc: PdfDocument, pageIndex: number): OcrNeed {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const c = analyzePage(doc, page);
  let visible = 0;
  let hidden = 0;
  for (const t of c.texts) {
    const n = t.text.replace(/\s+/g, '').length;
    if (t.state.renderMode === 3) hidden += n;
    else visible += n;
  }
  const box = tree.cropBox(page);
  const area = Math.max(1, (box.x1 - box.x0) * (box.y1 - box.y0));
  let imageArea = 0;
  for (const im of c.images) imageArea += Math.abs((im.bbox.x1 - im.bbox.x0) * (im.bbox.y1 - im.bbox.y0));
  const imageCoverage = Math.min(1, imageArea / area);
  if (visible >= 16) return { needed: false, reason: 'has-text', visibleChars: visible, hiddenChars: hidden, imageCoverage };
  if (hidden >= 16) return { needed: false, reason: 'hidden-text-only', visibleChars: visible, hiddenChars: hidden, imageCoverage };
  if (!c.images.length && !c.paths.length) return { needed: false, reason: 'empty', visibleChars: visible, hiddenChars: hidden, imageCoverage };
  return { needed: true, reason: 'no-text', visibleChars: visible, hiddenChars: hidden, imageCoverage };
}

function makeGlyphlessTtf(): Uint8Array {
  const table = (fill: (w: ByteWriter) => void): Uint8Array => {
    const w = new ByteWriter();
    fill(w);
    return w.toBytes();
  };
  const u16 = (w: ByteWriter, ...v: number[]): void => {
    for (const x of v) w.writeBytes(new Uint8Array([(x >> 8) & 255, x & 255]));
  };
  const u32 = (w: ByteWriter, x: number): void => u16(w, (x >>> 16) & 0xffff, x & 0xffff);
  const tables: Array<[string, Uint8Array]> = [
    ['glyf', new Uint8Array(4)],
    ['head', table((w) => {
      u32(w, 0x00010000);
      u32(w, 0x00010000);
      u32(w, 0);
      u32(w, 0x5f0f3cf5);
      u16(w, 0, 1000);
      for (let i = 0; i < 4; i++) u32(w, 0);
      u16(w, 0, 0, 500, 1000, 0, 8, 2, 0, 0);
    })],
    ['hhea', table((w) => {
      u32(w, 0x00010000);
      u16(w, 1000, 0, 0, 500, 0, 0, 500, 1, 0, 0, 0, 0, 0, 0, 0, 2);
    })],
    ['hmtx', table((w) => u16(w, 500, 0, 500, 0))],
    ['loca', new Uint8Array(8)],
    ['maxp', table((w) => {
      u32(w, 0x00010000);
      u16(w, 2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0);
    })],
  ];
  const out = new ByteWriter();
  u32(out, 0x00010000);
  const log = Math.floor(Math.log2(tables.length));
  u16(out, tables.length, (1 << log) * 16, log, tables.length * 16 - (1 << log) * 16);
  let offset = 12 + tables.length * 16;
  for (const [tag, data] of tables) {
    out.write(tag);
    let sum = 0;
    const padded = new Uint8Array((data.length + 3) & ~3);
    padded.set(data);
    for (let i = 0; i < padded.length; i += 4) sum = (sum + (((padded[i] << 24) | (padded[i + 1] << 16) | (padded[i + 2] << 8) | padded[i + 3]) >>> 0)) >>> 0;
    u32(out, sum);
    u32(out, offset);
    u32(out, data.length);
    offset += padded.length;
  }
  for (const [, data] of tables) {
    out.writeBytes(data);
    if (data.length & 3) out.writeBytes(new Uint8Array(4 - (data.length & 3)));
  }
  return out.toBytes();
}

const glyphlessCache = new WeakMap<PdfDocument, PdfRef>();

/**
 * A font whose every code draws nothing, so one font serves every language. Codes are UTF-16 units,
 * and ToUnicode maps each straight back. Text remains selectable and searchable, and it stays
 * embedded for PDF/A.
 */
export function glyphlessFont(doc: PdfDocument): PdfRef {
  const cached = glyphlessCache.get(doc);
  if (cached) return cached;
  const file = new PdfStream(new PdfDict({}), new Uint8Array(0));
  const ttf = makeGlyphlessTtf();
  setStreamData(file, ttf);
  file.dict.set('Length1', ttf.length);
  const descriptor = new PdfDict({
    Type: N('FontDescriptor'),
    FontName: N('FolioOcrText'),
    Flags: 5,
    FontBBox: [0, 0, 500, 1000],
    ItalicAngle: 0,
    Ascent: 1000,
    Descent: 0,
    CapHeight: 1000,
    StemV: 80,
    FontFile2: doc.alloc(file),
  });
  // Every CID draws glyph 1, the empty one. This compresses to almost nothing.
  const gids = new Uint8Array(131072);
  for (let i = 1; i < gids.length; i += 2) gids[i] = 1;
  const map = new PdfStream(new PdfDict({ Filter: N('FlateDecode') }), deflate(gids, 9));
  map.dict.set('Length', map.raw.length);
  const cid = new PdfDict({
    Type: N('Font'),
    Subtype: N('CIDFontType2'),
    BaseFont: N('FolioOcrText'),
    CIDSystemInfo: new PdfDict({ Registry: Str('Adobe'), Ordering: Str('Identity'), Supplement: 0 }),
    FontDescriptor: doc.alloc(descriptor),
    DW: 500,
    CIDToGIDMap: doc.alloc(map),
  });
  const ranges: string[] = [];
  for (let hi = 0; hi < 256; hi += 100) {
    const n = Math.min(100, 256 - hi);
    ranges.push(`${n} beginbfrange`);
    for (let i = hi; i < hi + n; i++) {
      const h = i.toString(16).padStart(2, '0');
      ranges.push(`<${h}00> <${h}ff> <${h}00>`);
    }
    ranges.push('endbfrange');
  }
  const cmap = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <ffff>\nendcodespacerange\n${ranges.join('\n')}\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n`;
  const tu = new PdfStream(new PdfDict({}), new Uint8Array(0));
  setStreamData(tu, new TextEncoder().encode(cmap));
  const font = new PdfDict({
    Type: N('Font'),
    Subtype: N('Type0'),
    BaseFont: N('FolioOcrText'),
    Encoding: N('Identity-H'),
    DescendantFonts: [cid],
    ToUnicode: doc.alloc(tu),
  });
  const ref = doc.alloc(font);
  glyphlessCache.set(doc, ref);
  return ref;
}

const utf16Hex = (s: string): string => {
  let out = '';
  for (let i = 0; i < s.length; i++) out += s.charCodeAt(i).toString(16).padStart(4, '0');
  return out;
};

/** Maps image pixels on a rendered page to page space, for any /Rotate. */
export function pixelMapper(doc: PdfDocument, page: PdfDict, width: number, height: number): (x: number, y: number) => [number, number] {
  const tree = pagesOf(doc);
  const crop = tree.cropBox(page);
  const rot = tree.rotation(page);
  const pw = crop.x1 - crop.x0;
  const ph = crop.y1 - crop.y0;
  const dw = rot % 180 ? ph : pw;
  const dh = rot % 180 ? pw : ph;
  return (px, py) => {
    const x = (px / width) * dw;
    const y = (py / height) * dh;
    switch (rot) {
      case 90:
        return [y + crop.x0, x + crop.y0];
      case 180:
        return [pw - x + crop.x0, y + crop.y0];
      case 270:
        return [ph - y + crop.x0, pw - x + crop.y0];
      default:
        return [x + crop.x0, ph - y + crop.y0];
    }
  };
}

function layerContent(doc: PdfDocument, page: PdfDict, result: OcrPageResult, fontName: string): Uint8Array {
  const map = pixelMapper(doc, page, result.width, result.height);
  const out: string[] = ['BT 3 Tr'];
  const words = result.words.filter((w) => w.text.trim());
  const place = (text: string, x0: number, x1: number, base: number, h: number): void => {
    const [ox, oy] = map(x0, base);
    const [rx, ry] = map(x1, base);
    const [ux, uy] = map(x0, base - h);
    // One text unit along the baseline spans half an em, the glyphless advance.
    const units = Math.max(1, text.length) * 0.5;
    out.push(`/${fontName} 1 Tf ${fmt((rx - ox) / units)} ${fmt((ry - oy) / units)} ${fmt(ux - ox)} ${fmt(uy - oy)} ${fmt(ox)} ${fmt(oy)} Tm <${utf16Hex(text)}> Tj`);
  };
  words.forEach((w, i) => {
    const base = w.baseline ?? w.y1;
    const h = Math.max(1, w.y1 - w.y0);
    place(w.text, w.x0, w.x1, base, h);
    // A space glyph fills the gap exactly, so extractors see the word break and no run overlaps the next.
    const next = words[i + 1];
    if (next && next.line === w.line) place(' ', w.x1, Math.max(next.x0, w.x1 + 1), base, h);
  });
  out.push('ET');
  return latin1Bytes(`q\n${out.join('\n')}\nQ\n`);
}

const OCR_FONT = 'FolioOcr';
const PIECE_KEY = 'FolioOcr';

function ocrPiece(doc: PdfDocument, page: PdfDict): PdfDict | null {
  const piece = doc.dictOf(page.get('PieceInfo'));
  return doc.dictOf(piece?.get(PIECE_KEY)) ?? null;
}

/** Adds recognized words as invisible text, keeping them so suspect words can be corrected later. */
export function addOcrTextLayer(doc: PdfDocument, pageIndex: number, result: OcrPageResult, o: { minConfidence?: number } = {}): { words: number } {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  removeOcrTextLayer(doc, pageIndex);
  const kept: OcrPageResult = { ...result, words: result.words.filter((w) => w.text.trim() && w.confidence >= (o.minConfidence ?? 0)) };
  const res = tree.resources(page);
  const fonts = doc.dictOf(res.get('Font')) ?? new PdfDict({});
  fonts.set(OCR_FONT, glyphlessFont(doc));
  res.set('Font', fonts);
  const layer = new PdfStream(new PdfDict({}), new Uint8Array(0));
  setStreamData(layer, layerContent(doc, page, kept, OCR_FONT));
  const layerRef = doc.alloc(layer);
  // Earlier content may leave state changed, so it is isolated by writing the stream as its own array entry.
  tree.addContent(page, latin1Bytes('q\n'), 'under');
  tree.addContent(page, latin1Bytes('Q\n'), 'over');
  const contents = doc.arrayOf(page.get('Contents')) ?? [];
  page.set('Contents', [...contents, layerRef]);
  const words = new PdfStream(new PdfDict({}), new Uint8Array(0));
  setStreamData(words, new TextEncoder().encode(JSON.stringify(kept)));
  const piece = doc.dictOf(page.get('PieceInfo')) ?? new PdfDict({});
  piece.set(PIECE_KEY, new PdfDict({ LastModified: Str(new Date().toISOString()), Private: new PdfDict({ Words: doc.alloc(words), Layer: layerRef }) }));
  page.set('PieceInfo', piece);
  return { words: kept.words.length };
}

export function readOcrLayer(doc: PdfDocument, pageIndex: number): OcrPageResult | null {
  const info = ocrPiece(doc, pagesOf(doc).page(pageIndex).dict);
  const s = doc.resolve(doc.dictOf(info?.get('Private'))?.get('Words'));
  if (!isStream(s)) return null;
  try {
    return JSON.parse(new TextDecoder().decode(streamBytes(s, (x) => doc.resolve(x)))) as OcrPageResult;
  } catch {
    return null;
  }
}

export interface OcrSuspect {
  pageIndex: number;
  wordIndex: number;
  text: string;
  confidence: number;
  box: { x0: number; y0: number; x1: number; y1: number };
}

/** Words the recognizer was unsure of, for the "correct recognized text" review. */
export function listOcrSuspects(doc: PdfDocument, threshold = 70): OcrSuspect[] {
  const out: OcrSuspect[] = [];
  const count = pagesOf(doc).count;
  for (let p = 0; p < count; p++) {
    const r = readOcrLayer(doc, p);
    if (!r) continue;
    r.words.forEach((w, i) => {
      if (w.confidence < threshold) out.push({ pageIndex: p, wordIndex: i, text: w.text, confidence: w.confidence, box: { x0: w.x0 / r.width, y0: w.y0 / r.height, x1: w.x1 / r.width, y1: w.y1 / r.height } });
    });
  }
  return out;
}

/** Replaces one recognized word and regenerates the invisible layer. */
export function correctOcrWord(doc: PdfDocument, pageIndex: number, wordIndex: number, text: string): void {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const info = doc.dictOf(ocrPiece(doc, page)?.get('Private'));
  const result = readOcrLayer(doc, pageIndex);
  if (!info || !result || !result.words[wordIndex]) throw new Error('No recognized word to correct here');
  const layer = doc.resolve(info.get('Layer'));
  const words = doc.resolve(info.get('Words'));
  const contents = doc.arrayOf(page.get('Contents')) ?? [];
  const layerRef = info.get('Layer');
  if (!isStream(layer) || !isStream(words) || !contents.some((c) => c instanceof PdfRef && layerRef instanceof PdfRef && c.num === layerRef.num)) throw new Error('A later edit merged the text layer into the page; run OCR again to correct it');
  result.words[wordIndex] = { ...result.words[wordIndex], text, confidence: 100 };
  setStreamData(layer, layerContent(doc, page, result, OCR_FONT));
  setStreamData(words, new TextEncoder().encode(JSON.stringify(result)));
}

/** Removes a previously added layer, so a page can be recognized again. */
export function removeOcrTextLayer(doc: PdfDocument, pageIndex: number): boolean {
  const page = pagesOf(doc).page(pageIndex).dict;
  const piece = doc.dictOf(page.get('PieceInfo'));
  const info = doc.dictOf(doc.dictOf(piece?.get(PIECE_KEY))?.get('Private'));
  if (!piece || !info) return false;
  const layerRef = info.get('Layer');
  const contents = doc.arrayOf(page.get('Contents'));
  if (contents && layerRef instanceof PdfRef) page.set('Contents', contents.filter((c) => !(c instanceof PdfRef && c.num === layerRef.num)));
  piece.delete(PIECE_KEY);
  if (!piece.size) page.delete('PieceInfo');
  return true;
}

/** Luminance of an RGBA image. */
export function toGray(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number): Uint8Array {
  const g = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < g.length; i++, p += 4) g[i] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
  return g;
}

/** Otsu's threshold: gray levels at or below it are ink. */
export function otsuThreshold(gray: Uint8Array): number {
  const hist = new Float64Array(256);
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let first = 127;
  let last = 127;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = gray.length - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best * (1 + 1e-9)) {
      best = between;
      first = last = t;
    } else if (between >= best * (1 - 1e-9)) last = t;
  }
  // A two-tone image scores the same at every level between its tones; the middle is the sensible one.
  return (first + last) >> 1;
}

/**
 * Finds how far text lines lean, in degrees. Positive means the scan is rotated counterclockwise.
 * At the true angle, ink falls into sharp rows, so the row-count profile has the highest variance.
 */
export function detectSkew(gray: Uint8Array, width: number, height: number, o: { maxAngle?: number; step?: number } = {}): { angle: number; confidence: number } {
  const maxAngle = o.maxAngle ?? 8;
  const t = otsuThreshold(gray);
  const xs: number[] = [];
  const ys: number[] = [];
  const stride = Math.max(1, Math.round(Math.sqrt((width * height) / 400000)));
  for (let y = 0; y < height; y += stride) {
    for (let x = 0; x < width; x += stride) {
      if (gray[y * width + x] <= t) {
        xs.push(x - width / 2);
        ys.push(y - height / 2);
      }
    }
  }
  if (xs.length < 50 || xs.length > ((width * height) / (stride * stride)) * 0.7) return { angle: 0, confidence: 0 };
  const rows = height + width;
  const score = (deg: number): number => {
    const a = (deg * Math.PI) / 180;
    const s = Math.sin(a);
    const c = Math.cos(a);
    const bins = new Int32Array(Math.ceil(rows / stride) + 2);
    for (let i = 0; i < xs.length; i++) bins[Math.round((ys[i] * c + xs[i] * s + rows / 2) / stride)]++;
    let total = 0;
    for (let i = 1; i < bins.length; i++) {
      const d = bins[i] - bins[i - 1];
      total += d * d;
    }
    return total;
  };
  const sweep = (from: number, to: number, step: number): { angle: number; best: number; base: number } => {
    let angle = 0;
    let best = -1;
    let sum = 0;
    let n = 0;
    for (let d = from; d <= to + 1e-9; d += step) {
      const v = score(d);
      sum += v;
      n++;
      if (v > best) {
        best = v;
        angle = d;
      }
    }
    return { angle, best, base: sum / Math.max(1, n) };
  };
  const coarse = sweep(-maxAngle, maxAngle, o.step ?? 0.5);
  const fine = sweep(coarse.angle - 0.5, coarse.angle + 0.5, 0.1);
  return { angle: Math.round(fine.angle * 100) / 100, confidence: coarse.base ? Math.min(1, coarse.best / coarse.base - 1) : 0 };
}

/** Straightens a page by rotating its content; the original image data is untouched and the page size holds. */
export function deskewPage(doc: PdfDocument, pageIndex: number, angle: number): void {
  if (!angle) return;
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const crop = tree.cropBox(page);
  const cx = (crop.x0 + crop.x1) / 2;
  const cy = (crop.y0 + crop.y1) / 2;
  const rad = (angle * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const e = cx - c * cx + s * cy;
  const f = cy - s * cx - c * cy;
  tree.addContent(page, latin1Bytes(`q ${fmt(c)} ${fmt(s)} ${fmt(-s)} ${fmt(c)} ${fmt(e)} ${fmt(f)} cm\n`), 'under');
  tree.addContent(page, latin1Bytes('Q\n'), 'over');
}

export interface CleanOptions {
  /** Pixels lighter than this become pure white, flattening gray or yellowed paper. Default: from the histogram. */
  whitePoint?: number;
  /** Removes isolated dark specks of up to this many connected pixels. Default 4; 0 turns it off. */
  despeckle?: number;
}

/** Whitens paper and removes specks in an RGBA image, in place. */
export function cleanScan(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number, o: CleanOptions = {}): { whitened: number; specks: number } {
  const gray = toGray(rgba, width, height);
  const threshold = otsuThreshold(gray);
  const white = o.whitePoint ?? Math.min(250, threshold + Math.round((255 - threshold) * 0.45));
  let whitened = 0;
  let specks = 0;
  const setWhite = (i: number): void => {
    const p = i * 4;
    rgba[p] = rgba[p + 1] = rgba[p + 2] = 255;
    gray[i] = 255;
  };
  for (let i = 0; i < gray.length; i++) {
    if (gray[i] >= white && gray[i] < 255) {
      setWhite(i);
      whitened++;
    }
  }
  const limit = o.despeckle ?? 4;
  if (limit > 0) {
    const seen = new Uint8Array(gray.length);
    const stack: number[] = [];
    for (let i = 0; i < gray.length; i++) {
      if (seen[i] || gray[i] > threshold) continue;
      const blob: number[] = [];
      stack.push(i);
      seen[i] = 1;
      while (stack.length) {
        const k = stack.pop()!;
        if (blob.length <= limit) blob.push(k);
        const x = k % width;
        const neighbours = [x > 0 ? k - 1 : -1, x < width - 1 ? k + 1 : -1, k - width, k + width];
        for (const n of neighbours) {
          if (n >= 0 && n < gray.length && !seen[n] && gray[n] <= threshold) {
            seen[n] = 1;
            stack.push(n);
          }
        }
      }
      if (blob.length <= limit) {
        for (const k of blob) setWhite(k);
        specks++;
      }
    }
  }
  return { whitened, specks };
}

/**
 * Rebuilds a page as live text over a cleaned background: recognized words are painted out of the
 * image and drawn in a real font, so the result can be edited and reflowed.
 */
export function makePageEditable(doc: PdfDocument, pageIndex: number, rgba: Uint8Array | Uint8ClampedArray, result: OcrPageResult, o: { minConfidence?: number; jpegQuality?: number } = {}): { replaced: number; keptAsImage: number } {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const crop = tree.cropBox(page);
  const { width, height } = result;
  const min = o.minConfidence ?? 60;
  const map = pixelMapper(doc, page, width, height);
  const px = new Uint8Array(rgba);
  const fontHandle = fontsOf(doc).standard('Helvetica');
  const lines: string[] = [];
  let replaced = 0;
  let keptAsImage = 0;
  for (const w of result.words) {
    if (!w.text.trim()) continue;
    if (w.confidence < min || !fontHandle.canDisplay(w.text)) {
      keptAsImage++;
      continue;
    }
    // Paint out with the median colour of the surrounding border.
    const x0 = Math.max(0, Math.floor(w.x0) - 1);
    const y0 = Math.max(0, Math.floor(w.y0) - 1);
    const x1 = Math.min(width - 1, Math.ceil(w.x1) + 1);
    const y1 = Math.min(height - 1, Math.ceil(w.y1) + 1);
    const samples: number[][] = [];
    const sample = (x: number, y: number): void => {
      const p = (y * width + x) * 4;
      samples.push([px[p], px[p + 1], px[p + 2]]);
    };
    for (let x = x0; x <= x1; x++) {
      sample(x, y0);
      sample(x, y1);
    }
    for (let y = y0; y <= y1; y++) {
      sample(x0, y);
      sample(x1, y);
    }
    const median = [0, 1, 2].map((c) => samples.map((v) => v[c]).sort((a, b) => a - b)[samples.length >> 1]);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const p = (y * width + x) * 4;
        px[p] = median[0];
        px[p + 1] = median[1];
        px[p + 2] = median[2];
      }
    }
    // Fit the word to its recognized box.
    const [ox, oy] = map(w.x0, w.baseline ?? w.y1);
    const [rx, ry] = map(w.x1, w.baseline ?? w.y1);
    const [ux, uy] = map(w.x0, (w.baseline ?? w.y1) - (w.y1 - w.y0));
    const boxW = Math.hypot(rx - ox, ry - oy);
    const size = Math.max(4, Math.hypot(ux - ox, uy - oy) * 0.95);
    const natural = fontHandle.widthOf(w.text, size) || 1;
    const stretch = boxW / natural;
    const ax = ((rx - ox) / boxW) * stretch;
    const ay = ((ry - oy) / boxW) * stretch;
    const cx = (ux - ox) / Math.max(1e-6, Math.hypot(ux - ox, uy - oy));
    const cy = (uy - oy) / Math.max(1e-6, Math.hypot(ux - ox, uy - oy));
    lines.push(`/FolioEd ${fmt(size)} Tf ${fmt(ax)} ${fmt(ay)} ${fmt(cx)} ${fmt(cy)} ${fmt(ox)} ${fmt(oy)} Tm <${[...fontHandle.encode(w.text)].map((b) => b.toString(16).padStart(2, '0')).join('')}> Tj`);
    replaced++;
  }
  const stream = new PdfStream(new PdfDict({ Type: N('XObject'), Subtype: N('Image') }), new Uint8Array(0));
  writeImagePixels(doc, stream, px, width, height, { jpegQuality: o.jpegQuality ?? 70 });
  page.set('Resources', new PdfDict({ XObject: new PdfDict({ Back: doc.alloc(stream) }), Font: new PdfDict({ FolioEd: fontHandle.ref }) }));
  page.delete('PieceInfo');
  page.delete('Group');
  const content = `q ${fmt(crop.x1 - crop.x0)} 0 0 ${fmt(crop.y1 - crop.y0)} ${fmt(crop.x0)} ${fmt(crop.y0)} cm /Back Do Q\nBT 0 g\n${lines.join('\n')}\nET\n`;
  tree.setContentBytes(page, latin1Bytes(content));
  return { replaced, keptAsImage };
}
