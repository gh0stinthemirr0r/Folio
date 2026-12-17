// OCR orchestration. Recognizer and rasterizer are supplied by the host, so the same flow runs in
// Node (CLI, server) and in the browser worker (desktop and web UI).
import { PdfDocument, saveDocument, pagesOf, pageOcrNeed, addOcrTextLayer, detectSkew, deskewPage, toGray, makePageClearScan, makePageEditable, cleanScan, replacePageWithRaster, OcrPageResult } from '@folio/core';

export interface RasterPage {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
}

export interface Rasterizer {
  page(index: number, dpi: number): Promise<RasterPage>;
  close(): Promise<void>;
}

export type RasterizerFactory = (bytes: Uint8Array, password?: string) => Promise<Rasterizer>;

export interface Recognizer {
  recognize(page: RasterPage): Promise<OcrPageResult>;
  close(): Promise<void>;
}

export interface OcrOptions {
  /** 'searchable' keeps the page image and adds invisible text. 'editable' rebuilds the page as live text over a cleaned image. */
  mode?: 'searchable' | 'editable' | 'clearscan';
  dpi?: number;
  pages?: number[];
  /** Recognize pages that already have text. Default false: such pages are left alone. */
  force?: boolean;
  /** Straighten crooked scans. Default true. */
  deskew?: boolean;
  /** Whiten paper and remove specks. This replaces the page image, so it defaults to off. */
  clean?: boolean;
  /** Words below this confidence are dropped from the layer. Default 30. */
  minConfidence?: number;
  password?: string;
  onProgress?: (e: { pageIndex: number; done: number; total: number; stage: 'deskew' | 'recognize' | 'done' }) => void;
}

export interface OcrPageOutcome {
  pageIndex: number;
  status: 'recognized' | 'skipped';
  /** In a font made from the scan: words left as pictures, and how many glyphs it took. */
  keptAsImage?: number;
  glyphs?: number;
  reason?: string;
  words: number;
  confidence: number;
  /** Rotation applied to straighten the page, in degrees counterclockwise. */
  deskewedBy: number;
}

export interface OcrOutcome {
  bytes: Uint8Array;
  pages: OcrPageOutcome[];
  recognized: number;
  skipped: number;
  meanConfidence: number;
}

/** Runs OCR across a document, returning new bytes and a per-page report. */
export async function ocrDocument(bytes: Uint8Array, rasterize: RasterizerFactory, recognizer: Recognizer, o: OcrOptions = {}): Promise<OcrOutcome> {
  const doc = PdfDocument.load(bytes, { password: o.password });
  const tree = pagesOf(doc);
  const indices = o.pages ?? Array.from({ length: tree.count }, (_, i) => i);
  const dpi = o.dpi ?? 300;
  const outcomes = new Map<number, OcrPageOutcome>();
  const work: number[] = [];
  for (const i of indices) {
    const need = pageOcrNeed(doc, i);
    if (need.needed || (o.force && need.reason !== 'empty')) work.push(i);
    else outcomes.set(i, { pageIndex: i, status: 'skipped', reason: need.reason, words: 0, confidence: 0, deskewedBy: 0 });
  }
  let current = bytes;
  const skew = new Map<number, number>();
  if (o.deskew !== false && work.length) {
    const low = await rasterize(current, o.password);
    try {
      let done = 0;
      for (const i of work) {
        o.onProgress?.({ pageIndex: i, done: done++, total: work.length, stage: 'deskew' });
        const r = await low.page(i, 100);
        const { angle, confidence } = detectSkew(toGray(r.data, r.width, r.height), r.width, r.height);
        if (Math.abs(angle) >= 0.2 && confidence > 0.05) {
          deskewPage(doc, i, -angle);
          skew.set(i, -angle);
        }
      }
    } finally {
      await low.close();
    }
    if (skew.size) current = saveDocument(doc, { incremental: false });
  }
  let conf = 0;
  let confWords = 0;
  const hi = await rasterize(current, skew.size ? undefined : o.password);
  try {
    let done = 0;
    for (const i of work) {
      o.onProgress?.({ pageIndex: i, done, total: work.length, stage: 'recognize' });
      const raster = await hi.page(i, dpi);
      const result = await recognizer.recognize(raster);
      const kept = result.words.filter((w) => w.confidence >= (o.minConfidence ?? 30));
      for (const w of kept) {
        conf += w.confidence;
        confWords++;
      }
      if (o.mode === 'clearscan') {
        const r = makePageClearScan(doc, i, raster.data, { ...result, words: kept }, { minConfidence: o.minConfidence });
        outcomes.set(i, { pageIndex: i, status: 'recognized', words: r.replaced, confidence: result.confidence, deskewedBy: skew.get(i) ?? 0, keptAsImage: r.keptAsImage, glyphs: r.glyphs });
      } else if (o.mode === 'editable') {
        const r = makePageEditable(doc, i, raster.data, { ...result, words: kept }, { minConfidence: o.minConfidence });
        outcomes.set(i, { pageIndex: i, status: 'recognized', words: r.replaced, confidence: result.confidence, deskewedBy: skew.get(i) ?? 0 });
      } else {
        if (o.clean) {
          cleanScan(raster.data, raster.width, raster.height);
          replacePageWithRaster(doc, i, new Uint8Array(raster.data), raster.width, raster.height, { jpegQuality: 80 });
        }
        const r = addOcrTextLayer(doc, i, result, { minConfidence: o.minConfidence ?? 30 });
        outcomes.set(i, { pageIndex: i, status: 'recognized', words: r.words, confidence: result.confidence, deskewedBy: skew.get(i) ?? 0 });
      }
      o.onProgress?.({ pageIndex: i, done: ++done, total: work.length, stage: 'done' });
    }
  } finally {
    await hi.close();
  }
  const pages = indices.map((i) => outcomes.get(i)!);
  return {
    bytes: work.length ? saveDocument(doc, { incremental: false }) : bytes,
    pages,
    recognized: work.length,
    skipped: indices.length - work.length,
    meanConfidence: confWords ? conf / confWords : 0,
  };
}

interface TessWord {
  text: string;
  confidence: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
  symbols?: Array<{ text: string; confidence: number; bbox: { x0: number; y0: number; x1: number; y1: number } }>;
  baseline?: { y0: number; y1: number; has_baseline?: boolean };
}
interface TessLine {
  words: TessWord[];
  baseline?: { y0: number; y1: number; has_baseline?: boolean };
}
interface TessBlock {
  paragraphs: Array<{ lines: TessLine[] }>;
}

/** Turns Tesseract's block tree into flat words carrying line numbers and baselines. */
export function wordsFromTesseract(blocks: TessBlock[] | null | undefined, width: number, height: number, confidence: number): OcrPageResult {
  const words: OcrPageResult['words'] = [];
  let line = 0;
  for (const b of blocks ?? []) {
    for (const p of b.paragraphs ?? []) {
      for (const l of p.lines ?? []) {
        for (const w of l.words ?? []) {
          const text = (w.text ?? '').trim();
          if (!text) continue;
          const bl = w.baseline ?? l.baseline;
          const mid = bl && bl.has_baseline !== false ? (bl.y0 + bl.y1) / 2 : undefined;
          const usable = mid !== undefined && mid > w.bbox.y0 && mid <= w.bbox.y1 + (w.bbox.y1 - w.bbox.y0) * 0.5;
          words.push({ text, x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1, baseline: usable ? mid : undefined, confidence: w.confidence, line, symbols: w.symbols?.map((c) => ({ text: c.text, confidence: c.confidence, x0: c.bbox.x0, y0: c.bbox.y0, x1: c.bbox.x1, y1: c.bbox.y1 })) });
        }
        line++;
      }
    }
  }
  return { width, height, words, confidence };
}
