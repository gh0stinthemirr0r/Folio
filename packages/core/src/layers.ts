// What layers hide, and taking layers away. A viewer leaves content in a hidden layer undrawn, but only while the file says
// which layers there are, so dropping that alone would bring everything hidden into view.
import type { PdfDocument } from './document';
import { ContentOp, parseContentStream, serializeContent } from './content/parser';
import { setStreamData } from './filters';
import { PdfDict, PdfObject, PdfStream, isArr, isDict, isName, isStream } from './objects';
import { pagesOf } from './pages';

/** Tells whether a layer, or a membership in several, is hidden in the file's default view. */
export function hiddenLayerTest(doc: PdfDocument): (target: PdfObject | undefined) => boolean {
  const props = doc.dictOf(doc.catalog.get('OCProperties'));
  const config = doc.dictOf(props?.get('D'));
  const off = new Set<PdfObject>();
  if (doc.nameOf(config?.get('BaseState')) === 'OFF') for (const g of doc.arrayOf(props?.get('OCGs')) ?? []) off.add(doc.resolve(g) as PdfObject);
  for (const g of doc.arrayOf(config?.get('ON')) ?? []) off.delete(doc.resolve(g) as PdfObject);
  for (const g of doc.arrayOf(config?.get('OFF')) ?? []) off.add(doc.resolve(g) as PdfObject);
  const shown = (e: PdfObject | undefined, depth: number): boolean => {
    const value = doc.resolve(e);
    if (!isArr(value)) return !off.has(value as PdfObject);
    if (depth > 32) return true;
    const [operator, ...rest] = value;
    const parts = rest.map((x) => shown(x, depth + 1));
    if (doc.nameOf(operator) === 'And') return parts.every(Boolean);
    if (doc.nameOf(operator) === 'Not') return !parts[0];
    return parts.some(Boolean);
  };
  return (target) => {
    const dict = doc.dictOf(target);
    if (!dict) return false;
    if (doc.nameOf(dict.get('Type')) !== 'OCMD') return off.has(dict);
    const expression = doc.arrayOf(dict.get('VE'));
    if (expression) return !shown(expression, 0);
    const groups = doc.resolve(dict.get('OCGs'));
    const list = (isArr(groups) ? groups : groups ? [groups] : []).map((g) => doc.resolve(g) as PdfObject);
    if (!list.length) return false;
    const on = list.map((g) => !off.has(g));
    const policy = doc.nameOf(dict.get('P')) ?? 'AnyOn';
    if (policy === 'AllOn') return !on.every(Boolean);
    if (policy === 'AnyOff') return !on.some((v) => !v);
    if (policy === 'AllOff') return on.some(Boolean);
    return !on.some(Boolean);
  };
}

const PATH_BUILDING = new Set(['m', 'l', 'c', 'v', 'y', 'h', 're', 'W', 'W*']);
const PATH_PAINTING = new Set(['f', 'F', 'f*', 'S', 's', 'B', 'B*', 'b', 'b*', 'n']);
const SHOWN = new Set(['Tj', 'TJ', 'sh', 'Do', 'BI', 'ID', 'EI']);

/**
 * Content without its layers. What is hidden goes, and the marks around what is shown. Settings made inside something hidden
 * still count for what comes after it, as they do in a viewer, so those stay.
 */
function withoutLayers(doc: PdfDocument, ops: ContentOp[], res: PdfDict, hidden: (t: PdfObject | undefined) => boolean): ContentOp[] | null {
  const out: ContentOp[] = [];
  const properties = doc.dictOf(res.get('Properties'));
  const xobjects = doc.dictOf(res.get('XObject'));
  const marks: Array<'hidden' | 'layer' | 'other'> = [];
  let hiding = 0;
  let changed = false;
  let path: ContentOp[] = [];
  for (const o of ops) {
    if (o.op === 'BDC' || o.op === 'BMC') {
      const layer = o.op === 'BDC' && isName(o.args[0], 'OC');
      const hide = layer && isName(o.args[1]) && hidden(properties?.get(o.args[1].name));
      marks.push(hide ? 'hidden' : layer ? 'layer' : 'other');
      if (hide) hiding++;
      if (layer || hiding) changed = true;
      else out.push(o);
      continue;
    }
    if (o.op === 'EMC') {
      const mark = marks.pop();
      if (mark === 'hidden') hiding--;
      else if (mark !== 'layer' && !hiding) out.push(o);
      continue;
    }
    if (o.op === 'Do' && isName(o.args[0]) && !hiding) {
      const target = doc.resolve(xobjects?.get(o.args[0].name));
      if (isStream(target) && hidden(target.dict.get('OC'))) {
        changed = true;
        continue;
      }
    }
    if (!hiding) {
      out.push(o);
      continue;
    }
    if (SHOWN.has(o.op)) continue;
    if (o.op === "'") {
      out.push({ op: 'T*', args: [] });
    } else if (o.op === '"') {
      out.push({ op: 'Tw', args: [o.args[0]] }, { op: 'Tc', args: [o.args[1]] }, { op: 'T*', args: [] });
    } else if (PATH_BUILDING.has(o.op)) {
      path.push(o);
    } else if (PATH_PAINTING.has(o.op)) {
      // Only a clip has to stay: without one, the path was never anything but what it drew.
      if (path.some((p) => p.op === 'W' || p.op === 'W*')) out.push(...path, { op: 'n', args: [] });
      path = [];
    } else out.push(o);
  }
  return changed ? out : null;
}

/** Makes what is shown part of the page for good, and takes away everything hidden, wherever it is kept. */
export function flattenLayers(doc: PdfDocument): void {
  const hidden = hiddenLayerTest(doc);
  const tree = pagesOf(doc);
  const seen = new Set<PdfDict | PdfStream>();
  const properties = new Set<PdfDict>();
  const stream = (s: PdfStream, inherited: PdfDict): void => {
    if (seen.has(s)) return;
    seen.add(s);
    const res = doc.dictOf(s.dict.get('Resources')) ?? inherited;
    resources(res);
    try {
      const next = withoutLayers(doc, parseContentStream(doc.streamData(s)), res, hidden);
      if (next) setStreamData(s, serializeContent(next));
    } catch {
      // What cannot be read draws nothing.
    }
  };
  const resources = (res: PdfDict): void => {
    if (seen.has(res)) return;
    seen.add(res);
    const marks = doc.dictOf(res.get('Properties'));
    if (marks) properties.add(marks);
    const xobjects = doc.dictOf(res.get('XObject'));
    for (const k of xobjects?.keys() ?? []) {
      const s = doc.resolve(xobjects!.get(k));
      if (!isStream(s)) continue;
      if (hidden(s.dict.get('OC'))) xobjects!.delete(k);
      else if (doc.nameOf(s.dict.get('Subtype')) === 'Form') stream(s, res);
    }
    const patterns = doc.dictOf(res.get('Pattern'));
    for (const k of patterns?.keys() ?? []) {
      const s = doc.resolve(patterns!.get(k));
      if (isStream(s)) stream(s, res);
    }
    const states = doc.dictOf(res.get('ExtGState'));
    for (const k of states?.keys() ?? []) {
      const form = doc.resolve(doc.dictOf(doc.dictOf(states!.get(k))?.get('SMask'))?.get('G'));
      if (isStream(form)) stream(form, res);
    }
    const fonts = doc.dictOf(res.get('Font'));
    for (const k of fonts?.keys() ?? []) {
      const font = doc.dictOf(fonts!.get(k));
      const procs = doc.dictOf(font?.get('CharProcs'));
      for (const c of procs?.keys() ?? []) {
        const s = doc.resolve(procs!.get(c));
        if (isStream(s)) stream(s, doc.dictOf(font!.get('Resources')) ?? res);
      }
    }
  };
  for (const p of tree.list()) {
    const res = doc.dictOf(tree.inherited(p.dict, 'Resources'));
    if (res) {
      resources(res);
      const next = withoutLayers(doc, parseContentStream(tree.contentBytes(p.dict)), res, hidden);
      if (next) tree.setContentBytes(p.dict, serializeContent(next));
    }
    const annots = doc.arrayOf(p.dict.get('Annots'));
    if (!annots) continue;
    const kept = annots.filter((a) => !hidden(doc.dictOf(a)?.get('OC')));
    if (kept.length !== annots.length) p.dict.set('Annots', kept);
    for (const a of kept) {
      const annot = doc.dictOf(a);
      const ap = doc.dictOf(annot?.get('AP'));
      annot?.delete('OC');
      for (const key of ap?.keys() ?? []) {
        const n = doc.resolve(ap!.get(key));
        if (isStream(n)) stream(n, res ?? new PdfDict());
        else if (isDict(n)) {
          for (const state of n.keys()) {
            const s = doc.resolve(n.get(state));
            if (isStream(s)) stream(s, res ?? new PdfDict());
          }
        }
      }
    }
  }
  // Nothing refers to them now.
  for (const marks of properties) {
    for (const k of marks.keys()) {
      const type = doc.nameOf(doc.dictOf(marks.get(k))?.get('Type'));
      if (type === 'OCG' || type === 'OCMD') marks.delete(k);
    }
  }
  for (const s of seen) if (isStream(s)) s.dict.delete('OC');
  doc.catalog.delete('OCProperties');
}
