// Runs Acrobat-style JavaScript against a document in a QuickJS sandbox. Scripts get a memory cap,
// a stack cap and a deadline, with no files, network, or host objects: only the document bridge.
import { getQuickJS, shouldInterruptAfterDeadline, QuickJSContext, QuickJSRuntime } from 'quickjs-emscripten';
import {
  PdfDocument, pagesOf, listFields, getField, setFieldValue, setFieldDisplay, clearForm, removeField, updateFieldProperties, addField, listAnnotations, createAnnotation, extractPageText, readInfo, writeInfo,
  addWatermark, setDocumentScript, readBookmarks, writeBookmarks, listDocumentScripts, FieldType, Rect, WidgetView, XfaBridge, XfaRunOptions, XfaRunResult, runXfaForm,
} from '@folio/core';
import { PRELUDE, XFA_PRELUDE } from './prelude';
import { DebugRun, debugRuntime, instrument, readTrace } from './debug';

export type { DebugRun, DebugStep, DebugFrame } from './debug';

export interface ScriptOptions {
  /** Default 2 seconds. */
  timeoutMs?: number;
  /** Default 64 MB. */
  memoryLimit?: number;
  /** Refuses every call that would change the document. */
  readOnly?: boolean;
  fileName?: string;
}

export interface ScriptResult {
  ok: boolean;
  value?: unknown;
  error?: string;
  console: string[];
  alerts: string[];
  modified: boolean;
}

const FIELD_TYPES: Record<string, FieldType> = { text: 'text', button: 'pushbutton', checkbox: 'checkbox', radiobutton: 'radio', combobox: 'combo', listbox: 'list', signature: 'signature' };
const JS_TYPES: Partial<Record<FieldType, string>> = { text: 'text', pushbutton: 'button', checkbox: 'checkbox', radio: 'radiobutton', combo: 'combobox', list: 'listbox', signature: 'signature' };

const colorToPdf = (c: unknown): number[] | null => {
  if (!Array.isArray(c) || c[0] === 'T') return null;
  return c.slice(1).map(Number);
};
const colorFromPdf = (c: number[] | undefined): unknown[] => {
  if (!c || !c.length) return ['T'];
  return [c.length === 1 ? 'G' : c.length === 3 ? 'RGB' : 'CMYK', ...c];
};

const hiddenFlag = (doc: PdfDocument, w: WidgetView | undefined): boolean => !!w && !!(doc.numberOf(w.dict.get('F'), 0) & 2);

class Session {
  readonly console: string[] = [];
  readonly alerts: string[] = [];
  modified = false;
  private words = new Map<number, string[]>();

  constructor(
    private readonly doc: PdfDocument,
    private readonly o: ScriptOptions,
  ) {}

  private mutate(): void {
    if (this.o.readOnly) throw new Error('This script is running read-only: the document cannot be changed');
    this.modified = true;
    this.words.clear();
  }

  private field(name: string) {
    const f = getField(this.doc, name);
    if (!f) throw new Error(`There is no field named "${name}"`);
    return f;
  }

  readonly methods: Record<string, (...a: never[]) => unknown> = {
    console: (s: string) => void this.console.push(s),
    consoleClear: () => {
      this.console.length = 0;
    },
    alert: (s: string) => void this.alerts.push(s),
    docGet: (prop: string) => {
      if (prop === 'numPages') return pagesOf(this.doc).count;
      if (prop === 'fileName') return this.o.fileName ?? 'document.pdf';
      if (prop === 'modified') return this.modified;
      if (prop === 'info') {
        const i = readInfo(this.doc);
        return { Title: i.title ?? '', Author: i.author ?? '', Subject: i.subject ?? '', Keywords: i.keywords ?? '', Creator: i.creator ?? '', Producer: i.producer ?? '' };
      }
      throw new Error(`Unknown document property ${prop}`);
    },
    docInfo: (key: string, value: string) => {
      this.mutate();
      writeInfo(this.doc, { [key.toLowerCase()]: String(value) });
    },
    fieldNames: () => listFields(this.doc).map((f) => f.name),
    fieldGet: (name: string, prop: string) => {
      const f = this.field(name);
      const w = f.widgets[0];
      switch (prop) {
        case 'value':
          return f.value;
        case 'type':
          return JS_TYPES[f.type] ?? f.type;
        case 'readonly':
          return f.readOnly;
        case 'required':
          return f.required;
        case 'hidden':
          return hiddenFlag(this.doc, w);
        case 'display':
          return hiddenFlag(this.doc, w) ? 1 : 0;
        case 'rect':
          return w ? [w.rect.x0, w.rect.y1, w.rect.x1, w.rect.y0] : null;
        case 'page':
          return f.widgets.length > 1 ? f.widgets.map((x) => x.pageIndex) : (w?.pageIndex ?? -1);
        case 'userName':
          return f.tooltip ?? '';
        case 'charLimit':
          return f.maxLen ?? 0;
        case 'multiline':
          return f.multiline;
        case 'password':
          return f.password;
        case 'comb':
          return f.comb;
        case 'numItems':
          return f.options?.length ?? 0;
        case 'defaultValue':
          return f.defaultValue ?? '';
        case 'exportValues':
          return f.options?.map((x) => x.value) ?? (f.type === 'checkbox' ? [w?.onState ?? 'Yes'] : []);
        case 'calcOrderIndex':
          return -1;
        case 'submitName':
          return f.mappingName ?? '';
        case 'textColor':
        case 'fillColor':
        case 'strokeColor':
        case 'borderColor':
          return colorFromPdf(prop === 'textColor' ? [0] : undefined);
        default:
          return null;
      }
    },
    fieldSet: (name: string, prop: string, value: unknown) => {
      this.mutate();
      const v = value as never;
      switch (prop) {
        case 'value':
          setFieldValue(this.doc, name, v);
          return;
        case 'readonly':
          updateFieldProperties(this.doc, name, { readOnly: !!value });
          return;
        case 'required':
          updateFieldProperties(this.doc, name, { required: !!value });
          return;
        case 'userName':
          updateFieldProperties(this.doc, name, { tooltip: String(value) });
          return;
        case 'charLimit':
          updateFieldProperties(this.doc, name, { maxLen: Number(value) || null });
          return;
        case 'multiline':
          updateFieldProperties(this.doc, name, { multiline: !!value });
          return;
        case 'password':
          updateFieldProperties(this.doc, name, { password: !!value });
          return;
        case 'comb':
          updateFieldProperties(this.doc, name, { comb: !!value });
          return;
        case 'textSize':
          updateFieldProperties(this.doc, name, { fontSize: Number(value) });
          return;
        case 'textFont':
          updateFieldProperties(this.doc, name, { fontFamily: String(value) });
          return;
        case 'textColor':
          updateFieldProperties(this.doc, name, { textColor: colorToPdf(value) ?? [0] });
          return;
        case 'fillColor':
          updateFieldProperties(this.doc, name, { fillColor: colorToPdf(value) });
          return;
        case 'strokeColor':
        case 'borderColor':
          updateFieldProperties(this.doc, name, { borderColor: colorToPdf(value) });
          return;
        case 'lineWidth':
          updateFieldProperties(this.doc, name, { borderWidth: Number(value) });
          return;
        case 'alignment':
          updateFieldProperties(this.doc, name, { align: value === 'center' ? 1 : value === 'right' ? 2 : 0 });
          return;
        case 'rect': {
          const r = value as number[];
          updateFieldProperties(this.doc, name, { rect: { x0: r[0], y0: r[3], x1: r[2], y1: r[1] } });
          return;
        }
        case 'items': {
          const items = (value as Array<string | [string, string]>).map((it) => (Array.isArray(it) ? { label: String(it[0]), value: String(it[1]) } : { label: String(it), value: String(it) }));
          updateFieldProperties(this.doc, name, { options: items });
          return;
        }
        default:
          throw new Error(`The field property ${prop} cannot be set from a script here`);
      }
    },
    fieldItem: (name: string, i: number, exportValue: boolean) => {
      const o = this.field(name).options?.[i];
      if (!o) throw new Error('Item index out of range');
      return exportValue ? o.value : o.label;
    },
    fieldInsertItem: (name: string, label: string, exportValue: string | undefined, at: number | undefined) => {
      this.mutate();
      const items = [...(this.field(name).options ?? [])];
      items.splice(at ?? 0, 0, { label: String(label), value: String(exportValue ?? label) });
      updateFieldProperties(this.doc, name, { options: items });
    },
    fieldDeleteItem: (name: string, at: number) => {
      this.mutate();
      const items = [...(this.field(name).options ?? [])];
      items.splice(at ?? 0, 1);
      updateFieldProperties(this.doc, name, { options: items });
    },
    fieldAction: (name: string, trigger: string, code: string) => {
      this.mutate();
      const key = ({ calculate: 'calculate', validate: 'validate', format: 'format', keystroke: 'keystroke' } as Record<string, 'calculate' | 'validate' | 'format' | 'keystroke'>)[String(trigger).toLowerCase()];
      if (!key) throw new Error(`The action trigger ${trigger} is not supported`);
      updateFieldProperties(this.doc, name, { [key]: code });
    },
    fieldDisplay: (name: string, text: string) => {
      setFieldDisplay(this.doc, name, text);
    },
    fieldAdd: (name: string, type: string, page: number, r: number[]) => {
      this.mutate();
      const t = FIELD_TYPES[String(type)];
      if (!t) throw new Error(`Unknown field type ${type}`);
      addField(this.doc, { name: String(name), type: t as Exclude<FieldType, 'unknown'>, pageIndex: page, rect: { x0: r[0], y0: r[3], x1: r[2], y1: r[1] } as Rect });
    },
    fieldRemove: (name: string) => {
      this.mutate();
      removeField(this.doc, name);
    },
    resetForm: (names: string[] | null) => {
      this.mutate();
      clearForm(this.doc, names ?? undefined);
    },
    calcOrder: () => {
      const form = this.doc.dictOf(this.doc.catalog.get('AcroForm'));
      const fields = listFields(this.doc);
      const co = this.doc.arrayOf(form?.get('CO')) ?? [];
      const ordered = co.flatMap((r) => fields.filter((f) => f.dict === this.doc.dictOf(r)));
      const rest = fields.filter((f) => f.actions.calculate && !ordered.includes(f));
      return [...ordered, ...rest].filter((f) => f.actions.calculate).map((f) => ({ name: f.name, calculate: f.actions.calculate, format: f.actions.format }));
    },
    annots: (page: number | null) => listAnnotations(this.doc).filter((a) => page === null || a.pageIndex === page).map((a) => ({ name: a.id, type: a.type, page: a.pageIndex, contents: a.contents ?? '', author: a.author ?? '', rect: a.rect ? [a.rect.x0, a.rect.y0, a.rect.x1, a.rect.y1] : null })),
    addAnnot: (spec: Record<string, unknown>) => {
      this.mutate();
      const r = spec.rect as number[] | undefined;
      const rect = r ? { x0: r[0], y0: r[1], x1: r[2], y1: r[3] } : { x0: 0, y0: 0, x1: 20, y1: 20 };
      createAnnotation(this.doc, { type: (spec.type as never) ?? 'Text', pageIndex: Number(spec.page ?? 0), rect, contents: spec.contents as string | undefined, author: spec.author as string | undefined } as never);
    },
    pageWords: (p: number) => {
      let w = this.words.get(p);
      if (!w) {
        const tree = pagesOf(this.doc);
        if (p < 0 || p >= tree.count) throw new Error('Page number out of range');
        w = extractPageText(this.doc, tree.page(p).dict, p).lines.flatMap((l) => l.words.map((x) => x.text));
        this.words.set(p, w);
      }
      return w;
    },
    pageBox: (box: string, p: number) => {
      const tree = pagesOf(this.doc);
      const page = tree.page(p).dict;
      const r = String(box).startsWith('Media') ? tree.mediaBox(page) : box === 'Crop' ? tree.cropBox(page) : tree.box(page, `${box}Box` as never);
      return [r.x0, r.y1, r.x1, r.y0];
    },
    pageRotation: (p: number) => pagesOf(this.doc).rotation(pagesOf(this.doc).page(p).dict),
    setRotations: (a: number, b: number, r: number) => {
      this.mutate();
      const tree = pagesOf(this.doc);
      for (let i = a; i <= b; i++) tree.setRotation(tree.page(i).dict, r);
    },
    deletePages: (a: number, b: number) => {
      this.mutate();
      const list: number[] = [];
      for (let i = a; i <= b; i++) list.push(i);
      pagesOf(this.doc).removePages(list);
    },
    newPage: (at: number, w: number, h: number) => {
      this.mutate();
      const tree = pagesOf(this.doc);
      tree.addPage([w, h], at < 0 ? tree.count : at);
    },
    watermark: (o: { cText: string; nStart?: number; nEnd?: number; nFontSize?: number; nOpacity?: number; nRotation?: number }) => {
      this.mutate();
      const pages = o.nStart !== undefined ? Array.from({ length: (o.nEnd ?? o.nStart) - o.nStart + 1 }, (_, i) => i + o.nStart!) : undefined;
      addWatermark(this.doc, { text: o.cText, fontSize: o.nFontSize, opacity: o.nOpacity, rotation: o.nRotation, pages } as never);
    },
    addScript: (name: string, code: string) => {
      this.mutate();
      setDocumentScript(this.doc, name, code);
    },
    removeScript: (name: string) => {
      this.mutate();
      setDocumentScript(this.doc, name, null);
    },
    bookmarks: () => readBookmarks(this.doc).map((b) => ({ name: b.title })),
    addBookmark: (name: string, _expr: unknown, index: number | undefined) => {
      this.mutate();
      const list = readBookmarks(this.doc);
      list.splice(index ?? list.length, 0, { title: String(name), pageIndex: 0, children: [] } as never);
      writeBookmarks(this.doc, list);
    },
  };
}

function open(rt: QuickJSRuntime, session: Session): QuickJSContext {
  const vm = rt.newContext();
  const host = vm.newFunction('__host', (mh, ah) => {
    const method = vm.getString(mh);
    const args = JSON.parse(vm.getString(ah)) as never[];
    try {
      const fn = session.methods[method];
      if (!fn) throw new Error(`Not available to scripts: ${method}`);
      const v = fn(...args);
      return vm.newString(JSON.stringify({ v: v === undefined ? null : v }));
    } catch (e) {
      return vm.newString(JSON.stringify({ __error: (e as Error).message }));
    }
  });
  vm.setProp(vm.global, '__host', host);
  host.dispose();
  const r = vm.evalCode(PRELUDE);
  if (r.error) {
    const msg = JSON.stringify(vm.dump(r.error));
    r.error.dispose();
    throw new Error(`The script environment failed to start: ${msg}`);
  }
  r.value.dispose();
  return vm;
}

export class ScriptEngine {
  private constructor(private readonly quick: Awaited<ReturnType<typeof getQuickJS>>) {}

  /** Browsers pass their own build of the interpreter; Node finds one by itself. */
  static async create(quick?: unknown): Promise<ScriptEngine> {
    return new ScriptEngine((quick as Awaited<ReturnType<typeof getQuickJS>>) ?? (await getQuickJS()));
  }

  private session<T>(doc: PdfDocument, o: ScriptOptions, body: (vm: QuickJSContext, s: Session, rt: QuickJSRuntime) => T): T {
    const rt = this.quick.newRuntime();
    rt.setMemoryLimit(o.memoryLimit ?? 64 * 1024 * 1024);
    rt.setMaxStackSize(1024 * 1024);
    rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + (o.timeoutMs ?? 2000)));
    const s = new Session(doc, o);
    const vm = open(rt, s);
    try {
      return body(vm, s, rt);
    } finally {
      vm.dispose();
      rt.dispose();
    }
  }

  private call(vm: QuickJSContext, fn: string, args: unknown[]): { ok: boolean; value?: unknown; error?: string } {
    const code = `${fn}(${args.map((a) => JSON.stringify(a)).join(',')})`;
    const r = vm.evalCode(code);
    if (r.error) {
      const dumped = vm.dump(r.error) as { name?: string; message?: string } | string;
      r.error.dispose();
      return { ok: false, error: describeError(dumped) };
    }
    // A script may hand back a promise, which is settled here so that a rejection counts as a failure.
    const state = vm.getPromiseState(r.value);
    if (!(state.type === 'fulfilled' && state.notAPromise)) {
      vm.runtime.executePendingJobs();
      const settled = vm.getPromiseState(r.value);
      r.value.dispose();
      if (settled.type === 'rejected') {
        const dumped = vm.dump(settled.error) as { name?: string; message?: string } | string;
        settled.error.dispose();
        return { ok: false, error: describeError(dumped) };
      }
      if (settled.type === 'fulfilled') {
        const value = vm.dump(settled.value);
        settled.value.dispose();
        return { ok: true, value };
      }
      return { ok: true };
    }
    const value = vm.dump(r.value);
    if (r.value.alive) r.value.dispose();
    return { ok: true, value };
  }

  /**
   * Runs an XFA form's scripts in the sandbox. Each script sees the form through a bridge: its nodes are proxies that ask for
   * what they are asked for, and bare names look in the form as XFA says they should.
   */
  xfa(doc: PdfDocument, options: XfaRunOptions = {}, o: ScriptOptions = {}): XfaRunResult {
    const rt = this.quick.newRuntime();
    rt.setMemoryLimit(o.memoryLimit ?? 256 * 1024 * 1024);
    rt.setMaxStackSize(1024 * 1024);
    const vm = rt.newContext();
    let bridge: XfaBridge | null = null;
    const expose = (name: string, fn: (...args: string[]) => string): void => {
      const handle = vm.newFunction(name, (...args) => {
        const text = args.map((a) => vm.getString(a));
        return vm.newString(fn(...text));
      });
      vm.setProp(vm.global, name, handle);
      handle.dispose();
    };
    expose('__xget', (id, prop) => JSON.stringify(bridge!.get(Number(id), prop) ?? null));
    expose('__xset', (id, prop, value) => {
      bridge!.set(Number(id), prop, JSON.parse(value));
      return '';
    });
    expose('__xcall', (id, method, args) => JSON.stringify(bridge!.call(Number(id), method, JSON.parse(args)) ?? null));
    expose('__xhas', (id, name) => (bridge!.has(Number(id), name) ? '1' : ''));
    const prelude = vm.evalCode(XFA_PRELUDE);
    if (prelude.error) {
      const dumped = vm.dump(prelude.error);
      prelude.error.dispose();
      vm.dispose();
      rt.dispose();
      throw new Error(`The form sandbox could not start: ${JSON.stringify(dumped)}`);
    }
    prelude.value.dispose();
    const perScript = o.timeoutMs ?? 2000;
    try {
      return runXfaForm(doc, {
        ...options,
        javascript: (code, self, b) => {
          bridge = b;
          rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + perScript));
          const roots = b.roots();
          const r = vm.evalCode(`__xrun(${JSON.stringify(code)}, ${self}, ${roots.xfa}, ${roots.event})`);
          if (r.error) {
            const dumped = vm.dump(r.error) as { name?: string; message?: string } | string;
            r.error.dispose();
            return { ok: false, error: describeError(dumped) };
          }
          const text = vm.dump(r.value) as string;
          r.value.dispose();
          return { ok: true, value: text === undefined || text === 'undefined' ? undefined : JSON.parse(text) };
        },
      });
    } finally {
      vm.dispose();
      rt.dispose();
    }
  }

  /** Runs code with this set to the document, as Acrobat's console and batch sequences do. */
  run(doc: PdfDocument, code: string, o: ScriptOptions = {}): ScriptResult {
    return this.session(doc, o, (vm, s) => {
      const r = this.call(vm, '__runScript', [code]);
      return { ok: r.ok, value: r.value, error: r.error, console: s.console, alerts: s.alerts, modified: s.modified };
    });
  }

  /**
   * Runs code once, recording each statement, for stepping through afterward. The document it is given
   * may be changed by the code, so give it a copy of anything worth keeping.
   */
  debug(doc: PdfDocument, code: string, o: ScriptOptions & { watches?: string[]; maxSteps?: number } = {}): DebugRun {
    let info: ReturnType<typeof instrument>;
    try {
      info = instrument(code);
    } catch (e) {
      const err = e as SyntaxError & { loc?: { line: number; column: number } };
      return { ok: false, error: err.message, syntaxError: { line: err.loc?.line ?? 1, column: err.loc?.column ?? 0, message: err.message }, console: [], alerts: [], steps: [], truncated: false };
    }
    return this.session(doc, { timeoutMs: 5000, ...o }, (vm, s) => {
      const setup = vm.evalCode(debugRuntime(info, o.watches ?? [], o.maxSteps ?? 5000));
      if (setup.error) {
        const message = String(vm.dump(setup.error));
        setup.error.dispose();
        throw new Error(`The debugger could not start: ${message}`);
      }
      setup.value.dispose();
      const r = this.call(vm, '__runScript', [info.code]);
      // Whatever happened to the script, the record of it is still there.
      const dump = vm.evalCode('JSON.stringify({ t: __trace, more: __truncated })');
      let steps: DebugRun['steps'] = [];
      let truncated = false;
      if (dump.error) dump.error.dispose();
      else {
        const parsed = JSON.parse(vm.getString(dump.value)) as Parameters<typeof readTrace>[0] & { more: boolean };
        dump.value.dispose();
        steps = readTrace(parsed, info);
        truncated = parsed.more;
      }
      return { ok: r.ok, value: r.value, error: r.error, console: s.console, alerts: s.alerts, steps, truncated };
    });
  }

  /** Runs the document-level scripts, then every calculation in order, updating fields. */
  recalculate(doc: PdfDocument, o: ScriptOptions = {}): ScriptResult & { changed: string[] } {
    return this.session(doc, o, (vm, s) => {
      this.runDocumentScripts(vm, doc);
      const r = this.call(vm, '__recalc', []);
      return { ok: r.ok, value: r.value, error: r.error, console: s.console, alerts: s.alerts, modified: s.modified, changed: (r.value as string[]) ?? [] };
    });
  }

  private runDocumentScripts(vm: QuickJSContext, doc: PdfDocument): void {
    for (const script of listDocumentScripts(doc)) {
      // At global scope, so the functions they define are visible to field scripts.
      if (script.kind !== 'document') continue;
      const r = vm.evalCode(script.source);
      if (r.error) r.error.dispose();
      else r.value.dispose();
    }
  }

  /**
   * Enters values as a person would: each passes the field's keystroke and validate scripts, is
   * shown through its format script, and then calculated fields recompute.
   */
  fill(doc: PdfDocument, values: Record<string, string | string[] | boolean>, o: ScriptOptions = {}): ScriptResult & { accepted: string[]; rejected: Array<{ name: string; reason: string }>; changed: string[] } {
    return this.session(doc, o, (vm, s) => {
      this.runDocumentScripts(vm, doc);
      const accepted: string[] = [];
      const rejected: Array<{ name: string; reason: string }> = [];
      for (const [name, value] of Object.entries(values)) {
        const f = getField(doc, name);
        if (!f) {
          rejected.push({ name, reason: 'There is no such field' });
          continue;
        }
        const alertsBefore = s.alerts.length;
        const r = this.call(vm, '__commit', [name, value, { keystroke: f.actions.keystroke, validate: f.actions.validate, format: f.actions.format }]);
        if (!r.ok) rejected.push({ name, reason: r.error ?? 'The field script failed' });
        else if ((r.value as { ok: boolean }).ok) accepted.push(name);
        else rejected.push({ name, reason: s.alerts.slice(alertsBefore).join(' ') || 'The value was refused' });
      }
      const calc = this.call(vm, '__recalc', []);
      return { ok: calc.ok && !rejected.length, error: calc.error, console: s.console, alerts: s.alerts, modified: s.modified, accepted, rejected, changed: (calc.value as string[]) ?? [] };
    });
  }
}

function describeError(e: { name?: string; message?: string } | string): string {
  if (typeof e === 'string') return e;
  if (e?.message === 'interrupted' || e?.name === 'InternalError' && /interrupted/.test(e.message ?? '')) return 'The script ran too long and was stopped';
  if (/out of memory/.test(e?.message ?? '')) return 'The script used too much memory and was stopped';
  return `${e?.name ?? 'Error'}: ${e?.message ?? JSON.stringify(e)}`;
}
