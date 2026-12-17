// What Node gives the commands: rendering, OCR, scripting, spelling, network access, and an
// optional full PostScript interpreter when Ghostscript is installed.
import { findBrowser, printHtml, printWebPages } from './browser';
import { canSpeak, listVoices, speakToWav } from './speech';
import { execFile, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { HostCapabilities, KeptTrustList } from '@folio/commands';
import { openPdf, renderPage } from '@folio/render';
import { isOcrLanguageCode, ocrDataProblem, ocrLanguageAddress, encodeJpeg, FallbackScript, fontFolders, InstalledFonts, PdfDocument, scriptNeeded, setDefaultFontProvider, setNamedFontProvider, setStandardFontProvider, standardFontFile, SYSTEM_FONT_PATHS } from '@folio/core';
import { ocrDocument } from '@folio/ocr';
import { createNodeRecognizer, nodeRasterizer } from '@folio/ocr/node';
import { ScriptEngine } from '@folio/script';
import { combineCheckers, createSpellChecker, dictionaryShelf, DictionaryFiles, spellCheckDocument } from '@folio/spell';
import { bundledFontPath, metricFontsFolder } from '@folio/render';
import { listWindowsCertificates, windowsStoreSigner } from './certstore';
import { printingHost } from './host-printing';
import { acrobatTrustFiles, systemRootCertificates } from './system-trust';
import { encodeJp2 } from './jp2';
import { chooseCryptoEngine, cryptoStatus } from './crypto-engine';

const require = createRequire(import.meta.url);

/** A permissive default for embedding when a file names a font that is not present. */
let bundled: Uint8Array | undefined;
const systemFonts = new Map<FallbackScript, Uint8Array | null>();

function systemFont(script: FallbackScript): Uint8Array | null {
  if (!systemFonts.has(script)) {
    const found = (SYSTEM_FONT_PATHS[process.platform]?.[script] ?? []).find((p) => existsSync(p));
    systemFonts.set(script, found ? new Uint8Array(readFileSync(found)) : null);
  }
  return systemFonts.get(script)!;
}

setDefaultFontProvider((_family, o) => {
  const script = o?.text ? scriptNeeded(o.text) : null;
  const system = script && systemFont(script);
  if (system) return system;
  return (bundled ??= new Uint8Array(readFileSync(bundledFontPath('LiberationSans-Regular.ttf'))));
});

// A document's own fonts, from this machine, so that its lines break where its author saw them break.
const installed = new InstalledFonts(
  {
    list: (dir) => {
      try {
        return readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, folder: e.isDirectory() }));
      } catch {
        return [];
      }
    },
    read: (path, offset, length) => {
      const fd = openSync(path, 'r');
      try {
        const out = new Uint8Array(length);
        return out.subarray(0, readSync(fd, out, 0, length, offset));
      } finally {
        closeSync(fd);
      }
    },
    size: (path) => statSync(path).size,
    readAll: (path) => new Uint8Array(readFileSync(path)),
  },
  // The machine's fonts first, then the open fonts Folio ships to stand in for Office's. FOLIO_FONTS=bundled hides the
  // machine's own, to see a document as it comes out where its fonts are missing.
  [...(process.env.FOLIO_FONTS === 'bundled' ? [] : fontFolders(process.platform, process.env)), metricFontsFolder().replace(/\\/g, '/')],
);
setNamedFontProvider((family, o) => installed.find(family, o));

setStandardFontProvider((name) => {
  const path = bundledFontPath(standardFontFile(name));
  return existsSync(path) ? new Uint8Array(readFileSync(path)) : null;
});

/** Reads a file of any size. Node's own call stops at 2 GB, so a larger one comes in pieces. */
export function readLargeFile(path: string): Uint8Array {
  const size = statSync(path).size;
  if (size < 2 ** 31 - 4096) return new Uint8Array(readFileSync(path));
  const out = new Uint8Array(size);
  const fd = openSync(path, 'r');
  try {
    let at = 0;
    while (at < size) {
      const got = readSync(fd, out, at, Math.min(size - at, 2 ** 30), at);
      if (!got) throw new Error(`${path} ended early`);
      at += got;
    }
  } finally {
    closeSync(fd);
  }
  return out;
}

function findGhostscript(): string | null {
  // Where it is not on the path, an administrator can say where it is.
  const candidates = [...(process.env.FOLIO_GS ? [process.env.FOLIO_GS] : []), ...(process.platform === 'win32' ? ['gswin64c', 'gswin32c', 'gs'] : ['gs'])];
  for (const c of candidates) {
    const r = spawnSync(c, ['--version'], { stdio: 'ignore', shell: false });
    if (r.status === 0) return c;
  }
  return null;
}

/** Where added dictionaries and recognition languages are kept: a folder named by the environment, or one in the home folder. */
const dictionaryFolder = (): string => process.env.FOLIO_DICTIONARY_HOME || join(homedir(), '.folio', 'dictionaries');
const ocrDataFolder = (): string => process.env.FOLIO_OCR_DATA || join(homedir(), '.folio', 'ocr-languages');
const dictionaryFolders = (): string[] => [
  ...(process.env.FOLIO_DICTIONARIES ?? '').split(delimiter).filter(Boolean),
  dictionaryFolder(),
  ...(process.platform === 'win32' ? [] : ['/usr/share/hunspell', '/usr/share/myspell', '/usr/share/myspell/dicts']),
];

function readDictionary(name: string): DictionaryFiles | null {
  // A language's Hunspell files, in a folder of dictionaries or as an npm package such as dictionary-de.
  for (const folder of dictionaryFolders()) {
    for (const stem of [join(folder, name), join(folder, name, 'index')]) {
      if (existsSync(`${stem}.aff`) && existsSync(`${stem}.dic`)) return { aff: readFileSync(`${stem}.aff`), dic: readFileSync(`${stem}.dic`) };
    }
  }
  const dir = (require.resolve.paths(`dictionary-${name}`) ?? []).map((p) => join(p, `dictionary-${name}`)).find((p) => existsSync(join(p, 'index.aff')));
  return dir ? { aff: readFileSync(join(dir, 'index.aff')), dic: readFileSync(join(dir, 'index.dic')) } : null;
}

const spellChecker = dictionaryShelf(readDictionary);

function listDictionaries(): string[] {
  const found = new Set<string>();
  for (const folder of dictionaryFolders()) {
    if (!existsSync(folder)) continue;
    for (const entry of readdirSync(folder)) {
      if (entry.endsWith('.aff')) found.add(entry.slice(0, -4));
      else if (existsSync(join(folder, entry, 'index.aff'))) found.add(entry);
    }
  }
  for (const root of require.resolve.paths('dictionary-en') ?? []) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root)) if (entry.startsWith('dictionary-') && existsSync(join(root, entry, 'index.aff'))) found.add(entry.slice('dictionary-'.length));
  }
  return [...found].sort();
}

/** Trusted lists kept as a file each, with the certificates they vouch for. */
const trustListFolder = (): string => process.env.FOLIO_TRUST_LISTS || join(homedir(), '.folio', 'trust-lists');
type KeptFile = { list: KeptTrustList; anchors: string[] };
const fileForList = (id: string): string => join(trustListFolder(), `${id.replace(/[^\w-]/g, '_')}.json`);
const keptFiles = (): KeptFile[] => (existsSync(trustListFolder()) ? readdirSync(trustListFolder()).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(trustListFolder(), f), 'utf8')) as KeptFile) : []);

const fileTrustLists: NonNullable<HostCapabilities['trustLists']> = {
  list: async () => keptFiles().map((k) => k.list),
  keep: async (list, anchors) => {
    mkdirSync(trustListFolder(), { recursive: true });
    writeFileSync(fileForList(list.id), JSON.stringify({ list, anchors: anchors.map((a) => Buffer.from(a).toString('base64')) }));
  },
  remove: async (id) => {
    if (!existsSync(fileForList(id))) return false;
    rmSync(fileForList(id));
    return true;
  },
  anchors: async () => keptFiles().flatMap((k) => k.anchors.map((a) => new Uint8Array(Buffer.from(a, 'base64')))),
};

export interface NodeHostOptions {
  /** Network access for revocation checks and timestamps. Off unless asked for. */
  allowNetwork?: boolean;
  langPath?: string;
  trust?: Uint8Array[];
}

export async function createNodeHost(o: NodeHostOptions = {}): Promise<HostCapabilities> {
  chooseCryptoEngine();
  const scripts = await ScriptEngine.create();
  const gs = findGhostscript();
  const host: HostCapabilities = {
    rasterize: async (bytes, pageIndex, dpi, password) => {
      const pdf = await openPdf(bytes, password);
      try {
        const r = await renderPage(pdf, pageIndex, dpi, { annotations: true });
        return { width: r.width, height: r.height, data: r.data };
      } finally {
        await pdf.close();
      }
    },
    encodeJpeg: async (page, quality) => encodeJpeg(new Uint8Array(page.data), page.width, page.height, quality),
    ocr: async (bytes, options) => {
      const languages = options.languages as string[] | undefined;
      const recognizer = await createNodeRecognizer({ languages, langPath: o.langPath, moreLangPaths: [ocrDataFolder()] });
      try {
        const { bytes: out, ...report } = await ocrDocument(bytes, nodeRasterizer, recognizer, options as never);
        return { bytes: out, report };
      } finally {
        await recognizer.close();
      }
    },
    script: {
      run: (doc: PdfDocument, code: string, opts?: Record<string, unknown>) => scripts.run(doc, code, opts as never),
      debug: (doc: PdfDocument, code: string, opts?: Record<string, unknown>) => scripts.debug(doc, code, opts as never),
      recalculate: (doc: PdfDocument) => scripts.recalculate(doc),
      xfa: (doc: PdfDocument, options) => scripts.xfa(doc, options as never),
      fill: (doc: PdfDocument, values) => scripts.fill(doc, values),
    },
    spell: async (doc, options) => {
      let checker = await spellChecker(options.languages as string[] | undefined);
      if (options.aff && options.dic) checker = combineCheckers([createSpellChecker({ aff: options.aff as Uint8Array, dic: options.dic as Uint8Array }), checker]);
      return spellCheckDocument(doc, checker, options as never);
    },
    spellLanguages: async () => listDictionaries(),
    installDictionary: async (language, aff, dic) => {
      createSpellChecker({ aff, dic });
      mkdirSync(dictionaryFolder(), { recursive: true });
      writeFileSync(join(dictionaryFolder(), `${language}.aff`), aff);
      writeFileSync(join(dictionaryFolder(), `${language}.dic`), dic);
    },
    ocrLanguages: async () => {
      const found = new Set<string>();
      for (const folder of [o.langPath, ocrDataFolder()]) {
        if (folder && existsSync(folder)) for (const f of readdirSync(folder)) if (/\.traineddata(\.gz)?$/.test(f)) found.add(f.split('.')[0]);
      }
      for (const root of require.resolve.paths('@tesseract.js-data/eng') ?? []) {
        const scoped = join(root, '@tesseract.js-data');
        if (existsSync(scoped)) for (const lang of readdirSync(scoped)) found.add(lang);
      }
      return [...found].sort();
    },
    installOcrLanguage: async (language, r) => {
      if (!isOcrLanguageCode(language)) throw new Error(`"${language}" is not a language code. Use one such as deu or chi_sim.`);
      let got = r.data;
      let from = 'a file';
      if (!got) {
        // Only ever on request, and only where the person running this has allowed the network at all.
        if (!o.allowNetwork) throw new Error('Getting a language uses the network, so it needs --allow-network, or pass the data as a file.');
        const address = ocrLanguageAddress(language, r.source ?? process.env.FOLIO_OCR_SOURCE);
        const res = await fetch(address.href, { redirect: 'follow' });
        if (!res.ok) throw new Error(`${address.hostname} answered ${res.status} for ${language}`);
        got = new Uint8Array(await res.arrayBuffer());
        from = address.href;
      }
      const packed = got[0] === 0x1f && got[1] === 0x8b;
      const raw = packed ? gunzipSync(got) : got;
      const problem = ocrDataProblem(raw);
      if (problem) throw new Error(`What came for ${language} is not usable. ${problem}`);
      mkdirSync(ocrDataFolder(), { recursive: true });
      const out = packed ? got : gzipSync(raw);
      writeFileSync(join(ocrDataFolder(), `${language}.traineddata.gz`), out);
      return { language, bytes: out.length, sha256: createHash('sha256').update(out).digest('hex'), from };
    },
    cryptoStatus: async () => cryptoStatus(),
    trustAnchors: () => o.trust ?? [],
    trustLists: fileTrustLists,
    encodeJp2: encodeJp2,
  };
  if (process.platform === 'win32') {
    host.storeSigner = (thumbprint) => windowsStoreSigner(thumbprint);
    host.listStoreCertificates = () => listWindowsCertificates();
  }
  host.printing = printingHost();
  // The operating system's trusted roots, as Node reads them from it, for those who choose to trust them.
  host.systemTrustAnchors = async () => systemRootCertificates();
  host.acrobatTrustFiles = async () => acrobatTrustFiles().map((f) => ({ name: f.name, data: f.data }));
  if (o.allowNetwork) {
    host.fetch = async (url, body, contentType) => {
      const res = await fetch(url, body ? { method: 'POST', body: body as BodyInit, headers: contentType ? { 'Content-Type': contentType } : undefined } : undefined);
      if (!res.ok) throw new Error(`${url} answered ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    };
  }
  const browser = findBrowser();
  if (browser) {
    host.htmlToPdf = (html) => printHtml(browser, html);
    if (o.allowNetwork) host.webPageToPdf = (url, levels, options) => printWebPages(browser, url, { levels, ...options });
  }
  if (canSpeak()) {
    host.speak = async (text, o) => speakToWav(text, o);
    host.voices = async () => listVoices();
  }
  if (gs) {
    host.distill = (ps, options) =>
      new Promise((resolve) => {
        const dir = mkdtempSync(join(tmpdir(), 'folio-distill-'));
        const input = join(dir, 'in.ps');
        const output = join(dir, 'out.pdf');
        writeFileSync(input, ps);
        // A settings file is PostScript too, and goes first, so that the interpreter honors all of it.
        const settings: string[] = [];
        if (options?.jobOptions) {
          settings.push(join(dir, 'settings.joboptions'));
          writeFileSync(settings[0], options.jobOptions as Uint8Array);
        }
        // SAFER confines the interpreter to the files named here.
        execFile(gs, ['-q', '-dSAFER', '-dBATCH', '-dNOPAUSE', '-sDEVICE=pdfwrite', `-sOutputFile=${output}`, ...settings, input], (err) => {
          try {
            resolve(err ? null : new Uint8Array(readFileSync(output)));
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        });
      });
  }
  return host;
}

