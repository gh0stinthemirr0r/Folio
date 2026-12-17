// The window's side of the engine thread, and what the window does on its behalf.
import type { CommandDef, ParamSpec, RunOutput } from '@folio/commands';
// The legacy build runs on browsers a few years old, which matters for web deployments.
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { createWorker, OEM } from 'tesseract.js';
import { isOcrLanguageCode, encodePng } from '@folio/core';
import { ocrDocument, wordsFromTesseract, Recognizer, RasterizerFactory } from '@folio/ocr';
import { desktop } from './platform';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
export { pdfjs };

export const assetBase = new URL('vendor/', document.baseURI).href;
export const PDF_OPTIONS = {
  cMapUrl: `${assetBase}pdfjs/cmaps/`,
  cMapPacked: true,
  standardFontDataUrl: `${assetBase}pdfjs/standard_fonts/`,
  wasmUrl: `${assetBase}pdfjs/wasm/`,
  iccUrl: `${assetBase}pdfjs/iccs/`,
  // Overlay tools and the print pipeline need the page canvas on the main thread.
  disableWorkerRendering: true,
  useSystemFonts: false,
};

export type CommandInfo = Pick<CommandDef, 'id' | 'title' | 'group' | 'summary' | 'creates' | 'mutates' | 'needs'> & { params: ParamSpec[] };

export class EngineError extends Error {
  constructor(
    message: string,
    readonly kind: 'password' | 'rights' | 'usage' | 'failure',
    /** For a document whose key a Folio server holds: which server, and the document's number there. */
    readonly detail?: { server: string; id: string },
  ) {
    super(message);
  }
}

const worker = new Worker(new URL('./engine.worker.ts', import.meta.url), { type: 'module' });
// The worker learns whether printers are reachable, and in which form they take jobs, before anything runs.
void (async () => worker.postMessage({ type: 'init', assetBase, printFormat: desktop ? await desktop.printFormat().catch(() => null) : null }))();

const pending = new Map<number, { ok: (v: never) => void; fail: (e: Error) => void }>();
let nextId = 1;

async function rasterize(bytes: Uint8Array, pageIndex: number, dpi: number, password?: string): Promise<{ width: number; height: number; data: Uint8ClampedArray }> {
  const doc = await pdfjs.getDocument({ ...PDF_OPTIONS, data: new Uint8Array(bytes), password }).promise;
  try {
    return await rasterizePage(doc, pageIndex, dpi);
  } finally {
    await doc.loadingTask.destroy();
  }
}

async function rasterizePage(doc: pdfjs.PDFDocumentProxy, pageIndex: number, dpi: number): Promise<{ width: number; height: number; data: Uint8ClampedArray }> {
  const page = await doc.getPage(pageIndex + 1);
  const viewport = page.getViewport({ scale: dpi / 72 });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, canvasContext: ctx, viewport }).promise;
  page.cleanup();
  return { width: canvas.width, height: canvas.height, data: ctx.getImageData(0, 0, canvas.width, canvas.height).data };
}

const browserRasterizer: RasterizerFactory = async (bytes, password) => {
  const doc = await pdfjs.getDocument({ ...PDF_OPTIONS, data: new Uint8Array(bytes), password }).promise;
  return { page: (i, dpi) => rasterizePage(doc, i, dpi), close: () => doc.loadingTask.destroy() };
};

export const ocrProgress = { listener: null as null | ((text: string) => void) };

async function runOcr(bytes: Uint8Array, options: Record<string, unknown>): Promise<{ bytes: Uint8Array; report: unknown }> {
  const languages = (options.languages as string[] | undefined) ?? ['eng'];
  for (const language of languages) {
    if (!isOcrLanguageCode(String(language))) throw new Error(`"${language}" is not a language code. Use one such as deu or chi_sim.`);
    const found = await fetch(`${assetBase}tesseract/lang/${language}.traineddata.gz`, { method: 'HEAD' }).then((r) => r.ok, () => false);
    if (!found) throw new Error(`There is no data for the language ${language}. Get it under Preferences, or with "Get a recognition language".`);
  }
  const tess = await createWorker(languages, OEM.LSTM_ONLY, {
    workerPath: `${assetBase}tesseract/worker.min.js`,
    corePath: `${assetBase}tesseract/core/`,
    langPath: `${assetBase}tesseract/lang`,
    gzip: true,
    workerBlobURL: false,
    cacheMethod: 'none',
  });
  const recognizer: Recognizer = {
    async recognize(page) {
      const png = encodePng({ width: page.width, height: page.height, components: 4, data: new Uint8Array(page.data) });
      const { data } = await tess.recognize(new Blob([png as BlobPart], { type: 'image/png' }), {}, { blocks: true, text: false });
      return wordsFromTesseract(data.blocks as never, page.width, page.height, data.confidence);
    },
    close: async () => void (await tess.terminate()),
  };
  try {
    const { bytes: out, ...report } = await ocrDocument(bytes, browserRasterizer, recognizer, {
      ...(options as object),
      onProgress: (e) => ocrProgress.listener?.(e.stage === 'deskew' ? `Checking page ${e.pageIndex + 1} for skew` : `Reading page ${e.done + (e.stage === 'done' ? 0 : 1)} of ${e.total}`),
    });
    return { bytes: out, report };
  } finally {
    await recognizer.close();
  }
}

const windowMethods: Record<string, (...a: never[]) => Promise<unknown>> = {
  rasterize,
  ocr: runOcr,
  htmlToPdf: async (html: string) => {
    if (!desktop) throw new Error('Converting web pages needs the desktop app');
    return desktop.htmlToPdf(html);
  },
  webPageToPdf: async (url: string, levels: number, options?: { maxPages?: number; otherSites?: boolean }) => {
    if (!desktop) throw new Error('Capturing web pages needs the desktop app');
    return desktop.webPageToPdf(url, levels, options);
  },
  captureScreen: async (source?: string) => {
    if (!desktop) throw new Error('Capturing the screen needs the desktop app');
    return desktop.captureScreen(source);
  },
  pluginList: async () => (desktop ? desktop.plugins() : []),
  trustListsList: async () => (desktop ? desktop.trustLists() : []),
  trustListsKeep: async (list: unknown, anchors: Uint8Array[]) => {
    if (!desktop) throw new Error('Keeping trusted lists needs the desktop app');
    await desktop.keepTrustList(list, anchors);
  },
  trustListsRemove: async (id: string) => (desktop ? desktop.removeTrustList(id) : false),
  trustListsAnchors: async () => (desktop ? desktop.trustListAnchors() : []),
  ocrLanguages: async () => {
    if (!desktop) return ['eng'];
    return (await desktop.ocrLanguages()).installed;
  },
  installOcrLanguage: async (language: string, o: { source?: string; data?: Uint8Array }) => {
    if (!desktop) throw new Error('Adding languages needs the desktop app');
    if (o?.source) throw new Error('Where languages come from is set by an administrator here.');
    return desktop.installOcrLanguage(language, o?.data);
  },
  spellLanguages: async () => (desktop ? desktop.dictionaries() : ['en']),
  installDictionary: async (language: string, aff: Uint8Array, dic: Uint8Array) => {
    if (!desktop) throw new Error('Adding dictionaries needs the desktop app');
    await desktop.addDictionary(language, aff, dic);
  },
  scanPage: async () => {
    if (!desktop) throw new Error('Scanning needs the desktop app');
    return desktop.scanPage();
  },
  speak: async (text: string, options: { voice?: string; rate?: number }) => {
    if (!desktop) throw new Error('Saving speech as sound needs the desktop app');
    return desktop.speak(text, options);
  },
  voices: async () => (desktop ? desktop.voices() : []),
  systemTrustAnchors: async () => (desktop ? desktop.systemTrust() : []),
  acrobatTrustFiles: async () => (desktop ? desktop.acrobatTrustFiles() : []),
  printers: async () => (desktop ? desktop.printers() : []),
  printerCapabilities: async (printer: string) => {
    if (!desktop) throw new Error('Printing straight to a printer needs the desktop app');
    return desktop.printerCapabilities(printer);
  },
  printJob: async (data: Uint8Array, job: Record<string, unknown>) => {
    if (!desktop) throw new Error('Printing straight to a printer needs the desktop app');
    return desktop.printJob(data, job);
  },
  printerPreferences: async (printer: string) => {
    if (!desktop) throw new Error("The printer's own settings need the desktop app");
    return desktop.printerPreferences(printer);
  },
  fetch: async (url: string, body?: Uint8Array, contentType?: string) => {
    if (desktop) return desktop.fetch(url, body, contentType);
    const res = await fetch(url, body ? { method: 'POST', body: body as BodyInit, headers: contentType ? { 'Content-Type': contentType } : undefined } : undefined);
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  },
};

worker.onmessage = async (e: MessageEvent) => {
  const m = e.data;
  if (m.type === 'ask') {
    try {
      const value = await windowMethods[m.method](...(m.args as never[]));
      worker.postMessage({ type: 'answer', id: m.id, value });
    } catch (err) {
      worker.postMessage({ type: 'answer', id: m.id, error: (err as Error).message });
    }
    return;
  }
  const p = pending.get(m.id);
  if (!p) return;
  pending.delete(m.id);
  if (m.error !== undefined) p.fail(new EngineError(m.error, m.kind, m.detail));
  else p.ok(m.out as never);
};

let workerFailure: EngineError | null = null;
worker.onerror = (e) => {
  workerFailure = new EngineError(`The engine stopped. Reopen Folio to retry. ${e.message}`, 'failure');
  for (const [id, p] of pending) {
    pending.delete(id);
    p.fail(workerFailure);
  }
};

function send<T>(message: Record<string, unknown>): Promise<T> {
  if (workerFailure) return Promise.reject(workerFailure);
  const id = nextId++;
  return new Promise<T>((ok, fail) => {
    pending.set(id, { ok: ok as (v: never) => void, fail });
    try {
      worker.postMessage({ ...message, id });
    } catch (error) {
      pending.delete(id);
      fail(error);
    }
  });
}

let catalog: Promise<CommandInfo[]> | null = null;
export const listCommands = (): Promise<CommandInfo[]> => (catalog ??= send<CommandInfo[]>({ type: 'list' }));

export function run(command: string, input: { bytes?: Uint8Array; params?: Record<string, unknown>; fileName?: string; password?: string; scripting?: boolean }): Promise<RunOutput> {
  // The worker receives a copy, so the undo history keeps its own.
  return send<RunOutput>({ type: 'run', command, bytes: input.bytes && new Uint8Array(input.bytes), params: input.params ?? {}, scripting: input.scripting, fileName: input.fileName, password: input.password });
}
