import type { PdfDocument } from '../document';
import { ContentScope, GraphicsState, TextRun, ContentItem, analyzePage } from '../content/interpreter';
import { ContentOp, serializeContent } from '../content/parser';
import { N, PdfArray, PdfDict, PdfString, isRef } from '../objects';
import { pagesOf } from '../pages';
import { newStream } from '../filters';

/** Accumulates operator replacements across the scopes of one page, then writes them back. */
export class PageRewriter {
  /** Per scope: operator index to replacement list. An empty list deletes the operator. */
  private edits = new Map<ContentScope, Map<number, ContentOp[]>>();
  /** Insertions after an operator index, per scope. */
  private after = new Map<ContentScope, Map<number, ContentOp[]>>();
  private root: ContentScope | null = null;

  constructor(
    readonly doc: PdfDocument,
    readonly page: PdfDict,
  ) {}

  private scopeEdits(scope: ContentScope): Map<number, ContentOp[]> {
    let m = this.edits.get(scope);
    if (!m) {
      m = new Map();
      this.edits.set(scope, m);
    }
    return m;
  }

  replaceOp(scope: ContentScope, index: number, ops: ContentOp[]): void {
    this.scopeEdits(scope).set(index, ops);
  }

  removeOp(scope: ContentScope, index: number): void {
    this.replaceOp(scope, index, []);
  }

  removeRange(scope: ContentScope, from: number, to: number): void {
    for (let i = from; i <= to; i++) this.removeOp(scope, i);
  }

  insertAfter(scope: ContentScope, index: number, ops: ContentOp[]): void {
    let m = this.after.get(scope);
    if (!m) {
      m = new Map();
      this.after.set(scope, m);
    }
    m.set(index, [...(m.get(index) ?? []), ...ops]);
  }

  private scopeOpsWithEdits(scope: ContentScope): ContentOp[] {
    const e = this.edits.get(scope);
    const a = this.after.get(scope);
    if (!e && !a) return scope.ops;
    const out: ContentOp[] = [];
    scope.ops.forEach((o, i) => {
      const rep = e?.get(i);
      if (rep) out.push(...rep);
      else out.push(o);
      const add = a?.get(i);
      if (add) out.push(...add);
    });
    return out;
  }

  get hasEdits(): boolean {
    return this.edits.size > 0 || this.after.size > 0;
  }

  /** Writes all changes. Forms are copied on write, so other placements are never affected. */
  commit(): void {
    if (!this.hasEdits) return;
    const scopes = new Set<ContentScope>([...this.edits.keys(), ...this.after.keys()]);
    // Children must be cloned before the parents that reference them are serialized.
    const depth = (s: ContentScope): number => {
      let d = 0;
      let c: ContentScope | undefined = s;
      while (c?.parent) {
        d++;
        c = c.parent;
      }
      return d;
    };
    // Every ancestor of an edited form must be rewritten too.
    for (const s of [...scopes]) {
      let c = s.parent;
      while (c) {
        scopes.add(c);
        c = c.parent;
      }
    }
    const ordered = [...scopes].sort((a, b) => depth(b) - depth(a));
    for (const s of ordered) {
      if (s.kind === 'page') {
        this.root = s;
        continue;
      }
      if (!s.parent || s.parentOp === undefined || !s.stream) continue;
      const bytes = serializeContent(this.scopeOpsWithEdits(s));
      const dict = s.stream.dict.clone();
      dict.delete('Filter');
      dict.delete('DecodeParms');
      const clone = newStream(bytes, dict);
      const ref = this.doc.alloc(clone);
      const parent = s.parent;
      const xo = this.ensureOwnXObjects(parent);
      const base = (parent.ops[s.parentOp].args[0] as { name: string }).name;
      let newName = `${base}_e`;
      let i = 1;
      while (xo.has(newName)) newName = `${base}_e${i++}`;
      xo.set(newName, ref);
      this.scopeEdits(parent).set(s.parentOp, [{ op: 'Do', args: [N(newName)] }]);
    }
    if (this.root) {
      const bytes = serializeContent(this.scopeOpsWithEdits(this.root));
      pagesOf(this.doc).setContentBytes(this.page, bytes);
    }
  }

  private ensureOwnXObjects(scope: ContentScope): PdfDict {
    if (scope.kind === 'page') {
      const res = pagesOf(this.doc).resources(this.page);
      let xo = this.doc.dictOf(res.get('XObject'));
      const cur = res.get('XObject');
      if (!xo) {
        xo = new PdfDict();
        res.set('XObject', xo);
      } else if (isRef(cur)) {
        xo = xo.clone();
        res.set('XObject', xo);
      }
      return xo;
    }
    // Form scopes get private resources; they are about to be serialized as clones anyway.
    const res = scope.resources.clone();
    if (scope.stream) scope.stream.dict.set('Resources', res);
    scope.resources = res;
    let xo = this.doc.dictOf(res.get('XObject'));
    if (!xo) {
      xo = new PdfDict();
      res.set('XObject', xo);
    } else {
      xo = xo.clone();
      res.set('XObject', xo);
    }
    return xo;
  }
}

/**
 * Rewrites a text-showing operator keeping only some glyphs, in place: removed glyphs become TJ
 * position adjustments, so all remaining text stays exactly where it was.
 */
export function textOpWithoutGlyphs(run: TextRun, keep: (glyphIndex: number) => boolean): ContentOp[] {
  const op = run.scope.ops[run.opIndex];
  const tj: ContentOp = { op: 'TJ', args: [textItemsKeeping(run, keep)] };
  if (op.op === "'") return [{ op: 'T*', args: [] }, tj];
  if (op.op === '"') return [{ op: 'Tw', args: [op.args[0]] }, { op: 'Tc', args: [op.args[1]] }, { op: 'T*', args: [] }, tj];
  return [tj];
}

/** What becomes of each glyph of a run when a page is rewritten: stays, goes, or moves by this much in page space. */
export type GlyphFate = 'keep' | 'remove' | [number, number];

/**
 * Rewrites a text-showing operator so that glyphs stay, go or move, without changing where the operators after it
 * draw. Text moves within its own text state: along the line by a position adjustment, and across it by text rise.
 */
export function textOpWithFates(run: TextRun, fate: (glyphIndex: number) => GlyphFate): ContentOp[] {
  const op = run.scope.ops[run.opIndex];
  const gs: GraphicsState = run.state;
  const fs = gs.fontSize || 1;
  const th = gs.hScale || 1;
  const out: ContentOp[] = [];
  if (op.op === "'") out.push({ op: 'T*', args: [] });
  else if (op.op === '"') out.push({ op: 'Tw', args: [op.args[0]] }, { op: 'Tc', args: [op.args[1]] }, { op: 'T*', args: [] });
  const moves = new Map<string, { to: [number, number]; glyphs: Set<number> }>();
  let kept = false;
  run.glyphs.forEach((_, i) => {
    const f = fate(i);
    if (f === 'keep') kept = true;
    else if (f !== 'remove') {
      const key = `${f[0]},${f[1]}`;
      if (!moves.has(key)) moves.set(key, { to: f, glyphs: new Set() });
      moves.get(key)!.glyphs.add(i);
    }
  });
  // The pen ends each array where the operator would have left it, and starts the next from there.
  let atEnd = false;
  if (kept || !moves.size) {
    out.push({ op: 'TJ', args: [textItemsKeeping(run, (i) => fate(i) === 'keep')] });
    atEnd = true;
  }
  if (moves.size) {
    const length = runLength(run);
    const e1 = [run.trm[0] / (fs * th), run.trm[1] / (fs * th)];
    const e2 = [run.trm[2] / fs, run.trm[3] / fs];
    const det = e1[0] * e2[1] - e1[1] * e2[0] || 1;
    for (const { to, glyphs } of moves.values()) {
      const along = (to[0] * e2[1] - to[1] * e2[0]) / det;
      const across = (e1[0] * to[1] - e1[1] * to[0]) / det;
      const shift = (-along * 1000) / (fs * th);
      const items = textItemsKeeping(run, (i) => glyphs.has(i));
      const lead = shift + (atEnd ? length : 0);
      if (lead) items.unshift(lead);
      if (shift) pushNumber(items, -shift);
      if (across) out.push({ op: 'Ts', args: [gs.rise + across] });
      out.push({ op: 'TJ', args: [items] });
      if (across) out.push({ op: 'Ts', args: [gs.rise] });
      atEnd = true;
    }
  }
  return out;
}

/** How far a run moves the pen, as a number for a TJ array, where a positive number moves it back. */
function runLength(run: TextRun): number {
  const gs: GraphicsState = run.state;
  const fs = gs.fontSize || 1;
  let total = 0;
  for (const entry of runSource(run)) if (typeof entry === 'number') total -= entry;
  for (const g of run.glyphs) total += run.font.widthOfCode(g.code) + ((gs.charSpace + (g.isSpace && g.byteLen === 1 ? gs.wordSpace : 0)) * 1000) / fs;
  return total;
}

function runSource(run: TextRun): Array<PdfString | number> {
  const op = run.scope.ops[run.opIndex];
  if (op.op === 'TJ') return (op.args[0] as PdfArray).filter((x) => x instanceof PdfString || typeof x === 'number') as Array<PdfString | number>;
  if (op.op === 'Tj' || op.op === "'") return [op.args[0] as PdfString];
  if (op.op === '"') return [op.args[2] as PdfString];
  return [];
}

function textItemsKeeping(run: TextRun, keep: (glyphIndex: number) => boolean): Array<PdfString | number> {
  const gs: GraphicsState = run.state;
  const fs = gs.fontSize || 1;
  const items: Array<PdfString | number> = [];
  const source = runSource(run);
  let glyphCursor = 0;
  let stringIndex = -1;
  for (const entry of source) {
    if (typeof entry === 'number') {
      pushNumber(items, entry);
      continue;
    }
    stringIndex++;
    let chunk: number[] = [];
    while (glyphCursor < run.glyphs.length && run.glyphs[glyphCursor].stringIndex === stringIndex) {
      const g = run.glyphs[glyphCursor];
      if (keep(glyphCursor)) {
        for (let b = 0; b < g.byteLen; b++) chunk.push(entry.bytes[g.byteOffset + b]);
      } else {
        if (chunk.length) {
          items.push(new PdfString(Uint8Array.from(chunk), true));
          chunk = [];
        }
        const w = run.font.widthOfCode(g.code);
        const extra = ((gs.charSpace + (g.isSpace && g.byteLen === 1 ? gs.wordSpace : 0)) * 1000) / fs;
        pushNumber(items, -(w + extra));
      }
      glyphCursor++;
    }
    if (chunk.length) items.push(new PdfString(Uint8Array.from(chunk), true));
  }
  return items;
}

function pushNumber(items: Array<PdfString | number>, n: number): void {
  const last = items[items.length - 1];
  if (typeof last === 'number') items[items.length - 1] = last + n;
  else items.push(n);
}

/** Stable identifier for an item within one analysis of a page. */
export function itemId(item: ContentItem): string {
  return `${item.scope.id}@${item.scope.parentOp ?? 'r'}#${item.opIndex}`;
}

export function refreshPage(doc: PdfDocument, page: PdfDict): ReturnType<typeof analyzePage> {
  return analyzePage(doc, page);
}

