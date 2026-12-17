import { PdfDocument } from './document';
import { N, PdfArray, PdfDict, PdfObject, PdfRef, PdfStream, PdfString, Str, isArr, isDict, isName, isRef } from './objects';
import { PageHandle, pagesOf } from './pages';
import { Rect, normRect } from './geometry';
import { saveDocument } from './writer';

/** Keys that create upward links; following them would drag in the source document's whole tree. */
const BACK_LINK_KEYS = new Set(['Parent', 'StructParent', 'StructParents', 'B', 'PieceInfo']);

export class ObjectImporter {
  readonly map = new Map<number, PdfRef>();
  private pageNums = new Set<number>();

  constructor(
    readonly src: PdfDocument,
    readonly dst: PdfDocument,
  ) {}

  /** Pages registered here translate to their counterparts; references to other pages become null. */
  registerPage(srcRef: PdfRef, dstRef: PdfRef): void {
    this.map.set(srcRef.num, dstRef);
    this.pageNums.add(srcRef.num);
  }

  private isUnmappedPage(ref: PdfRef): boolean {
    if (this.map.has(ref.num)) return false;
    const o = this.src.getObject(ref.num);
    return isDict(o) && isName(this.src.resolve(o.get('Type')), 'Page');
  }

  importValue(o: PdfObject | undefined, depth = 0): PdfObject {
    if (o === undefined || o === null) return null;
    if (depth > 500) return null;
    if (o instanceof PdfRef) {
      const m = this.map.get(o.num);
      if (m) return m;
      if (this.isUnmappedPage(o)) return null;
      const target = this.src.getObject(o.num);
      // Reserve the slot first so cycles resolve to the same reference.
      const ref = this.dst.alloc(null);
      this.map.set(o.num, ref);
      this.dst.put(ref, this.copyDirect(target, depth + 1));
      return ref;
    }
    return this.copyDirect(o, depth + 1);
  }

  private copyDirect(o: PdfObject, depth: number): PdfObject {
    if (Array.isArray(o)) return o.map((x) => this.importValue(x, depth));
    if (o instanceof PdfDict) return this.copyDict(o, depth);
    if (o instanceof PdfStream) {
      const d = this.copyDict(o.dict, depth);
      return new PdfStream(d, o.raw);
    }
    return o;
  }

  private copyDict(d: PdfDict, depth: number): PdfDict {
    const out = new PdfDict();
    for (const [k, v] of d.map) {
      if (BACK_LINK_KEYS.has(k)) continue;
      // An annotation's page link: keep it only when that page came along.
      if (k === 'P' && isRef(v) && this.isUnmappedPage(v)) continue;
      out.set(k, this.importValue(v, depth));
    }
    return out;
  }

  /** Imports an annotation's form field chain: the field tree is a back-link the generic copier skips. */
  importFieldChain(widget: PdfDict, target: PdfDict): PdfRef | null {
    let parentRef = widget.get('Parent');
    if (!isRef(parentRef)) return null;
    let child = target;
    let top: PdfRef | null = null;
    while (isRef(parentRef)) {
      const srcParent = this.src.dictOf(parentRef);
      if (!srcParent) break;
      let dstRef = this.map.get(parentRef.num);
      const fresh = !dstRef;
      if (!dstRef) {
        const copy = new PdfDict();
        dstRef = this.dst.alloc(copy);
        this.map.set(parentRef.num, dstRef);
        for (const [k, v] of srcParent.map) {
          if (k === 'Parent' || k === 'Kids') continue;
          copy.set(k, this.importValue(v));
        }
        copy.set('Kids', []);
      }
      const dstParent = this.dst.dictOf(dstRef)!;
      child.set('Parent', dstRef);
      const kids = dstParent.get('Kids') as PdfArray;
      const childRef = this.findRefOf(child);
      if (childRef && !kids.some((k) => isRef(k) && k.num === childRef.num)) kids.push(childRef);
      top = dstRef;
      child = dstParent;
      parentRef = srcParent.get('Parent');
      if (!fresh && !isRef(parentRef)) break;
    }
    return top;
  }

  private refOf = new Map<PdfDict, PdfRef>();
  noteRef(d: PdfDict, r: PdfRef): void {
    this.refOf.set(d, r);
  }
  private findRefOf(d: PdfDict): PdfRef | undefined {
    const known = this.refOf.get(d);
    if (known) return known;
    for (const r of this.map.values()) if (this.dst.getObject(r.num) === d) return r;
    return undefined;
  }
}

export interface ImportOptions {
  /** Insert position; defaults to the end. */
  at?: number;
  keepAnnotations?: boolean;
  keepForms?: boolean;
  /** Field names that collide are prefixed so forms merge without sharing values. */
  fieldPrefix?: string;
}

/** Copies pages from another document. Returns the new page handles. */
export function importPages(dst: PdfDocument, src: PdfDocument, indices: number[], opts: ImportOptions = {}): { pages: PageHandle[]; importer: ObjectImporter } {
  const srcTree = pagesOf(src);
  const dstTree = pagesOf(dst);
  const imp = new ObjectImporter(src, dst);
  const created: PageHandle[] = [];
  const handles = indices.map((i) => srcTree.page(i));
  for (const h of handles) {
    const dict = new PdfDict();
    const ref = dst.alloc(dict);
    imp.registerPage(h.ref, ref);
    created.push({ ref, dict });
  }
  const copyFormFields: Array<{ src: PdfDict; dst: PdfDict; ref: PdfRef }> = [];
  handles.forEach((h, idx) => {
    const target = created[idx].dict;
    for (const k of ['Resources', 'MediaBox', 'CropBox', 'Rotate'] as const) {
      const v = srcTree.inherited(h.dict, k);
      if (v !== undefined) target.set(k, imp.importValue(v));
    }
    for (const [k, v] of h.dict.map) {
      if (k === 'Parent' || k === 'Annots' || k === 'B' || k === 'StructParents' || target.has(k)) continue;
      target.set(k, imp.importValue(v));
    }
    target.set('Type', N('Page'));
    if (opts.keepAnnotations !== false) {
      const annots = src.arrayOf(h.dict.get('Annots'));
      if (annots) {
        const out: PdfArray = [];
        for (const a of annots) {
          const ad = src.dictOf(a);
          if (!ad) continue;
          const isWidget = src.nameOf(ad.get('Subtype')) === 'Widget';
          if (isWidget && opts.keepForms === false) continue;
          const r = imp.importValue(isRef(a) ? a : src.alloc(ad));
          if (!isRef(r)) continue;
          const dd = dst.dictOf(r)!;
          imp.noteRef(dd, r);
          dd.set('P', created[idx].ref);
          out.push(r);
          if (isWidget) copyFormFields.push({ src: ad, dst: dd, ref: r });
        }
        if (out.length) target.set('Annots', out);
      }
    }
  });
  if (copyFormFields.length) mergeFormFields(dst, src, imp, copyFormFields, opts.fieldPrefix);
  const list = [...dstTree.list()];
  list.splice(opts.at ?? list.length, 0, ...created);
  dstTree.rebuild(list);
  return { pages: created, importer: imp };
}

function mergeFormFields(dst: PdfDocument, src: PdfDocument, imp: ObjectImporter, widgets: Array<{ src: PdfDict; dst: PdfDict; ref: PdfRef }>, prefix?: string): void {
  let form = dst.dictOf(dst.catalog.get('AcroForm'));
  if (!form) {
    form = new PdfDict({ Fields: [] });
    dst.catalog.set('AcroForm', dst.alloc(form));
  }
  let fields = dst.arrayOf(form.get('Fields'));
  if (!fields) {
    fields = [];
    form.set('Fields', fields);
  }
  const existingNames = new Set<string>();
  for (const f of fields) {
    const t = dst.textOf(dst.dictOf(f)?.get('T'));
    if (t) existingNames.add(t);
  }
  const added = new Set<number>();
  for (const w of widgets) {
    let top: PdfRef | null = imp.importFieldChain(w.src, w.dst);
    if (!top) top = w.ref;
    if (added.has(top.num)) continue;
    added.add(top.num);
    if (fields.some((f) => isRef(f) && f.num === top!.num)) continue;
    const d = dst.dictOf(top)!;
    const name = dst.textOf(d.get('T'));
    if (name && (existingNames.has(name) || prefix)) {
      let candidate = (prefix ?? '') + name;
      let i = 2;
      while (existingNames.has(candidate)) candidate = `${prefix ?? ''}${name}_${i++}`;
      d.set('T', Str(candidate));
      existingNames.add(candidate);
    } else if (name) existingNames.add(name);
    fields.push(top);
  }
  const srcForm = src.dictOf(src.catalog.get('AcroForm'));
  if (srcForm) {
    for (const key of ['DA', 'Q', 'NeedAppearances', 'SigFlags']) {
      const v = srcForm.get(key);
      if (v !== undefined && !form.has(key)) form.set(key, imp.importValue(v));
    }
    const srcDR = src.dictOf(srcForm.get('DR'));
    if (srcDR) {
      const dr = dst.dictOf(form.get('DR')) ?? new PdfDict();
      if (!form.has('DR')) form.set('DR', dr);
      for (const cat of srcDR.keys()) {
        const sd = src.dictOf(srcDR.get(cat));
        if (!sd) continue;
        let dd = dst.dictOf(dr.get(cat));
        if (!dd) {
          dd = new PdfDict();
          dr.set(cat, dd);
        }
        for (const [k, v] of sd.map) if (!dd.has(k)) dd.set(k, imp.importValue(v));
      }
    }
  }
}

export interface CombineInput {
  bytes: Uint8Array;
  password?: string;
  title?: string;
  pages?: number[];
}

/** Combine Files: merges documents, stitching bookmarks and form fields together. */
export function combineDocuments(inputs: CombineInput[], opts: { bookmarkEachFile?: boolean } = {}): PdfDocument {
  const out = PdfDocument.create();
  const outlineRoots: Array<{ title: string; firstPage: PdfRef; srcOutline: PdfDict | null; importer: ObjectImporter; src: PdfDocument }> = [];
  inputs.forEach((inp, i) => {
    const src = PdfDocument.load(inp.bytes, { password: inp.password });
    const tree = pagesOf(src);
    const idx = inp.pages ?? tree.list().map((_, k) => k);
    const { pages, importer } = importPages(out, src, idx, { fieldPrefix: undefined });
    if (i === 0 && src.report.pdfVersion > out.report.pdfVersion) out.report.pdfVersion = src.report.pdfVersion;
    outlineRoots.push({
      title: inp.title ?? src.textOf(src.info.get('Title')) ?? `Document ${i + 1}`,
      firstPage: pages[0].ref,
      srcOutline: src.dictOf(src.catalog.get('Outlines')) ?? null,
      importer,
      src,
    });
  });
  const items: OutlineItemSpec[] = [];
  for (const r of outlineRoots) {
    const kids = r.srcOutline ? readOutlineSpecs(r.src, r.srcOutline, r.importer) : [];
    if (opts.bookmarkEachFile !== false) items.push({ title: r.title, dest: [r.firstPage, N('Fit')], children: kids });
    else items.push(...kids);
  }
  if (items.length) writeOutline(out, items);
  return out;
}

export interface OutlineItemSpec {
  title: string;
  dest?: PdfArray;
  action?: PdfDict;
  children?: OutlineItemSpec[];
  open?: boolean;
  color?: [number, number, number];
  flags?: number;
}

function readOutlineSpecs(src: PdfDocument, outlines: PdfDict, imp: ObjectImporter): OutlineItemSpec[] {
  const walk = (first: PdfDict | undefined): OutlineItemSpec[] => {
    const out: OutlineItemSpec[] = [];
    let cur = first;
    let guard = 0;
    while (cur && guard++ < 100000) {
      const spec: OutlineItemSpec = { title: src.textOf(cur.get('Title')) ?? '' };
      const dest = resolveDestination(src, cur.get('Dest'));
      if (dest && isArr(dest)) {
        const mapped = imp.importValue(dest);
        if (isArr(mapped) && mapped[0] !== null) spec.dest = mapped;
      }
      const a = src.dictOf(cur.get('A'));
      if (a) {
        if (src.nameOf(a.get('S')) === 'GoTo') {
          const d = resolveDestination(src, a.get('D'));
          if (d && isArr(d)) {
            const mapped = imp.importValue(d);
            if (isArr(mapped) && mapped[0] !== null) spec.dest = mapped;
          }
        } else spec.action = imp.importValue(a) as PdfDict;
      }
      const kids = walk(src.dictOf(cur.get('First')));
      if (kids.length) spec.children = kids;
      const count = src.numberOf(cur.get('Count'), 0);
      spec.open = count > 0;
      const c = src.arrayOf(cur.get('C'));
      if (c) spec.color = c.map((x) => src.numberOf(x, 0)) as [number, number, number];
      spec.flags = src.numberOf(cur.get('F'), 0);
      out.push(spec);
      cur = src.dictOf(cur.get('Next'));
    }
    return out;
  };
  return walk(src.dictOf(outlines.get('First')));
}

/** Replaces the document outline with the given tree. */
export function writeOutline(doc: PdfDocument, items: OutlineItemSpec[]): void {
  const root = new PdfDict({ Type: N('Outlines') });
  const rootRef = doc.alloc(root);
  const build = (list: OutlineItemSpec[], parent: PdfRef): { first?: PdfRef; last?: PdfRef; visible: number } => {
    let prev: PdfRef | undefined;
    let prevDict: PdfDict | undefined;
    let first: PdfRef | undefined;
    let visible = 0;
    for (const it of list) {
      const d = new PdfDict({ Title: Str(it.title), Parent: parent });
      const ref = doc.alloc(d);
      if (it.dest) d.set('Dest', it.dest);
      if (it.action) d.set('A', it.action);
      if (it.color) d.set('C', it.color);
      if (it.flags) d.set('F', it.flags);
      if (prev && prevDict) {
        prevDict.set('Next', ref);
        d.set('Prev', prev);
      } else first = ref;
      visible++;
      if (it.children?.length) {
        const sub = build(it.children, ref);
        d.set('First', sub.first!);
        d.set('Last', sub.last!);
        d.set('Count', it.open ? sub.visible : -sub.visible);
        if (it.open) visible += sub.visible;
      }
      prev = ref;
      prevDict = d;
    }
    return { first, last: prev, visible };
  };
  const top = build(items, rootRef);
  if (top.first) {
    root.set('First', top.first);
    root.set('Last', top.last!);
    root.set('Count', top.visible);
  }
  doc.catalog.set('Outlines', rootRef);
}

/** Resolves named destinations and destination dictionaries to an explicit destination array. */
export function resolveDestination(doc: PdfDocument, dest: PdfObject | undefined): PdfArray | null {
  const d = doc.resolve(dest);
  if (isArr(d)) return d;
  if (isDict(d)) return resolveDestination(doc, d.get('D'));
  let name: string | undefined;
  if (d instanceof PdfString) name = d.toLatin1();
  else if (isName(d)) name = d.name;
  if (!name) return null;
  const dests = doc.dictOf(doc.catalog.get('Dests'));
  if (dests) {
    const v = dests.get(name);
    if (v !== undefined) return resolveDestination(doc, v);
  }
  const names = doc.dictOf(doc.catalog.get('Names'));
  const tree = names ? doc.dictOf(names.get('Dests')) : undefined;
  if (tree) {
    const v = nameTreeLookup(doc, tree, name);
    if (v !== undefined) return resolveDestination(doc, v);
  }
  return null;
}

export function nameTreeLookup(doc: PdfDocument, node: PdfDict, key: string, depth = 0): PdfObject | undefined {
  if (depth > 64) return undefined;
  const namesArr = doc.arrayOf(node.get('Names'));
  if (namesArr) {
    for (let i = 0; i + 1 < namesArr.length; i += 2) {
      const k = doc.resolve(namesArr[i]);
      if (k instanceof PdfString && k.toLatin1() === key) return namesArr[i + 1];
    }
  }
  const kids = doc.arrayOf(node.get('Kids'));
  if (kids) {
    for (const kid of kids) {
      const kd = doc.dictOf(kid);
      if (!kd) continue;
      const lim = doc.arrayOf(kd.get('Limits'));
      if (lim) {
        const lo = doc.resolve(lim[0]);
        const hi = doc.resolve(lim[1]);
        if (lo instanceof PdfString && hi instanceof PdfString && (key < lo.toLatin1() || key > hi.toLatin1())) continue;
      }
      const v = nameTreeLookup(doc, kd, key, depth + 1);
      if (v !== undefined) return v;
    }
  }
  return undefined;
}

export function nameTreeEntries(doc: PdfDocument, node: PdfDict | undefined, out: Array<[string, PdfObject]> = [], depth = 0): Array<[string, PdfObject]> {
  if (!node || depth > 64) return out;
  const namesArr = doc.arrayOf(node.get('Names'));
  if (namesArr) {
    for (let i = 0; i + 1 < namesArr.length; i += 2) {
      const k = doc.resolve(namesArr[i]);
      if (k instanceof PdfString) out.push([k.toLatin1(), namesArr[i + 1]]);
    }
  }
  const kids = doc.arrayOf(node.get('Kids'));
  if (kids) for (const k of kids) nameTreeEntries(doc, doc.dictOf(k), out, depth + 1);
  return out;
}

export function writeNameTree(doc: PdfDocument, entries: Array<[string, PdfObject]>): PdfDict {
  const sorted = [...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const names: PdfArray = [];
  for (const [k, v] of sorted) names.push(PdfString.fromLatin1(k), v);
  return new PdfDict({ Names: names });
}

// ------------------------------------------------------------------ whole-document operations

function indicesInRange(n: number, from: number, to: number): number[] {
  const out: number[] = [];
  for (let i = from; i <= to && i < n; i++) out.push(i);
  return out;
}

/** Parses "1-3,5,8-" (one-based, inclusive) into zero-based indices. */
export function parsePageRange(spec: string, pageCount: number): number[] {
  if (!Number.isSafeInteger(pageCount) || pageCount < 1) throw new RangeError('The document has no pages');
  const page = (s: string): number => {
    const n = Number(s);
    if (!/^\d+$/.test(s) || !Number.isSafeInteger(n) || n < 1 || n > pageCount) throw new RangeError(`Choose pages from 1 to ${pageCount}`);
    return n;
  };
  const out: number[] = [];
  for (const raw of spec.split(',')) {
    const part = raw.trim().toLowerCase();
    if (part === 'all') {
      for (let i = 0; i < pageCount; i++) out.push(i);
    } else if (part === 'odd') {
      for (let i = 0; i < pageCount; i += 2) out.push(i);
    } else if (part === 'even') {
      for (let i = 1; i < pageCount; i += 2) out.push(i);
    } else if (part === 'last') {
      out.push(pageCount - 1);
    } else {
      const m = /^(\d+)?\s*-\s*(\d+|last)?$/.exec(part);
      if (m && (m[1] || m[2])) {
        // Check both endpoints before iterating. Very large integers stop changing when incremented in JS.
        const a = m[1] ? page(m[1]) : 1;
        const b = !m[2] || m[2] === 'last' ? pageCount : page(m[2]);
        const step = a <= b ? 1 : -1;
        for (let i = a; i !== b + step; i += step) out.push(i - 1);
      } else {
        out.push(page(part) - 1);
      }
    }
  }
  if (!out.length) throw new RangeError('The selection contains no pages');
  return out;
}

/** Extracts pages into a new document. */
export function extractPages(src: PdfDocument, indices: number[]): PdfDocument {
  const out = PdfDocument.create(src.report.pdfVersion);
  importPages(out, src, indices);
  const info = src.dictOf(src.trailer.get('Info'));
  if (info) for (const k of ['Title', 'Author', 'Subject', 'Keywords']) {
    const v = info.get(k);
    if (v !== undefined) out.info.set(k, v);
  }
  return out;
}

export function insertPages(dst: PdfDocument, src: PdfDocument, at: number, indices?: number[]): void {
  const idx = indices ?? pagesOf(src).list().map((_, i) => i);
  importPages(dst, src, idx, { at });
}

/** Replace page artwork while keeping the original fields, comments, links and destination references. */
export function replacePages(dst: PdfDocument, src: PdfDocument, dstIndices: number[], srcIndices: number[]): void {
  if (dstIndices.length !== srcIndices.length) throw new Error('Page counts for replacement must match');
  const tree = pagesOf(dst);
  const { pages } = importPages(dst, src, srcIndices, { keepAnnotations: false });
  const list = [...tree.list()];
  const appended = list.splice(list.length - pages.length, pages.length);
  dstIndices.forEach((di, k) => {
    const old = list[di];
    const fresh = appended[k];
    for (const key of ['Contents', 'Resources', 'MediaBox', 'CropBox', 'TrimBox', 'ArtBox', 'BleedBox', 'Rotate', 'UserUnit', 'Group']) {
      const value = fresh.dict.get(key);
      if (value === undefined) old.dict.delete(key);
      else old.dict.set(key, value);
    }
  });
  tree.rebuild(list);
}

export interface SplitOptions {
  mode: 'pages' | 'size' | 'bookmarks' | 'ranges';
  /** Pages per file, for mode 'pages'. */
  pagesPerFile?: number;
  /** Maximum bytes per file, for mode 'size'. */
  maxBytes?: number;
  /** Bookmark depth to split on, for mode 'bookmarks'. */
  level?: number;
  /** Explicit ranges like ["1-3", "4-7"], for mode 'ranges'. */
  ranges?: string[];
}

export interface SplitPart {
  name: string;
  pages: number[];
  bytes: Uint8Array;
}

export function splitDocument(doc: PdfDocument, opts: SplitOptions): SplitPart[] {
  const n = pagesOf(doc).count;
  const emit = (name: string, pages: number[]): SplitPart => ({ name, pages, bytes: saveDocument(extractPages(doc, pages)) });
  switch (opts.mode) {
    case 'pages': {
      const per = opts.pagesPerFile ?? 1;
      if (!Number.isSafeInteger(per) || per < 1) throw new RangeError('Pages per file must be a positive whole number');
      const out: SplitPart[] = [];
      for (let i = 0, part = 1; i < n; i += per, part++) out.push(emit(`Part ${part}`, indicesInRange(n, i, i + per - 1)));
      return out;
    }
    case 'ranges':
      if (!Array.isArray(opts.ranges) || !opts.ranges.length || opts.ranges.some((r) => typeof r !== 'string')) throw new RangeError('Enter a list of page ranges');
      return opts.ranges.map((r, i) => emit(`Part ${i + 1}`, parsePageRange(r, n)));
    case 'size': {
      const max = opts.maxBytes ?? 10 * 1024 * 1024;
      if (!Number.isFinite(max) || max <= 0) throw new RangeError('Use a positive file size');
      const out: SplitPart[] = [];
      let cur: number[] = [];
      let last: Uint8Array | null = null;
      for (let i = 0; i < n; i++) {
        const trial = [...cur, i];
        const b = saveDocument(extractPages(doc, trial));
        if (b.length > max && cur.length) {
          out.push({ name: `Part ${out.length + 1}`, pages: cur, bytes: last! });
          cur = [i];
          last = saveDocument(extractPages(doc, cur));
        } else {
          cur = trial;
          last = b;
        }
      }
      if (cur.length && last) out.push({ name: `Part ${out.length + 1}`, pages: cur, bytes: last });
      return out;
    }
    case 'bookmarks': {
      const level = opts.level ?? 1;
      if (!Number.isSafeInteger(level) || level < 1) throw new RangeError('Bookmark level must be a positive whole number');
      const marks: Array<{ title: string; page: number }> = [];
      const tree = pagesOf(doc);
      const pageIndex = new Map(tree.list().map((p, i) => [p.ref.num, i]));
      const seen = new Set<PdfDict>();
      const walk = (first: PdfDict | undefined, depth: number): void => {
        let cur = first;
        while (cur && !seen.has(cur)) {
          seen.add(cur);
          let dest = resolveDestination(doc, cur.get('Dest'));
          const a = doc.dictOf(cur.get('A'));
          if (!dest && a && doc.nameOf(a.get('S')) === 'GoTo') dest = resolveDestination(doc, a.get('D'));
          const target = dest && isRef(dest[0]) ? pageIndex.get(dest[0].num) : undefined;
          if (depth === level && target !== undefined) marks.push({ title: doc.textOf(cur.get('Title')) ?? 'Section', page: target });
          if (depth < level) walk(doc.dictOf(cur.get('First')), depth + 1);
          cur = doc.dictOf(cur.get('Next'));
        }
      };
      walk(doc.dictOf(doc.dictOf(doc.catalog.get('Outlines'))?.get('First')), 1);
      marks.sort((p, q) => p.page - q.page);
      const out: SplitPart[] = [];
      const starts = marks.filter((m, i) => i === 0 || m.page !== marks[i - 1].page);
      if (!starts.length) return [emit('Part 1', indicesInRange(n, 0, n - 1))];
      if (starts[0].page > 0) out.push(emit('Front matter', indicesInRange(n, 0, starts[0].page - 1)));
      starts.forEach((m, i) => {
        const end = i + 1 < starts.length ? starts[i + 1].page - 1 : n - 1;
        out.push(emit(m.title, indicesInRange(n, m.page, end)));
      });
      return out;
    }
  }
}

/** Sets page boxes. Margins are in points inward from the media box, applied to the listed pages. */
export function setPageBox(doc: PdfDocument, indices: number[], box: 'CropBox' | 'TrimBox' | 'BleedBox' | 'ArtBox' | 'MediaBox', rect: Rect | { left: number; right: number; top: number; bottom: number }): void {
  const tree = pagesOf(doc);
  for (const i of indices) {
    const p = tree.page(i).dict;
    let r: Rect;
    if ('x0' in rect) r = normRect(rect);
    else {
      const m = tree.mediaBox(p);
      r = { x0: m.x0 + rect.left, y0: m.y0 + rect.bottom, x1: m.x1 - rect.right, y1: m.y1 - rect.top };
    }
    if (!(r.x1 > r.x0 && r.y1 > r.y0)) throw new RangeError('The selected area must have a positive width and height');
    p.set(box, [r.x0, r.y0, r.x1, r.y1]);
  }
}

export function rotatePages(doc: PdfDocument, indices: number[], delta: number): void {
  const tree = pagesOf(doc);
  for (const i of indices) {
    const p = tree.page(i).dict;
    tree.setRotation(p, tree.rotation(p) + delta);
  }
}

export function reverseOrder(doc: PdfDocument): void {
  const n = pagesOf(doc).count;
  pagesOf(doc).reorder(Array.from({ length: n }, (_, i) => n - 1 - i));
}

