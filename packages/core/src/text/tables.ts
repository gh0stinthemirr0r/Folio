import { PathItem } from '../content/interpreter';
import { Rect, rectUnion, rectsIntersect } from '../geometry';
import { TextLine } from './extract';

export interface TableCell {
  row: number;
  col: number;
  text: string;
  rect: Rect;
  lines: TextLine[];
  rowSpan: number;
  colSpan: number;
}

export interface DetectedTable {
  rect: Rect;
  rows: number;
  cols: number;
  cells: TableCell[];
  ruled: boolean;
  /** Fraction of cells with text: a sanity measure. */
  density: number;
}

interface Seg {
  a: number;
  b: number;
  at: number;
}

function ruleSegments(paths: PathItem[]): { h: Seg[]; v: Seg[] } {
  const h: Seg[] = [];
  const v: Seg[] = [];
  const add = (x0: number, y0: number, x1: number, y1: number): void => {
    const w = Math.abs(x1 - x0);
    const t = Math.abs(y1 - y0);
    if (t <= 2.5 && w >= 8) h.push({ a: Math.min(x0, x1), b: Math.max(x0, x1), at: (y0 + y1) / 2 });
    else if (w <= 2.5 && t >= 6) v.push({ a: Math.min(y0, y1), b: Math.max(y0, y1), at: (x0 + x1) / 2 });
  };
  for (const p of paths) {
    const m = p.state.ctm;
    const tx = (x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
    let cx = 0;
    let cy = 0;
    for (const s of p.segments) {
      if (s.type === 're') {
        const [x, y, w, hh] = s.pts;
        const a = tx(x, y);
        const b = tx(x + w, y + hh);
        const bw = Math.abs(b[0] - a[0]);
        const bh = Math.abs(b[1] - a[1]);
        if (bw <= 2.5 || bh <= 2.5) add(a[0], a[1], b[0], b[1]);
        else if (p.stroke) {
          add(a[0], a[1], b[0], a[1]);
          add(a[0], b[1], b[0], b[1]);
          add(a[0], a[1], a[0], b[1]);
          add(b[0], a[1], b[0], b[1]);
        }
      } else if (s.type === 'm') {
        cx = s.pts[0];
        cy = s.pts[1];
      } else if (s.type === 'l') {
        const a = tx(cx, cy);
        const b = tx(s.pts[0], s.pts[1]);
        add(a[0], a[1], b[0], b[1]);
        cx = s.pts[0];
        cy = s.pts[1];
      }
    }
  }
  return { h, v };
}

const cluster = (values: number[], tol: number): number[] => {
  const s = [...values].sort((a, b) => a - b);
  const out: number[] = [];
  let group: number[] = [];
  for (const v of s) {
    if (group.length && v - group[group.length - 1] > tol) {
      out.push(group.reduce((x, y) => x + y, 0) / group.length);
      group = [];
    }
    group.push(v);
  }
  if (group.length) out.push(group.reduce((x, y) => x + y, 0) / group.length);
  return out;
};

function assignCells(xs: number[], ys: number[], lines: TextLine[]): TableCell[] {
  const cols = xs.length - 1;
  const rows = ys.length - 1;
  const cells: TableCell[] = [];
  const grid: TextLine[][][] = Array.from({ length: rows }, () => Array.from({ length: cols }, () => [] as TextLine[]));
  for (const l of lines) {
    const cx = (l.rect.x0 + l.rect.x1) / 2;
    const cy = (l.rect.y0 + l.rect.y1) / 2;
    let c = -1;
    let r = -1;
    for (let i = 0; i < cols; i++) if (cx >= xs[i] && cx < xs[i + 1]) c = i;
    for (let j = 0; j < rows; j++) if (cy <= ys[j] && cy > ys[j + 1]) r = j;
    if (c >= 0 && r >= 0) grid[r][c].push(l);
  }
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const ls = grid[r][c].sort((a, b) => b.rect.y1 - a.rect.y1 || a.rect.x0 - b.rect.x0);
      cells.push({ row: r, col: c, text: ls.map((l) => l.text).join(' '), rect: { x0: xs[c], y0: ys[r + 1], x1: xs[c + 1], y1: ys[r] }, lines: ls, rowSpan: 1, colSpan: 1 });
    }
  }
  return cells;
}

function ruledTables(lines: TextLine[], paths: PathItem[]): DetectedTable[] {
  const { h, v } = ruleSegments(paths);
  if (h.length < 2 || v.length < 2) return [];
  // Connected groups of rules form separate tables.
  const items = [...h.map((s) => ({ s, horiz: true })), ...v.map((s) => ({ s, horiz: false }))];
  const box = (it: { s: Seg; horiz: boolean }): Rect => (it.horiz ? { x0: it.s.a - 3, y0: it.s.at - 3, x1: it.s.b + 3, y1: it.s.at + 3 } : { x0: it.s.at - 3, y0: it.s.a - 3, x1: it.s.at + 3, y1: it.s.b + 3 });
  const parent = items.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < items.length; i++) {
    const bi = box(items[i]);
    for (let j = i + 1; j < items.length; j++) {
      if (items[i].horiz === items[j].horiz) continue;
      if (rectsIntersect(bi, box(items[j]))) parent[find(i)] = find(j);
    }
  }
  const groups = new Map<number, typeof items>();
  items.forEach((it, i) => {
    const r = find(i);
    groups.set(r, [...(groups.get(r) ?? []), it]);
  });
  const out: DetectedTable[] = [];
  for (const g of groups.values()) {
    const xs = cluster(g.filter((x) => !x.horiz).map((x) => x.s.at), 3);
    const ys = cluster(g.filter((x) => x.horiz).map((x) => x.s.at), 3).reverse();
    if (xs.length < 2 || ys.length < 2) continue;
    if (xs.length === 2 && ys.length === 2) continue; // A plain box.
    const rect: Rect = { x0: xs[0], y0: ys[ys.length - 1], x1: xs[xs.length - 1], y1: ys[0] };
    const inside = lines.filter((l) => {
      const cx = (l.rect.x0 + l.rect.x1) / 2;
      const cy = (l.rect.y0 + l.rect.y1) / 2;
      return cx >= rect.x0 && cx <= rect.x1 && cy >= rect.y0 && cy <= rect.y1;
    });
    if (!inside.length) continue;
    const cells = assignCells(xs, ys, inside);
    const filled = cells.filter((c) => c.text).length;
    out.push({ rect, rows: ys.length - 1, cols: xs.length - 1, cells, ruled: true, density: filled / cells.length });
  }
  return out;
}

/** Tables without rules: runs of rows whose separated segments line up in the same columns. */
function whitespaceTables(lines: TextLine[], excluded: Rect[]): DetectedTable[] {
  const free = lines.filter((l) => !excluded.some((e) => rectsIntersect(e, l.rect, -1)));
  const rows: TextLine[][] = [];
  const sorted = [...free].sort((a, b) => b.baseline - a.baseline);
  for (const l of sorted) {
    const last = rows[rows.length - 1];
    if (last && Math.abs(last[0].baseline - l.baseline) < Math.max(2, l.fontSize * 0.4)) last.push(l);
    else rows.push([l]);
  }
  for (const r of rows) r.sort((a, b) => a.rect.x0 - b.rect.x0);
  const out: DetectedTable[] = [];
  let i = 0;
  while (i < rows.length) {
    if (rows[i].length < 2) {
      i++;
      continue;
    }
    let j = i + 1;
    const anchors = rows[i].map((l) => l.rect.x0);
    let colSet = [...anchors];
    while (j < rows.length && rows[j].length >= 2) {
      const prev = rows[j - 1];
      const gap = prev[0].rect.y0 - rows[j][0].rect.y1;
      if (gap > prev[0].fontSize * 2.5) break;
      const matches = rows[j].filter((l) => colSet.some((x) => Math.abs(x - l.rect.x0) < Math.max(6, l.fontSize) || nearRight(rows.slice(i, j), l))).length;
      if (matches < Math.max(2, rows[j].length - 1)) break;
      colSet = [...colSet, ...rows[j].map((l) => l.rect.x0)];
      j++;
    }
    const count = j - i;
    if (count >= 3) {
      const all = rows.slice(i, j).flat();
      const xs0 = cluster(colSet, 8);
      if (xs0.length >= 2 && xs0.length <= 30) {
        let rect = all[0].rect;
        for (const l of all) rect = rectUnion(rect, l.rect);
        const xs = [...xs0.map((x, k) => (k === 0 ? Math.min(x, rect.x0) - 1 : x - 2)), rect.x1 + 1];
        const yCuts: number[] = [rect.y1 + 1];
        for (let r = i + 1; r < j; r++) yCuts.push((rows[r - 1][0].rect.y0 + rows[r][0].rect.y1) / 2);
        yCuts.push(rect.y0 - 1);
        const cells = assignCells(xs, yCuts, all);
        const filled = cells.filter((c) => c.text).length;
        const density = filled / cells.length;
        if (density >= 0.5) out.push({ rect: { x0: xs[0], y0: yCuts[yCuts.length - 1], x1: xs[xs.length - 1], y1: yCuts[0] }, rows: count, cols: xs.length - 1, cells, ruled: false, density });
      }
      i = j;
    } else i = Math.max(i + 1, j);
  }
  return out;
}

function nearRight(prior: TextLine[][], l: TextLine): boolean {
  // Right-aligned numeric columns line up on their right edges.
  return prior.some((row) => row.some((p) => Math.abs(p.rect.x1 - l.rect.x1) < Math.max(4, l.fontSize * 0.6)));
}

export function detectTables(lines: TextLine[], paths: PathItem[]): DetectedTable[] {
  const horizontal = lines.filter((l) => Math.abs(l.angle) < 2);
  const ruled = ruledTables(horizontal, paths);
  const free = whitespaceTables(horizontal, ruled.map((t) => t.rect));
  return [...ruled, ...free].sort((a, b) => b.rect.y1 - a.rect.y1);
}

export function tableToRows(t: DetectedTable): string[][] {
  const rows: string[][] = Array.from({ length: t.rows }, () => new Array<string>(t.cols).fill(''));
  for (const c of t.cells) rows[c.row][c.col] = c.text;
  return rows;
}
