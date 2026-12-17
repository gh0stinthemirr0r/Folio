import { PdfDocument } from './document';
import { ContentOp, op } from './content/parser';
import { TextRun, analyzePage } from './content/interpreter';
import { fontInventory, readInfo } from './meta';
import { listFields } from './forms/fields';
import { N, PdfArray, PdfDict, PdfObject, PdfRef, Str, isArr, isDict, isName, isRef, isStream } from './objects';
import { pagesOf } from './pages';
import { PageRewriter } from './edit/rewrite';
import { TextBlock, buildBlocks, buildLines } from './text/extract';
import { detectTables } from './text/tables';
import { Rect, rectContains, rectsIntersect } from './geometry';
import { relativeLuminance } from './color-contrast';

// ------------------------------------------------------------------ structure tree reading

export interface StructNode {
  id: string;
  role: string;
  /** Standard role after applying the role map. */
  standardRole: string;
  title?: string;
  alt?: string;
  actualText?: string;
  lang?: string;
  pageIndex?: number;
  mcids: number[];
  objrs: number[];
  children: StructNode[];
  ref?: PdfRef;
}

const STANDARD_ROLES = new Set([
  'Document', 'Part', 'Art', 'Sect', 'Div', 'BlockQuote', 'Caption', 'TOC', 'TOCI', 'Index', 'NonStruct', 'Private', 'P', 'H', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'L', 'LI', 'Lbl', 'LBody',
  'Table', 'TR', 'TH', 'TD', 'THead', 'TBody', 'TFoot', 'Span', 'Quote', 'Note', 'Reference', 'BibEntry', 'Code', 'Link', 'Annot', 'Ruby', 'RB', 'RT', 'RP', 'Warichu', 'WT', 'WP', 'Figure', 'Formula', 'Form', 'DocumentFragment', 'Aside', 'Title', 'FENote', 'Sub', 'Em', 'Strong', 'Artifact',
]);

export function readStructureTree(doc: PdfDocument): StructNode | null {
  const root = doc.dictOf(doc.catalog.get('StructTreeRoot'));
  if (!root) return null;
  const roleMap = doc.dictOf(root.get('RoleMap'));
  const resolveRole = (r: string): string => {
    let cur = r;
    let n = 0;
    while (!STANDARD_ROLES.has(cur) && roleMap && n++ < 16) {
      const m = doc.nameOf(roleMap.get(cur));
      if (!m) break;
      cur = m;
    }
    return cur;
  };
  const pageIndex = new Map(pagesOf(doc).list().map((p, i) => [p.ref.num, i]));
  const seen = new Set<PdfDict>();
  const visit = (o: PdfObject | undefined, id: string, inheritedPage?: number): StructNode | null => {
    const d = doc.dictOf(o);
    if (!d || seen.has(d)) return null;
    seen.add(d);
    const s = doc.nameOf(d.get('S')) ?? 'NonStruct';
    const pg = d.get('Pg');
    const pi = isRef(pg) ? (pageIndex.get(pg.num) ?? inheritedPage) : inheritedPage;
    const node: StructNode = {
      id,
      role: s,
      standardRole: resolveRole(s),
      title: doc.textOf(d.get('T')),
      alt: doc.textOf(d.get('Alt')),
      actualText: doc.textOf(d.get('ActualText')),
      lang: doc.textOf(d.get('Lang')),
      pageIndex: pi,
      mcids: [],
      objrs: [],
      children: [],
      ref: isRef(o) ? o : undefined,
    };
    const k = doc.resolve(d.get('K'));
    const kids: PdfObject[] = isArr(k) ? k : k !== undefined ? [d.get('K')!] : [];
    let idx = 0;
    for (const kid of kids) {
      const v = doc.resolve(kid);
      if (typeof v === 'number') node.mcids.push(v);
      else if (isDict(v)) {
        const t = doc.nameOf(v.get('Type'));
        if (t === 'MCR') {
          const m = doc.numberOf(v.get('MCID'));
          if (m !== undefined) node.mcids.push(m);
        } else if (t === 'OBJR') {
          const obj = v.get('Obj');
          if (isRef(obj)) node.objrs.push(obj.num);
        } else {
          const c = visit(kid, `${id}.${idx}`, pi);
          if (c) node.children.push(c);
        }
      }
      idx++;
    }
    return node;
  };
  const rootNode: StructNode = { id: 'root', role: 'StructTreeRoot', standardRole: 'StructTreeRoot', mcids: [], objrs: [], children: [] };
  const k = doc.resolve(root.get('K'));
  const kids: PdfObject[] = isArr(k) ? k : k !== undefined ? [root.get('K')!] : [];
  kids.forEach((kid, i) => {
    const c = visit(kid, String(i));
    if (c) rootNode.children.push(c);
  });
  return rootNode;
}

function findStructDict(doc: PdfDocument, id: string): PdfDict | undefined {
  const root = doc.dictOf(doc.catalog.get('StructTreeRoot'));
  if (!root) return undefined;
  let cur: PdfDict | undefined = root;
  for (const part of id.split('.')) {
    if (!cur) return undefined;
    const kObj: PdfObject | undefined = doc.resolve(cur.get('K'));
    const kids: PdfObject[] = isArr(kObj) ? kObj : kObj !== undefined ? [cur.get('K')!] : [];
    cur = doc.dictOf(kids[Number(part)]);
  }
  return cur;
}

export function updateStructElem(doc: PdfDocument, id: string, p: { role?: string; alt?: string | null; actualText?: string | null; title?: string | null; lang?: string | null }): boolean {
  const d = findStructDict(doc, id);
  if (!d) return false;
  if (p.role) d.set('S', N(p.role));
  const set = (k: string, v: string | null | undefined): void => {
    if (v === undefined) return;
    if (v === null || v === '') d.delete(k);
    else d.set(k, Str(v));
  };
  set('Alt', p.alt);
  set('ActualText', p.actualText);
  set('T', p.title);
  set('Lang', p.lang);
  return true;
}

/** Moves a structure element to a new position among its siblings: this is what the Order panel does. */
export interface ReadingOrderEntry {
  /** The tag, as a11y.setTag and a11y.moveTag name it. */
  id: string;
  role: string;
  /** Where it comes among the tags on this page, from 1. */
  order: number;
  rect: Rect;
  text: string;
  alt?: string;
}

/** The tags that show on one page, in the order a screen reader meets them, with where each one is. */
export function readingOrder(doc: PdfDocument, pageIndex: number): ReadingOrderEntry[] {
  const root = readStructureTree(doc);
  if (!root) return [];
  const content = analyzePage(doc, pagesOf(doc).page(pageIndex).dict);
  const byMcid = new Map<number, { rect: Rect; text: string }>();
  const add = (mcid: number | undefined, rect: Rect | null | undefined, text = ''): void => {
    if (mcid === undefined || !rect) return;
    const had = byMcid.get(mcid);
    byMcid.set(mcid, had ? { rect: { x0: Math.min(had.rect.x0, rect.x0), y0: Math.min(had.rect.y0, rect.y0), x1: Math.max(had.rect.x1, rect.x1), y1: Math.max(had.rect.y1, rect.y1) }, text: `${had.text}${text}` } : { rect, text });
  };
  for (const t of content.texts) add(t.mcid, t.bbox, t.text);
  for (const im of content.images) add(im.mcid, im.bbox);
  for (const q of content.paths) add(q.mcid, q.bbox);
  const out: ReadingOrderEntry[] = [];
  const visit = (n: StructNode, inherited?: number): void => {
    const page = n.pageIndex ?? inherited;
    const parts = page === pageIndex ? n.mcids.map((m) => byMcid.get(m)).filter((x): x is { rect: Rect; text: string } => !!x) : [];
    if (parts.length) {
      const rect = parts.reduce((a, b) => ({ x0: Math.min(a.x0, b.rect.x0), y0: Math.min(a.y0, b.rect.y0), x1: Math.max(a.x1, b.rect.x1), y1: Math.max(a.y1, b.rect.y1) }), parts[0].rect);
      out.push({ id: n.id, role: n.standardRole, order: out.length + 1, rect, text: parts.map((x) => x.text).join(' ').trim().slice(0, 120), alt: n.alt });
    }
    for (const c of n.children) visit(c, page);
  };
  visit(root);
  return out;
}

export function moveStructElem(doc: PdfDocument, id: string, newIndex: number): boolean {
  const parts = id.split('.');
  const idx = Number(parts.pop());
  const parent = parts.length ? findStructDict(doc, parts.join('.')) : doc.dictOf(doc.catalog.get('StructTreeRoot'));
  if (!parent) return false;
  const k = doc.resolve(parent.get('K'));
  if (!isArr(k) || idx >= k.length) return false;
  const copy = [...k];
  const [item] = copy.splice(idx, 1);
  copy.splice(Math.min(newIndex, copy.length), 0, item);
  parent.set('K', copy);
  return true;
}

export function deleteStructElem(doc: PdfDocument, id: string): boolean {
  const parts = id.split('.');
  const idx = Number(parts.pop());
  const parent = parts.length ? findStructDict(doc, parts.join('.')) : doc.dictOf(doc.catalog.get('StructTreeRoot'));
  if (!parent) return false;
  const k = doc.resolve(parent.get('K'));
  if (!isArr(k)) {
    parent.delete('K');
    return true;
  }
  parent.set('K', k.filter((_, i) => i !== idx));
  return true;
}

export function listFigures(doc: PdfDocument): Array<{ id: string; alt?: string; pageIndex?: number; role: string }> {
  const out: Array<{ id: string; alt?: string; pageIndex?: number; role: string }> = [];
  const root = readStructureTree(doc);
  const walk = (n: StructNode): void => {
    if (n.standardRole === 'Figure' || n.standardRole === 'Formula') out.push({ id: n.id, alt: n.alt, pageIndex: n.pageIndex, role: n.standardRole });
    n.children.forEach(walk);
  };
  if (root) walk(root);
  return out;
}

// ------------------------------------------------------------------ autotagging

interface Builder {
  doc: PdfDocument;
  parentTree: Map<number, PdfObject>;
  nextStructParent: number;
}

function structElem(b: Builder, parent: PdfRef, role: string, extra: Record<string, PdfObject> = {}): { ref: PdfRef; dict: PdfDict; kids: PdfArray } {
  const kids: PdfArray = [];
  const dict = new PdfDict({ Type: N('StructElem'), S: N(role), P: parent, K: kids, ...extra });
  const ref = b.doc.alloc(dict);
  return { ref, dict, kids };
}

export interface AutotagReport {
  pages: number;
  headings: number;
  paragraphs: number;
  lists: number;
  tables: number;
  figures: number;
  artifacts: number;
  links: number;
  fields: number;
  warnings: string[];
}

/**
 * Generates a logical structure tree from page layout. Reading order comes from the XY-cut layout
 * analysis; every painted object becomes tagged content or an artifact.
 * Headings, lists and tables are heuristic, so a person should still review the result.
 */
export function autotagDocument(doc: PdfDocument, opts: { language?: string; title?: string; replaceExisting?: boolean } = {}): AutotagReport {
  const c = doc.catalog;
  const rep: AutotagReport = { pages: 0, headings: 0, paragraphs: 0, lists: 0, tables: 0, figures: 0, artifacts: 0, links: 0, fields: 0, warnings: [] };
  if (c.has('StructTreeRoot') && !opts.replaceExisting) {
    rep.warnings.push('The document is already tagged. Use replaceExisting to regenerate its tags.');
    return rep;
  }
  const b: Builder = { doc, parentTree: new Map(), nextStructParent: 0 };
  const rootDict = new PdfDict({ Type: N('StructTreeRoot') });
  const rootRef = doc.alloc(rootDict);
  const document = structElem(b, rootRef, 'Document');
  rootDict.set('K', [document.ref]);
  const tree = pagesOf(doc);
  const pages = tree.list();
  for (let i = 0; i < pages.length; i++) {
    tagPage(b, i, pages[i].ref, pages[i].dict, document, rep);
    rep.pages++;
  }
  // Parent tree: number tree mapping StructParents to arrays of elements by MCID.
  const nums: PdfArray = [];
  for (const k of [...b.parentTree.keys()].sort((x, y) => x - y)) nums.push(k, b.parentTree.get(k)!);
  rootDict.set('ParentTree', doc.alloc(new PdfDict({ Nums: nums })));
  rootDict.set('ParentTreeNextKey', b.nextStructParent);
  // Heading levels may not skip, whatever sizes the document happened to use.
  let lastLevel = 0;
  for (const k of document.kids) {
    const d = doc.dictOf(k);
    const m = /^H([1-6])$/.exec(doc.nameOf(d?.get('S')) ?? '');
    if (!d || !m) continue;
    lastLevel = Math.min(Number(m[1]), lastLevel + 1);
    d.set('S', N(`H${lastLevel}`));
  }
  c.set('StructTreeRoot', rootRef);
  c.set('MarkInfo', new PdfDict({ Marked: true }));
  if (opts.language) c.set('Lang', Str(opts.language));
  else if (!c.has('Lang')) c.set('Lang', Str('en-US'));
  const vp = doc.dictOf(c.get('ViewerPreferences')) ?? new PdfDict();
  vp.set('DisplayDocTitle', true);
  c.set('ViewerPreferences', vp);
  if (opts.title) doc.info.set('Title', Str(opts.title));
  return rep;
}

function tagPage(b: Builder, pageIndex: number, pageRef: PdfRef, page: PdfDict, document: { ref: PdfRef; kids: PdfArray }, rep: AutotagReport): void {
  const { doc } = b;
  const tree = pagesOf(doc);
  const content = analyzePage(doc, page);
  const crop = tree.cropBox(page);
  const lines = buildLines(content.texts);
  const horizontal = lines.filter((l) => Math.abs(l.angle) < 2);
  const tables = detectTables(horizontal, content.paths);
  const inTable = (l: { rect: Rect }): boolean => tables.some((t) => rectContains(t.rect, l.rect, 2));
  const blocks = buildBlocks(horizontal.filter((l) => !inTable(l)), crop.x1 - crop.x0, crop.y1 - crop.y0);
  for (const l of lines) if (Math.abs(l.angle) >= 2) blocks.push({ lines: [l], rect: l.rect, text: l.text, column: 0, role: 'paragraph' });

  const rw = new PageRewriter(doc, page);
  const scope = content.root;
  // Artifact marks already in the file would end up around the new tags, and tagged content may not sit inside an artifact.
  const open: boolean[] = [];
  scope.ops.forEach((o, i) => {
    if (o.op === 'BMC' || o.op === 'BDC') {
      const artifact = isName(o.args[0], 'Artifact');
      open.push(artifact);
      if (artifact) rw.removeOp(scope, i);
    } else if (o.op === 'EMC' && open.pop()) rw.removeOp(scope, i);
  });
  let nextMcid = 0;
  const parentByMcid: PdfObject[] = [];
  const structParents = b.nextStructParent++;
  page.set('StructParents', structParents);
  page.set('Tabs', N('S'));

  const runOwner = new Map<TextRun, { elem: { ref: PdfRef; kids: PdfArray }; role: string }>();
  const artifactRuns = new Set<TextRun>();
  type Placed = { y: number; x: number; elemRef: PdfRef };
  const placed: Placed[] = [];
  const add = (rect: Rect, ref: PdfRef): void => {
    placed.push({ y: rect.y1, x: rect.x0, elemRef: ref });
  };

  const ownBlock = (bk: TextBlock, elem: { ref: PdfRef; kids: PdfArray }, role: string): void => {
    for (const l of bk.lines) for (const r of l.runs) if (!runOwner.has(r)) runOwner.set(r, { elem, role });
  };

  let listGroup: { ref: PdfRef; kids: PdfArray; dict: PdfDict; bottom: number } | null = null;
  for (const bk of blocks) {
    if (bk.role === 'header' || bk.role === 'footer') {
      for (const l of bk.lines) for (const r of l.runs) artifactRuns.add(r);
      rep.artifacts++;
      continue;
    }
    if (bk.role === 'list') {
      // Consecutive list items merge into one list.
      if (!listGroup || listGroup.bottom - bk.rect.y1 > bk.lines[0].fontSize * 2) {
        const g = structElem(b, document.ref, 'L');
        listGroup = { ...g, bottom: bk.rect.y0 };
        add(bk.rect, g.ref);
        rep.lists++;
      }
      listGroup.bottom = bk.rect.y0;
      const li = structElem(b, listGroup.ref, 'LI');
      listGroup.kids.push(li.ref);
      const body = structElem(b, li.ref, 'LBody');
      li.kids.push(body.ref);
      ownBlock(bk, body, 'LBody');
      continue;
    }
    listGroup = null;
    let role = 'P';
    if (bk.role === 'heading') {
      role = `H${bk.level ?? 2}`;
      rep.headings++;
    } else if (bk.role === 'caption') role = 'Caption';
    else rep.paragraphs++;
    const elem = structElem(b, document.ref, role);
    add(bk.rect, elem.ref);
    ownBlock(bk, elem, role);
  }

  for (const t of tables) {
    const table = structElem(b, document.ref, 'Table');
    add(t.rect, table.ref);
    rep.tables++;
    for (let r = 0; r < t.rows; r++) {
      const tr = structElem(b, table.ref, 'TR');
      table.kids.push(tr.ref);
      for (const cell of t.cells.filter((x) => x.row === r).sort((x, y) => x.col - y.col)) {
        const td = structElem(b, tr.ref, r === 0 ? 'TH' : 'TD', r === 0 ? { A: new PdfDict({ O: N('Table'), Scope: N('Column') }) } : {});
        tr.kids.push(td.ref);
        for (const l of cell.lines) for (const run of l.runs) if (!runOwner.has(run)) runOwner.set(run, { elem: td, role: r === 0 ? 'TH' : 'TD' });
      }
    }
  }

  // Runs stitched across geometry end up in one owner; emit marked content around each operator.
  const mc = (role: string, elem: { kids: PdfArray; ref: PdfRef }): { mcid: number; open: ContentOp; close: ContentOp } => {
    const mcid = nextMcid++;
    parentByMcid[mcid] = elem.ref;
    elem.kids.push(mcid);
    return { mcid, open: op('BDC', N(role), new PdfDict({ MCID: mcid })), close: op('EMC') };
  };
  const artifactOpen = (kind?: string): ContentOp => op('BDC', N('Artifact'), new PdfDict(kind ? { Type: N('Pagination'), Subtype: N(kind) } : { Type: N('Layout') }));
  const textByOp = new Map<number, TextRun>();
  for (const r of content.texts) if (r.scope === scope) textByOp.set(r.opIndex, r);
  for (const [i, run] of textByOp) {
    const o = scope.ops[i];
    const owner = runOwner.get(run);
    if (artifactRuns.has(run) || !owner) {
      rw.replaceOp(scope, i, [artifactOpen(run.bbox.y0 > (crop.y0 + crop.y1) / 2 ? 'Header' : 'Footer'), o, op('EMC')]);
      continue;
    }
    const m = mc(owner.role, owner.elem);
    rw.replaceOp(scope, i, [m.open, o, m.close]);
  }
  // Text that comes to nothing here, such as text in a font the file does not have, still has to be marked as something.
  scope.ops.forEach((o, i) => {
    if (['Tj', 'TJ', "'", '"'].includes(o.op) && !textByOp.has(i)) rw.replaceOp(scope, i, [artifactOpen(), o, op('EMC')]);
  });
  // Text inside form XObjects: mark the whole placement, carrying its text as actual text.
  const formTextByOp = new Map<number, TextRun[]>();
  for (const r of content.texts) {
    if (r.scope === scope) continue;
    let s = r.scope;
    while (s.parent && s.parent !== scope) s = s.parent;
    if (s.parentOp === undefined) continue;
    formTextByOp.set(s.parentOp, [...(formTextByOp.get(s.parentOp) ?? []), r]);
  }
  for (const [i, runs] of formTextByOp) {
    const owner = runOwner.get(runs[0]);
    const o = scope.ops[i];
    if (owner) {
      const m = mc(owner.role, owner.elem);
      rw.replaceOp(scope, i, [m.open, o, m.close]);
    } else rw.replaceOp(scope, i, [artifactOpen(), o, op('EMC')]);
  }
  // Forms holding no text are pictures if they hold an image, and decoration otherwise.
  const formImages = new Map<number, { bbox: Rect }>();
  for (const img of content.images) {
    let s = img.scope;
    if (s === scope) continue;
    while (s.parent && s.parent !== scope) s = s.parent;
    if (s.parentOp !== undefined && !formImages.has(s.parentOp)) formImages.set(s.parentOp, img);
  }
  const xobjects = doc.dictOf(content.root.resources.get('XObject'));
  scope.ops.forEach((o, i) => {
    if (o.op !== 'Do' || formTextByOp.has(i) || !isName(o.args[0])) return;
    const target = doc.resolve(xobjects?.get(o.args[0].name));
    if (!isStream(target) || doc.nameOf(target.dict.get('Subtype')) !== 'Form') return;
    const image = formImages.get(i);
    if (!image) {
      rw.replaceOp(scope, i, [artifactOpen(), o, op('EMC')]);
      rep.artifacts++;
      return;
    }
    const fig = structElem(b, document.ref, 'Figure');
    add(image.bbox, fig.ref);
    const m = mc('Figure', fig);
    fig.dict.set('A', new PdfDict({ O: N('Layout'), BBox: [image.bbox.x0, image.bbox.y0, image.bbox.x1, image.bbox.y1] }));
    rw.replaceOp(scope, i, [m.open, o, m.close]);
    rep.figures++;
  });
  for (const img of content.images) {
    if (img.scope !== scope) continue;
    const fig = structElem(b, document.ref, 'Figure', { Alt: Str('') });
    fig.dict.delete('Alt');
    add(img.bbox, fig.ref);
    const m = mc('Figure', fig);
    fig.dict.set('A', new PdfDict({ O: N('Layout'), BBox: [img.bbox.x0, img.bbox.y0, img.bbox.x1, img.bbox.y1] }));
    rw.replaceOp(scope, img.opIndex, [m.open, scope.ops[img.opIndex], m.close]);
    rep.figures++;
  }
  // Vector art is decorative unless a person says otherwise.
  for (const p of content.paths) {
    if (p.scope !== scope) continue;
    rw.replaceOp(scope, p.startOp, [artifactOpen(), scope.ops[p.startOp]]);
    rw.replaceOp(scope, p.opIndex, [scope.ops[p.opIndex], op('EMC')]);
    rep.artifacts++;
  }
  for (const it of content.items) {
    if (it.kind === 'shading' && it.scope === scope) {
      rw.replaceOp(scope, it.opIndex, [artifactOpen(), scope.ops[it.opIndex], op('EMC')]);
    }
  }
  rw.commit();

  // Annotations join the tree through object references.
  for (const a of doc.arrayOf(page.get('Annots')) ?? []) {
    if (!isRef(a)) continue;
    const d = doc.dictOf(a);
    if (!d) continue;
    const sub = doc.nameOf(d.get('Subtype'));
    if (sub === 'Popup') continue;
    const role = sub === 'Link' ? 'Link' : sub === 'Widget' ? 'Form' : 'Annot';
    const elem = structElem(b, document.ref, role);
    const r = doc.arrayOf(d.get('Rect'))?.map((x) => doc.numberOf(x, 0)) ?? [0, 0, 0, 0];
    add({ x0: r[0], y0: r[1], x1: r[2], y1: r[3] }, elem.ref);
    elem.kids.push(new PdfDict({ Type: N('OBJR'), Obj: a, Pg: pageRef }));
    const key = b.nextStructParent++;
    d.set('StructParent', key);
    b.parentTree.set(key, elem.ref);
    if (role === 'Link') rep.links++;
    if (role === 'Form') {
      rep.fields++;
      if (!d.has('TU') && d.has('T')) d.set('TU', Str((doc.textOf(d.get('T')) ?? '').replace(/[_.]+/g, ' ')));
    }
    if (role === 'Link' && !d.has('Contents')) d.set('Contents', Str('Link'));
  }
  // Blocks are placed top-down, left-first on the page in columns already.
  const seen = new Set<number>();
  for (const pl of placed.sort((x, y) => (Math.abs(x.y - y.y) > 4 ? y.y - x.y : x.x - y.x))) {
    if (seen.has(pl.elemRef.num)) continue;
    seen.add(pl.elemRef.num);
    document.kids.push(pl.elemRef);
  }
  // All elements on this page learn their page.
  for (const pl of placed) doc.dictOf(pl.elemRef)?.set('Pg', pageRef);
  b.parentTree.set(structParents, doc.alloc(parentByMcid.map((x) => x ?? null)));
}

// ------------------------------------------------------------------ accessibility checker

export type CheckStatus = 'passed' | 'failed' | 'manual' | 'skipped';

export interface A11yCheck {
  id: string;
  category: 'Document' | 'Page Content' | 'Forms' | 'Alternate Text' | 'Tables' | 'Lists' | 'Headings';
  name: string;
  status: CheckStatus;
  detail: string;
  /** Locations for navigating to the problem. */
  pages?: number[];
  count?: number;
  /** Fix identifier for the repair function, when one exists. */
  fix?: 'title' | 'language' | 'autotag' | 'tabOrder' | 'permissions' | 'tooltips' | 'bookmarks' | 'displayTitle';
}

export interface A11yReport {
  checks: A11yCheck[];
  summary: Record<CheckStatus, number>;
}

function nonEmptyRuns(doc: PdfDocument, page: PdfDict): { runs: TextRun[]; images: number } {
  const c = analyzePage(doc, page);
  return { runs: c.texts.filter((t) => t.text.trim()), images: c.images.length };
}

export function checkAccessibility(doc: PdfDocument): A11yReport {
  const checks: A11yCheck[] = [];
  const add = (x: A11yCheck): void => {
    checks.push(x);
  };
  const c = doc.catalog;
  const tree = pagesOf(doc);
  const pages = tree.list();
  const info = readInfo(doc);
  const mark = doc.dictOf(c.get('MarkInfo'));
  const tagged = !!mark && doc.resolve(mark.get('Marked')) === true && c.has('StructTreeRoot');
  const sec = doc.security;
  add({
    id: 'doc.permissions', category: 'Document', name: 'Accessibility permission',
    status: !sec || sec.permissions.extractForAccessibility ? 'passed' : 'failed',
    detail: !sec || sec.permissions.extractForAccessibility ? 'Assistive technology may read this document' : 'Security settings stop assistive technology from reading it',
    fix: 'permissions',
  });
  const perPage = pages.map((p) => nonEmptyRuns(doc, p.dict));
  const imageOnly = perPage.every((p) => p.runs.length === 0) && perPage.some((p) => p.images > 0);
  add({ id: 'doc.image-only', category: 'Document', name: 'Not an image-only PDF', status: imageOnly ? 'failed' : 'passed', detail: imageOnly ? 'The pages are images without text. Run OCR first.' : 'The document contains real text' });
  add({ id: 'doc.tagged', category: 'Document', name: 'Tagged PDF', status: tagged ? 'passed' : 'failed', detail: tagged ? 'The document is tagged' : 'The document has no tags', fix: 'autotag' });
  add({ id: 'doc.reading-order', category: 'Document', name: 'Logical reading order', status: 'manual', detail: 'A person must confirm that tags follow the visual reading order' });
  add({ id: 'doc.language', category: 'Document', name: 'Primary language', status: doc.textOf(c.get('Lang')) ? 'passed' : 'failed', detail: doc.textOf(c.get('Lang')) ? `Language is ${doc.textOf(c.get('Lang'))}` : 'No document language is set', fix: 'language' });
  add({ id: 'doc.title', category: 'Document', name: 'Document title', status: info.title ? 'passed' : 'failed', detail: info.title ? `Title is "${info.title}"` : 'No title is set', fix: 'title' });
  const vp = doc.dictOf(c.get('ViewerPreferences'));
  const shows = vp && doc.resolve(vp.get('DisplayDocTitle')) === true;
  add({ id: 'doc.title-shown', category: 'Document', name: 'Title shown in the window', status: shows ? 'passed' : 'failed', detail: shows ? 'The title bar shows the document title' : 'The title bar shows the file name instead', fix: 'displayTitle' });
  const needsMarks = pages.length > 20;
  const hasMarks = c.has('Outlines');
  add({ id: 'doc.bookmarks', category: 'Document', name: 'Bookmarks in long documents', status: !needsMarks || hasMarks ? 'passed' : 'failed', detail: needsMarks ? (hasMarks ? 'Bookmarks are present' : 'Documents over 20 pages need bookmarks') : 'Under 21 pages: bookmarks are optional', fix: 'bookmarks' });
  const contrast = contrastProblems(doc);
  add({ id: 'doc.contrast', category: 'Document', name: 'Color contrast', status: contrast.length ? 'failed' : 'manual', detail: contrast.length ? `${contrast.length} text run(s) have a contrast ratio under 4.5:1 against white or a known background` : 'No low-contrast text against known backgrounds. A person should review complex backgrounds.', pages: [...new Set(contrast)] });

  const untaggedPages: number[] = [];
  perPage.forEach((_, i) => {
    const r = analyzePage(doc, pages[i].dict);
    const bad = r.texts.filter((t) => t.text.trim() && t.mcid === undefined && !t.artifact && !t.tags.length);
    if (bad.length) untaggedPages.push(i);
  });
  add({ id: 'page.tagged-content', category: 'Page Content', name: 'Tagged content', status: untaggedPages.length ? 'failed' : 'passed', detail: untaggedPages.length ? `${untaggedPages.length} page(s) have untagged text` : 'All text is tagged or marked as an artifact', pages: untaggedPages, fix: 'autotag' });
  const badAnnots: number[] = [];
  const noTabs: number[] = [];
  pages.forEach((p, i) => {
    const annots = doc.arrayOf(p.dict.get('Annots')) ?? [];
    for (const a of annots) {
      const d = doc.dictOf(a);
      if (d && doc.nameOf(d.get('Subtype')) !== 'Popup' && !d.has('StructParent')) {
        badAnnots.push(i);
        break;
      }
    }
    if (annots.length && doc.nameOf(p.dict.get('Tabs')) !== 'S') noTabs.push(i);
  });
  add({ id: 'page.tagged-annots', category: 'Page Content', name: 'Tagged annotations', status: badAnnots.length ? 'failed' : 'passed', detail: badAnnots.length ? 'Some annotations are missing from the tag tree' : 'All annotations are tagged', pages: badAnnots, fix: 'autotag' });
  add({ id: 'page.tab-order', category: 'Page Content', name: 'Tab order', status: noTabs.length ? 'failed' : 'passed', detail: noTabs.length ? 'Tab order does not follow document structure' : 'Tab order follows structure', pages: noTabs, fix: 'tabOrder' });
  const badFonts = fontInventory(doc).filter((f) => !f.toUnicode && f.subtype === 'Type0');
  add({ id: 'page.encoding', category: 'Page Content', name: 'Character encoding', status: badFonts.length ? 'failed' : 'passed', detail: badFonts.length ? `${badFonts.length} font(s) lack a Unicode mapping: ${badFonts.map((f) => f.name).slice(0, 3).join(', ')}` : 'Text maps to Unicode' });
  const hasMedia = pages.some((p) => (doc.arrayOf(p.dict.get('Annots')) ?? []).some((a) => ['Movie', 'Sound', 'Screen', 'RichMedia', '3D'].includes(doc.nameOf(doc.dictOf(a)?.get('Subtype')) ?? '')));
  add({ id: 'page.multimedia', category: 'Page Content', name: 'Tagged multimedia', status: hasMedia ? 'manual' : 'passed', detail: hasMedia ? 'Multimedia needs captions and a text alternative' : 'No multimedia' });
  for (const [id, name, detail] of [
    ['page.flicker', 'Screen flicker', 'A person must confirm nothing flashes more than three times a second'],
    ['page.scripts', 'Scripts', 'A person must confirm scripts work with assistive technology'],
    ['page.timed', 'Timed responses', 'A person must confirm no response is time limited'],
    ['page.nav-links', 'Navigation links', 'A person must confirm links are not repetitive'],
  ] as const) add({ id, category: 'Page Content', name, status: 'manual', detail });

  const fields = listFields(doc);
  const noTooltip = fields.filter((f) => !f.tooltip);
  const untagged = fields.filter((f) => f.widgets.some((w) => !w.dict.has('StructParent')));
  add({ id: 'form.tagged', category: 'Forms', name: 'Tagged form fields', status: !fields.length ? 'skipped' : untagged.length ? 'failed' : 'passed', detail: !fields.length ? 'No form fields' : untagged.length ? `${untagged.length} field(s) are untagged` : 'All fields are tagged', fix: 'autotag' });
  add({ id: 'form.descriptions', category: 'Forms', name: 'Field descriptions', status: !fields.length ? 'skipped' : noTooltip.length ? 'failed' : 'passed', detail: !fields.length ? 'No form fields' : noTooltip.length ? `${noTooltip.length} field(s) have no tooltip` : 'All fields have tooltips', fix: 'tooltips' });

  const root = readStructureTree(doc);
  const figures: StructNode[] = [];
  const allNodes: StructNode[] = [];
  const walk = (n: StructNode): void => {
    allNodes.push(n);
    if (n.standardRole === 'Figure' || n.standardRole === 'Formula') figures.push(n);
    n.children.forEach(walk);
  };
  if (root) walk(root);
  const figuresNoAlt = figures.filter((f) => !f.alt && !f.actualText);
  add({ id: 'alt.figures', category: 'Alternate Text', name: 'Figures have alternate text', status: !figures.length ? 'skipped' : figuresNoAlt.length ? 'failed' : 'passed', detail: !figures.length ? 'No figures are tagged' : figuresNoAlt.length ? `${figuresNoAlt.length} of ${figures.length} figure(s) have no alternate text` : 'All figures have alternate text', pages: [...new Set(figuresNoAlt.map((f) => f.pageIndex ?? 0))], count: figuresNoAlt.length });
  const nested: StructNode[] = [];
  const nestedWalk = (n: StructNode, covered: boolean): void => {
    if (covered && n.alt) nested.push(n);
    n.children.forEach((k) => nestedWalk(k, covered || !!n.alt));
  };
  if (root) nestedWalk(root, false);
  add({ id: 'alt.nested', category: 'Alternate Text', name: 'Nested alternate text', status: nested.length ? 'failed' : 'passed', detail: nested.length ? 'Alternate text on nested elements will never be read' : 'No nested alternate text' });
  const orphanAlt = allNodes.filter((n) => n.alt && !n.mcids.length && !n.objrs.length && !n.children.length);
  add({ id: 'alt.associated', category: 'Alternate Text', name: 'Alternate text tied to content', status: orphanAlt.length ? 'failed' : 'passed', detail: orphanAlt.length ? 'Some alternate text is attached to nothing' : 'All alternate text is tied to content' });
  add({ id: 'alt.hides-annot', category: 'Alternate Text', name: 'Does not hide annotations', status: allNodes.some((n) => n.alt && n.children.some((k) => k.objrs.length)) ? 'failed' : 'passed', detail: 'Alternate text must not cover an element containing annotations' });
  const otherNoAlt = allNodes.filter((n) => ['Formula', 'Note'].includes(n.standardRole) && !n.alt && !n.actualText);
  add({ id: 'alt.other', category: 'Alternate Text', name: 'Other elements alternate text', status: otherNoAlt.length ? 'failed' : 'passed', detail: otherNoAlt.length ? 'Some elements needing a text equivalent lack one' : 'Other elements are described' });

  const tables = allNodes.filter((n) => n.standardRole === 'Table');
  const tableIssues = { rows: 0, thtd: 0, headers: 0, regular: 0, summary: 0 };
  for (const t of tables) {
    const rowNodes: StructNode[] = [];
    const collectRows = (n: StructNode): void => {
      for (const k of n.children) {
        if (k.standardRole === 'TR') rowNodes.push(k);
        else if (['THead', 'TBody', 'TFoot'].includes(k.standardRole)) collectRows(k);
      }
    };
    collectRows(t);
    if (!rowNodes.length) tableIssues.rows++;
    if (rowNodes.some((r) => r.children.some((k) => !['TH', 'TD'].includes(k.standardRole)))) tableIssues.thtd++;
    if (!rowNodes.some((r) => r.children.some((k) => k.standardRole === 'TH'))) tableIssues.headers++;
    const counts = new Set(rowNodes.map((r) => r.children.length));
    if (counts.size > 1) tableIssues.regular++;
    const d = t.ref ? doc.dictOf(t.ref) : undefined;
    const attr = d ? doc.dictOf(d.get('A')) : undefined;
    if (!t.alt && !(attr && attr.has('Summary'))) tableIssues.summary++;
  }
  const tableCheck = (id: string, name: string, n: number, msg: string, ok: string): void => add({ id, category: 'Tables', name, status: !tables.length ? 'skipped' : n ? 'failed' : 'passed', detail: !tables.length ? 'No tables' : n ? msg : ok });
  tableCheck('table.rows', 'Rows', tableIssues.rows, 'Each table must contain TR elements', 'Every table has rows');
  tableCheck('table.thtd', 'TH and TD', tableIssues.thtd, 'Each row may contain only TH and TD', 'Rows hold only cells');
  tableCheck('table.headers', 'Headers', tableIssues.headers, 'Some tables have no header cells', 'Every table has headers');
  tableCheck('table.regular', 'Regularity', tableIssues.regular, 'Some tables have a different number of cells per row', 'Rows are the same width');
  tableCheck('table.summary', 'Summary', tableIssues.summary, 'Some tables have no summary', 'Every table has a summary');

  const lists = allNodes.filter((n) => n.standardRole === 'L');
  const liBad = lists.filter((l) => l.children.some((k) => !['LI', 'L', 'Caption'].includes(k.standardRole))).length;
  const bodyBad = lists.filter((l) => l.children.some((k) => k.standardRole === 'LI' && k.children.some((c2) => !['Lbl', 'LBody', 'L'].includes(c2.standardRole)))).length;
  add({ id: 'list.items', category: 'Lists', name: 'List items', status: !lists.length ? 'skipped' : liBad ? 'failed' : 'passed', detail: !lists.length ? 'No lists' : liBad ? 'L elements may contain only LI' : 'Lists hold list items' });
  add({ id: 'list.lbl', category: 'Lists', name: 'Lbl and LBody', status: !lists.length ? 'skipped' : bodyBad ? 'failed' : 'passed', detail: !lists.length ? 'No lists' : bodyBad ? 'LI elements may contain only Lbl and LBody' : 'List items are well formed' });

  let prev = 0;
  let skipped = false;
  const hWalk = (n: StructNode): void => {
    const m = /^H([1-6])$/.exec(n.standardRole);
    if (m) {
      const lv = Number(m[1]);
      if (prev && lv > prev + 1) skipped = true;
      prev = lv;
    }
    n.children.forEach(hWalk);
  };
  if (root) hWalk(root);
  add({ id: 'heading.nesting', category: 'Headings', name: 'Appropriate nesting', status: !root ? 'skipped' : skipped ? 'failed' : 'passed', detail: !root ? 'No tags' : skipped ? 'Heading levels skip a step' : 'Heading levels nest properly' });

  const summary: Record<CheckStatus, number> = { passed: 0, failed: 0, manual: 0, skipped: 0 };
  for (const x of checks) summary[x.status]++;
  return { checks, summary };
}

function contrastProblems(doc: PdfDocument): number[] {
  const out: number[] = [];
  pagesOf(doc).list().forEach((p, i) => {
    const content = analyzePage(doc, p.dict);
    for (const t of content.texts) {
      if (t.renderMode === 3 || !t.text.trim() || t.artifact) continue;
      const fg = relativeLuminance(t.fill.rgb);
      let bgRgb: [number, number, number] = [1, 1, 1];
      for (const q of content.paths) {
        if (q.fill && rectsIntersect(q.bbox, t.bbox) && rectContains(q.bbox, t.bbox, 1)) bgRgb = q.fillColor.rgb;
      }
      const bg = relativeLuminance(bgRgb);
      const ratio = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
      const large = t.renderedSize >= 18;
      if (ratio < (large ? 3 : 4.5)) out.push(i);
    }
  });
  return out;
}

// ------------------------------------------------------------------ repairs

export function fixAccessibility(doc: PdfDocument, fixes: A11yCheck['fix'][], opts: { title?: string; language?: string } = {}): string[] {
  const done: string[] = [];
  const c = doc.catalog;
  for (const f of new Set(fixes)) {
    switch (f) {
      case 'title': {
        const title = opts.title ?? firstHeading(doc);
        if (title) {
          doc.info.set('Title', Str(title));
          done.push(`set title to "${title}"`);
        }
        break;
      }
      case 'language':
        c.set('Lang', Str(opts.language ?? 'en-US'));
        done.push('set document language');
        break;
      case 'displayTitle': {
        const vp = doc.dictOf(c.get('ViewerPreferences')) ?? new PdfDict();
        vp.set('DisplayDocTitle', true);
        c.set('ViewerPreferences', vp);
        done.push('show title in window');
        break;
      }
      case 'tabOrder':
        for (const p of pagesOf(doc).list()) if (p.dict.has('Annots')) p.dict.set('Tabs', N('S'));
        done.push('set tab order to follow structure');
        break;
      case 'autotag': {
        const r = autotagDocument(doc, { language: opts.language, replaceExisting: false });
        done.push(`tagged ${r.pages} page(s)`);
        break;
      }
      case 'tooltips':
        for (const fl of listFields(doc)) {
          if (!fl.tooltip) fl.dict.set('TU', Str(humanize(fl.partial || fl.name)));
        }
        done.push('added field tooltips');
        break;
      case 'permissions':
        if (doc.security) {
          doc.pendingSecurity = null;
          done.push('removed security that blocked assistive technology');
        }
        break;
      case 'bookmarks':
        done.push('bookmarks need the heading tool');
        break;
    }
  }
  return done;
}

function humanize(s: string): string {
  return s.replace(/[_.-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^\w/, (x) => x.toUpperCase());
}

function firstHeading(doc: PdfDocument): string | undefined {
  const tree = pagesOf(doc);
  if (!tree.count) return undefined;
  const content = analyzePage(doc, tree.page(0).dict);
  const crop = tree.cropBox(tree.page(0).dict);
  const lines = buildLines(content.texts);
  const blocks = buildBlocks(lines, crop.x1 - crop.x0, crop.y1 - crop.y0);
  return blocks.find((b) => b.role === 'heading')?.text ?? blocks[0]?.text.slice(0, 100);
}

