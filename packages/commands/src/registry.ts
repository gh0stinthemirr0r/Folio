// One registry of every operation. The CLI, the server API, the UI's tool panels and command
// palette, and the coverage matrix are all generated from it, so a feature cannot exist in one
// surface and quietly be missing from another. Nothing here may import a Node module.
import { LoadOptions, PdfDocument, Signer, saveDocument, parsePageRange, pagesOf, signatureFields } from '@folio/core';

export type ParamType = 'string' | 'text' | 'number' | 'boolean' | 'pages' | 'color' | 'enum' | 'file' | 'files' | 'json' | 'password' | 'rect';

export interface ParamSpec {
  name: string;
  type: ParamType;
  label: string;
  help?: string;
  required?: boolean;
  default?: unknown;
  choices?: Array<string | { value: string; label: string }>;
  /** File types accepted, for file parameters. */
  accept?: string;
}

export interface OutFile {
  name: string;
  data: Uint8Array;
  mime: string;
}

export interface RunOutput {
  /** The document after the operation, when it produces one. */
  bytes?: Uint8Array;
  report?: unknown;
  files?: OutFile[];
  /** One line for a person. */
  message?: string;
  /** Set when a check ran correctly but the document failed it (CLI exit code 3). */
  failed?: boolean;
}

export interface RasterPage {
  width: number;
  height: number;
  /** RGBA, top row first. */
  data: Uint8Array | Uint8ClampedArray;
}

/** A trusted list as it is kept: what it said about itself, and how it was checked. */
export interface KeptTrustList {
  id: string;
  territory?: string;
  operator?: string;
  sequence?: number;
  issued?: string;
  nextUpdate?: string;
  signer?: string;
  signerFingerprint?: string;
  /** Whether the certificate that signed it was one it was expected to come from, or someone chose to take it anyway. */
  signerExpected: boolean;
  source: string;
  certificates: number;
  added: string;
}

/** What only the host can do. Commands needing a missing capability fail with a clear message. */
export interface HostCapabilities {
  rasterize?: (bytes: Uint8Array, pageIndex: number, dpi: number, password?: string) => Promise<RasterPage>;
  encodeJpeg?: (page: RasterPage, quality: number) => Promise<Uint8Array>;
  ocr?: (bytes: Uint8Array, options: Record<string, unknown>) => Promise<{ bytes: Uint8Array; report: unknown }>;
  script?: {
    run(doc: PdfDocument, code: string, o?: Record<string, unknown>): { ok: boolean; value?: unknown; error?: string; console: string[]; alerts: string[]; modified: boolean };
    /** Runs code once and records each statement, for stepping through afterward. */
    debug?(doc: PdfDocument, code: string, o?: Record<string, unknown>): unknown;
    recalculate(doc: PdfDocument): { ok: boolean; error?: string; changed: string[]; alerts: string[] };
    /** Runs the scripts of an XFA form. FormCalc does not need this, and JavaScript does. */
    xfa?(doc: PdfDocument, options: Record<string, unknown>): unknown;
    fill(doc: PdfDocument, values: Record<string, string | string[] | boolean>): { ok: boolean; accepted: string[]; rejected: Array<{ name: string; reason: string }>; changed: string[] };
  };
  spell?: (doc: PdfDocument, options: Record<string, unknown>) => Promise<unknown>;
  /** The dictionaries there are, and a way to add one. */
  spellLanguages?: () => Promise<string[]>;
  installDictionary?: (language: string, aff: Uint8Array, dic: Uint8Array) => Promise<void>;
  /** The recognition languages there is data for, and a way to get more. Data comes from a file when given one. */
  ocrLanguages?: () => Promise<string[]>;
  installOcrLanguage?: (language: string, o: { source?: string; data?: Uint8Array }) => Promise<{ language: string; bytes: number; sha256: string; from: string }>;
  fetch?: (url: string, body?: Uint8Array, contentType?: string) => Promise<Uint8Array>;
  timestamp?: (imprint: Uint8Array, alg: string) => Promise<Uint8Array>;
  /** Runs a PostScript program through a complete interpreter, when one is installed. */
  distill?: (ps: Uint8Array, options: Record<string, unknown>) => Promise<Uint8Array | null>;
  htmlToPdf?: (html: string, options: Record<string, unknown>) => Promise<Uint8Array>;
  /** Renders a web page, and pages it links to on the same site down to the given depth, one PDF each. */
  webPageToPdf?: (url: string, levels: number, options?: { maxPages?: number; otherSites?: boolean }) => Promise<Uint8Array[]>;
  /** Captures the screen or a window, as a PNG. */
  captureScreen?: (source?: string) => Promise<Uint8Array>;
  /** Acquires a page from a scanner through the system's own dialog, as an image file. */
  scanPage?: () => Promise<Uint8Array>;
  /** A signer whose key stays in the operating system's certificate store or on a smart card. */
  storeSigner?: (thumbprint: string) => Promise<Signer>;
  listStoreCertificates?: () => Promise<unknown[]>;
  /** Says text into a WAV file through the system's speech engine. */
  speak?: (text: string, options: { voice?: string; rate?: number }) => Promise<Uint8Array>;
  voices?: () => Promise<Array<{ name: string; language?: string; gender?: string }>>;
  /** Encodes pixels as JPEG 2000. */
  encodeJp2?: (page: RasterPage) => Promise<Uint8Array>;
  /** Where the cryptography comes from here, for those who have to say. */
  cryptoStatus?: () => Promise<Record<string, unknown>>;
  trustAnchors?: () => Uint8Array[];
  /** The operating system's own trusted root certificates, as DER. */
  systemTrustAnchors?: () => Promise<Uint8Array[]>;
  /** Acrobat's own files of trusted identities for this user, where it keeps them. */
  acrobatTrustFiles?: () => Promise<Array<{ name: string; data: Uint8Array }>>;
  /**
   * Printers here, and jobs sent straight to their drivers. On Windows a job is XPS with a print ticket; elsewhere the
   * printer is given the PDF. `print` may write to a file instead, as PDF printers do, where `outputFile` is given.
   */
  printing?: {
    format: 'xps' | 'pdf';
    printers(): Promise<Array<{ name: string; isDefault: boolean; driver?: string; port?: string; status?: string; xpsDriver?: boolean }>>;
    capabilities(printer: string): Promise<{ printer: string; features: Array<{ name: string; label: string; standard: boolean; options: Array<{ name: string; label: string }>; current?: string }>; papers: Array<{ option: string; label: string; width: number; height: number }>; duplex: boolean; color: boolean; maxCopies?: number; imageable?: [number, number, number, number] }>;
    print(data: Uint8Array, job: Record<string, unknown>): Promise<{ ok: boolean; status: string; jobId?: number; conflicts?: string }>;
    /** Opens the driver's own settings for a printer, which then hold for later jobs. */
    preferences?(printer: string): Promise<void>;
  };
  /** Trusted lists kept here, and the certificates they vouch for, which signature checks go by. */
  trustLists?: {
    list(): Promise<KeptTrustList[]>;
    keep(list: KeptTrustList, anchors: Uint8Array[]): Promise<void>;
    remove(id: string): Promise<boolean>;
    anchors(): Promise<Uint8Array[]>;
  };
}

export interface RunContext {
  fileName: string;
  password?: string;
  /** Opens documents encrypted to a certificate, by way of a digital ID. */
  certificateKey?: LoadOptions['certificateKey'];
  host: HostCapabilities;
}

export const loadOptions = (ctx: RunContext): LoadOptions => ({ password: ctx.password, certificateKey: ctx.certificateKey });

export type Group = 'Document' | 'Organize' | 'Edit' | 'Comment' | 'Forms' | 'Sign' | 'Protect' | 'Convert' | 'OCR' | 'Optimize' | 'Standards' | 'Accessibility' | 'Print Production' | 'Measure' | 'Compare' | 'Search' | 'Portfolio' | 'Automate' | 'Plug-ins';

export interface CommandDef {
  id: string;
  title: string;
  group: Group;
  summary: string;
  params: ParamSpec[];
  /** Runs with no input document. */
  creates?: boolean;
  /** Changes the document, so the UI records an undo step. */
  mutates?: boolean;
  /** Host capabilities this cannot run without. */
  needs?: Array<keyof HostCapabilities>;
  run(input: { bytes: Uint8Array; params: Record<string, unknown>; ctx: RunContext }): Promise<RunOutput>;
}

const registry = new Map<string, CommandDef>();

export function allCommands(): CommandDef[] {
  return [...registry.values()];
}

export function getCommand(id: string): CommandDef | undefined {
  return registry.get(id);
}

function checkParams(c: CommandDef, p: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...p };
  for (const spec of c.params) {
    let v = out[spec.name];
    if (v === undefined || v === null || v === '') {
      if (spec.default !== undefined) out[spec.name] = spec.default;
      else if (spec.required) throw new UsageError(`"${spec.label}" is required`);
      else delete out[spec.name];
      continue;
    }
    if (spec.type === 'number') {
      v = Number(v);
      if (!Number.isFinite(v)) throw new UsageError(`"${spec.label}" must be a number`);
      out[spec.name] = v;
    } else if (spec.type === 'files' && (!Array.isArray(v) || (spec.required && !v.length))) {
      throw new UsageError(`Choose files for "${spec.label}"`);
    } else if (spec.type === 'boolean' && typeof v !== 'boolean') out[spec.name] = v === 'true' || v === '1' || v === 'yes';
    else if (spec.type === 'enum') {
      const allowed = (spec.choices ?? []).map((x) => (typeof x === 'string' ? x : x.value));
      if (!allowed.includes(String(v))) throw new UsageError(`"${spec.label}" must be one of: ${allowed.join(', ')}`);
    } else if (spec.type === 'json' && typeof v === 'string') {
      try {
        out[spec.name] = JSON.parse(v);
      } catch {
        throw new UsageError(`"${spec.label}" is not valid JSON`);
      }
    } else if (spec.type === 'color' && typeof v === 'string') out[spec.name] = parseColor(v);
    else if (spec.type === 'rect' && typeof v === 'string') out[spec.name] = parseRect(v);
  }
  return out;
}

/** A person gave bad input. Distinct from a failure of the operation. */
export class UsageError extends Error {}

/** Suggested export names can originate in bookmarks or embedded files. Keep every result in its chosen folder. */
function outputFiles(files: OutFile[]): OutFile[] {
  const used = new Set<string>();
  const nextNumber = new Map<string, number>();
  return files.map((file) => {
    let name = file.name.normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().replace(/[. ]+$/, '') || 'file';
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = '_' + name;
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 20 ? name.slice(dot) : '';
    const stem = name.slice(0, name.length - ext.length).slice(0, 190);
    const key = (stem + ext).toLowerCase();
    let n = nextNumber.get(key) ?? 1;
    do {
      name = `${stem}${n === 1 ? '' : ` (${n})`}${ext}`;
      n++;
    } while (used.has(name.toLowerCase()));
    nextNumber.set(key, n);
    used.add(name.toLowerCase());
    return { ...file, name };
  });
}

export async function runCommand(id: string, input: { bytes?: Uint8Array; params?: Record<string, unknown>; fileName?: string; password?: string; certificateKey?: LoadOptions['certificateKey']; host?: HostCapabilities }): Promise<RunOutput> {
  const c = registry.get(id);
  if (!c) throw new UsageError(`Unknown command: ${id}`);
  const host = input.host ?? {};
  for (const need of c.needs ?? []) {
    if (!host[need]) throw new Error(`${c.title} is not available here: this host provides no ${need} support`);
  }
  if (!c.creates && !input.bytes) throw new UsageError(`${c.title} needs an input PDF`);
  const result = await c.run({ bytes: input.bytes ?? new Uint8Array(0), params: checkParams(c, input.params ?? {}), ctx: { fileName: input.fileName ?? 'document.pdf', password: input.password, certificateKey: input.certificateKey, host } });
  return result.files?.length ? { ...result, files: outputFiles(result.files) } : result;
}

export function parseColor(s: string): number[] {
  const hex = /^#?([0-9a-f]{6})$/i.exec(s.trim());
  if (hex) {
    const n = parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255);
  }
  const named: Record<string, number[]> = { black: [0, 0, 0], white: [1, 1, 1], red: [1, 0, 0], green: [0, 0.6, 0], blue: [0, 0, 1], yellow: [1, 1, 0], gray: [0.5, 0.5, 0.5], grey: [0.5, 0.5, 0.5] };
  if (named[s.trim().toLowerCase()]) return named[s.trim().toLowerCase()];
  const parts = s.split(/[\s,]+/).filter(Boolean).map(Number);
  if (parts.length && parts.every((v) => !Number.isNaN(v) && v >= 0 && v <= 1)) return parts;
  throw new UsageError(`"${s}" is not a color: use #rrggbb, a name, or numbers from 0 to 1`);
}

export function parseRect(s: string): { x0: number; y0: number; x1: number; y1: number } {
  const v = s.split(/[\s,]+/).filter(Boolean).map(Number);
  if (v.length !== 4 || !v.every(Number.isFinite)) throw new UsageError(`"${s}" is not a rectangle: use x0,y0,x1,y1`);
  return { x0: Math.min(v[0], v[2]), y0: Math.min(v[1], v[3]), x1: Math.max(v[0], v[2]), y1: Math.max(v[1], v[3]) };
}

export const PAGES: ParamSpec = { name: 'pages', type: 'pages', label: 'Pages', help: 'Use 1-3,7, odd, even or last. Leave empty for all pages.' };

export function pageIndices(doc: PdfDocument, spec: unknown): number[] {
  const count = pagesOf(doc).count;
  if (spec === undefined || spec === null || spec === '') return Array.from({ length: count }, (_, i) => i);
  try {
    const selected = Array.isArray(spec) ? spec : parsePageRange(String(spec), count);
    if (!selected.length || selected.some((i) => !Number.isInteger(i) || i < 0 || i >= count)) throw new UsageError('Choose valid pages');
    // Repeated or overlapping ranges must not rotate or stamp the same page more than once.
    return [...new Set<number>(selected)];
  } catch (e) {
    if (e instanceof RangeError) throw new UsageError(e.message);
    throw e;
  }
}

/** Signed files only ever take incremental updates, so that their signatures stay valid. */
export function saveAfterEdit(doc: PdfDocument): Uint8Array {
  return saveDocument(doc, { incremental: signatureFields(doc).length > 0 });
}

export const asBytes = (v: unknown): Uint8Array => (v instanceof Uint8Array ? v : new Uint8Array(v as ArrayBuffer));
const utf8 = new TextEncoder();
export const textFile = (name: string, text: string, mime = 'text/plain'): OutFile => ({ name, data: utf8.encode(text), mime });
export const baseName = (fileName: string): string => fileName.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');

type Spec = Omit<CommandDef, 'run'>;
type Input = { params: Record<string, unknown>; ctx: RunContext };

/** Loads, changes in place, saves. */
export function edit(spec: Omit<Spec, 'mutates'>, fn: (doc: PdfDocument, p: Record<string, unknown>, ctx: RunContext) => unknown | Promise<unknown>): void {
  registry.set(spec.id, {
    ...spec,
    mutates: true,
    run: async ({ bytes, params, ctx }) => {
      const doc = PdfDocument.load(bytes, loadOptions(ctx));
      const report = await fn(doc, params, ctx);
      return { bytes: saveAfterEdit(doc), report: report ?? undefined };
    },
  });
}

/** Loads and reads; the document does not change. */
export function read(spec: Spec, fn: (doc: PdfDocument, p: Record<string, unknown>, ctx: RunContext, bytes: Uint8Array) => unknown | Promise<unknown>): void {
  registry.set(spec.id, {
    ...spec,
    run: async ({ bytes, params, ctx }) => {
      const doc = PdfDocument.load(bytes, loadOptions(ctx));
      return { report: await fn(doc, params, ctx, bytes) };
    },
  });
}

/** What came of loading a plug-in. */
export interface LoadedPlugin {
  name: string;
  version: string;
  description?: string;
  commands: string[];
  error?: string;
}

let loadedPlugins: LoadedPlugin[] = [];

export function setLoadedPlugins(list: LoadedPlugin[]): void {
  loadedPlugins = list;
}

export const pluginsLoaded = (): LoadedPlugin[] => loadedPlugins;

export interface PluginCommand {
  /** Unique within the plug-in: letters and digits. */
  id: string;
  title: string;
  summary: string;
  params?: ParamSpec[];
  /** Whether it changes the document it is given. */
  mutates?: boolean;
  /** Whether it makes something from nothing, with no input document. */
  creates?: boolean;
  run(input: { bytes: Uint8Array; params: Record<string, unknown>; fileName: string }): RunOutput | Promise<RunOutput>;
}

/** Adds a plug-in's command, under the plug-in's own name so that it can never stand in for a built-in one. */
export function registerPluginCommand(plugin: string, def: PluginCommand): string {
  if (!/^[a-zA-Z][a-zA-Z0-9]{0,40}$/.test(def.id ?? '')) throw new Error('A plug-in command needs an id of letters and digits');
  if (typeof def.run !== 'function' || !def.title || !def.summary) throw new Error(`The command ${def.id} needs a title, a summary and a run function`);
  const id = `${plugin}.${def.id}`;
  if (registry.has(id)) throw new Error(`There is already a command called ${id}`);
  registry.set(id, {
    id,
    title: def.title,
    group: 'Plug-ins',
    summary: def.summary,
    params: def.params ?? [],
    mutates: def.mutates,
    creates: def.creates,
    run: async ({ bytes, params, ctx }: { bytes: Uint8Array } & Input) => def.run({ bytes, params, fileName: ctx.fileName }),
  } as unknown as CommandDef);
  return id;
}

/** The commands that a workflow's own named steps amount to. */
const STEP_COMMANDS: Record<string, string> = {
  watermark: 'edit.watermark', background: 'edit.background', headerFooter: 'edit.headerFooter', pageNumbers: 'edit.pageNumbers', rotate: 'pages.rotate', deletePages: 'pages.delete', metadata: 'doc.setInfo',
  initialView: 'doc.setInitialView', pageLabels: 'labels.set', bookmarksFromHeadings: 'bookmarks.fromHeadings', flattenComments: 'comments.flatten', flattenForm: 'forms.flatten', removeHidden: 'sanitize.remove', sanitize: 'sanitize.remove',
  redactPatterns: 'redact.mark', applyRedactions: 'redact.apply', encrypt: 'protect.encrypt', removeSecurity: 'protect.decrypt', convertToPdfA: 'standards.pdfa', convertToPdfX: 'standards.pdfx', preflight: 'preflight.run',
  autotag: 'a11y.autotag', accessibilityCheck: 'a11y.check', accessibilityFix: 'a11y.fix', convertColors: 'production.convertColors', fixHairlines: 'production.hairlines', printerMarks: 'production.marks', optimize: 'optimize.run', linearize: 'optimize.linearize', ocr: 'ocr.run', javascript: 'script.run',
};

/**
 * The commands a workflow would run. Someone who may not run a command must not reach it by naming it as a step,
 * so whoever applies policy checks these too. A step that is neither a command nor a known step is listed as itself.
 */
export function workflowCommands(workflow: unknown): string[] {
  const steps = (workflow as { steps?: Array<{ action?: unknown }> } | undefined)?.steps;
  if (!Array.isArray(steps)) return [];
  return steps.map((s) => String(s?.action ?? '')).filter((a) => a && a !== 'instruction').map((a) => STEP_COMMANDS[a] ?? a);
}

const UNAPPROVED_CIPHERS = new Set(['rc4-128', 'rc4-40']);
const UNAPPROVED_HASHES = new Set(['SHA-1', 'MD5']);

/**
 * Where an organization allows only approved algorithms, refuses to produce anything with others. This limits what
 * Folio will choose. It does not make the cryptographic code validated, which is a separate matter of certification.
 */
export function assertApprovedAlgorithms(id: string, params: Record<string, unknown>): void {
  const check = (command: string, p: Record<string, unknown>): void => {
    if ((command === 'protect.encrypt' || command === 'encrypt') && UNAPPROVED_CIPHERS.has(String(p.cipher ?? 'aes-256'))) throw new UsageError(`An administrator allows only approved algorithms, and ${String(p.cipher)} is not one`);
    if (command === 'sign.sign' && UNAPPROVED_HASHES.has(String(p.hash ?? ''))) throw new UsageError(`An administrator allows only approved algorithms, and ${String(p.hash)} is not one`);
  };
  check(id, params);
  if (id === 'workflow.run') for (const step of (params.workflow as { steps?: Array<{ action: string; params?: Record<string, unknown> }> } | undefined)?.steps ?? []) check(step.action, step.params ?? {});
}

/** So that a test's plug-in does not stay behind for the tests that count commands. */
export function unregisterForTest(id: string): void {
  registry.delete(id);
}

/** Full control over input and output. */
export function custom(spec: Spec, fn: (bytes: Uint8Array, p: Record<string, unknown>, ctx: RunContext) => Promise<RunOutput> | RunOutput): void {
  registry.set(spec.id, { ...spec, run: async ({ bytes, params, ctx }: { bytes: Uint8Array } & Input) => fn(bytes, params, ctx) });
}
