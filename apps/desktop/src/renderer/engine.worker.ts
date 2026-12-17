// The engine thread: every command runs here, so that the window stays responsive. Things only the
// window can do (rendering, OCR) are asked of it over the same channel.
import { HostCapabilities, LoadedPlugin, PluginCommand, UsageError, allCommands, registerPluginCommand, runCommand, setLoadedPlugins } from '@folio/commands';
import * as folioCore from '@folio/core';
import { PasswordError, RightsServerError, scriptNeeded, setCMapProvider, setDefaultFontProvider, setNamedFontProvider, setStandardFontProvider, standardFontFile, encodeJpeg, PdfDocument } from '@folio/core';
import { ScriptEngine } from '@folio/script';
import { combineCheckers, createSpellChecker, dictionaryShelf, spellCheckDocument } from '@folio/spell';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import quickjsVariant from '@jitl/quickjs-singlefile-browser-release-sync';

let assetBase = '';
let script: ScriptEngine | null = null;
const spellChecker = dictionaryShelf(async (name) => {
  try {
    return { aff: await fetchBytes(`dict/${name}.aff`), dic: await fetchBytes(`dict/${name}.dic`) };
  } catch {
    return null;
  }
});
const callbacks = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
let nextCall = 1;

function askWindow<T>(method: string, ...args: unknown[]): Promise<T> {
  const id = nextCall++;
  return new Promise<T>((ok, fail) => {
    callbacks.set(id, { ok: ok as (v: unknown) => void, fail });
    postMessage({ type: 'ask', id, method, args });
  });
}

async function fetchBytes(path: string): Promise<Uint8Array> {
  const res = await fetch(assetBase + path);
  if (!res.ok) throw new Error(`Could not load ${path}`);
  return new Uint8Array(await res.arrayBuffer());
}

async function start(base: string): Promise<void> {
  assetBase = base;
  setCMapProvider((name) => {
    if (!/^[\w-]+$/.test(name)) return null;
    // Workers may read synchronously, which the engine's text code needs.
    const x = new XMLHttpRequest();
    x.open('GET', `${assetBase}pdfjs/cmaps/${name}.bcmap`, false);
    x.responseType = 'arraybuffer';
    x.send();
    return x.status === 200 ? new Uint8Array(x.response as ArrayBuffer) : null;
  });
  const font = await fetchBytes('pdfjs/standard_fonts/LiberationSans-Regular.ttf');
  // Chinese, Japanese and Korean come from the system's own fonts, where the app can reach them.
  const system = new Map<string, Uint8Array | null>();
  setDefaultFontProvider((_family, o) => {
    const need = o?.text ? scriptNeeded(o.text) : null;
    if (!need) return font;
    if (!system.has(need)) {
      const x = new XMLHttpRequest();
      // At the app's own root, where the main process answers, not under vendor/ with the files.
      x.open('GET', new URL(`/system-font/${need}`, assetBase).href, false);
      x.responseType = 'arraybuffer';
      try {
        x.send();
        system.set(need, x.status === 200 ? new Uint8Array(x.response as ArrayBuffer) : null);
      } catch {
        system.set(need, null);
      }
    }
    return system.get(need) ?? font;
  });
  // A document's own fonts, by family, from the machine. Each is asked for once.
  const named = new Map<string, Uint8Array | null>();
  setNamedFontProvider((family, o) => {
    const key = `${family}|${o.bold ? 1 : 0}|${o.italic ? 1 : 0}`;
    if (!named.has(key)) {
      const x = new XMLHttpRequest();
      x.open('GET', new URL(`/named-font?family=${encodeURIComponent(family)}&bold=${o.bold ? 1 : 0}&italic=${o.italic ? 1 : 0}`, assetBase).href, false);
      x.responseType = 'arraybuffer';
      try {
        x.send();
        named.set(key, x.status === 200 ? new Uint8Array(x.response as ArrayBuffer) : null);
      } catch {
        named.set(key, null);
      }
    }
    return named.get(key)!;
  });
  setStandardFontProvider((name) => {
    const x = new XMLHttpRequest();
    x.open('GET', `${assetBase}pdfjs/standard_fonts/${standardFontFile(name)}`, false);
    x.responseType = 'arraybuffer';
    x.send();
    return x.status === 200 ? new Uint8Array(x.response as ArrayBuffer) : null;
  });
  script = await ScriptEngine.create(await newQuickJSWASMModuleFromVariant(quickjsVariant as never));
  await loadPlugins();
}

/**
 * Plug-ins an administrator has put in place. They run here in the engine's thread, which has no way to the files, the network
 * or the rest of the machine, so they can do to a document what a command can and nothing more.
 */
async function loadPlugins(): Promise<void> {
  const report: LoadedPlugin[] = [];
  for (const p of await askWindow<Array<{ name: string; version: string; description?: string; main: string; error?: string }>>('pluginList').catch(() => [])) {
    const loaded: LoadedPlugin = { name: p.name, version: p.version, description: p.description, commands: [], error: p.error };
    report.push(loaded);
    if (p.error) continue;
    try {
      const module = (await import(/* @vite-ignore */ `${assetBase}plugins/${p.name}/${p.main}`)) as { default?: unknown };
      if (typeof module.default !== 'function') throw new Error('The main file has to export a function by default');
      await (module.default as (folio: unknown) => unknown)({
        core: folioCore,
        command(def: PluginCommand): void {
          loaded.commands.push(registerPluginCommand(p.name, def));
        },
      });
    } catch (e) {
      loaded.error = (e as Error).message;
    }
  }
  setLoadedPlugins(report);
}

const host: HostCapabilities = {
  rasterize: (bytes, pageIndex, dpi, password) => askWindow('rasterize', bytes, pageIndex, dpi, password),
  encodeJpeg: async (page, quality) => encodeJpeg(new Uint8Array(page.data), page.width, page.height, quality),
  ocr: (bytes, options) => askWindow('ocr', bytes, options),
  htmlToPdf: (html) => askWindow('htmlToPdf', html),
  webPageToPdf: (url, levels, options) => askWindow('webPageToPdf', url, levels, options),
  captureScreen: (source) => askWindow('captureScreen', source),
  scanPage: () => askWindow('scanPage'),
  speak: (text, options) => askWindow('speak', text, options),
  systemTrustAnchors: () => askWindow('systemTrustAnchors'),
  acrobatTrustFiles: () => askWindow('acrobatTrustFiles'),
  voices: () => askWindow('voices'),
  distill: async () => null,
  fetch: (url, body, contentType) => askWindow('fetch', url, body, contentType),
  script: {
    run: (doc: PdfDocument, code, o) => script!.run(doc, code, o as never),
    debug: (doc: PdfDocument, code, o) => script!.debug(doc, code, o as never),
    recalculate: (doc: PdfDocument) => script!.recalculate(doc),
    xfa: (doc, options) => script!.xfa(doc, options as never),
    fill: (doc: PdfDocument, values) => script!.fill(doc, values),
  },
  spell: async (doc, options) => {
    let checker = await spellChecker(options.languages as string[] | undefined);
    if (options.aff && options.dic) checker = combineCheckers([createSpellChecker({ aff: options.aff as Uint8Array, dic: options.dic as Uint8Array }), checker]);
    return spellCheckDocument(doc, checker, options as never);
  },
  trustLists: {
    list: () => askWindow('trustListsList'),
    keep: (list, anchors) => askWindow('trustListsKeep', list, anchors),
    remove: (id) => askWindow('trustListsRemove', id),
    anchors: () => askWindow('trustListsAnchors'),
  },
  spellLanguages: () => askWindow('spellLanguages'),
  installDictionary: (language, aff, dic) => askWindow('installDictionary', language, aff, dic),
  ocrLanguages: () => askWindow('ocrLanguages'),
  installOcrLanguage: (language, o) => askWindow('installOcrLanguage', language, o),
};

const ready = new Promise<void>((resolve, reject) => {
  self.addEventListener('message', (e: MessageEvent) => {
    if (e.data.type === 'init') {
      if (e.data.printFormat === 'xps' || e.data.printFormat === 'pdf') {
        host.printing = {
          format: e.data.printFormat,
          printers: () => askWindow('printers'),
          capabilities: (printer) => askWindow('printerCapabilities', printer),
          print: (data, job) => askWindow('printJob', data, job),
          preferences: (printer) => askWindow('printerPreferences', printer),
        };
      }
      start(e.data.assetBase).then(resolve, reject);
    }
  });
});

self.addEventListener('message', async (e: MessageEvent) => {
  const m = e.data;
  if (m.type === 'answer') {
    const c = callbacks.get(m.id);
    callbacks.delete(m.id);
    if (m.error) c?.fail(new Error(m.error));
    else c?.ok(m.value);
    return;
  }
  if (m.type !== 'list' && m.type !== 'run') return;
  try {
    await ready;
    if (m.type === 'list') {
      postMessage({ type: 'done', id: m.id, out: allCommands().map(({ id, title, group, summary, params, creates, mutates, needs }) => ({ id, title, group, summary, params, creates, mutates, needs })) });
      return;
    }
    const out = await runCommand(m.command, { bytes: m.bytes, params: m.params, fileName: m.fileName, password: m.password, host: m.scripting === false ? { ...host, script: undefined } : host });
    const report = out.report === undefined ? undefined : JSON.parse(JSON.stringify(out.report, (_k, v) => (v instanceof Uint8Array ? undefined : typeof v === 'bigint' ? v.toString() : v)));
    const transfer: Transferable[] = [];
    if (out.bytes && out.bytes !== m.bytes) transfer.push(out.bytes.buffer as ArrayBuffer);
    postMessage({ type: 'done', id: m.id, out: { ...out, report } }, { transfer });
  } catch (err) {
    const error = err as Error;
    const rights = error instanceof RightsServerError ? { server: error.server, id: error.rightsId } : undefined;
    postMessage({ type: 'done', id: m.id, error: error.message, kind: error instanceof PasswordError ? 'password' : rights ? 'rights' : error instanceof UsageError ? 'usage' : 'failure', detail: rights });
  }
});
