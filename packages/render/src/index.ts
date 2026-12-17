import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { setCMapProvider } from '@folio/core';

/**
 * Headless page rasterization for the CLI, server and tests.
 * pdf.js is an independent PDF implementation, so it doubles as an oracle for our own writer.
 */

const require = createRequire(import.meta.url);
const pdfjsRoot = dirname(require.resolve('pdfjs-dist/package.json'));
// In Node, pdf.js reads these with fs.readFile, which takes a plain path. A file:// string fails silently and it falls back.
const toDir = (p: string): string => p.split('\\').join('/') + '/';

// The engine's own text extraction reads the same predefined CJK CMaps.
setCMapProvider((name) => {
  const file = join(pdfjsRoot, 'cmaps', `${name}.bcmap`);
  return /^[\w-]+$/.test(name) && existsSync(file) ? new Uint8Array(readFileSync(file)) : null;
});

// PDF.js 6 applies soft masks to the pixels in Node when SVG filters are unavailable.
const COMMON = {
  standardFontDataUrl: toDir(join(pdfjsRoot, 'standard_fonts')),
  cMapUrl: toDir(join(pdfjsRoot, 'cmaps')),
  cMapPacked: true,
  wasmUrl: toDir(join(pdfjsRoot, 'wasm')),
  iccUrl: toDir(join(pdfjsRoot, 'iccs')),
  disableWorkerRendering: true,
  verbosity: 0,
  useSystemFonts: false,
  disableFontFace: true,
};

export interface OpenedPdf {
  numPages: number;
  doc: pdfjs.PDFDocumentProxy;
  close(): Promise<void>;
}

export async function openPdf(bytes: Uint8Array, password?: string): Promise<OpenedPdf> {
  // pdf.js takes ownership of its input buffer, so hand it a copy.
  const doc = await pdfjs.getDocument({ ...COMMON, data: new Uint8Array(bytes), password }).promise;
  return { numPages: doc.numPages, doc, close: () => doc.loadingTask.destroy() };
}

export interface RasterImage {
  width: number;
  height: number;
  /** RGBA, row-major, top row first. */
  data: Uint8ClampedArray;
  png(): Uint8Array;
  jpeg(quality?: number): Promise<Uint8Array>;
}

export async function renderPage(pdf: OpenedPdf, pageIndex: number, dpi = 150, opts: { background?: string; annotations?: boolean } = {}): Promise<RasterImage> {
  const page = await pdf.doc.getPage(pageIndex + 1);
  const viewport = page.getViewport({ scale: dpi / 72 });
  const canvas = createCanvas(Math.max(1, Math.ceil(viewport.width)), Math.max(1, Math.ceil(viewport.height)));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = opts.background ?? '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({
    canvas: canvas as unknown as HTMLCanvasElement,
    canvasContext: ctx as unknown as CanvasRenderingContext2D,
    viewport,
    annotationMode: opts.annotations === false ? pdfjs.AnnotationMode.DISABLE : pdfjs.AnnotationMode.ENABLE,
  }).promise;
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  page.cleanup();
  return {
    width: canvas.width,
    height: canvas.height,
    data: img.data as unknown as Uint8ClampedArray,
    png: () => new Uint8Array(canvas.toBuffer('image/png')),
    jpeg: async (quality = 85) => new Uint8Array(await canvas.encode('jpeg', quality)),
  };
}

export async function pageText(pdf: OpenedPdf, pageIndex: number): Promise<string> {
  const page = await pdf.doc.getPage(pageIndex + 1);
  const tc = await page.getTextContent();
  return tc.items.map((i) => ('str' in i ? i.str + (i.hasEOL ? '\n' : '') : '')).join('');
}

/** Fraction of pixels whose channels differ by more than the threshold. */
export function imageDifference(a: RasterImage, b: RasterImage, threshold = 16): number {
  if (a.width !== b.width || a.height !== b.height) return 1;
  let diff = 0;
  const n = a.data.length;
  for (let i = 0; i < n; i += 4) {
    if (Math.abs(a.data[i] - b.data[i]) > threshold || Math.abs(a.data[i + 1] - b.data[i + 1]) > threshold || Math.abs(a.data[i + 2] - b.data[i + 2]) > threshold) diff++;
  }
  return diff / (n / 4);
}

export function bundledFontPath(name: string): string {
  return join(pdfjsRoot, 'standard_fonts', name);
}


/**
 * The open fonts Folio ships to stand in for Office's when a document's own are not on the machine: Liberation (Arial,
 * Times New Roman and Courier New, to the same widths), Carlito (Calibri), TeX Gyre Schola (Century Schoolbook), and
 * Caladea and TeX Gyre Pagella as look-alikes. Each folder carries its license.
 */
export function metricFontsFolder(): string {
  return join(dirname(require.resolve('@folio/render/package.json')), 'fonts');
}
