// Node host for OCR: tesseract.js with language data on disk, so nothing is downloaded at run time.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createWorker, OEM } from 'tesseract.js';
import { encodePng, isOcrLanguageCode } from '@folio/core';
import { openPdf, renderPage } from '@folio/render';
import { RasterizerFactory, Recognizer, wordsFromTesseract, RasterPage } from './index';

const require = createRequire(import.meta.url);

export interface NodeRecognizerOptions {
  languages?: string[];
  /** Folder of <lang>.traineddata(.gz). Defaults to the bundled English data. */
  langPath?: string;
  /** More folders to look in, such as where downloaded languages are kept. */
  moreLangPaths?: string[];
}

function bundledLangPath(lang: string): string | null {
  try {
    return join(dirname(require.resolve(`@tesseract.js-data/${lang}/package.json`)), '4.0.0_best_int');
  } catch {
    return null;
  }
}

const dataIn = (folder: string, lang: string): string | null => [`${lang}.traineddata.gz`, `${lang}.traineddata`].map((f) => join(folder, f)).find((f) => existsSync(f)) ?? null;

/** Creates a recognizer. Languages without local data are an error, never a silent download. */
export async function createNodeRecognizer(o: NodeRecognizerOptions = {}): Promise<Recognizer> {
  const languages = o.languages?.length ? o.languages : ['eng'];
  // These become file names, and may have come from anyone.
  for (const l of languages) if (!isOcrLanguageCode(String(l))) throw new Error(`"${l}" is not a language code. Use one such as deu or chi_sim.`);
  const found = languages.map((l) => {
    const folders = [o.langPath, ...(o.moreLangPaths ?? []), bundledLangPath(l)].filter((x): x is string => !!x);
    for (const folder of folders) {
      const file = dataIn(folder, l);
      if (file) return file;
    }
    return null;
  });
  const missing = languages.filter((_, i) => !found[i]);
  if (missing.length) throw new Error(`No language data for ${missing.join(', ')}. Get it with "folio ocr install-language", install @tesseract.js-data/<lang>, or pass langPath.`);
  // The recognizer reads from one folder, in one form, so languages kept apart are brought together for the run.
  const files = found as string[];
  const oneFolder = files.every((f) => dirname(f) === dirname(files[0]) && f.endsWith('.gz') === files[0].endsWith('.gz'));
  let together: string | null = null;
  if (!oneFolder) {
    together = mkdtempSync(join(tmpdir(), 'folio-ocr-lang-'));
    for (const [i, f] of files.entries()) {
      if (f.endsWith('.gz')) writeFileSync(join(together, `${languages[i]}.traineddata`), gunzipSync(readFileSync(f)));
      else copyFileSync(f, join(together, `${languages[i]}.traineddata`));
    }
  }
  const langPath = together ?? dirname(files[0]);
  const cachePath = join(tmpdir(), 'folio-ocr-cache');
  mkdirSync(cachePath, { recursive: true });
  const worker = await createWorker(languages, OEM.LSTM_ONLY, { langPath, cachePath, gzip: !together && files[0].endsWith('.gz') });
  return {
    async recognize(page: RasterPage) {
      const png = encodePng({ width: page.width, height: page.height, components: 4, data: new Uint8Array(page.data.buffer, page.data.byteOffset, page.data.byteLength) });
      const { data } = await worker.recognize(Buffer.from(png), {}, { blocks: true, text: false });
      return wordsFromTesseract(data.blocks as never, page.width, page.height, data.confidence);
    },
    async close() {
      await worker.terminate();
      if (together) rmSync(together, { recursive: true, force: true });
    },
  };
}

export const nodeRasterizer: RasterizerFactory = async (bytes, password) => {
  const pdf = await openPdf(bytes, password);
  return {
    page: async (index, dpi) => {
      const r = await renderPage(pdf, index, dpi, { background: 'white', annotations: false });
      return { width: r.width, height: r.height, data: r.data };
    },
    close: () => pdf.close(),
  };
};
