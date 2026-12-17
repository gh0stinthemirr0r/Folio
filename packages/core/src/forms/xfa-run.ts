// Running an XFA form: what happens when it opens, and when something in it changes. FormCalc runs here, and JavaScript through
// whatever sandbox the host gives, against the same object model.
import { PdfDocument } from '../document';
import { XmlNode, localName, xmlChild, xmlChildren, xmlText } from '../xml';
import { pagesOf } from '../pages';
import { runFormCalc } from './formcalc';
import { XfaData, XfaForm, XfaNode, XfaScript, XfaValue } from './xfa-model';
import { readXfaPacket } from './xfa';

export interface XfaRunOptions {
  /** Values to put in fields first, by name or by dotted path. */
  values?: Record<string, string | number | boolean | null>;
  /** Runs one piece of JavaScript with a node as `this`. Without it, those scripts are counted and left. */
  javascript?: XfaJavaScript;
  /** Whether the form is opening, rather than having just changed. */
  opening?: boolean;
}

/** What JavaScript sees of the form, node by number. */
export interface XfaBridge {
  get(id: number, prop: string): BridgeValue;
  set(id: number, prop: string, value: unknown): void;
  call(id: number, method: string, args: unknown[]): BridgeValue;
  /** Whether a name means something from a node, for a script's bare names. */
  has(id: number, name: string): boolean;
  /** Numbers for the objects scripts start from. */
  roots(): { xfa: number; event: number };
}

export type BridgeValue = string | number | boolean | null | undefined | { n: number } | { d: number } | { list: Array<{ n: number } | { d: number }> } | { method: string; on: number; data?: boolean } | { script: number; code: string };

export type XfaJavaScript = (code: string, self: number, bridge: XfaBridge) => { ok: boolean; value?: unknown; error?: string };

export interface XfaRunResult {
  /** Fields whose values changed, by path. */
  changed: Record<string, XfaValue>;
  invalid: Array<{ field: string; message: string }>;
  alerts: string[];
  errors: Array<{ field: string; error: string }>;
  ran: { formcalc: number; javascript: number; skipped: number };
  fields: number;
}

const pathOf = (n: XfaNode): string => {
  const parts: string[] = [];
  for (let x: XfaNode | null = n; x && x.parent; x = x.parent) {
    if (x.name) parts.unshift(x.index ? `${x.name}[${x.index}]` : x.name);
  }
  return parts.join('.');
};

const PROP_PARTS = new Set(['caption', 'value', 'text', 'font', 'border', 'edge', 'fill', 'color', 'margin', 'ui', 'assist', 'toolTip', 'speak', 'para', 'validate', 'calculate', 'format', 'picture', 'message', 'bind', 'items', 'occur', 'keep', 'break', 'traversal', 'textEdit', 'dateTimeEdit', 'numericEdit', 'choiceList', 'checkButton', 'button', 'imageEdit', 'signature', 'barcode', 'passwordEdit', 'integer', 'decimal', 'float', 'date', 'time', 'dateTime', 'boolean', 'exData', 'image', 'solid', 'linear', 'radial', 'pattern', 'stipple', 'corner', 'extras', 'desc', 'event', 'script', 'occurrence']);

class Runtime implements XfaBridge {
  readonly alerts: string[] = [];
  readonly errors: Array<{ field: string; error: string }> = [];
  readonly ran = { formcalc: 0, javascript: 0, skipped: 0 };
  private eventInfo = new Map<string, XfaValue>();
  private current: XfaNode | null = null;
  private partIds = new Map<XmlNode, XfaNode>();
  private dataIdsOf = new Map<number, XfaData>();
  /** Scripts may set this to say a field holds what it should not. */
  invalid = new Map<XfaNode, string>();

  constructor(readonly form: XfaForm, private doc: PdfDocument, private js?: XfaJavaScript) {}

  roots(): { xfa: number; event: number } {
    return { xfa: this.form.specials.xfa.id, event: this.form.specials.event.id };
  }

  private valueForBridge(v: unknown): BridgeValue {
    // A script object offers what its code defines, which the sandbox works out from the code.
    if (v instanceof XfaNode && v.className === 'script') return { script: v.id, code: String(v.props.get('__code') ?? '') };
    if (v instanceof XfaNode) return { n: v.id };
    if (v instanceof XfaData) return this.dataRef(v);
    if (Array.isArray(v)) return { list: v.map((x) => (x instanceof XfaData ? this.dataRef(x) : { n: (x as XfaNode).id })) };
    return v as BridgeValue;
  }

  private dataRef(d: XfaData): { d: number } {
    const id = this.form.dataId(d);
    this.dataIdsOf.set(id, d);
    return { d: id };
  }

  /** A part of a node's design: caption.value.text and the like. */
  private part(owner: XfaNode, el: XmlNode): XfaNode {
    let node = this.partIds.get(el);
    if (!node) {
      node = new XfaNode(this.form.nodes.size + 1000000 + this.partIds.size, el, el.attrs.name ?? localName(el.name), localName(el.name));
      node.parent = owner;
      this.form.nodes.set(node.id, node);
      this.partIds.set(el, node);
    }
    return node;
  }

  /** What a property of a node is. */
  read(n: XfaNode, prop: string): unknown {
    if (n === this.form.specials.xfa) {
      switch (prop) {
        case 'form': return this.form.root.children[0] ?? this.form.root;
        case 'host': return this.form.specials.host;
        case 'layout': return this.form.specials.layout;
        case 'event': return this.form.specials.event;
        case 'datasets': return this.form.specials.datasets;
        case 'record': return this.form.dataRoot?.children[0] ?? null;
        case 'template': return this.form.specials.template;
        case 'log': case 'config': case 'connectionSet': case 'signature': case 'dataWindow': return this.form.specials.host;
        case 'createNode': return { method: prop, on: n.id };
        case 'resolveNode': case 'resolveNodes': return { method: prop, on: n.id };
        case 'version': return '3.3';
        default: return undefined;
      }
    }
    if (n === this.form.specials.datasets) {
      if (prop === 'data') return this.form.dataRoot;
      if (prop === 'createNode' || prop === 'resolveNode' || prop === 'resolveNodes') return { method: prop, on: n.id };
      if (prop === 'nodes') return this.form.dataRoot ? [this.form.dataRoot] : [];
      return undefined;
    }
    if (n === this.form.specials.host) {
      switch (prop) {
        case 'numPages': return pagesOf(this.doc).count;
        case 'currentPage': return 0;
        case 'version': return '11.0';
        case 'name': return 'Acrobat';
        case 'platform': return 'WIN';
        case 'language': return 'en';
        case 'appType': return 'Exchange-Pro';
        case 'variation': return 'Full';
        case 'calculationsEnabled': case 'validationsEnabled': return true;
        case 'title': return '';
        default: return { method: prop, on: n.id };
      }
    }
    if (n === this.form.specials.layout) return { method: prop, on: n.id };
    if (n === this.form.specials.event) return this.eventInfo.get(prop) ?? (prop === 'target' ? this.current : prop === 'name' ? 'calculate' : '');
    switch (prop) {
      case 'rawValue':
        return n.value;
      case 'formattedValue':
        return n.value === null ? '' : this.formatted(n);
      case 'editValue':
        return n.value === null ? '' : String(n.value);
      case 'isNull':
        return n.value === null || n.value === '';
      case 'name':
        return n.name;
      case 'className':
        return n.className;
      case 'parent':
        if (n === this.form.root) return this.form.specials.xfa;
        return n.parent;
      case 'somExpression':
        return this.som(n);
      case 'oneOfChild': {
        const first = n.element ? xmlChildren(n.element)[0] : undefined;
        return first ? this.part(n, first) : null;
      }
      case 'index':
        return n.index;
      case 'nodes':
        return [...n.children];
      case 'all':
        return n.parent ? n.parent.children.filter((c) => c.name === n.name) : [n];
      case 'length':
        return n.children.length;
      case 'presence':
        return n.props.get('presence') ?? n.element?.attrs.presence ?? 'visible';
      case 'access':
        return n.props.get('access') ?? n.element?.attrs.access ?? 'open';
      case 'mandatory':
        return n.props.get('mandatory') ?? (n.element ? xmlChild(n.element, 'validate')?.attrs.nullTest ?? 'disabled' : 'disabled');
      case 'validationMessage':
        return n.props.get('validationMessage') ?? (n.element ? xmlText(xmlChild(xmlChild(n.element, 'validate') ?? { name: '', attrs: {}, children: [] }, 'message') ?? undefined) : '');
      case 'instanceManager':
        return n.instanceOf ? n : null;
      case 'count':
        return n.instanceOf ? n.instanceOf.parent.children.filter((c) => c.element === n.instanceOf!.element).length : undefined;
      case 'min':
        return n.instanceOf ? n.instanceOf.min : undefined;
      case 'max':
        return n.instanceOf ? (Number.isFinite(n.instanceOf.max) ? n.instanceOf.max : -1) : undefined;
      case 'value':
        if (n.element && !n.isField && xmlChildren(n.element).length === 0) return n.props.get('value') ?? xmlText(n.element);
        break;
      case 'resolveNode':
      case 'resolveNodes':
      case 'execEvent':
      case 'execCalculate':
      case 'execValidate':
      case 'execInitialize':
      case 'addItem':
      case 'clearItems':
      case 'boundItem':
      case 'getDisplayItem':
      case 'getSaveItem':
      case 'item':
      case 'namedItem':
      case 'isPropertySpecified':
      case 'getElement':
      case 'setElement':
      case 'addInstance':
      case 'removeInstance':
      case 'setInstances':
      case 'moveInstance':
      case 'remerge':
      case 'recalculate':
        return { method: prop, on: n.id };
      default:
        break;
    }
    if (n.props.has(prop)) return n.props.get(prop);
    const attr = n.element?.attrs[prop];
    if (attr !== undefined && prop !== 'name') return attr;
    const named = this.form.namedChildren(n, prop);
    if (named.length) return named[0];
    if (n.element && PROP_PARTS.has(prop)) {
      const el = xmlChildren(n.element).find((c) => localName(c.name) === prop);
      if (el) return this.part(n, el);
      // What is not written has its default, and a script can ask for it or set it all the same.
      let made = n.parts.get(prop);
      if (!made) {
        made = this.part(n, { name: prop, attrs: {}, children: [] });
        n.parts.set(prop, made);
      }
      return made;
    }
    return undefined;
  }

  private som(n: XfaNode): string {
    const parts: string[] = [];
    for (let x: XfaNode | null = n; x && x !== this.form.root; x = x.parent) parts.unshift(`${x.name || `#${x.className}`}[${x.index}]`);
    return `xfa[0].form[0].${parts.join('.')}`;
  }

  /** A path down through a node's parts, such as caption.value.#text, where the form tree has no such names. */
  private throughParts(n: XfaNode, som: string): XfaNode | null {
    let at: XfaNode | null = n;
    for (const seg of som.split('.')) {
      if (!at) return null;
      const v: unknown = this.read(at, seg.replace(/^#/, '').replace(/\[\d+\]$/, ''));
      at = v instanceof XfaNode ? v : null;
    }
    return at;
  }

  private formatted(n: XfaNode): string {
    // A picture clause says how a value shows. Only the common number and date cases change much of anything here.
    const picture = n.element ? xmlText(xmlChild(xmlChild(n.element, 'format') ?? { name: '', attrs: {}, children: [] }, 'picture') ?? undefined) : '';
    if (typeof n.value === 'number' && /\.\d*[9Zz]/.test(picture)) {
      const places = /\.([9Zz]+)/.exec(picture)?.[1].length ?? 2;
      const text = n.value.toFixed(places);
      const whole = text.replace(/\B(?=(\d{3})+(?=\.|$))/g, /,/.test(picture) ? ',' : '');
      return `${/\$/.test(picture) ? '$' : ''}${whole}`;
    }
    return String(n.value);
  }

  write(n: XfaNode, prop: string, value: XfaValue): void {
    if (n === this.form.specials.event) {
      this.eventInfo.set(prop, value);
      return;
    }
    if (prop === 'rawValue' || (prop === 'value' && n.isField)) {
      this.setValue(n, value);
      return;
    }
    if (prop === 'presence') this.form.presenceChanged = true;
    if (prop === 'value' && n.element && !n.isField && !xmlChildren(n.element).length) n.element.children = [String(value ?? '')];
    n.props.set(prop, value);
  }

  setValue(n: XfaNode, value: XfaValue): void {
    const type = n.props.get('__valueType');
    let v = value;
    if (v === undefined) v = null;
    if ((type === 'decimal' || type === 'float' || type === 'integer') && typeof v === 'string' && v !== '' && !Number.isNaN(Number(v))) v = Number(v);
    if (v === '') v = null;
    // A text field holds text, whatever was put in it.
    if ((type === 'text' || type === 'exData') && typeof v !== 'string' && v !== null) v = String(v);
    n.value = v;
    if (n.className === 'exclGroup') {
      for (const c of n.children) if (c.className === 'field') c.value = v !== null && String(v) === this.form.onValue(c) ? v : this.form.offValue(c);
    } else if (n.parent?.className === 'exclGroup' && v !== null && String(v) === this.form.onValue(n)) {
      n.parent.value = v;
      for (const c of n.parent.children) if (c !== n && c.className === 'field') c.value = this.form.offValue(c);
    }
  }

  /** Everything that names a method here. */
  invoke(n: XfaNode, name: string, args: unknown[]): unknown {
    const text = (i: number): string => String(args[i] ?? '');
    switch (name) {
      case 'resolveNode': {
        const data = this.dataPath(text(0));
        if (data !== undefined) return data;
        const found = this.form.resolve(text(0), n === this.form.specials.xfa ? this.current ?? this.form.root : n);
        return found[0] ?? this.throughParts(n, text(0));
      }
      case 'resolveNodes':
        return this.form.resolve(text(0), n === this.form.specials.xfa ? this.current ?? this.form.root : n, true);
      case 'messageBox':
        this.alerts.push(text(0));
        // The usual meaning of the answer: OK or Yes.
        return Number(args[2] ?? 0) === 2 || Number(args[2] ?? 0) === 3 ? 4 : 1;
      case 'response':
        this.alerts.push(text(0));
        return String(args[3] ?? '');
      case 'beep': case 'setFocus': case 'pageUp': case 'pageDown': case 'exportData': case 'importData': case 'print': case 'gotoURL': case 'openList': case 'relayout': case 'relayoutPageArea': case 'remerge': case 'recalculate':
        return null;
      case 'resetData':
        for (const f of this.form.fields()) if (!args.length || args.includes(pathOf(f))) this.setValue(f, null);
        return null;
      case 'currentDateTime':
        return new Date().toISOString();
      case 'createNode': {
        // A loose piece of data, which goes nowhere until something adds it.
        const name = text(1) || text(0);
        return new XfaData({ name, attrs: {}, children: [] }, name, null);
      }
      // The layout: where a thing falls is not known here, since the viewer lays forms out, so it goes by what it can.
      case 'page': case 'absPage':
        return 1;
      case 'pageCount': case 'absPageCount': case 'sheetCount': case 'absPageCountInBatch': case 'sheetCountInBatch':
        return pagesOf(this.doc).count;
      case 'pageSpan': case 'sheet': case 'sheetInBatch': case 'absPageInBatch':
        return 1;
      case 'pageContent':
        return [];
      case 'h': case 'w': case 'x': case 'y':
        return 0;
      case 'execEvent':
        this.fire(n, text(0));
        return null;
      case 'execCalculate':
        this.fire(n, 'calculate');
        return null;
      case 'execValidate':
        return this.validate(n);
      case 'execInitialize':
        this.fire(n, 'initialize');
        return null;
      case 'item':
        return n.children[Number(args[0] ?? 0)] ?? null;
      case 'namedItem':
        return n.children.find((c) => c.name === text(0)) ?? null;
      case 'isPropertySpecified':
        return n.props.has(text(0)) || n.element?.attrs[text(0)] !== undefined;
      case 'addItem': {
        const list = (n.props.get('__items') as string | undefined) ?? '[]';
        const items = JSON.parse(list) as string[][];
        items.push([text(0), args[1] === undefined ? text(0) : text(1)]);
        n.props.set('__items', JSON.stringify(items));
        return null;
      }
      case 'clearItems':
        n.props.set('__items', '[]');
        return null;
      case 'boundItem':
        return args[0];
      case 'getDisplayItem':
      case 'getSaveItem': {
        const items = JSON.parse(String(n.props.get('__items') ?? '[]')) as string[][];
        return items[Number(args[0] ?? 0)]?.[name === 'getDisplayItem' ? 0 : 1] ?? '';
      }
      case 'addInstance':
        return n.instanceOf ? this.form.addInstance(n.instanceOf) : null;
      case 'removeInstance':
        if (n.instanceOf) this.form.removeInstance(n.instanceOf, Number(args[0] ?? 0));
        return null;
      case 'setInstances': {
        if (!n.instanceOf) return null;
        const manager = n.instanceOf;
        const want = Number(args[0] ?? 1);
        const count = (): number => manager.parent.children.filter((c) => c.element === manager.element).length;
        while (count() < want && this.form.addInstance(manager)) {
          /* until there are enough, or the design says no more */
        }
        while (count() > Math.max(want, manager.min)) this.form.removeInstance(manager, count() - 1);
        return null;
      }
      default:
        return null;
    }
  }

  /** A reference into the form's data. */
  private dataPath(som: string): XfaData | null | undefined {
    const m = /^(?:xfa\.)?(?:datasets\.data\.|record\.|\$record\.|\$data\.)(.+)$/.exec(som.trim());
    if (!m) return undefined;
    let d: XfaData | null = /record/.test(som) ? this.form.dataRoot?.children[0] ?? null : this.form.dataRoot;
    for (const part of m[1].split('.')) {
      const p = /^([^[]+)(?:\[(\d+)\])?$/.exec(part);
      if (!d || !p) return null;
      d = d.all(p[1])[Number(p[2] ?? 0)] ?? null;
    }
    return d;
  }

  private readData(d: XfaData, prop: string): unknown {
    switch (prop) {
      case 'value': return d.value;
      case 'name': return d.name;
      case 'parent': return d.parent;
      case 'nodes': return [...d.children];
      case 'isNull': return d.value === null || d.value === '';
      case 'somExpression': return `xfa[0].datasets[0].${d.name}[0]`;
      case 'className': return d.children.length ? 'dataGroup' : 'dataValue';
      case 'length': return d.children.length;
      case 'resolveNode': case 'resolveNodes': case 'item': case 'namedItem': case 'saveXML':
        return { method: prop, on: this.form.dataId(d), data: true };
      default:
        return d.child(prop);
    }
  }

  // ---- the bridge, for scripts in the sandbox

  get(id: number, prop: string): BridgeValue {
    const d = this.dataIdsOf.get(id) ?? this.form.dataNodes.get(id);
    if (d) return this.valueForBridge(this.readData(d, prop));
    const n = this.form.nodes.get(id);
    if (!n) return undefined;
    return this.valueForBridge(this.read(n, prop));
  }

  set(id: number, prop: string, value: unknown): void {
    const d = this.dataIdsOf.get(id) ?? this.form.dataNodes.get(id);
    if (d) {
      if (prop === 'value') d.set(value === null || value === undefined ? null : String(value));
      return;
    }
    const n = this.form.nodes.get(id);
    if (n) this.write(n, prop, (value ?? null) as XfaValue);
  }

  call(id: number, method: string, args: unknown[]): BridgeValue {
    const d = this.dataIdsOf.get(id) ?? this.form.dataNodes.get(id);
    if (d) {
      if (method === 'resolveNode' || method === 'resolveNodes') {
        const p = /^([^[.]+)/.exec(String(args[0] ?? ''));
        const found = p ? d.all(p[1]) : [];
        return this.valueForBridge(method === 'resolveNode' ? found[0] ?? null : found);
      }
      if (method === 'item') return this.valueForBridge(d.children[Number(args[0] ?? 0)] ?? null);
      if (method === 'namedItem') return this.valueForBridge(d.child(String(args[0] ?? '')));
      return null;
    }
    const n = this.form.nodes.get(id);
    return n ? this.valueForBridge(this.invoke(n, method, args)) : undefined;
  }

  has(id: number, name: string): boolean {
    const n = this.form.nodes.get(id);
    if (!n) return false;
    return this.form.resolve(name, n).length > 0;
  }

  // ---- running

  runScript(n: XfaNode, s: XfaScript): XfaValue | undefined {
    const previous = this.current;
    this.current = n;
    try {
      if (s.language === 'formcalc') {
        this.ran.formcalc++;
        return runFormCalc(this.form, n, s.code, {
          get: (node, prop) => {
            const v = this.read(node, prop);
            if (v && typeof v === 'object' && 'method' in (v as object)) return undefined;
            return v as XfaValue | XfaNode | XfaNode[] | undefined;
          },
          set: (node, prop, value) => this.write(node, prop, value),
        });
      }
      if (!this.js) {
        this.ran.skipped++;
        return undefined;
      }
      this.ran.javascript++;
      const r = this.js(s.code, n.id, this);
      if (!r.ok) {
        this.fail(n, r.error ?? 'failed');
        return undefined;
      }
      return r.value === undefined ? undefined : (r.value as XfaValue);
    } catch (e) {
      this.fail(n, (e as Error).message);
      return undefined;
    } finally {
      this.current = previous;
    }
  }

  private fail(n: XfaNode, error: string): void {
    const field = pathOf(n);
    if (!this.errors.some((e) => e.field === field && e.error === error)) this.errors.push({ field, error });
  }

  fire(n: XfaNode, activity: string): void {
    for (const s of n.scripts) {
      if (s.activity !== activity) continue;
      const value = this.runScript(n, s);
      if (activity === 'calculate' && value !== undefined && s.role === 'calculate') this.setValue(n, value);
    }
  }

  fireAll(activity: string, refs?: string[]): void {
    for (const n of this.form.all()) {
      for (const s of n.scripts) {
        if (s.activity === activity && (!refs || refs.includes(s.ref))) this.runScript(n, s);
      }
    }
  }

  /** Calculations run until nothing changes, as one may depend on another. */
  calculate(): void {
    for (let pass = 0; pass < 8; pass++) {
      let moved = false;
      for (const n of this.form.all()) {
        for (const s of n.scripts) {
          if (s.role !== 'calculate') continue;
          const before = n.value;
          const value = this.runScript(n, s);
          if (value !== undefined) this.setValue(n, value);
          if (n.value !== before) moved = true;
        }
      }
      if (!moved) break;
    }
  }

  validate(n: XfaNode): boolean {
    let ok = true;
    const element = n.element;
    if (!element) return true;
    const rule = xmlChild(element, 'validate');
    for (const s of n.scripts) {
      if (s.role !== 'validate') continue;
      const value = this.runScript(n, s);
      if (value === 0 || value === false || value === '0') ok = false;
    }
    const test = n.props.get('mandatory') ?? rule?.attrs.nullTest;
    if (test && test !== 'disabled' && (n.value === null || n.value === '')) ok = false;
    if (!ok) {
      const message = xmlText(xmlChild(rule ?? { name: '', attrs: {}, children: [] }, 'message') ?? undefined) || `${n.name} is not valid`;
      this.invalid.set(n, String(n.props.get('validationMessage') ?? message).trim());
    } else this.invalid.delete(n);
    return ok;
  }

  validateAll(): void {
    // A group of buttons answers for its buttons.
    for (const n of this.form.all()) if (n.isField && n.parent?.className !== 'exclGroup') this.validate(n);
  }
}

/** Runs what an XFA form does on opening or on having changed, keeps what comes of it in its data, and says how it went. */
export function runXfaForm(doc: PdfDocument, o: XfaRunOptions = {}): XfaRunResult {
  const form = new XfaForm(doc);
  if (!form.template) throw new Error('This document is not an XFA form');
  const rt = new Runtime(form, doc, o.javascript);
  const before = new Map(form.fields().map((f) => [f, f.value]));
  const opening = o.opening ?? !o.values;
  const touched: XfaNode[] = [];
  if (o.values) {
    for (const [name, value] of Object.entries(o.values)) {
      const found = form.resolve(name, form.root.children[0] ?? form.root);
      const byPath = found.length ? found : form.fields().filter((f) => f.name === name || pathOf(f) === name);
      for (const f of byPath) {
        rt.setValue(f, value);
        touched.push(f);
      }
    }
  }
  if (opening) {
    rt.fireAll('initialize');
    rt.fireAll('ready', ['$form']);
  }
  for (const f of touched) {
    rt.fire(f, 'change');
    rt.fire(f, 'exit');
  }
  rt.calculate();
  rt.validateAll();
  if (opening) {
    rt.fireAll('docReady');
    rt.fireAll('ready', ['$layout']);
  }
  form.writeBack();
  const changed: Record<string, XfaValue> = {};
  for (const f of form.fields()) {
    if (!before.has(f) || before.get(f) !== f.value) changed[pathOf(f)] = f.value;
  }
  return {
    changed,
    invalid: [...rt.invalid].map(([n, message]) => ({ field: pathOf(n), message })),
    alerts: rt.alerts,
    errors: rt.errors,
    ran: rt.ran,
    fields: form.fields().length,
  };
}

/** What the form has in its fields now, by path. */
export function readXfaFields(doc: PdfDocument): Record<string, XfaValue> {
  const form = new XfaForm(doc);
  const out: Record<string, XfaValue> = {};
  for (const f of form.fields()) if (f.parent?.className !== 'exclGroup') out[pathOf(f)] = f.value;
  return out;
}

export const hasXfaTemplate = (doc: PdfDocument): boolean => readXfaPacket(doc, 'template') !== null;
