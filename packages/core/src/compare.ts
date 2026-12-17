import { PdfDocument } from './document';
import { createAnnotation, listAnnotations, quadsFromRects } from './annots/annotations';
import { analyzePage } from './content/interpreter';
import { Rect, rectUnion } from './geometry';
import { pagesOf } from './pages';
import { extractPageText } from './text/extract';
import { stampText } from './edit/stamping';
import { readInfo } from './meta';

export interface CompareOptions {
  /** Compare text only, ignoring images and formatting. */
  textOnly?: boolean;
  oldPages?: number[];
  newPages?: number[];
  ignoreCase?: boolean;
  ignoreWhitespace?: boolean;
  /** Ignore repeated header and footer lines. */
  ignoreHeadersFooters?: boolean;
  compareAnnotations?: boolean;
  compareFormatting?: boolean;
  compareImages?: boolean;
}

export type ChangeKind = 'insert' | 'delete' | 'replace' | 'move' | 'format' | 'image-insert' | 'image-delete' | 'image-replace' | 'annotation-insert' | 'annotation-delete' | 'annotation-change' | 'page-insert' | 'page-delete' | 'metadata';

export interface Change {
  id: number;
  kind: ChangeKind;
  oldPage?: number;
  newPage?: number;
  oldRects: Rect[];
  newRects: Rect[];
  oldText?: string;
  newText?: string;
  detail?: string;
}

export interface CompareReport {
  changes: Change[];
  summary: Record<string, number>;
  pageAlignment: Array<{ oldPage: number | null; newPage: number | null; similarity: number }>;
  oldPageCount: number;
  newPageCount: number;
  identical: boolean;
  /** Pages with no text on either side, which only a visual compare can judge. */
  scannedPages: number[];
}

interface Token {
  text: string;
  norm: string;
  rect: Rect;
  page: number;
  font: string;
  size: number;
  color: string;
  bold: boolean;
}

function tokenize(doc: PdfDocument, pages: number[], o: CompareOptions): Token[] {
  const tree = pagesOf(doc);
  const out: Token[] = [];
  for (const pageIndex of pages) {
    const pt = extractPageText(doc, tree.page(pageIndex).dict, pageIndex);
    for (const b of pt.blocks) {
      if (o.ignoreHeadersFooters && (b.role === 'header' || b.role === 'footer')) continue;
      for (const l of b.lines) {
        for (const w of l.words) {
          const run = w.run;
          let norm = w.text;
          if (o.ignoreCase) norm = norm.toLowerCase();
          out.push({
            text: w.text,
            norm,
            rect: w.rect,
            page: pageIndex,
            font: run.font.displayName,
            size: Math.round(run.renderedSize * 10) / 10,
            color: run.fill.rgb.map((v) => Math.round(v * 255)).join(','),
            bold: run.font.isBold,
          });
        }
      }
    }
  }
  return out;
}

/** Myers O(ND) diff over tokens: returns an edit script as index ranges. */
export function diffSequences<T>(a: T[], b: T[], eq: (x: T, y: T) => boolean): Array<{ op: 'eq' | 'del' | 'ins'; aStart: number; aEnd: number; bStart: number; bEnd: number }> {
  // Trim shared ends: most comparisons change little, which keeps D small.
  let start = 0;
  while (start < a.length && start < b.length && eq(a[start], b[start])) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && eq(a[endA - 1], b[endB - 1])) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  const script: Array<{ op: 'eq' | 'del' | 'ins'; aStart: number; aEnd: number; bStart: number; bEnd: number }> = [];
  if (start > 0) script.push({ op: 'eq', aStart: 0, aEnd: start, bStart: 0, bEnd: start });
  if (n === 0 && m === 0) {
    /* identical middle */
  } else if (n === 0) script.push({ op: 'ins', aStart: start, aEnd: start, bStart: start, bEnd: endB });
  else if (m === 0) script.push({ op: 'del', aStart: start, aEnd: endA, bStart: start, bEnd: start });
  else {
    const MAX = Math.min(n + m, 6000);
    const size = 2 * MAX + 2;
    const v = new Int32Array(size);
    const offset = MAX + 1;
    const trace: Int32Array[] = [];
    let found = -1;
    outer: for (let d = 0; d <= MAX; d++) {
      trace.push(v.slice());
      for (let k = -d; k <= d; k += 2) {
        let x: number;
        if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) x = v[offset + k + 1];
        else x = v[offset + k - 1] + 1;
        let y = x - k;
        while (x < n && y < m && eq(a[start + x], b[start + y])) {
          x++;
          y++;
        }
        v[offset + k] = x;
        if (x >= n && y >= m) {
          found = d;
          break outer;
        }
      }
    }
    if (found < 0) {
      // Too different to diff finely: report the middle as one replacement.
      script.push({ op: 'del', aStart: start, aEnd: endA, bStart: start, bEnd: start });
      script.push({ op: 'ins', aStart: endA, aEnd: endA, bStart: start, bEnd: endB });
    } else {
      const rev: Array<{ op: 'eq' | 'del' | 'ins'; a: number; b: number; len: number }> = [];
      let x = n;
      let y = m;
      for (let d = found; d > 0; d--) {
        const vd = trace[d];
        const k = x - y;
        const prevK = k === -d || (k !== d && vd[offset + k - 1] < vd[offset + k + 1]) ? k + 1 : k - 1;
        const prevX = vd[offset + prevK];
        const prevY = prevX - prevK;
        while (x > prevX && y > prevY) {
          x--;
          y--;
          rev.push({ op: 'eq', a: x, b: y, len: 1 });
        }
        if (x === prevX) {
          y--;
          rev.push({ op: 'ins', a: x, b: y, len: 1 });
        } else {
          x--;
          rev.push({ op: 'del', a: x, b: y, len: 1 });
        }
      }
      while (x > 0 && y > 0) {
        x--;
        y--;
        rev.push({ op: 'eq', a: x, b: y, len: 1 });
      }
      rev.reverse();
      for (const r of rev) {
        const last = script[script.length - 1];
        const A = start + r.a;
        const B = start + r.b;
        if (last && last.op === r.op && (r.op !== 'del' || last.aEnd === A) && (r.op !== 'ins' || last.bEnd === B) && (r.op !== 'eq' || (last.aEnd === A && last.bEnd === B))) {
          if (r.op !== 'ins') last.aEnd = A + 1;
          if (r.op !== 'del') last.bEnd = B + 1;
        } else {
          script.push({
            op: r.op,
            aStart: A,
            aEnd: r.op === 'ins' ? A : A + 1,
            bStart: B,
            bEnd: r.op === 'del' ? B : B + 1,
          });
        }
      }
    }
  }
  if (endA < a.length) script.push({ op: 'eq', aStart: endA, aEnd: a.length, bStart: endB, bEnd: b.length });
  return script;
}

function rectsOf(tokens: Token[]): Array<{ page: number; rects: Rect[] }> {
  const byPage = new Map<number, Rect[]>();
  for (const t of tokens) {
    const list = byPage.get(t.page) ?? [];
    const last = list[list.length - 1];
    if (last && Math.abs(last.y0 - t.rect.y0) < 2 && t.rect.x0 - last.x1 < t.size * 1.5 && t.rect.x0 >= last.x0) list[list.length - 1] = rectUnion(last, t.rect);
    else list.push(t.rect);
    byPage.set(t.page, list);
  }
  return [...byPage.entries()].map(([page, rects]) => ({ page, rects }));
}

export function compareDocuments(oldDoc: PdfDocument, newDoc: PdfDocument, o: CompareOptions = {}): CompareReport {
  const oldTree = pagesOf(oldDoc);
  const newTree = pagesOf(newDoc);
  const oldPages = o.oldPages ?? oldTree.list().map((_, i) => i);
  const newPages = o.newPages ?? newTree.list().map((_, i) => i);
  const A = tokenize(oldDoc, oldPages, o);
  const B = tokenize(newDoc, newPages, o);
  const changes: Change[] = [];
  let id = 1;
  const push = (c: Omit<Change, 'id'>): void => {
    changes.push({ id: id++, ...c });
  };
  const script = diffSequences(A, B, (x, y) => x.norm === y.norm);

  // Detect moves: a deleted run whose text reappears verbatim as an insert.
  const dels = script.filter((s) => s.op === 'del');
  const inss = script.filter((s) => s.op === 'ins');
  const moved = new Set<(typeof script)[number]>();
  for (const d of dels) {
    if (d.aEnd - d.aStart < 4) continue;
    const text = A.slice(d.aStart, d.aEnd).map((t) => t.norm).join(' ');
    const match = inss.find((i) => !moved.has(i) && B.slice(i.bStart, i.bEnd).map((t) => t.norm).join(' ') === text);
    if (match) {
      moved.add(d);
      moved.add(match);
      const oldTokens = A.slice(d.aStart, d.aEnd);
      const newTokens = B.slice(match.bStart, match.bEnd);
      push({ kind: 'move', oldPage: oldTokens[0].page, newPage: newTokens[0].page, oldRects: rectsOf(oldTokens).flatMap((x) => x.rects), newRects: rectsOf(newTokens).flatMap((x) => x.rects), oldText: oldTokens.map((t) => t.text).join(' '), newText: newTokens.map((t) => t.text).join(' ') });
    }
  }
  const remaining = script.filter((s) => !moved.has(s));
  for (let i = 0; i < remaining.length; i++) {
    const s = remaining[i];
    if (s.op === 'eq') {
      if (o.compareFormatting !== false && !o.textOnly) {
        for (let k = 0; k < s.aEnd - s.aStart; k++) {
          const x = A[s.aStart + k];
          const y = B[s.bStart + k];
          const diffs: string[] = [];
          if (x.font !== y.font) diffs.push(`font ${x.font} to ${y.font}`);
          if (Math.abs(x.size - y.size) > 0.2) diffs.push(`size ${x.size} to ${y.size}`);
          if (x.color !== y.color) diffs.push('color');
          if (diffs.length) {
            const last = changes[changes.length - 1];
            if (last?.kind === 'format' && last.detail === diffs.join(', ') && last.newPage === y.page) {
              last.oldRects.push(x.rect);
              last.newRects.push(y.rect);
              last.oldText += ` ${x.text}`;
              last.newText += ` ${y.text}`;
            } else push({ kind: 'format', oldPage: x.page, newPage: y.page, oldRects: [x.rect], newRects: [y.rect], oldText: x.text, newText: y.text, detail: diffs.join(', ') });
          }
        }
      }
      continue;
    }
    const next = remaining[i + 1];
    const isReplace = s.op === 'del' && next?.op === 'ins';
    const oldT = s.op === 'del' ? A.slice(s.aStart, s.aEnd) : [];
    const newT = isReplace ? B.slice(next.bStart, next.bEnd) : s.op === 'ins' ? B.slice(s.bStart, s.bEnd) : [];
    if (isReplace) i++;
    push({
      kind: isReplace ? 'replace' : s.op === 'del' ? 'delete' : 'insert',
      oldPage: oldT[0]?.page ?? (s.op === 'ins' ? A[Math.min(s.aStart, A.length - 1)]?.page : undefined),
      newPage: newT[0]?.page ?? (s.op === 'del' ? B[Math.min(s.bStart, B.length - 1)]?.page : undefined),
      oldRects: rectsOf(oldT).flatMap((x) => x.rects),
      newRects: rectsOf(newT).flatMap((x) => x.rects),
      oldText: oldT.map((t) => t.text).join(' ') || undefined,
      newText: newT.map((t) => t.text).join(' ') || undefined,
    });
  }

  if (!o.textOnly && o.compareImages !== false) compareImages(oldDoc, newDoc, oldPages, newPages, push);
  if (!o.textOnly && o.compareAnnotations !== false) compareAnnotations(oldDoc, newDoc, push);
  if (!o.textOnly) {
    const a = readInfo(oldDoc);
    const b = readInfo(newDoc);
    for (const k of ['title', 'author', 'subject', 'keywords'] as const) {
      if ((a[k] ?? '') !== (b[k] ?? '')) push({ kind: 'metadata', oldRects: [], newRects: [], oldText: a[k], newText: b[k], detail: k });
    }
  }

  const summary: Record<string, number> = {};
  for (const c of changes) summary[c.kind] = (summary[c.kind] ?? 0) + 1;

  // Align pages by word overlap, for the side-by-side and overlay views.
  const alignment = alignPages(A, B, oldPages, newPages);
  for (const al of alignment) {
    if (al.oldPage === null && al.newPage !== null) push({ kind: 'page-insert', newPage: al.newPage, oldRects: [], newRects: [], detail: `Page ${al.newPage + 1} was added` });
    if (al.newPage === null && al.oldPage !== null) push({ kind: 'page-delete', oldPage: al.oldPage, oldRects: [], newRects: [], detail: `Page ${al.oldPage + 1} was removed` });
  }
  for (const c of changes) if (c.kind === 'page-insert' || c.kind === 'page-delete') summary[c.kind] = (summary[c.kind] ?? 0) + 1;
  const scanned: number[] = [];
  oldPages.forEach((p) => {
    if (!A.some((t) => t.page === p) && analyzePage(oldDoc, oldTree.page(p).dict).images.length) scanned.push(p);
  });
  return { changes, summary, pageAlignment: alignment, oldPageCount: oldPages.length, newPageCount: newPages.length, identical: changes.length === 0, scannedPages: scanned };
}

function alignPages(A: Token[], B: Token[], oldPages: number[], newPages: number[]): CompareReport['pageAlignment'] {
  const wordsOf = (tokens: Token[], p: number): Set<string> => new Set(tokens.filter((t) => t.page === p).map((t) => t.norm));
  const oldSets = oldPages.map((p) => wordsOf(A, p));
  const newSets = newPages.map((p) => wordsOf(B, p));
  const sim = (x: Set<string>, y: Set<string>): number => {
    if (!x.size && !y.size) return 1;
    let inter = 0;
    for (const w of x) if (y.has(w)) inter++;
    return (2 * inter) / (x.size + y.size || 1);
  };
  const n = oldPages.length;
  const m = newPages.length;
  // Dynamic programming over page order: pages keep their sequence, with gaps.
  const score: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  const GAP = -0.1;
  for (let i = 1; i <= n; i++) score[i][0] = i * GAP;
  for (let j = 1; j <= m; j++) score[0][j] = j * GAP;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      score[i][j] = Math.max(score[i - 1][j - 1] + sim(oldSets[i - 1], newSets[j - 1]) - 0.15, score[i - 1][j] + GAP, score[i][j - 1] + GAP);
    }
  }
  const out: CompareReport['pageAlignment'] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0) {
      const s = sim(oldSets[i - 1], newSets[j - 1]);
      if (score[i][j] === score[i - 1][j - 1] + s - 0.15) {
        out.push({ oldPage: oldPages[i - 1], newPage: newPages[j - 1], similarity: s });
        i--;
        j--;
        continue;
      }
    }
    if (i > 0 && score[i][j] === score[i - 1][j] + GAP) {
      out.push({ oldPage: oldPages[i - 1], newPage: null, similarity: 0 });
      i--;
    } else {
      out.push({ oldPage: null, newPage: newPages[j - 1], similarity: 0 });
      j--;
    }
  }
  return out.reverse();
}

function imageSignature(doc: PdfDocument, stream: import('./objects').PdfStream | undefined, w: number, h: number): string {
  if (!stream) return `${w}x${h}`;
  let hash = 2166136261;
  const raw = stream.raw;
  const step = Math.max(1, Math.floor(raw.length / 4096));
  for (let i = 0; i < raw.length; i += step) hash = Math.imul(hash ^ raw[i], 16777619) >>> 0;
  void doc;
  return `${w}x${h}:${raw.length}:${hash.toString(16)}`;
}

function compareImages(oldDoc: PdfDocument, newDoc: PdfDocument, oldPages: number[], newPages: number[], push: (c: Omit<Change, 'id'>) => void): void {
  const collect = (doc: PdfDocument, pages: number[]): Array<{ sig: string; page: number; rect: Rect; used: boolean }> =>
    pages.flatMap((p) => analyzePage(doc, pagesOf(doc).page(p).dict).images.map((im) => ({ sig: imageSignature(doc, im.stream, im.pixelWidth, im.pixelHeight), page: p, rect: im.bbox, used: false })));
  const a = collect(oldDoc, oldPages);
  const b = collect(newDoc, newPages);
  for (const x of a) {
    const m = b.find((y) => !y.used && y.sig === x.sig);
    if (m) {
      m.used = true;
      x.used = true;
    }
  }
  const leftA = a.filter((x) => !x.used);
  const leftB = b.filter((x) => !x.used);
  // A changed image in nearly the same place is a replacement.
  for (const x of leftA) {
    const m = leftB.find((y) => !y.used && y.page === x.page && Math.abs(y.rect.x0 - x.rect.x0) < 20 && Math.abs(y.rect.y0 - x.rect.y0) < 20);
    if (m) {
      m.used = true;
      x.used = true;
      push({ kind: 'image-replace', oldPage: x.page, newPage: m.page, oldRects: [x.rect], newRects: [m.rect] });
    }
  }
  for (const x of leftA) if (!x.used) push({ kind: 'image-delete', oldPage: x.page, oldRects: [x.rect], newRects: [] });
  for (const y of leftB) if (!y.used) push({ kind: 'image-insert', newPage: y.page, oldRects: [], newRects: [y.rect] });
}

function compareAnnotations(oldDoc: PdfDocument, newDoc: PdfDocument, push: (c: Omit<Change, 'id'>) => void): void {
  const key = (a: ReturnType<typeof listAnnotations>[number]): string => `${a.type}|${a.pageIndex}|${Math.round(a.rect.x0)}|${Math.round(a.rect.y0)}`;
  const a = listAnnotations(oldDoc).filter((x) => x.type !== 'Link' && x.type !== 'Widget' && x.type !== 'Popup');
  const b = listAnnotations(newDoc).filter((x) => x.type !== 'Link' && x.type !== 'Widget' && x.type !== 'Popup');
  const bMap = new Map(b.map((x) => [key(x), x]));
  for (const x of a) {
    const y = bMap.get(key(x));
    if (!y) push({ kind: 'annotation-delete', oldPage: x.pageIndex, oldRects: [x.rect], newRects: [], oldText: x.contents, detail: x.type });
    else {
      bMap.delete(key(x));
      if ((x.contents ?? '') !== (y.contents ?? '')) push({ kind: 'annotation-change', oldPage: x.pageIndex, newPage: y.pageIndex, oldRects: [x.rect], newRects: [y.rect], oldText: x.contents, newText: y.contents, detail: x.type });
    }
  }
  for (const y of bMap.values()) push({ kind: 'annotation-insert', newPage: y.pageIndex, oldRects: [], newRects: [y.rect], newText: y.contents, detail: y.type });
}

const CHANGE_COLORS: Record<string, [number, number, number]> = {
  insert: [0.2, 0.7, 0.3], delete: [0.9, 0.2, 0.2], replace: [0.95, 0.6, 0.1], move: [0.3, 0.5, 0.95], format: [0.6, 0.35, 0.85],
  'image-insert': [0.2, 0.7, 0.3], 'image-delete': [0.9, 0.2, 0.2], 'image-replace': [0.95, 0.6, 0.1], 'annotation-insert': [0.2, 0.7, 0.3], 'annotation-delete': [0.9, 0.2, 0.2], 'annotation-change': [0.95, 0.6, 0.1],
};

/** Marks changes on a copy of the new document: comments a reviewer can step through. */
export function annotateComparison(newDoc: PdfDocument, oldDoc: PdfDocument, report: CompareReport): void {
  void oldDoc;
  for (const c of report.changes) {
    if (c.newPage === undefined) continue;
    const color = CHANGE_COLORS[c.kind] ?? [0.5, 0.5, 0.5];
    const contents = c.kind === 'replace' ? `Replaced: "${c.oldText}" with "${c.newText}"` : c.kind === 'insert' ? `Inserted: "${c.newText}"` : c.kind === 'delete' ? `Deleted: "${c.oldText}"` : c.kind === 'move' ? `Moved: "${c.newText}"` : c.kind === 'format' ? `Format changed (${c.detail}): "${c.newText}"` : c.detail ?? c.kind;
    if (c.newRects.length) {
      createAnnotation(newDoc, { type: 'Highlight', pageIndex: c.newPage, quads: quadsFromRects(c.newRects), color, opacity: 0.45, contents, subject: `Compare: ${c.kind}`, author: 'Folio Compare' });
    } else if (c.kind === 'delete') {
      const page = pagesOf(newDoc).page(c.newPage).dict;
      const crop = pagesOf(newDoc).cropBox(page);
      createAnnotation(newDoc, { type: 'Caret', pageIndex: c.newPage, rect: { x0: crop.x0 + 10, y0: crop.y1 - 20, x1: crop.x0 + 20, y1: crop.y1 - 10 }, color, contents, subject: 'Compare: delete', author: 'Folio Compare' });
    }
  }
}

/** A summary page describing the results, the first page of a compare report. */
export function buildCompareReport(report: CompareReport, names: { oldName: string; newName: string }): PdfDocument {
  const d = PdfDocument.create();
  const tree = pagesOf(d);
  tree.addPage();
  stampText(d, 0, { text: 'Compare Results', fontSize: 26, bold: true, anchor: 'top-left', offsetX: 54, offsetY: 60, color: [0.13, 0.17, 0.25] });
  stampText(d, 0, { text: `Old: ${names.oldName}\nNew: ${names.newName}`, fontSize: 11, anchor: 'top-left', offsetX: 54, offsetY: 110, color: [0.35, 0.35, 0.4] });
  const rows: Array<[string, number]> = [
    ['Insertions', report.summary.insert ?? 0],
    ['Deletions', report.summary.delete ?? 0],
    ['Replacements', report.summary.replace ?? 0],
    ['Moves', report.summary.move ?? 0],
    ['Formatting changes', report.summary.format ?? 0],
    ['Image changes', (report.summary['image-insert'] ?? 0) + (report.summary['image-delete'] ?? 0) + (report.summary['image-replace'] ?? 0)],
    ['Comment changes', (report.summary['annotation-insert'] ?? 0) + (report.summary['annotation-delete'] ?? 0) + (report.summary['annotation-change'] ?? 0)],
    ['Pages added or removed', (report.summary['page-insert'] ?? 0) + (report.summary['page-delete'] ?? 0)],
  ];
  const total = report.changes.length;
  stampText(d, 0, { text: report.identical ? 'No differences found.' : `${total} change${total === 1 ? '' : 's'} in total`, fontSize: 16, bold: true, anchor: 'top-left', offsetX: 54, offsetY: 165 });
  rows.forEach(([k, v], i) => {
    stampText(d, 0, { text: k, fontSize: 12, anchor: 'top-left', offsetX: 54, offsetY: 200 + i * 22 });
    stampText(d, 0, { text: String(v), fontSize: 12, bold: true, anchor: 'top-left', offsetX: 300, offsetY: 200 + i * 22 });
  });
  let page = 0;
  let y = 400;
  for (const c of report.changes.slice(0, 500)) {
    const label = `#${c.id} ${c.kind}${c.newPage !== undefined ? ` p.${c.newPage + 1}` : c.oldPage !== undefined ? ` (old p.${c.oldPage + 1})` : ''}: ${(c.newText ?? c.oldText ?? c.detail ?? '').slice(0, 80)}`;
    if (y > 740) {
      tree.addPage();
      page++;
      y = 60;
    }
    stampText(d, page, { text: label, fontSize: 9, anchor: 'top-left', offsetX: 54, offsetY: y, color: CHANGE_COLORS[c.kind] ? CHANGE_COLORS[c.kind].map((v) => v * 0.7) : [0.3, 0.3, 0.3] });
    y += 13;
  }
  return d;
}
