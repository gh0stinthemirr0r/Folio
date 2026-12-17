import { PdfDocument } from './document';
import { N, PdfArray, PdfDict, PdfError, PdfObject, PdfRef, concatBytes, isArr, isDict, isName, isRef, isStream } from './objects';
import { Rect, normRect, rectFromArray } from './geometry';
import { newStream } from './filters';

const INHERITED = ['Resources', 'MediaBox', 'CropBox', 'Rotate'] as const;

export interface PageHandle {
  ref: PdfRef;
  dict: PdfDict;
}

/** Page tree access and mutation: ISO 32000 §7.7.3. */
export class PageTree {
  private cachedPages: PageHandle[] | null = null;

  constructor(readonly doc: PdfDocument) {}

  invalidate(): void {
    this.cachedPages = null;
  }

  /** All pages, in order. Tolerates loops and non-tree garbage, flattening nothing until mutated. */
  list(): PageHandle[] {
    if (this.cachedPages) return this.cachedPages;
    const out: PageHandle[] = [];
    const seen = new Set<number>();
    const rootRef = this.doc.catalog.get('Pages');
    const walk = (ref: PdfObject | undefined, depth: number): void => {
      if (depth > 200) return;
      if (isRef(ref)) {
        if (seen.has(ref.num)) return;
        seen.add(ref.num);
      }
      const d = this.doc.dictOf(ref);
      if (!d) return;
      const kids = this.doc.arrayOf(d.get('Kids'));
      const type = d.get('Type');
      if (kids && !isName(this.doc.resolve(type), 'Page')) {
        for (const k of kids) walk(k, depth + 1);
        return;
      }
      if (isRef(ref)) out.push({ ref, dict: d });
      else if (isDict(d)) out.push({ ref: this.doc.alloc(d), dict: d });
    };
    walk(rootRef, 0);
    this.cachedPages = out;
    return out;
  }

  get count(): number {
    return this.list().length;
  }

  page(index: number): PageHandle {
    const p = this.list()[index];
    if (!p) throw new PdfError(`Page ${index + 1} does not exist`, 'BAD_PAGE');
    return p;
  }

  /** Value of an inheritable attribute, walking /Parent. */
  inherited(page: PdfDict, key: (typeof INHERITED)[number]): PdfObject | undefined {
    let cur: PdfDict | undefined = page;
    let hops = 0;
    while (cur && hops++ < 200) {
      const v = cur.get(key);
      if (v !== undefined) return v;
      cur = this.doc.dictOf(cur.get('Parent'));
    }
    return undefined;
  }

  mediaBox(page: PdfDict): Rect {
    return this.boxFrom(this.inherited(page, 'MediaBox')) ?? { x0: 0, y0: 0, x1: 612, y1: 792 };
  }

  cropBox(page: PdfDict): Rect {
    const m = this.mediaBox(page);
    const c = this.boxFrom(this.inherited(page, 'CropBox'));
    if (!c) return m;
    const r = { x0: Math.max(m.x0, c.x0), y0: Math.max(m.y0, c.y0), x1: Math.min(m.x1, c.x1), y1: Math.min(m.y1, c.y1) };
    return r.x1 > r.x0 && r.y1 > r.y0 ? r : m;
  }

  box(page: PdfDict, name: 'MediaBox' | 'CropBox' | 'TrimBox' | 'BleedBox' | 'ArtBox'): Rect {
    if (name === 'MediaBox') return this.mediaBox(page);
    if (name === 'CropBox') return this.cropBox(page);
    return this.boxFrom(page.get(name)) ?? this.cropBox(page);
  }

  private boxFrom(o: PdfObject | undefined): Rect | null {
    const a = this.doc.arrayOf(o);
    if (!a) return null;
    const r = rectFromArray(a.map((x) => this.doc.resolve(x)));
    // A box with no area is as good as none.
    return r && r.x1 > r.x0 && r.y1 > r.y0 ? r : null;
  }

  rotation(page: PdfDict): number {
    const r = this.doc.resolve(this.inherited(page, 'Rotate'));
    const n = typeof r === 'number' ? r : 0;
    return ((Math.round(n / 90) * 90) % 360 + 360) % 360;
  }

  setRotation(page: PdfDict, degrees: number): void {
    page.set('Rotate', ((Math.round(degrees / 90) * 90) % 360 + 360) % 360);
  }

  /** Size as displayed: crop box after rotation. */
  displaySize(page: PdfDict): { width: number; height: number } {
    const c = this.cropBox(page);
    const rot = this.rotation(page);
    const w = c.x1 - c.x0;
    const h = c.y1 - c.y0;
    return rot % 180 === 0 ? { width: w, height: h } : { width: h, height: w };
  }

  /** A page's resources, for reading, with nothing added if it has none. */
  resourcesIfAny(page: PdfDict): PdfDict | undefined {
    return this.doc.dictOf(this.inherited(page, 'Resources'));
  }

  resources(page: PdfDict): PdfDict {
    let r = this.doc.dictOf(this.inherited(page, 'Resources'));
    if (!r) {
      r = new PdfDict();
      page.set('Resources', r);
      return r;
    }
    // Resources shared through inheritance or by reference must not leak edits to other pages.
    if (page.get('Resources') === undefined || isRef(page.get('Resources'))) {
      const copy = r.clone();
      page.set('Resources', copy);
      return copy;
    }
    return r;
  }

  /** Materializes inherited attributes onto a page so it can move anywhere in the tree. */
  pushDownInherited(page: PdfDict): void {
    for (const k of INHERITED) {
      if (page.get(k) === undefined) {
        const v = this.inherited(page, k);
        if (v !== undefined) page.set(k, v);
      }
    }
  }

  /** Rebuilds the tree as flat, balanced nodes. Called whenever pages are added, removed or moved. */
  rebuild(pages: PageHandle[]): void {
    for (const p of pages) this.pushDownInherited(p.dict);
    const rootRef = this.doc.catalog.get('Pages');
    let rootDict = this.doc.dictOf(rootRef);
    if (!rootDict) {
      rootDict = new PdfDict({ Type: N('Pages') });
      this.doc.catalog.set('Pages', this.doc.alloc(rootDict));
    }
    const rootR = this.doc.catalog.get('Pages') as PdfRef;
    // Detach old intermediate nodes: unreachable objects vanish on full saves.
    const FANOUT = 64;
    const build = (items: PageHandle[], parentRef: PdfRef): PdfRef[] => {
      if (items.length <= FANOUT) {
        for (const it of items) it.dict.set('Parent', parentRef);
        return items.map((i) => i.ref);
      }
      const span = Math.ceil(items.length / FANOUT);
      const nodes: PdfRef[] = [];
      for (let i = 0; i < items.length; i += span) {
        const slice = items.slice(i, i + span);
        const nodeDict = new PdfDict({ Type: N('Pages'), Parent: parentRef, Count: slice.length });
        const nodeRef = this.doc.alloc(nodeDict);
        nodeDict.set('Kids', build(slice, nodeRef));
        nodes.push(nodeRef);
      }
      return nodes;
    };
    rootDict.set('Kids', build(pages, rootR));
    rootDict.set('Count', pages.length);
    rootDict.delete('Parent');
    for (const k of INHERITED) rootDict.delete(k);
    this.cachedPages = pages;
  }

  private blankPage(size: [number, number]): PageHandle {
    const dict = new PdfDict({
      Type: N('Page'),
      MediaBox: [0, 0, size[0], size[1]],
      Resources: new PdfDict(),
    });
    return { ref: this.doc.alloc(dict), dict };
  }

  addPage(size: [number, number] = [612, 792], index?: number): PageHandle {
    const handle = this.blankPage(size);
    const pages = [...this.list()];
    pages.splice(index ?? pages.length, 0, handle);
    this.rebuild(pages);
    return handle;
  }

  /** Build the tree only once when creating a multi-page blank document. */
  addBlankPages(count: number, size: [number, number]): void {
    if (!Number.isSafeInteger(count) || count < 1 || count > 10000) throw new RangeError('Choose between 1 and 10,000 blank pages');
    if (!size.every((v) => Number.isFinite(v) && v > 0)) throw new RangeError('Page dimensions must be positive');
    const pages = [...this.list()];
    for (let i = 0; i < count; i++) pages.push(this.blankPage(size));
    this.rebuild(pages);
  }

  /** Puts an existing page object into the page order. */
  insertExisting(ref: PdfRef, index: number): void {
    const pages = this.list();
    const dict = this.doc.dictOf(ref);
    if (!dict) throw new Error('That reference is not a page');
    pages.splice(Math.max(0, Math.min(index, pages.length)), 0, { ref, dict });
    this.rebuild(pages);
  }

  removePages(indices: number[]): void {
    const del = new Set(indices);
    const pages = this.list();
    if (pages.length - del.size < 1) throw new PdfError('A document must keep at least one page', 'LAST_PAGE');
    const gone = pages.filter((_, i) => del.has(i));
    for (const g of gone) this.scrubPageReferences(g.ref);
    this.rebuild(pages.filter((_, i) => !del.has(i)));
  }

  /** Moves pages to a new order. `order` lists old indices in their new sequence. */
  reorder(order: number[]): void {
    const pages = this.list();
    if (order.length !== pages.length || new Set(order).size !== pages.length || order.some((i) => !Number.isInteger(i) || i < 0 || i >= pages.length)) throw new PdfError('Reorder must list every page once', 'BAD_ORDER');
    this.rebuild(order.map((i) => pages[i]));
  }

  private scrubPageReferences(ref: PdfRef): void {
    // Outline items pointing at removed pages keep their titles but lose their destination.
    const outlines = this.doc.dictOf(this.doc.catalog.get('Outlines'));
    if (!outlines) return;
    const seen = new Set<PdfDict>();
    const visit = (item: PdfDict | undefined): void => {
      let cur = item;
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const dest = this.doc.resolve(cur.get('Dest'));
        if (isArr(dest) && isRef(dest[0]) && dest[0].num === ref.num) cur.delete('Dest');
        const act = this.doc.dictOf(cur.get('A'));
        if (act) {
          const d = this.doc.resolve(act.get('D'));
          if (isArr(d) && isRef(d[0]) && d[0].num === ref.num) cur.delete('A');
        }
        visit(this.doc.dictOf(cur.get('First')));
        cur = this.doc.dictOf(cur.get('Next'));
      }
    };
    visit(this.doc.dictOf(outlines.get('First')));
  }

  /** Concatenated page content bytes; /Contents may be one stream or an array. */
  contentBytes(page: PdfDict): Uint8Array {
    const c = this.doc.resolve(page.get('Contents'));
    if (isStream(c)) return this.doc.streamData(c);
    if (isArr(c)) {
      const parts: Uint8Array[] = [];
      const nl = Uint8Array.of(10);
      for (const item of c) {
        const s = this.doc.resolve(item);
        if (isStream(s)) {
          parts.push(this.doc.streamData(s));
          parts.push(nl);
        }
      }
      return concatBytes(parts);
    }
    return new Uint8Array(0);
  }

  setContentBytes(page: PdfDict, data: Uint8Array): void {
    // A content stream may be shared between pages, so always write a private copy.
    page.set('Contents', this.doc.alloc(newStream(data)));
  }

  /**
   * Adds content before or after the existing content.
   * The original is wrapped in q/Q so it cannot leak graphics state into the overlay.
   */
  addContent(page: PdfDict, data: Uint8Array, position: 'over' | 'under' = 'over'): void {
    const c = this.doc.resolve(page.get('Contents'));
    const existing: PdfArray = isArr(c) ? [...c] : page.get('Contents') !== undefined ? [page.get('Contents')!] : [];
    const added = this.doc.alloc(newStream(data));
    if (position === 'over') {
      const qs = this.doc.alloc(newStream(new TextEncoder().encode('q\n'), undefined, { compress: false }));
      const qe = this.doc.alloc(newStream(new TextEncoder().encode('\nQ\n'), undefined, { compress: false }));
      page.set('Contents', existing.length ? [qs, ...existing, qe, added] : [added]);
    } else {
      page.set('Contents', [added, ...existing]);
    }
  }
}

export function pagesOf(doc: PdfDocument): PageTree {
  return ((doc as unknown as { __pages?: PageTree }).__pages ??= new PageTree(doc));
}

/** Converts a page-space rect normalized for display rotation helpers. */
export function displayRectToPage(doc: PdfDocument, page: PdfDict, r: Rect): Rect {
  const tree = pagesOf(doc);
  const crop = tree.cropBox(page);
  const rot = tree.rotation(page);
  const w = crop.x1 - crop.x0;
  const h = crop.y1 - crop.y0;
  const conv = (x: number, y: number): [number, number] => {
    switch (rot) {
      case 90:
        return [y + crop.x0, x + crop.y0];
      case 180:
        return [w - x + crop.x0, y + crop.y0];
      case 270:
        return [w - y + crop.x0, h - x + crop.y0];
      default:
        return [x + crop.x0, h - y + crop.y0];
    }
  };
  const [a, b] = conv(r.x0, r.y0);
  const [c, d] = conv(r.x1, r.y1);
  return normRect({ x0: a, y0: b, x1: c, y1: d });
}

