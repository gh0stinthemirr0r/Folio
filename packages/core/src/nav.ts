import { PdfDocument } from './document';
import { N, PdfArray, PdfDict, PdfObject, PdfRef, PdfStream, PdfString, Str, isArr, isDict, isRef, isStream } from './objects';
import { pagesOf } from './pages';
import { nameTreeEntries, resolveDestination, writeNameTree, writeOutline, OutlineItemSpec } from './assemble';
import { newStream } from './filters';
import { Rect } from './geometry';
import { extractPageText } from './text/extract';
import { addXObjectResource, pageAsForm } from './edit/stamping';

// ------------------------------------------------------------------ bookmarks

export interface BookmarkView {
  id: string;
  title: string;
  pageIndex: number | null;
  /** Position within the page, when the destination specifies one. */
  top?: number | null;
  left?: number | null;
  zoom?: number | null;
  fit?: string;
  uri?: string;
  actionType?: string;
  open: boolean;
  bold: boolean;
  italic: boolean;
  color?: [number, number, number];
  children: BookmarkView[];
}

export function readBookmarks(doc: PdfDocument): BookmarkView[] {
  const tree = pagesOf(doc);
  const pageIndex = new Map(tree.list().map((p, i) => [p.ref.num, i]));
  const walk = (first: PdfDict | undefined, prefix: string): BookmarkView[] => {
    const out: BookmarkView[] = [];
    let cur = first;
    let idx = 0;
    const seen = new Set<PdfDict>();
    while (cur && !seen.has(cur) && idx < 100000) {
      seen.add(cur);
      const id = `${prefix}${idx}`;
      let dest = resolveDestination(doc, cur.get('Dest'));
      let uri: string | undefined;
      let actionType: string | undefined;
      const a = doc.dictOf(cur.get('A'));
      if (a) {
        actionType = doc.nameOf(a.get('S'));
        if (actionType === 'GoTo') dest = resolveDestination(doc, a.get('D'));
        else if (actionType === 'URI') uri = doc.textOf(a.get('URI'));
      }
      const target = dest ? doc.resolve(dest[0]) : undefined;
      let page: number | null = null;
      if (dest && isRef(dest[0])) page = pageIndex.get(dest[0].num) ?? null;
      else if (typeof target === 'number') page = target;
      const fit = dest ? doc.nameOf(dest[1]) : undefined;
      const numOrNull = (o: PdfObject | undefined): number | null => {
        const r = doc.resolve(o);
        return typeof r === 'number' ? r : null;
      };
      const flags = doc.numberOf(cur.get('F'), 0);
      const count = doc.numberOf(cur.get('Count'), 0);
      const c = doc.arrayOf(cur.get('C'));
      out.push({
        id,
        title: doc.textOf(cur.get('Title')) ?? '',
        pageIndex: page,
        left: fit === 'XYZ' ? numOrNull(dest![2]) : undefined,
        top: fit === 'XYZ' ? numOrNull(dest![3]) : undefined,
        zoom: fit === 'XYZ' ? numOrNull(dest![4]) : undefined,
        fit,
        uri,
        actionType,
        open: count > 0,
        bold: !!(flags & 2),
        italic: !!(flags & 1),
        color: c ? (c.map((x) => doc.numberOf(x, 0)) as [number, number, number]) : undefined,
        children: walk(doc.dictOf(cur.get('First')), id + '.'),
      });
      cur = doc.dictOf(cur.get('Next'));
      idx++;
    }
    return out;
  };
  return walk(doc.dictOf(doc.dictOf(doc.catalog.get('Outlines'))?.get('First')), '');
}

export interface BookmarkInput {
  title: string;
  pageIndex?: number | null;
  top?: number | null;
  left?: number | null;
  zoom?: number | null;
  fit?: string;
  uri?: string;
  open?: boolean;
  bold?: boolean;
  italic?: boolean;
  color?: [number, number, number];
  children?: BookmarkInput[];
}

export function writeBookmarks(doc: PdfDocument, items: BookmarkInput[]): void {
  const tree = pagesOf(doc);
  const conv = (it: BookmarkInput): OutlineItemSpec => {
    const spec: OutlineItemSpec = { title: it.title, open: it.open, color: it.color };
    spec.flags = (it.bold ? 2 : 0) | (it.italic ? 1 : 0);
    if (it.uri) spec.action = new PdfDict({ S: N('URI'), URI: PdfString.fromLatin1(it.uri) });
    else if (it.pageIndex !== undefined && it.pageIndex !== null) {
      const ref = tree.page(it.pageIndex).ref;
      spec.dest = it.fit && it.fit !== 'XYZ' ? [ref, N(it.fit)] : [ref, N('XYZ'), it.left ?? null, it.top ?? null, it.zoom ?? null];
    }
    if (it.children?.length) spec.children = it.children.map(conv);
    return spec;
  };
  if (!items.length) {
    doc.catalog.delete('Outlines');
    return;
  }
  writeOutline(doc, items.map(conv));
}

/** "New Bookmarks from Structure": builds a tree from detected headings. */
export function bookmarksFromHeadings(doc: PdfDocument, maxLevel = 3): BookmarkInput[] {
  const tree = pagesOf(doc);
  const roots: BookmarkInput[] = [];
  const stack: Array<{ level: number; item: BookmarkInput }> = [];
  for (let i = 0; i < tree.count; i++) {
    const pt = extractPageText(doc, tree.page(i).dict, i);
    const crop = tree.cropBox(tree.page(i).dict);
    for (const b of pt.blocks) {
      if (b.role !== 'heading' || !b.level || b.level > maxLevel) continue;
      const item: BookmarkInput = { title: b.text.slice(0, 200), pageIndex: i, top: Math.min(crop.y1, b.rect.y1 + 4), left: null, zoom: null, fit: 'XYZ', children: [], open: b.level === 1 };
      while (stack.length && stack[stack.length - 1].level >= b.level) stack.pop();
      if (stack.length) stack[stack.length - 1].item.children!.push(item);
      else roots.push(item);
      stack.push({ level: b.level, item });
    }
  }
  return roots;
}

// ------------------------------------------------------------------ named destinations

export interface NamedDest {
  name: string;
  pageIndex: number | null;
  fit?: string;
}

export function readNamedDestinations(doc: PdfDocument): NamedDest[] {
  const tree = pagesOf(doc);
  const pageIndex = new Map(tree.list().map((p, i) => [p.ref.num, i]));
  const out: NamedDest[] = [];
  const add = (name: string, value: PdfObject): void => {
    const d = resolveDestination(doc, value);
    if (!d) return;
    out.push({ name, pageIndex: isRef(d[0]) ? (pageIndex.get(d[0].num) ?? null) : null, fit: doc.nameOf(d[1]) });
  };
  const legacy = doc.dictOf(doc.catalog.get('Dests'));
  if (legacy) for (const [k, v] of legacy.map) add(k, v);
  const names = doc.dictOf(doc.catalog.get('Names'));
  for (const [k, v] of nameTreeEntries(doc, names ? doc.dictOf(names.get('Dests')) : undefined)) add(k, v);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function setNamedDestination(doc: PdfDocument, name: string, pageIndex: number, top?: number): void {
  const names = doc.catalogDict('Names');
  const tree = doc.dictOf(names.get('Dests'));
  const entries = nameTreeEntries(doc, tree).filter(([k]) => k !== name);
  const ref = pagesOf(doc).page(pageIndex).ref;
  entries.push([name, [ref, N('XYZ'), null, top ?? null, null]]);
  names.set('Dests', doc.alloc(writeNameTree(doc, entries)));
}

export function removeNamedDestination(doc: PdfDocument, name: string): void {
  const names = doc.dictOf(doc.catalog.get('Names'));
  if (!names) return;
  const tree = doc.dictOf(names.get('Dests'));
  if (!tree) return;
  names.set('Dests', doc.alloc(writeNameTree(doc, nameTreeEntries(doc, tree).filter(([k]) => k !== name))));
}

// ------------------------------------------------------------------ page labels

export interface PageLabelRange {
  startPage: number;
  style?: 'D' | 'R' | 'r' | 'A' | 'a';
  prefix?: string;
  start?: number;
}

function toRoman(n: number): string {
  const t: Array<[number, string]> = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
  let s = '';
  for (const [v, r] of t) while (n >= v) {
    s += r;
    n -= v;
  }
  return s;
}

function toAlpha(n: number): string {
  const letter = String.fromCharCode(65 + ((n - 1) % 26));
  return letter.repeat(Math.floor((n - 1) / 26) + 1);
}

export function readPageLabelRanges(doc: PdfDocument): PageLabelRange[] {
  const root = doc.dictOf(doc.catalog.get('PageLabels'));
  const out: PageLabelRange[] = [];
  const walk = (node: PdfDict | undefined, depth: number): void => {
    if (!node || depth > 64) return;
    const nums = doc.arrayOf(node.get('Nums'));
    if (nums) {
      for (let i = 0; i + 1 < nums.length; i += 2) {
        const d = doc.dictOf(nums[i + 1]);
        const p = doc.numberOf(nums[i]);
        if (p === undefined) continue;
        out.push({
          startPage: p,
          style: d ? (doc.nameOf(d.get('S')) as PageLabelRange['style']) : undefined,
          prefix: d ? doc.textOf(d.get('P')) : undefined,
          start: d ? doc.numberOf(d.get('St')) : undefined,
        });
      }
    }
    const kids = doc.arrayOf(node.get('Kids'));
    if (kids) for (const k of kids) walk(doc.dictOf(k), depth + 1);
  };
  walk(root, 0);
  return out.sort((a, b) => a.startPage - b.startPage);
}

export function writePageLabelRanges(doc: PdfDocument, ranges: PageLabelRange[]): void {
  if (!ranges.length) {
    doc.catalog.delete('PageLabels');
    return;
  }
  const nums: PdfArray = [];
  for (const r of [...ranges].sort((a, b) => a.startPage - b.startPage)) {
    const d = new PdfDict();
    if (r.style) d.set('S', N(r.style));
    if (r.prefix) d.set('P', Str(r.prefix));
    if (r.start && r.start !== 1) d.set('St', r.start);
    nums.push(r.startPage, d);
  }
  doc.catalog.set('PageLabels', doc.alloc(new PdfDict({ Nums: nums })));
}

/** Human-visible labels for every page. */
export function pageLabels(doc: PdfDocument): string[] {
  const n = pagesOf(doc).count;
  const ranges = readPageLabelRanges(doc);
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    let r: PageLabelRange | undefined;
    for (const c of ranges) if (c.startPage <= i) r = c;
    if (!r) {
      out.push(String(i + 1));
      continue;
    }
    const num = (r.start ?? 1) + (i - r.startPage);
    let body = '';
    switch (r.style) {
      case 'D':
        body = String(num);
        break;
      case 'R':
        body = toRoman(num);
        break;
      case 'r':
        body = toRoman(num).toLowerCase();
        break;
      case 'A':
        body = toAlpha(num);
        break;
      case 'a':
        body = toAlpha(num).toLowerCase();
        break;
    }
    out.push((r.prefix ?? '') + body);
  }
  return out;
}

// ------------------------------------------------------------------ attachments

export interface AttachmentView {
  name: string;
  fileName: string;
  description?: string;
  mimeType?: string;
  size: number;
  created?: string;
  modified?: string;
  relationship?: string;
  /** Page-level attachment annotation, if any. */
  pageIndex?: number;
}

function fileSpecBytes(doc: PdfDocument, spec: PdfDict): { stream: PdfStream | null; size: number } {
  const ef = doc.dictOf(spec.get('EF'));
  const s = ef ? doc.resolve(ef.get('F') ?? ef.get('UF')) : undefined;
  if (!isStream(s)) return { stream: null, size: 0 };
  const params = doc.dictOf(s.dict.get('Params'));
  return { stream: s, size: params ? doc.numberOf(params.get('Size'), 0) : 0 };
}

function viewOfSpec(doc: PdfDocument, name: string, spec: PdfDict, pageIndex?: number): AttachmentView {
  const { stream, size } = fileSpecBytes(doc, spec);
  const params = stream ? doc.dictOf(stream.dict.get('Params')) : undefined;
  return {
    name,
    fileName: doc.textOf(spec.get('UF')) ?? doc.textOf(spec.get('F')) ?? name,
    description: doc.textOf(spec.get('Desc')),
    mimeType: stream ? doc.nameOf(stream.dict.get('Subtype'))?.replace(/#2F/gi, '/') : undefined,
    size: size || (stream ? doc.streamData(stream).length : 0),
    created: params ? doc.textOf(params.get('CreationDate')) : undefined,
    modified: params ? doc.textOf(params.get('ModDate')) : undefined,
    relationship: doc.nameOf(spec.get('AFRelationship')),
    pageIndex,
  };
}

export function listAttachments(doc: PdfDocument): AttachmentView[] {
  const out: AttachmentView[] = [];
  const names = doc.dictOf(doc.catalog.get('Names'));
  for (const [k, v] of nameTreeEntries(doc, names ? doc.dictOf(names.get('EmbeddedFiles')) : undefined)) {
    const spec = doc.dictOf(v);
    if (spec) out.push(viewOfSpec(doc, k, spec));
  }
  const tree = pagesOf(doc);
  tree.list().forEach((p, i) => {
    const annots = doc.arrayOf(p.dict.get('Annots'));
    if (!annots) return;
    for (const a of annots) {
      const d = doc.dictOf(a);
      if (d && doc.nameOf(d.get('Subtype')) === 'FileAttachment') {
        const fs = doc.dictOf(d.get('FS'));
        if (fs) out.push(viewOfSpec(doc, doc.textOf(d.get('NM')) ?? `annot-${i}`, fs, i));
      }
    }
  });
  return out;
}

export function pdfDate(d: Date = new Date()): string {
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return `D:${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${sign}${p(Math.floor(abs / 60))}'${p(abs % 60)}'`;
}

export function parsePdfDate(s: string | undefined): Date | null {
  if (!s) return null;
  const m = /^D?:?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?([Z+\-])?(\d{2})?'?(\d{2})?/.exec(s);
  if (!m) return null;
  const [, Y, Mo = '01', Da = '01', H = '00', Mi = '00', Se = '00', tz, oh = '00', om = '00'] = m;
  const iso = `${Y}-${Mo}-${Da}T${H}:${Mi}:${Se}${tz === '+' || tz === '-' ? `${tz}${oh}:${om}` : 'Z'}`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

export interface AddAttachmentOptions {
  mimeType?: string;
  description?: string;
  relationship?: 'Source' | 'Data' | 'Alternative' | 'Supplement' | 'Unspecified';
  modified?: Date;
}

/** Builds an embedded-file stream and file specification (§7.11.4). */
export function makeFileSpec(doc: PdfDocument, fileName: string, data: Uint8Array, opts: AddAttachmentOptions = {}): PdfRef {
  const now = pdfDate(opts.modified ?? new Date());
  const stream = newStream(data, new PdfDict({ Type: N('EmbeddedFile') }));
  if (opts.mimeType) stream.dict.set('Subtype', N(opts.mimeType));
  stream.dict.set('Params', new PdfDict({ Size: data.length, ModDate: PdfString.fromLatin1(now), CreationDate: PdfString.fromLatin1(now) }));
  const sref = doc.alloc(stream);
  const spec = new PdfDict({
    Type: N('Filespec'),
    F: PdfString.fromLatin1(asciiFileName(fileName)),
    UF: Str(fileName),
    EF: new PdfDict({ F: sref, UF: sref }),
  });
  if (opts.description) spec.set('Desc', Str(opts.description));
  if (opts.relationship) spec.set('AFRelationship', N(opts.relationship));
  return doc.alloc(spec);
}

function asciiFileName(n: string): string {
  return n.replace(/[^\x20-\x7e]/g, '_');
}

export function addAttachment(doc: PdfDocument, fileName: string, data: Uint8Array, opts: AddAttachmentOptions = {}): void {
  const names = doc.catalogDict('Names');
  const tree = doc.dictOf(names.get('EmbeddedFiles'));
  const entries = nameTreeEntries(doc, tree).filter(([k]) => k !== fileName);
  const ref = makeFileSpec(doc, fileName, data, opts);
  entries.push([fileName, ref]);
  names.set('EmbeddedFiles', doc.alloc(writeNameTree(doc, entries)));
  // PDF 2.0 / PDF/A-3 associate files from the catalog.
  if (opts.relationship) {
    const af = doc.arrayOf(doc.catalog.get('AF')) ?? [];
    af.push(ref);
    doc.catalog.set('AF', af);
  }
}

export function removeAttachment(doc: PdfDocument, name: string): boolean {
  const names = doc.dictOf(doc.catalog.get('Names'));
  const tree = names ? doc.dictOf(names.get('EmbeddedFiles')) : undefined;
  if (!tree || !names) return false;
  const before = nameTreeEntries(doc, tree);
  const removed = before.find(([k]) => k === name);
  const after = before.filter(([k]) => k !== name);
  if (after.length === before.length) return false;
  if (after.length) names.set('EmbeddedFiles', doc.alloc(writeNameTree(doc, after)));
  else names.delete('EmbeddedFiles');
  const af = doc.arrayOf(doc.catalog.get('AF'));
  if (af && removed) {
    const refNum = isRef(removed[1]) ? removed[1].num : -1;
    const kept = af.filter((x) => !(isRef(x) && x.num === refNum));
    if (kept.length) doc.catalog.set('AF', kept);
    else doc.catalog.delete('AF');
  }
  return true;
}

export function readAttachment(doc: PdfDocument, name: string): Uint8Array | null {
  const names = doc.dictOf(doc.catalog.get('Names'));
  for (const [k, v] of nameTreeEntries(doc, names ? doc.dictOf(names.get('EmbeddedFiles')) : undefined)) {
    if (k === name) {
      const spec = doc.dictOf(v);
      const s = spec ? fileSpecBytes(doc, spec).stream : null;
      return s ? doc.streamData(s) : null;
    }
  }
  for (const p of pagesOf(doc).list()) {
    const annots = doc.arrayOf(p.dict.get('Annots'));
    if (!annots) continue;
    for (const a of annots) {
      const d = doc.dictOf(a);
      if (d && doc.textOf(d.get('NM')) === name && doc.nameOf(d.get('Subtype')) === 'FileAttachment') {
        const fs = doc.dictOf(d.get('FS'));
        const s = fs ? fileSpecBytes(doc, fs).stream : null;
        return s ? doc.streamData(s) : null;
      }
    }
  }
  return null;
}

// ------------------------------------------------------------------ optional content (layers)

export interface LayerView {
  id: string;
  name: string;
  visible: boolean;
  locked: boolean;
  intent?: string;
  print?: boolean;
  view?: boolean;
  children: LayerView[];
}

export function listLayers(doc: PdfDocument): LayerView[] {
  const oc = doc.dictOf(doc.catalog.get('OCProperties'));
  if (!oc) return [];
  const d = doc.dictOf(oc.get('D'));
  const off = new Set((d ? doc.arrayOf(d.get('OFF')) ?? [] : []).filter(isRef).map((r) => r.num));
  const locked = new Set((d ? doc.arrayOf(d.get('Locked')) ?? [] : []).filter(isRef).map((r) => r.num));
  const baseOff = d ? doc.nameOf(d.get('BaseState')) === 'OFF' : false;
  const on = new Set((d ? doc.arrayOf(d.get('ON')) ?? [] : []).filter(isRef).map((r) => r.num));
  const view = (r: PdfObject): LayerView | null => {
    if (!isRef(r)) return null;
    const g = doc.dictOf(r);
    if (!g) return null;
    const usage = doc.dictOf(g.get('Usage'));
    const vis = baseOff ? on.has(r.num) : !off.has(r.num);
    return {
      id: String(r.num),
      name: doc.textOf(g.get('Name')) ?? `Layer ${r.num}`,
      visible: vis,
      locked: locked.has(r.num),
      intent: doc.nameOf(g.get('Intent')),
      print: usage ? doc.nameOf(doc.dictOf(usage.get('Print'))?.get('PrintState')) !== 'OFF' : undefined,
      view: usage ? doc.nameOf(doc.dictOf(usage.get('View'))?.get('ViewState')) !== 'OFF' : undefined,
      children: [],
    };
  };
  const fromOrder = (arr: PdfArray): LayerView[] => {
    const out: LayerView[] = [];
    for (const item of arr) {
      const res = doc.resolve(item);
      if (isArr(res)) {
        const label = doc.textOf(res[0]);
        const kids = fromOrder(label ? res.slice(1) : res);
        if (label) out.push({ id: `group:${label}`, name: label, visible: true, locked: false, children: kids });
        else if (out.length) out[out.length - 1].children.push(...kids);
        else out.push(...kids);
      } else {
        const v = view(item);
        if (v) out.push(v);
      }
    }
    return out;
  };
  const order = d ? doc.arrayOf(d.get('Order')) : undefined;
  if (order) return fromOrder(order);
  return (doc.arrayOf(oc.get('OCGs')) ?? []).map(view).filter((x): x is LayerView => !!x);
}

export function setLayerVisibility(doc: PdfDocument, id: string, visible: boolean): void {
  const oc = doc.dictOf(doc.catalog.get('OCProperties'));
  const d = oc ? doc.dictOf(oc.get('D')) : undefined;
  if (!d) return;
  const num = parseInt(id, 10);
  const remove = (key: string): void => {
    const a = doc.arrayOf(d.get(key));
    if (a) d.set(key, a.filter((x) => !(isRef(x) && x.num === num)));
  };
  remove('OFF');
  remove('ON');
  const target = visible ? 'ON' : 'OFF';
  const list = doc.arrayOf(d.get(target)) ?? [];
  list.push(new PdfRef(num, 0));
  d.set(target, list);
}

/** Creates a new optional content group, ready to be referenced from content. */
export function addLayer(doc: PdfDocument, name: string, opts: { visible?: boolean; print?: boolean; intent?: string } = {}): PdfRef {
  let oc = doc.dictOf(doc.catalog.get('OCProperties'));
  if (!oc) {
    oc = new PdfDict({ OCGs: [], D: new PdfDict({ Order: [], ON: [], OFF: [] }) });
    doc.catalog.set('OCProperties', doc.alloc(oc));
  }
  const g = new PdfDict({ Type: N('OCG'), Name: Str(name) });
  if (opts.intent) g.set('Intent', N(opts.intent));
  if (opts.print !== undefined) g.set('Usage', new PdfDict({ Print: new PdfDict({ PrintState: N(opts.print ? 'ON' : 'OFF') }) }));
  const ref = doc.alloc(g);
  const ocgs = doc.arrayOf(oc.get('OCGs')) ?? [];
  ocgs.push(ref);
  oc.set('OCGs', ocgs);
  const d = doc.dictOf(oc.get('D'))!;
  const order = doc.arrayOf(d.get('Order')) ?? [];
  order.push(ref);
  d.set('Order', order);
  if (opts.visible === false) {
    const off = doc.arrayOf(d.get('OFF')) ?? [];
    off.push(ref);
    d.set('OFF', off);
  }
  return ref;
}

/** Folds layers into one, so that what was on each now shows and hides with it. */
export function mergeLayers(doc: PdfDocument, ids: string[], into: string): number {
  const oc = doc.dictOf(doc.catalog.get('OCProperties'));
  if (!oc) return 0;
  const target = new PdfRef(parseInt(into, 10), 0);
  if (!doc.dictOf(target)) throw new Error('That layer is not in this document');
  const gone = new Set(ids.map((x) => parseInt(x, 10)).filter((n) => n !== target.num));
  const swap = (v: PdfObject | undefined): boolean => isRef(v) && gone.has(v.num);
  // What is marked with a layer names it from a page's or a form's resources, or on an object itself.
  const seen = new Set<PdfDict>();
  let moved = 0;
  const visit = (res: PdfDict | undefined): void => {
    if (!res || seen.has(res)) return;
    seen.add(res);
    const props = doc.dictOf(res.get('Properties'));
    if (props) {
      for (const [k, v] of props.map) {
        if (swap(v)) {
          props.set(k, target);
          moved++;
        }
      }
    }
    const xo = doc.dictOf(res.get('XObject'));
    if (xo) {
      for (const v of xo.map.values()) {
        const d = doc.dictOf(v);
        if (!d) continue;
        if (swap(d.get('OC'))) {
          d.set('OC', target);
          moved++;
        }
        visit(doc.dictOf(d.get('Resources')));
      }
    }
  };
  for (const { dict } of pagesOf(doc).list()) {
    visit(pagesOf(doc).resourcesIfAny(dict));
    for (const a of doc.arrayOf(dict.get('Annots')) ?? []) {
      const annot = doc.dictOf(a);
      if (annot && swap(annot.get('OC'))) {
        annot.set('OC', target);
        moved++;
      }
    }
  }
  const without = (list: PdfArray | undefined): PdfArray | undefined => list?.filter((x) => !swap(x)).map((x) => {
    const res = doc.resolve(x);
    return isArr(res) ? without(res)! : x;
  });
  const all = doc.arrayOf(oc.get('OCGs'));
  if (all) oc.set('OCGs', without(all)!);
  const d = doc.dictOf(oc.get('D'));
  if (d) for (const key of ['ON', 'OFF', 'Locked', 'Order']) {
    const list = doc.arrayOf(d.get(key));
    if (list) d.set(key, without(list)!);
  }
  return gone.size;
}

/** Brings a page of another PDF in as a new layer, over a page of this one, to show and hide as a whole. */
export function importLayer(doc: PdfDocument, source: PdfDocument, o: { name: string; pageIndex: number; sourcePage?: number; visible?: boolean }): string {
  const tree = pagesOf(doc);
  const page = tree.page(o.pageIndex).dict;
  const { ref } = pageAsForm(doc, source, o.sourcePage ?? 0);
  const layer = addLayer(doc, o.name, { visible: o.visible });
  doc.dictOf(ref)!.set('OC', layer);
  const name = addXObjectResource(doc, page, ref, 'FolioLayer');
  tree.addContent(page, new TextEncoder().encode(`q /${name} Do Q\n`));
  return String(layer.num);
}

/** Layer flattening: drop the optional-content machinery, leaving what is currently visible as plain content. */
// ------------------------------------------------------------------ viewer preferences and page display

export interface InitialView {
  pageLayout?: 'SinglePage' | 'OneColumn' | 'TwoColumnLeft' | 'TwoColumnRight' | 'TwoPageLeft' | 'TwoPageRight';
  pageMode?: 'UseNone' | 'UseOutlines' | 'UseThumbs' | 'FullScreen' | 'UseOC' | 'UseAttachments';
  openPage?: number;
  openZoom?: number | 'Fit' | 'FitH' | 'FitV';
  hideToolbar?: boolean;
  hideMenubar?: boolean;
  hideWindowUI?: boolean;
  fitWindow?: boolean;
  centerWindow?: boolean;
  displayDocTitle?: boolean;
  direction?: 'L2R' | 'R2L';
  printScaling?: 'None' | 'AppDefault';
  duplex?: 'Simplex' | 'DuplexFlipShortEdge' | 'DuplexFlipLongEdge';
  numCopies?: number;
  language?: string;
}

export function readInitialView(doc: PdfDocument): InitialView {
  const c = doc.catalog;
  const v = doc.dictOf(c.get('ViewerPreferences'));
  const iv: InitialView = {
    pageLayout: doc.nameOf(c.get('PageLayout')) as InitialView['pageLayout'],
    pageMode: doc.nameOf(c.get('PageMode')) as InitialView['pageMode'],
    language: doc.textOf(c.get('Lang')),
  };
  if (v) {
    iv.hideToolbar = doc.resolve(v.get('HideToolbar')) === true;
    iv.hideMenubar = doc.resolve(v.get('HideMenubar')) === true;
    iv.hideWindowUI = doc.resolve(v.get('HideWindowUI')) === true;
    iv.fitWindow = doc.resolve(v.get('FitWindow')) === true;
    iv.centerWindow = doc.resolve(v.get('CenterWindow')) === true;
    iv.displayDocTitle = doc.resolve(v.get('DisplayDocTitle')) === true;
    iv.direction = doc.nameOf(v.get('Direction')) as InitialView['direction'];
    iv.printScaling = doc.nameOf(v.get('PrintScaling')) as InitialView['printScaling'];
    iv.duplex = doc.nameOf(v.get('Duplex')) as InitialView['duplex'];
    iv.numCopies = doc.numberOf(v.get('NumCopies'));
  }
  const open = doc.resolve(c.get('OpenAction'));
  const dest = isArr(open) ? open : isDict(open) && doc.nameOf(open.get('S')) === 'GoTo' ? doc.arrayOf(open.get('D')) : undefined;
  if (dest) {
    const idx = pagesOf(doc).list().findIndex((p) => isRef(dest[0]) && p.ref.num === dest[0].num);
    if (idx >= 0) iv.openPage = idx;
    const fit = doc.nameOf(dest[1]);
    if (fit === 'XYZ') {
      const z = doc.numberOf(dest[4]);
      if (z) iv.openZoom = z;
    } else if (fit === 'Fit' || fit === 'FitH' || fit === 'FitV') iv.openZoom = fit;
  }
  return iv;
}

export function writeInitialView(doc: PdfDocument, iv: InitialView): void {
  const c = doc.catalog;
  const setName = (k: string, v?: string): void => {
    if (v) c.set(k, N(v));
    else c.delete(k);
  };
  setName('PageLayout', iv.pageLayout);
  setName('PageMode', iv.pageMode);
  if (iv.language) c.set('Lang', Str(iv.language));
  const v = doc.dictOf(c.get('ViewerPreferences')) ?? new PdfDict();
  const setBool = (k: string, b?: boolean): void => {
    if (b) v.set(k, true);
    else v.delete(k);
  };
  setBool('HideToolbar', iv.hideToolbar);
  setBool('HideMenubar', iv.hideMenubar);
  setBool('HideWindowUI', iv.hideWindowUI);
  setBool('FitWindow', iv.fitWindow);
  setBool('CenterWindow', iv.centerWindow);
  setBool('DisplayDocTitle', iv.displayDocTitle);
  if (iv.direction) v.set('Direction', N(iv.direction));
  if (iv.printScaling) v.set('PrintScaling', N(iv.printScaling));
  if (iv.duplex) v.set('Duplex', N(iv.duplex));
  if (iv.numCopies) v.set('NumCopies', iv.numCopies);
  if (v.size) c.set('ViewerPreferences', v);
  if (iv.openPage !== undefined || iv.openZoom !== undefined) {
    const page = pagesOf(doc).page(iv.openPage ?? 0).ref;
    const z = iv.openZoom;
    const dest: PdfArray = typeof z === 'string' ? [page, N(z)] : [page, N('XYZ'), null, null, z ? z : null];
    c.set('OpenAction', dest);
  }
}

// ------------------------------------------------------------------ page transitions and thumbnails

export interface PageTransition {
  style?: string;
  /** Seconds the transition takes. */
  duration?: number;
  /** Seconds before moving on to the next page by itself. */
  autoAdvance?: number;
  dimension?: string;
  motion?: string;
  direction?: number;
}

/** What each page asks for in full screen. */
export function readPageTransitions(doc: PdfDocument): PageTransition[] {
  return pagesOf(doc).list().map((p) => {
    const t = doc.dictOf(p.dict.get('Trans'));
    const out: PageTransition = {};
    if (t) {
      out.style = doc.nameOf(t.get('S')) ?? 'R';
      out.duration = doc.numberOf(t.get('D'), 1);
      out.dimension = doc.nameOf(t.get('Dm'));
      out.motion = doc.nameOf(t.get('M'));
      const di = doc.resolve(t.get('Di'));
      if (typeof di === 'number') out.direction = di;
    }
    const dur = doc.numberOf(p.dict.get('Dur'));
    if (dur !== undefined) out.autoAdvance = dur;
    return out;
  });
}

export function setPageTransition(doc: PdfDocument, indices: number[], style: string, opts: { duration?: number; autoAdvance?: number; dimension?: 'H' | 'V'; motion?: 'I' | 'O'; direction?: number } = {}): void {
  const tree = pagesOf(doc);
  for (const i of indices) {
    const p = tree.page(i).dict;
    if (style === 'None') {
      p.delete('Trans');
      p.delete('Dur');
      continue;
    }
    const t = new PdfDict({ Type: N('Trans'), S: N(style) });
    if (opts.duration !== undefined) t.set('D', opts.duration);
    if (opts.dimension) t.set('Dm', N(opts.dimension));
    if (opts.motion) t.set('M', N(opts.motion));
    if (opts.direction !== undefined) t.set('Di', opts.direction);
    p.set('Trans', t);
    if (opts.autoAdvance !== undefined) p.set('Dur', opts.autoAdvance);
  }
}

// ------------------------------------------------------------------ article threads

export interface ThreadView {
  title: string;
  beads: Array<{ pageIndex: number; rect: Rect }>;
}

export function readThreads(doc: PdfDocument): ThreadView[] {
  const threads = doc.arrayOf(doc.catalog.get('Threads'));
  if (!threads) return [];
  const pageIndex = new Map(pagesOf(doc).list().map((p, i) => [p.ref.num, i]));
  return threads.map((t) => {
    const d = doc.dictOf(t);
    const info = d ? doc.dictOf(d.get('I')) : undefined;
    const beads: ThreadView['beads'] = [];
    const first = d ? doc.dictOf(d.get('F')) : undefined;
    let cur = first;
    const seen = new Set<PdfDict>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const r = doc.arrayOf(cur.get('R'))?.map((x) => doc.numberOf(x, 0));
      const pg = cur.get('P');
      if (r && isRef(pg)) beads.push({ pageIndex: pageIndex.get(pg.num) ?? 0, rect: { x0: r[0], y0: r[1], x1: r[2], y1: r[3] } });
      cur = doc.dictOf(cur.get('N'));
    }
    return { title: info ? (doc.textOf(info.get('Title')) ?? '') : '', beads };
  });
}

export function addThread(doc: PdfDocument, title: string, beads: Array<{ pageIndex: number; rect: Rect }>): void {
  if (!beads.length) return;
  const tree = pagesOf(doc);
  const threadRef = doc.alloc(new PdfDict({ Type: N('Thread'), I: new PdfDict({ Title: Str(title) }) }));
  const dicts = beads.map((b) => new PdfDict({ Type: N('Bead'), R: [b.rect.x0, b.rect.y0, b.rect.x1, b.rect.y1], P: tree.page(b.pageIndex).ref }));
  const refs = dicts.map((d) => doc.alloc(d));
  dicts.forEach((d, i) => {
    d.set('N', refs[(i + 1) % refs.length]);
    d.set('V', refs[(i - 1 + refs.length) % refs.length]);
    const page = tree.page(beads[i].pageIndex).dict;
    const list = doc.arrayOf(page.get('B')) ?? [];
    list.push(refs[i]);
    page.set('B', list);
  });
  dicts[0].set('T', threadRef);
  doc.dictOf(threadRef)!.set('F', refs[0]);
  const threads = doc.arrayOf(doc.catalog.get('Threads')) ?? [];
  threads.push(threadRef);
  doc.catalog.set('Threads', threads);
}

// ------------------------------------------------------------------ document-level actions

export type DocumentTrigger = 'WC' | 'WS' | 'DS' | 'WP' | 'DP';

export function setDocumentAction(doc: PdfDocument, trigger: DocumentTrigger, script: string | null): void {
  const aa = doc.dictOf(doc.catalog.get('AA')) ?? new PdfDict();
  if (script === null) aa.delete(trigger);
  else aa.set(trigger, new PdfDict({ S: N('JavaScript'), JS: Str(script) }));
  if (aa.size) doc.catalog.set('AA', aa);
  else doc.catalog.delete('AA');
}

export interface DocumentScript {
  name: string;
  source: string;
  kind: 'document' | 'action';
  trigger?: string;
}

function scriptSource(doc: PdfDocument, o: PdfObject | undefined): string {
  const r = doc.resolve(o);
  if (r instanceof PdfString) return r.toText();
  if (isStream(r)) return new TextDecoder('latin1').decode(doc.streamData(r));
  return '';
}

export function listDocumentScripts(doc: PdfDocument): DocumentScript[] {
  const out: DocumentScript[] = [];
  const names = doc.dictOf(doc.catalog.get('Names'));
  for (const [k, v] of nameTreeEntries(doc, names ? doc.dictOf(names.get('JavaScript')) : undefined)) {
    const a = doc.dictOf(v);
    if (a) out.push({ name: k, source: scriptSource(doc, a.get('JS')), kind: 'document' });
  }
  const aa = doc.dictOf(doc.catalog.get('AA'));
  if (aa) {
    for (const [k, v] of aa.map) {
      const a = doc.dictOf(v);
      if (a && doc.nameOf(a.get('S')) === 'JavaScript') out.push({ name: k, source: scriptSource(doc, a.get('JS')), kind: 'action', trigger: k });
    }
  }
  const open = doc.dictOf(doc.catalog.get('OpenAction'));
  if (open && doc.nameOf(open.get('S')) === 'JavaScript') out.push({ name: 'OpenAction', source: scriptSource(doc, open.get('JS')), kind: 'action', trigger: 'Open' });
  return out;
}

export function setDocumentScript(doc: PdfDocument, name: string, source: string | null): void {
  const names = doc.catalogDict('Names');
  const entries = nameTreeEntries(doc, doc.dictOf(names.get('JavaScript'))).filter(([k]) => k !== name);
  if (source !== null) entries.push([name, new PdfDict({ S: N('JavaScript'), JS: Str(source) })]);
  if (entries.length) names.set('JavaScript', doc.alloc(writeNameTree(doc, entries)));
  else names.delete('JavaScript');
}

