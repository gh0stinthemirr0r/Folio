// An XFA form as it stands while it runs: its design merged with its data into a tree of subforms and fields, each answering to
// the names and properties scripts use for them, and what scripts change going back into the data when they are done.
import { PdfDocument } from '../document';
import { XmlNode, localName, parseXml, serializeXml, xmlChild, xmlChildren, xmlText } from '../xml';
import { readXfaPacket, writeXfaDatasets, writeXfaTemplate } from './xfa';

/** Elements that are containers in the sense that names look through them or stop at them. */
const NAMED = new Set(['subform', 'subformSet', 'field', 'exclGroup', 'draw', 'area', 'pageSet', 'pageArea', 'contentArea', 'variables']);
const THROUGH = new Set(['subformSet', 'area']);

export type XfaValue = string | number | boolean | null;

export class XfaNode {
  readonly id: number;
  parent: XfaNode | null = null;
  children: XfaNode[] = [];
  /** Where this came from in the design. Repeated subforms share one. */
  element: XmlNode | null;
  name: string;
  className: string;
  /** Number of this name among its siblings. */
  index = 0;
  value: XfaValue = null;
  /** The data this field or subform is bound to. */
  data: XfaData | null = null;
  /** What scripts have set on it. */
  props = new Map<string, XfaValue>();
  /** A property made up of parts, such as caption.value.text, once something has asked for it. */
  parts = new Map<string, XfaNode>();
  instanceOf: XfaOccur | null = null;
  scripts: XfaScript[] = [];

  constructor(id: number, element: XmlNode | null, name: string, className: string) {
    this.id = id;
    this.element = element;
    this.name = name;
    this.className = className;
  }

  get isField(): boolean {
    return this.className === 'field' || this.className === 'exclGroup';
  }
}

export class XfaData {
  children: XfaData[] = [];
  value: string | null = null;
  constructor(public element: XmlNode | null, public name: string, public parent: XfaData | null) {}

  child(name: string, create = false): XfaData | null {
    const found = this.children.find((c) => c.name === name);
    if (found || !create) return found ?? null;
    const made = new XfaData({ name, attrs: {}, children: [] }, name, this);
    this.element?.children.push(made.element!);
    this.children.push(made);
    return made;
  }

  all(name: string): XfaData[] {
    return this.children.filter((c) => c.name === name);
  }

  set(value: string | null): void {
    this.value = value;
    if (this.element) this.element.children = value === null ? [] : [value];
  }
}

export interface XfaOccur {
  node: XfaNode;
  min: number;
  max: number;
  initial: number;
  element: XmlNode;
  parent: XfaNode;
}

export interface XfaScript {
  activity: string;
  ref: string;
  language: 'formcalc' | 'javascript';
  code: string;
  /** What a calculation or a validation is for. */
  role: 'calculate' | 'validate' | 'event';
  override?: string;
}

export function readData(el: XmlNode, parent: XfaData | null): XfaData {
  const d = new XfaData(el, localName(el.name), parent);
  const kids = xmlChildren(el);
  if (kids.length) d.children = kids.map((k) => readData(k, d));
  else d.value = xmlText(el);
  return d;
}

const firstValueOf = (el: XmlNode | undefined): { value: XfaValue; type: string } => {
  const holder = el ? xmlChild(el, 'value') : undefined;
  const v = holder ? xmlChildren(holder)[0] : undefined;
  if (!v) return { value: null, type: 'text' };
  const type = localName(v.name);
  const text = xmlText(v);
  return { value: text === '' ? null : text, type };
};

const typed = (text: string | null, type: string): XfaValue => {
  if (text === null || text === '') return null;
  if (type === 'decimal' || type === 'float' || type === 'integer') {
    const n = Number(text);
    return Number.isNaN(n) ? text : n;
  }
  return text;
};

const parseOccur = (el: XmlNode): { min: number; max: number; initial: number } => {
  const occur = xmlChild(el, 'occur');
  const min = Number(occur?.attrs.min ?? 1);
  const maxText = occur?.attrs.max ?? '1';
  const max = maxText === '-1' ? Infinity : Number(maxText);
  return { min, max, initial: Number(occur?.attrs.initial ?? (min || 1)) };
};

export class XfaForm {
  root!: XfaNode;
  dataRoot: XfaData | null = null;
  datasets: XmlNode | null;
  template: XmlNode | null;
  private counter = 0;
  readonly nodes = new Map<number, XfaNode>();
  readonly dataNodes = new Map<number, XfaData>();
  private dataIds = new Map<XfaData, number>();
  readonly specials: Record<string, XfaNode>;
  /** Templates whose presence scripts changed, to carry into the design. */
  presenceChanged = false;

  constructor(private doc: PdfDocument) {
    const t = readXfaPacket(doc, 'template');
    const d = readXfaPacket(doc, 'datasets');
    this.template = t ? parseXml(t) : null;
    this.datasets = d ? parseXml(d) : null;
    this.specials = {
      xfa: this.special('xfa'),
      host: this.special('host'),
      layout: this.special('layout'),
      event: this.special('event'),
      datasets: this.special('datasets'),
      template: this.special('templateModel'),
    };
    if (this.template) this.merge();
  }

  private special(name: string): XfaNode {
    const n = new XfaNode(++this.counter, null, name, name);
    this.nodes.set(n.id, n);
    return n;
  }

  private make(element: XmlNode | null, name: string, className: string, parent: XfaNode | null): XfaNode {
    const n = new XfaNode(++this.counter, element, name, className);
    n.parent = parent;
    this.nodes.set(n.id, n);
    if (parent) {
      n.index = parent.children.filter((c) => c.name === name && c.className === className).length;
      parent.children.push(n);
    }
    return n;
  }

  dataId(d: XfaData): number {
    let id = this.dataIds.get(d);
    if (id === undefined) {
      id = ++this.counter;
      this.dataIds.set(d, id);
      this.dataNodes.set(id, d);
    }
    return id;
  }

  private merge(): void {
    const dataHolder = this.datasets ? xmlChild(this.datasets, 'data') : undefined;
    const dataTop = dataHolder ? readData(dataHolder, null) : null;
    this.dataRoot = dataTop;
    const top = xmlChildren(this.template!, 'subform')[0];
    const holder = this.make(null, 'form', 'form', null);
    this.root = holder;
    if (!top) return;
    // The top subform pairs with the data's top record of the same name, where there is one.
    const name = top.attrs.name ?? '';
    const record = dataTop?.child(name) ?? (dataTop && name === '' ? dataTop.children[0] ?? null : null) ?? dataTop;
    this.instantiate(top, holder, record);
  }

  private instantiate(el: XmlNode, parent: XfaNode, data: XfaData | null): XfaNode {
    const kind = localName(el.name);
    const name = el.attrs.name ?? '';
    const node = this.make(el, name, kind, parent);
    node.data = data;
    this.readScripts(node, el);
    this.mergeChildren(el, node, data);
    return node;
  }

  /** Where a design element's data lies, by its binding, relative to its parent's. */
  private bound(el: XmlNode, parentData: XfaData | null, global: Map<string, XfaData>): XfaData[] {
    const bind = xmlChild(el, 'bind');
    const match = bind?.attrs.match ?? 'once';
    const name = el.attrs.name ?? '';
    if (match === 'none') return [];
    if (match === 'global') {
      const known = global.get(name);
      if (known) return [known];
      const found = this.findByName(this.dataRoot, name);
      if (found) global.set(name, found);
      return found ? [found] : [];
    }
    if (match === 'dataRef' && bind?.attrs.ref) {
      const found = this.dataPath(bind.attrs.ref, parentData);
      return found;
    }
    if (!parentData || !name) return [];
    return parentData.all(name);
  }

  private findByName(d: XfaData | null, name: string): XfaData | null {
    if (!d) return null;
    for (const c of d.children) {
      if (c.name === name) return c;
      const inner = this.findByName(c, name);
      if (inner) return inner;
    }
    return null;
  }

  /** A data reference such as $.a.b, $record.x[*] or a.b. */
  private dataPath(ref: string, from: XfaData | null): XfaData[] {
    let start: XfaData | null = from;
    let rest = ref.trim();
    if (rest.startsWith('$record') || rest.startsWith('$data')) {
      start = this.dataRoot?.children[0] ?? this.dataRoot;
      rest = rest.replace(/^\$(record|data)\.?/, '');
    } else if (rest.startsWith('$')) rest = rest.replace(/^\$\.?/, '');
    if (!rest) return start ? [start] : [];
    let level: XfaData[] = start ? [start] : [];
    for (const part of rest.split('.')) {
      const m = /^([^[]+)(?:\[(\*|\d+)\])?$/.exec(part);
      if (!m) return [];
      const next: XfaData[] = [];
      for (const d of level) {
        const all = d.all(m[1]);
        if (m[2] === '*') next.push(...all);
        else if (all[Number(m[2] ?? 0)]) next.push(all[Number(m[2] ?? 0)]);
      }
      level = next;
    }
    return level;
  }

  private globals = new Map<string, XfaData>();

  private mergeChildren(el: XmlNode, parent: XfaNode, data: XfaData | null): void {
    const used = new Set<XfaData>();
    for (const child of xmlChildren(el)) {
      const kind = localName(child.name);
      if (!NAMED.has(kind)) {
        if (kind === 'proto' || kind === 'bind') continue;
        continue;
      }
      if (kind === 'variables') {
        this.readVariables(child, parent);
        continue;
      }
      if (kind === 'pageSet') continue;
      if (kind === 'subformSet') {
        this.mergeChildren(child, parent, data);
        continue;
      }
      if (kind === 'subform' || kind === 'exclGroup') {
        const occur = parseOccur(child);
        const matched = this.bound(child, data, this.globals).filter((d) => !used.has(d));
        const hasName = !!child.attrs.name;
        const repeats = occur.max > 1;
        const unnamedOrNoMatch = !hasName || xmlChild(child, 'bind')?.attrs.match === 'none';
        const count = repeats ? Math.min(occur.max, Math.max(occur.min, matched.length || occur.initial)) : 1;
        let first: XfaNode | null = null;
        for (let i = 0; i < count; i++) {
          const own = matched[repeats ? i : 0] ?? null;
          if (own) used.add(own);
          // An unnamed subform, or one with no data of its own, leaves its children looking in the data above.
          const scope = own ?? (unnamedOrNoMatch || !matched.length ? data : null);
          const node = this.instantiate(child, parent, scope);
          if (kind === 'exclGroup') this.readExclGroup(node, own);
          first ??= node;
        }
        if (first && repeats) {
          const manager: XfaOccur = { node: first, min: occur.min, max: occur.max, initial: occur.initial, element: child, parent };
          for (const c of parent.children) if (c.element === child) c.instanceOf = manager;
        }
        continue;
      }
      const matched = kind === 'field' ? this.bound(child, data, this.globals).find((d) => !used.has(d)) ?? null : null;
      if (matched) used.add(matched);
      const node = this.make(child, child.attrs.name ?? '', kind, parent);
      node.data = matched;
      this.readScripts(node, child);
      const start = firstValueOf(child);
      if (kind === 'field') {
        const type = start.type;
        const ui = xmlChildren(xmlChild(child, 'ui') ?? child)[0];
        node.props.set('__valueType', type);
        if (ui) node.props.set('__ui', localName(ui.name));
        node.value = matched?.value !== null && matched?.value !== undefined ? typed(matched.value, type) : typed(start.value as string | null, type);
      } else if (kind === 'draw') {
        node.value = start.value;
      }
    }
  }

  private readExclGroup(node: XfaNode, data: XfaData | null): void {
    // The group's value is that of the button that is on. Each button has the value it stands for first among its items.
    let value: XfaValue = data?.value ?? null;
    if (value === null) {
      for (const c of node.children) {
        if (c.className === 'field' && c.value !== null && String(c.value) === this.onValue(c)) value = c.value;
      }
    }
    node.value = value;
    for (const c of node.children) {
      if (c.className === 'field') c.value = value !== null && String(value) === this.onValue(c) ? value : this.offValue(c);
    }
  }

  onValue(field: XfaNode): string | null {
    const items = field.element ? xmlChild(field.element, 'items') : undefined;
    const first = items ? xmlChildren(items)[0] : undefined;
    return first ? xmlText(first) : '1';
  }

  offValue(field: XfaNode): XfaValue {
    const items = field.element ? xmlChild(field.element, 'items') : undefined;
    const second = items ? xmlChildren(items)[1] : undefined;
    return second ? xmlText(second) : null;
  }

  private readVariables(el: XmlNode, parent: XfaNode): void {
    const holder = this.make(el, 'variables', 'variables', parent);
    for (const c of xmlChildren(el)) {
      const kind = localName(c.name);
      const n = this.make(c, c.attrs.name ?? '', kind, holder);
      if (kind === 'script') {
        n.props.set('__code', xmlText(c));
        n.props.set('__language', /formcalc/i.test(c.attrs.contentType ?? '') ? 'formcalc' : 'javascript');
      } else n.value = xmlText(c);
    }
  }

  private readScripts(node: XfaNode, el: XmlNode): void {
    const language = (s: XmlNode): 'formcalc' | 'javascript' => (/javascript/i.test(s.attrs.contentType ?? '') ? 'javascript' : 'formcalc');
    for (const c of xmlChildren(el)) {
      const kind = localName(c.name);
      if (kind === 'event') {
        const script = xmlChild(c, 'script');
        if (script) node.scripts.push({ activity: c.attrs.activity ?? '', ref: c.attrs.ref ?? '$', language: language(script), code: xmlText(script), role: 'event' });
      } else if (kind === 'calculate' || kind === 'validate') {
        const script = xmlChild(c, 'script');
        if (script) node.scripts.push({ activity: kind, ref: '$', language: language(script), code: xmlText(script), role: kind, override: c.attrs.override ?? c.attrs.scriptTest });
      }
    }
  }

  /** Adds a repeat of a subform, and returns it. */
  addInstance(manager: XfaOccur): XfaNode | null {
    const count = manager.parent.children.filter((c) => c.element === manager.element).length;
    if (count >= manager.max) return null;
    const name = manager.element.attrs.name ?? '';
    let data: XfaData | null = null;
    const parentData = manager.parent.data;
    if (parentData && name) {
      data = new XfaData({ name, attrs: {}, children: [] }, name, parentData);
      parentData.element?.children.push(data.element!);
      parentData.children.push(data);
    }
    const node = this.instantiate(manager.element, manager.parent, data);
    node.instanceOf = manager;
    // A repeat goes right after the last of its kind.
    const list = manager.parent.children;
    list.pop();
    let at = list.length;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].element === manager.element) {
        at = i + 1;
        break;
      }
    }
    list.splice(at, 0, node);
    this.reindex(manager.parent);
    return node;
  }

  removeInstance(manager: XfaOccur, index: number): void {
    const list = manager.parent.children.filter((c) => c.element === manager.element);
    const node = list[index];
    if (!node || list.length <= manager.min) return;
    manager.parent.children.splice(manager.parent.children.indexOf(node), 1);
    if (node.data?.parent) {
      const d = node.data;
      d.parent!.children.splice(d.parent!.children.indexOf(d), 1);
      if (d.parent!.element) d.parent!.element.children = d.parent!.element.children.filter((x) => x !== d.element);
    }
    this.reindex(manager.parent);
  }

  private reindex(parent: XfaNode): void {
    const seen = new Map<string, number>();
    for (const c of parent.children) {
      const key = `${c.className}/${c.name}`;
      c.index = seen.get(key) ?? 0;
      seen.set(key, c.index + 1);
    }
  }

  /** Names among a node's children, looking through what is transparent. */
  namedChildren(n: XfaNode, name: string): XfaNode[] {
    const out: XfaNode[] = [];
    for (const c of n.children) {
      if (c.name === name) out.push(c);
      else if (c.className === 'variables') out.push(...this.namedChildren(c, name));
      else if (!c.name && !c.isField) out.push(...this.namedChildren(c, name));
      else if (THROUGH.has(c.className)) out.push(...this.namedChildren(c, name));
    }
    return out;
  }

  /** Follows a dotted reference from a node. An unknown first name looks in the scopes above. */
  resolve(som: string, from: XfaNode | null, all = false): XfaNode[] {
    const text = som.trim();
    if (!text) return [];
    const parts = splitSom(text);
    let level: XfaNode[];
    let start = 0;
    const first = parts[0];
    if (first.name === '$' || first.name === 'this') {
      level = from ? [from] : [];
      start = 1;
    } else if (first.name === 'xfa') {
      if (parts[1]?.name === 'form') {
        level = [this.root];
        start = 2;
        if (parts[start] && this.root.children[0]?.name === parts[start].name) {
          level = [this.root.children[0]];
          start += 1;
        }
      } else if (parts[1]?.name === 'record' || (parts[1]?.name === 'datasets' && parts[2]?.name === 'data')) {
        return [];
      } else {
        level = [this.specials.xfa];
        start = 1;
      }
    } else if (first.name === '$form') {
      level = [this.root];
      start = 1;
      if (parts[start] && this.root.children[0]?.name === parts[start].name) {
        level = [this.root.children[0]];
        start += 1;
      }
    } else if (first.name === '$host') {
      level = [this.specials.host];
      start = 1;
    } else if (first.name === '$layout') {
      level = [this.specials.layout];
      start = 1;
    } else if (first.name === '$event') {
      level = [this.specials.event];
      start = 1;
    } else {
      // A bare name is looked for among the children of the node and then of each container above it.
      level = [];
      for (let scope: XfaNode | null = from; scope; scope = scope.parent) {
        const named = scope.name === first.name ? [scope] : [];
        const found = this.namedChildren(scope, first.name);
        // A subform's underscore name stands for what manages its repeats.
        if (!found.length && first.name.startsWith('_')) {
          const repeated = this.namedChildren(scope, first.name.slice(1)).filter((c) => c.instanceOf);
          if (repeated.length) {
            level = repeated.slice(0, 1);
            break;
          }
        }
        if (found.length || named.length) {
          level = pick(found.length ? found : named, first.index, all);
          break;
        }
      }
      start = 1;
    }
    for (let i = start; i < parts.length; i++) {
      const part = parts[i];
      const next: XfaNode[] = [];
      for (const n of level) {
        if (part.deep) {
          const walk = (x: XfaNode): void => {
            for (const c of x.children) {
              if (c.name === part.name) next.push(c);
              walk(c);
            }
          };
          walk(n);
        } else next.push(...pick(this.namedChildren(n, part.name), part.index, all));
      }
      level = next;
    }
    return level;
  }

  /** All fields in document order. */
  fields(): XfaNode[] {
    const out: XfaNode[] = [];
    const walk = (n: XfaNode): void => {
      for (const c of n.children) {
        if (c.className === 'field' || c.className === 'exclGroup') out.push(c);
        walk(c);
      }
    };
    walk(this.root);
    return out;
  }

  all(): XfaNode[] {
    const out: XfaNode[] = [];
    const walk = (n: XfaNode): void => {
      out.push(n);
      for (const c of n.children) walk(c);
    };
    walk(this.root);
    return out;
  }

  /** The path a data value goes under, made from the names above it, for a field that had no data yet. */
  private dataFor(field: XfaNode): XfaData | null {
    const chain: XfaNode[] = [];
    for (let n: XfaNode | null = field; n && n.parent; n = n.parent) chain.unshift(n);
    if (!this.dataRoot) return null;
    let d: XfaData = this.dataRoot;
    for (const n of chain) {
      if (!n.name) continue;
      if (xmlChild(n.element ?? { name: '', attrs: {}, children: [] }, 'bind')?.attrs.match === 'none') return null;
      if (n === field) return d.child(n.name, true);
      const own = n.data && n.data !== d && n.data.parent === d ? n.data : d.child(n.name, true);
      if (!own) return null;
      d = own;
    }
    return null;
  }

  /** Puts what is in the fields into the data, and what scripts hid into the design. */
  writeBack(): void {
    for (const f of this.fields()) {
      if (f.className === 'exclGroup' || f.parent?.className !== 'exclGroup') {
        const text = f.value === null ? null : String(f.value);
        const bind = f.element ? xmlChild(f.element, 'bind')?.attrs.match : undefined;
        if (bind === 'none') continue;
        if (f.data) {
          if (f.data.value !== text && !(f.data.value === '' && text === null)) f.data.set(text);
        } else if (text !== null && this.dataRoot) {
          const made = this.dataFor(f);
          if (made) {
            f.data = made;
            made.set(text);
          }
        }
      }
    }
    if (this.datasets) writeXfaDatasets(this.doc, serializeXml(this.datasets));
    if (this.presenceChanged && this.template) {
      for (const n of this.all()) {
        const presence = n.props.get('presence');
        if (presence && n.element) n.element.attrs.presence = String(presence);
      }
      writeXfaTemplate(this.doc, serializeXml(this.template));
    }
  }
}

const pick = (list: XfaNode[], index: number | '*' | undefined, all: boolean): XfaNode[] => {
  if (index === '*') return list;
  if (index !== undefined) return list.filter((n) => n.index === index).length ? list.filter((n) => n.index === index) : list[index] ? [list[index]] : [];
  return all ? list : list.slice(0, 1);
};

export interface SomPart {
  name: string;
  index?: number | '*';
  deep?: boolean;
}

export function splitSom(text: string): SomPart[] {
  const out: SomPart[] = [];
  let i = 0;
  let deep = false;
  while (i < text.length) {
    if (text[i] === '.') {
      if (text[i + 1] === '.') {
        deep = true;
        i += 2;
      } else i += 1;
      continue;
    }
    let j = i;
    while (j < text.length && text[j] !== '.' && text[j] !== '[') j++;
    const part: SomPart = { name: text.slice(i, j).replace(/^#/, ''), deep: deep || undefined };
    deep = false;
    if (text[j] === '[') {
      const end = text.indexOf(']', j);
      const inner = text.slice(j + 1, end < 0 ? text.length : end).trim();
      part.index = inner === '*' ? '*' : Number(inner) || 0;
      j = end < 0 ? text.length : end + 1;
    }
    out.push(part);
    i = j;
  }
  return out;
}
