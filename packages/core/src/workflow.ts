import { PdfDocument } from './document';
import { addPageNumbers, addBackground, addHeaderFooter, addWatermark, BackgroundOptions, HeaderFooterOptions, WatermarkOptions } from './edit/stamping';
import { OptimizeOptions, OPTIMIZE_PRESETS, optimizeDocument, linearize } from './optimize';
import { applyRedactions, findText, markSearchHits, removeHiddenInfo, SANITIZE_ALL, SanitizeOptions, REDACTION_PATTERNS } from './redact';
import { flattenAnnotations } from './annots/annotations';
import { flattenForm } from './forms/fields';
import { writeInfo, DocumentInfo } from './meta';
import { InitialView, writeInitialView, writePageLabelRanges, bookmarksFromHeadings, writeBookmarks } from './nav';
import { SecurityHandler, EncryptionSpec } from './crypto/security';
import { convertToPdfA, convertToPdfX, runPreflight, PdfAConversionOptions } from './preflight/preflight';
import { autotagDocument, checkAccessibility, fixAccessibility } from './a11y';
import { rotatePages, parsePageRange } from './assemble';
import { pagesOf } from './pages';
import { saveDocument } from './writer';
import { XmlNode, parseXml, xmlChildren } from './xml';
import { convertColors, ConvertColorsOptions, fixHairlines, addPrinterMarks, PrinterMarkOptions } from './production';

/** A hosted capability that cannot live in the pure engine, such as OCR or a signature with a smart card. */
export type HostStep = (bytes: Uint8Array, params: Record<string, unknown>, ctx: WorkflowContext) => Promise<Uint8Array> | Uint8Array;

export interface WorkflowContext {
  fileName: string;
  log(message: string): void;
  /** Asks a person for input, when a step is flagged prompt-on-run. Returns null to skip the step. */
  prompt?(step: WorkflowStep): Promise<Record<string, unknown> | null>;
  host?: Record<string, HostStep>;
  /** Reports produced by steps. */
  artifacts: Array<{ step: string; name: string; data: unknown }>;
  cancelled?: () => boolean;
}

export interface WorkflowStep {
  /** Registry key, such as "watermark". */
  action: string;
  label?: string;
  params?: Record<string, unknown>;
  /** Prompt the operator at run time. */
  prompt?: boolean;
  /** Keep going if this step fails. */
  continueOnError?: boolean;
  /** Explanatory text shown to the operator, the Action Wizard's "instruction" step. */
  instruction?: string;
}

export interface Workflow {
  name: string;
  description?: string;
  version?: number;
  steps: WorkflowStep[];
  output?: { suffix?: string; overwrite?: boolean; folder?: string; format?: 'pdf' };
}

export interface StepResult {
  action: string;
  label?: string;
  ok: boolean;
  skipped?: boolean;
  message?: string;
  ms: number;
}

type StepFn = (doc: PdfDocument, p: Record<string, unknown>, ctx: WorkflowContext) => void | string;

const pageParam = (doc: PdfDocument, p: Record<string, unknown>): number[] => {
  const n = pagesOf(doc).count;
  return typeof p.pages === 'string' ? parsePageRange(p.pages, n) : Array.isArray(p.pages) ? (p.pages as number[]) : Array.from({ length: n }, (_, i) => i);
};

/** Steps that transform a document in place. */
const IN_PLACE: Record<string, { label: string; run: StepFn }> = {
  watermark: { label: 'Add Watermark', run: (d, p) => addWatermark(d, p as unknown as WatermarkOptions) },
  background: { label: 'Add Background', run: (d, p) => addBackground(d, p as unknown as BackgroundOptions) },
  headerFooter: { label: 'Add Header & Footer', run: (d, p, c) => void addHeaderFooter(d, { fileName: c.fileName, ...(p as unknown as HeaderFooterOptions) }) },
  pageNumbers: { label: 'Add Page Numbers', run: (d, p) => void addPageNumbers(d, p) },
  rotate: { label: 'Rotate Pages', run: (d, p) => rotatePages(d, pageParam(d, p), Number(p.angle ?? 90)) },
  deletePages: { label: 'Delete Pages', run: (d, p) => pagesOf(d).removePages(pageParam(d, p)) },
  metadata: { label: 'Set Document Properties', run: (d, p) => writeInfo(d, p as unknown as Partial<DocumentInfo>) },
  initialView: { label: 'Set Initial View', run: (d, p) => writeInitialView(d, p as unknown as InitialView) },
  pageLabels: { label: 'Number Pages', run: (d, p) => writePageLabelRanges(d, (p.ranges as never) ?? []) },
  bookmarksFromHeadings: { label: 'Add Bookmarks from Headings', run: (d, p) => writeBookmarks(d, bookmarksFromHeadings(d, Number(p.maxLevel ?? 3))) },
  flattenComments: { label: 'Flatten Comments', run: (d, p) => `Flattened ${flattenAnnotations(d, p)} comment(s)` },
  flattenForm: { label: 'Flatten Form', run: (d) => `Flattened ${flattenForm(d)} field(s)` },
  removeHidden: { label: 'Remove Hidden Information', run: (d, p) => removeHiddenInfo(d, { ...SANITIZE_ALL, ...(p as SanitizeOptions) }).join(', ') },
  sanitize: { label: 'Sanitize Document', run: (d) => removeHiddenInfo(d, SANITIZE_ALL).join(', ') },
  redactPatterns: {
    label: 'Search & Redact',
    run: (d, p) => {
      let n = 0;
      for (const pat of (p.patterns as string[]) ?? Object.keys(REDACTION_PATTERNS)) n += markSearchHits(d, findText(d, { pattern: pat as keyof typeof REDACTION_PATTERNS }), { overlayText: p.overlayText as string });
      if (typeof p.query === 'string') n += markSearchHits(d, findText(d, { query: p.query, caseSensitive: !!p.caseSensitive, wholeWord: !!p.wholeWord }), { overlayText: p.overlayText as string });
      return `Marked ${n} item(s) for redaction`;
    },
  },
  applyRedactions: {
    label: 'Apply Redactions',
    run: (d) => {
      const r = applyRedactions(d);
      return `Removed ${r.glyphsRemoved} character(s), ${r.imagesEdited + r.imagesRemoved} image(s), ${r.pathsRemoved} path(s)`;
    },
  },
  encrypt: {
    label: 'Encrypt with Password',
    run: (d, p) => {
      d.pendingSecurity = SecurityHandler.fromSpec(p as unknown as EncryptionSpec);
    },
  },
  removeSecurity: {
    label: 'Remove Security',
    run: (d) => {
      d.pendingSecurity = null;
    },
  },
  convertToPdfA: {
    label: 'Convert to PDF/A',
    run: (d, p, c) => {
      const r = convertToPdfA(d, p as PdfAConversionOptions);
      c.artifacts.push({ step: 'convertToPdfA', name: 'PDF/A conversion', data: r });
      return r.passed ? 'Conversion passed its check' : `${r.remaining.length} issue(s) remain`;
    },
  },
  convertToPdfX: { label: 'Convert to PDF/X', run: (d, p) => convertToPdfX(d, (p.version as 'PDF/X-4') ?? 'PDF/X-4').join(', ') },
  preflight: {
    label: 'Preflight',
    run: (d, p, c) => {
      const r = runPreflight(d, String(p.profile ?? 'syntax'));
      c.artifacts.push({ step: 'preflight', name: `Preflight ${r.profile}`, data: r });
      if (!r.passed && p.failOnError) throw new Error(`Preflight failed with ${r.summary.error} error(s)`);
      return `${r.profile}: ${r.summary.error} error(s), ${r.summary.warning} warning(s)`;
    },
  },
  autotag: {
    label: 'Add Tags',
    run: (d, p) => {
      const r = autotagDocument(d, { language: p.language as string, replaceExisting: !!p.replaceExisting });
      return `Tagged ${r.pages} page(s): ${r.headings} heading(s), ${r.tables} table(s), ${r.figures} figure(s)`;
    },
  },
  accessibilityCheck: {
    label: 'Accessibility Check',
    run: (d, _p, c) => {
      const r = checkAccessibility(d);
      c.artifacts.push({ step: 'accessibilityCheck', name: 'Accessibility report', data: r });
      return `${r.summary.failed} failed, ${r.summary.manual} need manual review`;
    },
  },
  accessibilityFix: { label: 'Fix Accessibility Issues', run: (d, p) => fixAccessibility(d, (p.fixes as never) ?? ['title', 'language', 'displayTitle', 'tabOrder', 'tooltips'], p as never).join(', ') },
  convertColors: { label: 'Convert Colors', run: (d, p) => void convertColors(d, p as unknown as ConvertColorsOptions) },
  fixHairlines: { label: 'Fix Hairlines', run: (d, p) => `Widened ${fixHairlines(d, p)} line(s)` },
  printerMarks: { label: 'Add Printer Marks', run: (d, p) => void addPrinterMarks(d, p as PrinterMarkOptions) },
};

/** Steps that take bytes and give bytes. */
const BYTES: Record<string, { label: string; run: (b: Uint8Array, p: Record<string, unknown>, c: WorkflowContext) => Uint8Array }> = {
  optimize: {
    label: 'Optimize',
    run: (b, p, c) => {
      const preset = typeof p.preset === 'string' ? OPTIMIZE_PRESETS[p.preset] : undefined;
      const r = optimizeDocument(b, (preset ?? p) as OptimizeOptions);
      c.log(`Size ${r.report.before} to ${r.report.after} bytes`);
      c.artifacts.push({ step: 'optimize', name: 'Optimization', data: r.report });
      return r.bytes;
    },
  },
  linearize: { label: 'Fast Web View', run: (b) => linearize(b) },
};

export function listWorkflowActions(extra: Record<string, HostStep> = {}): Array<{ id: string; label: string; host: boolean }> {
  return [
    ...Object.entries(IN_PLACE).map(([id, v]) => ({ id, label: v.label, host: false })),
    ...Object.entries(BYTES).map(([id, v]) => ({ id, label: v.label, host: false })),
    ...Object.keys(extra).map((id) => ({ id, label: id, host: true })),
  ];
}

export function isKnownAction(action: string, host?: Record<string, HostStep>): boolean {
  return action in IN_PLACE || action in BYTES || !!host?.[action] || action === 'instruction';
}

/** Runs a workflow on one file. Failures stop the run unless the step says otherwise. */
export async function runWorkflow(input: Uint8Array, wf: Workflow, ctx: WorkflowContext): Promise<{ bytes: Uint8Array; results: StepResult[]; ok: boolean }> {
  let bytes = input;
  const results: StepResult[] = [];
  let ok = true;
  for (const step of wf.steps) {
    if (ctx.cancelled?.()) {
      results.push({ action: step.action, ok: false, skipped: true, message: 'Cancelled', ms: 0 });
      ok = false;
      break;
    }
    const t0 = Date.now();
    let params = step.params ?? {};
    if (step.prompt && ctx.prompt) {
      const ans = await ctx.prompt(step);
      if (ans === null) {
        results.push({ action: step.action, label: step.label, ok: true, skipped: true, ms: 0 });
        continue;
      }
      params = { ...params, ...ans };
    }
    try {
      let message: string | undefined;
      if (step.action === 'instruction') message = step.instruction;
      else if (IN_PLACE[step.action]) {
        const doc = PdfDocument.load(bytes);
        message = IN_PLACE[step.action].run(doc, params, ctx) || undefined;
        bytes = saveDocument(doc);
      } else if (BYTES[step.action]) bytes = BYTES[step.action].run(bytes, params, ctx);
      else if (ctx.host?.[step.action]) bytes = await ctx.host[step.action](bytes, params, ctx);
      else throw new Error(`This action is not available here: ${step.action}`);
      results.push({ action: step.action, label: step.label ?? IN_PLACE[step.action]?.label ?? BYTES[step.action]?.label, ok: true, message, ms: Date.now() - t0 });
      if (message) ctx.log(`${step.label ?? step.action}: ${message}`);
    } catch (e) {
      const message = (e as Error).message;
      results.push({ action: step.action, label: step.label, ok: false, message, ms: Date.now() - t0 });
      ctx.log(`${step.label ?? step.action} failed: ${message}`);
      if (!step.continueOnError) {
        ok = false;
        break;
      }
    }
  }
  return { bytes, results, ok };
}

// ------------------------------------------------------------------ built-in workflows

export const BUILTIN_WORKFLOWS: Workflow[] = [
  { name: 'Make Accessible', description: 'Tag the document, set its title and language, then run the accessibility check', steps: [{ action: 'autotag' }, { action: 'accessibilityFix' }, { action: 'accessibilityCheck' }] },
  { name: 'Archive Documents', description: 'Make scans searchable, then convert to PDF/A for long-term storage', steps: [{ action: 'ocr', continueOnError: true }, { action: 'convertToPdfA', params: { part: 2, conformance: 'B' } }, { action: 'preflight', params: { profile: 'pdfa-2b' } }] },
  { name: 'Publish Sensitive Information', description: 'Redact identifiers and remove everything hidden before release', steps: [{ action: 'redactPatterns', params: { patterns: ['ssn', 'creditCard', 'email', 'phone'], overlayText: 'REDACTED' } }, { action: 'applyRedactions' }, { action: 'sanitize' }] },
  { name: 'Optimize for Web and Mobile', description: 'Shrink images and enable Fast Web View', steps: [{ action: 'optimize', params: { preset: 'web' } }] },
  { name: 'Prepare for Print', description: 'Fix hairlines, check against PDF/X-4, add printer marks', steps: [{ action: 'fixHairlines' }, { action: 'convertToPdfX', params: { version: 'PDF/X-4' } }, { action: 'preflight', params: { profile: 'pdfx-4' } }, { action: 'printerMarks', params: { trimMarks: true, registrationMarks: true, colorBars: true } }] },
  { name: 'Optimize Scanned Documents', description: 'Recognize text and reduce file size', steps: [{ action: 'ocr' }, { action: 'optimize', params: { preset: 'balanced' } }] },
];

// ------------------------------------------------------------------ importing Acrobat action sequences

/** How a .sequ command maps to a Folio step. Commands not listed are reported as unsupported on import. */
const SEQU_COMMANDS: Record<string, string> = {
  GeneralInfo: 'metadata',
  OpenInfo: 'initialView',
  'Annots:Tool:RedactMenuItem': 'redactPatterns',
  'Annots:Tool:ApplyRedactionsMenuItem': 'applyRedactions',
  RemoveHiddenInfo: 'removeHidden',
  SanitizeDocumentCmd: 'sanitize',
  'CALS:Preflight': 'preflight',
  PDFOptimizer: 'optimize',
  ReduceFileSize: 'optimize',
  'Adobe:MakeAccessible': 'autotag',
  'AccCheck:DoCheck': 'accessibilityCheck',
  'Scan:OPT': 'ocr',
  'Cpt:CapturePages': 'ocr',
  Watermark: 'watermark',
  'COMP:AddWatermark': 'watermark',
  HeaderFooter: 'headerFooter',
  'COMP:AddHeadFoot': 'headerFooter',
  DocBackground: 'background',
  RotatePagesCW: 'rotate',
  SaveAsPDFA: 'convertToPdfA',
  SaveAsPDFX: 'convertToPdfX',
  DocSecurity: 'encrypt',
  SetTabOrder: 'accessibilityFix',
  SetReadingLanguage: 'accessibilityFix',
  SetAlternateText: 'a11y.figures',
  'Adobe:FindsFormFields': 'forms.detect',
};

/** Steps of a sequence that have no work of their own here: a workflow saves what it did when it ends. */
const SEQU_NOTHING_TO_DO = new Set(['WorkflowPlaybackSaveFiles']);

/** The settings written inside a command, as they come. */
function sequenceItems(n: XmlNode): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const items of xmlChildren(n)) {
    const kind = items.name.split(':').pop();
    if (kind === 'Items') {
      if (items.attrs.name) out[items.attrs.name] = sequenceItems(items);
      else Object.assign(out, sequenceItems(items));
    } else if (kind === 'Item' && items.attrs.name) {
      const v = items.attrs.value;
      out[items.attrs.name] = items.attrs.type === 'boolean' ? v === 'true' : items.attrs.type === 'integer' ? Number(v) : v;
    }
  }
  return out;
}

/** What a command's settings come to as a step here, where they carry over. */
function sequenceStep(name: string, items: Record<string, unknown>): { action: string; params?: Record<string, unknown> } | null {
  const mapped = SEQU_COMMANDS[name];
  if (!mapped) return null;
  if (name === 'OpenInfo') {
    // Those listed as left alone stay out of it.
    const leave = (items.LeaveAsIs ?? {}) as Record<string, unknown>;
    const names: Record<string, string> = { CenterWindow: 'centerWindow', DisplayDocTitle: 'displayDocTitle', FitWindow: 'fitWindow', HideMenubar: 'hideMenubar', HideToolbar: 'hideToolbar', HideWindowUI: 'hideWindowUI' };
    const params: Record<string, unknown> = {};
    for (const [from, to] of Object.entries(names)) if (leave[from] !== true && typeof items[from] === 'boolean') params[to] = items[from];
    return { action: mapped, params: Object.keys(params).length ? params : undefined };
  }
  if (name === 'CALS:Preflight') {
    // A profile that converts is that conversion here. One that checks runs the closest check.
    const profile = String(items.CALS_PREFLIGHT_CMD_PROFILE_DICTKEY ?? '');
    const pdfa = /ConverttoPDFA(\d)([abu])/i.exec(profile);
    if (pdfa) return { action: 'convertToPdfA', params: { part: pdfa[1], conformance: pdfa[2].toUpperCase() } };
    const pdfx = /ConverttoPDFX(1a|3|4)/i.exec(profile);
    if (pdfx) return { action: 'convertToPdfX', params: { version: pdfx[1] === '1a' ? 'PDF/X-1:2001' : pdfx[1] === '3' ? 'PDF/X-3:2002' : 'PDF/X-4' } };
    if (/Converttos?RGB/i.test(profile)) return { action: 'convertColors', params: { target: 'DeviceRGB' } };
    if (/ConverttoCMYK/i.test(profile)) return { action: 'convertColors', params: { target: 'DeviceCMYK' } };
    if (/Converttograyscale/i.test(profile)) return { action: 'convertColors', params: { target: 'DeviceGray' } };
    if (/Embedmissingfonts/i.test(profile)) return { action: 'fonts.embed' };
    return { action: 'preflight' };
  }
  return { action: mapped };
}

export interface SequenceImport {
  workflow: Workflow;
  unsupported: string[];
}

/** Reads an Action Wizard sequence file: structure and known commands carry over, parameters do not. */
export function importActionSequence(xml: string): SequenceImport {
  const root = parseXml(xml);
  const steps: WorkflowStep[] = [];
  const unsupported: string[] = [];
  const visit = (n: XmlNode): void => {
    for (const c of xmlChildren(n)) {
      switch (c.name.split(':').pop()) {
        case 'Group':
          steps.push({ action: 'instruction', instruction: c.attrs.label });
          visit(c);
          break;
        case 'Instruction':
          steps.push({ action: 'instruction', instruction: c.attrs.label });
          break;
        case 'Command': {
          if (SEQU_NOTHING_TO_DO.has(c.attrs.name)) break;
          const made = sequenceStep(c.attrs.name, sequenceItems(c));
          if (made) steps.push({ ...made, prompt: c.attrs.promptUser === 'true', label: c.attrs.name });
          else unsupported.push(c.attrs.name);
          break;
        }
      }
    }
  };
  visit(root);
  return { workflow: { name: root.attrs.title ?? 'Imported action', description: root.attrs.description, steps }, unsupported };
}
