// Rebuilds a scanned page as real text in a font made from the scan itself. Every copy of a letter on the page is lined up and
// averaged, which clears away the noise each one has, and the outline of what is left becomes a glyph. So the words look as they
// did, stay sharp at any zoom, and take a fraction of the room, and only what could not be read stays a picture.
import type { PdfDocument } from './document';
import { N, PdfDict, PdfStream, formatNumber as fmt, latin1Bytes } from './objects';
import { newStream } from './filters';
import { pagesOf } from './pages';
import { writeImagePixels } from './images/xobject';
import { OcrPageResult, OcrSymbol, pixelMapper } from './ocr';

/** How finely glyphs are traced: this many cells to the em. */
const CELLS = 72;
const LOW_CONFIDENCE = 40;

interface GlyphClass {
  text: string;
  sizeBucket: number;
  bold: boolean;
  /** The grid everything is averaged into, once its size is known. */
  instances: Array<{ symbol: OcrSymbol; em: number; baseline: number; background: number; ink: number }>;
  code?: number;
  font?: number;
  width?: number;
}

interface PlacedWord {
  symbols: Array<{ symbol: OcrSymbol; cls: GlyphClass; em: number }>;
  baseline: number;
  em: number;
  color: [number, number, number];
}

const luminance = (px: Uint8Array | Uint8ClampedArray, i: number): number => 0.3 * px[i] + 0.59 * px[i + 1] + 0.11 * px[i + 2];

/** The value below which half the numbers fall. */
const median = (v: number[]): number => [...v].sort((a, b) => a - b)[v.length >> 1] ?? 0;

/** Closed outlines where a grid crosses a level, between cell centers, so that they fall between the cells smoothly. */
export function traceOutlines(grid: Float32Array, width: number, height: number, level = 0.5): Array<Array<[number, number]>> {
  const at = (x: number, y: number): number => (x < 0 || y < 0 || x >= width || y >= height ? 0 : grid[y * width + x]);
  const segments = new Map<string, { to: string; a: [number, number]; b: [number, number] }[]>();
  const key = (p: [number, number]): string => `${p[0].toFixed(3)},${p[1].toFixed(3)}`;
  const crossing = (x0: number, y0: number, v0: number, x1: number, y1: number, v1: number): [number, number] => {
    const t = (level - v0) / (v1 - v0);
    return [x0 + (x1 - x0) * t, y0 + (y1 - y0) * t];
  };
  for (let y = -1; y < height; y++) {
    for (let x = -1; x < width; x++) {
      const [a, b, c, d] = [at(x, y), at(x + 1, y), at(x + 1, y + 1), at(x, y + 1)];
      const code = (a >= level ? 8 : 0) | (b >= level ? 4 : 0) | (c >= level ? 2 : 0) | (d >= level ? 1 : 0);
      if (code === 0 || code === 15) continue;
      const top = (): [number, number] => crossing(x, y, a, x + 1, y, b);
      const right = (): [number, number] => crossing(x + 1, y, b, x + 1, y + 1, c);
      const bottom = (): [number, number] => crossing(x + 1, y + 1, c, x, y + 1, d);
      const left = (): [number, number] => crossing(x, y + 1, d, x, y, a);
      const add = (p: [number, number], q: [number, number]): void => {
        const k = key(p);
        const list = segments.get(k) ?? [];
        list.push({ to: key(q), a: p, b: q });
        segments.set(k, list);
      };
      // Each case keeps what is inside on the same side, so the pieces chain up the same way round.
      switch (code) {
        case 1: add(bottom(), left()); break;
        case 2: add(right(), bottom()); break;
        case 3: add(right(), left()); break;
        case 4: add(top(), right()); break;
        case 5: add(top(), left()); add(bottom(), right()); break;
        case 6: add(top(), bottom()); break;
        case 7: add(top(), left()); break;
        case 8: add(left(), top()); break;
        case 9: add(bottom(), top()); break;
        case 10: add(left(), bottom()); add(right(), top()); break;
        case 11: add(right(), top()); break;
        case 12: add(left(), right()); break;
        case 13: add(bottom(), right()); break;
        case 14: add(left(), bottom()); break;
      }
    }
  }
  const loops: Array<Array<[number, number]>> = [];
  for (const [start, list] of segments) {
    while (list.length) {
      const first = list.pop()!;
      const loop: Array<[number, number]> = [first.a];
      let current = first.to;
      let point = first.b;
      let guard = 0;
      while (current !== start && guard++ < 100000) {
        loop.push(point);
        const next = segments.get(current)?.pop();
        if (!next) break;
        current = next.to;
        point = next.b;
      }
      if (loop.length >= 3) loops.push(loop);
    }
  }
  return loops;
}

/** Takes out points that hardly change the shape. */
export function simplifyLoop(loop: Array<[number, number]>, tolerance: number): Array<[number, number]> {
  const distance = (p: [number, number], a: [number, number], b: [number, number]): number => {
    const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
    const length = Math.hypot(dx, dy);
    if (!length) return Math.hypot(p[0] - a[0], p[1] - a[1]);
    return Math.abs(dy * p[0] - dx * p[1] + b[0] * a[1] - b[1] * a[0]) / length;
  };
  const run = (points: Array<[number, number]>): Array<[number, number]> => {
    const keep = new Uint8Array(points.length);
    keep[0] = keep[points.length - 1] = 1;
    const stack: Array<[number, number]> = [[0, points.length - 1]];
    while (stack.length) {
      const [from, to] = stack.pop()!;
      let worst = -1;
      let far = 0;
      for (let i = from + 1; i < to; i++) {
        const d = distance(points[i], points[from], points[to]);
        if (d > far) {
          far = d;
          worst = i;
        }
      }
      if (worst >= 0 && far > tolerance) {
        keep[worst] = 1;
        stack.push([from, worst], [worst, to]);
      }
    }
    return points.filter((_, i) => keep[i]);
  };
  if (loop.length < 8) return loop;
  // A closed shape is cut in two at the point farthest round, so that neither half is a line back to itself.
  const half = loop.length >> 1;
  const first = run(loop.slice(0, half + 1));
  const second = run([...loop.slice(half), loop[0]]);
  return [...first.slice(0, -1), ...second.slice(0, -1)];
}

/** An outline as drawing operators: curves where it runs smoothly, and corners left as corners. */
function loopPath(loop: Array<[number, number]>, scale: number, flip: (y: number) => number): string {
  const n = loop.length;
  const point = (i: number): [number, number] => {
    const p = loop[(i + n) % n];
    return [p[0] * scale, flip(p[1])];
  };
  const corner = (i: number): boolean => {
    const [a, b, c] = [point(i - 1), point(i), point(i + 1)];
    const [ux, uy, vx, vy] = [b[0] - a[0], b[1] - a[1], c[0] - b[0], c[1] - b[1]];
    const cos = (ux * vx + uy * vy) / (Math.hypot(ux, uy) * Math.hypot(vx, vy) || 1);
    return cos < Math.cos((48 * Math.PI) / 180);
  };
  const start = point(0);
  let out = `${fmt(start[0])} ${fmt(start[1])} m\n`;
  for (let i = 0; i < n; i++) {
    const [p0, p1, p2, p3] = [point(i - 1), point(i), point(i + 1), point(i + 2)];
    if (corner(i) && corner(i + 1)) {
      out += `${fmt(p2[0])} ${fmt(p2[1])} l\n`;
      continue;
    }
    const c1: [number, number] = corner(i) ? p1 : [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
    const c2: [number, number] = corner(i + 1) ? p2 : [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    out += `${fmt(c1[0])} ${fmt(c1[1])} ${fmt(c2[0])} ${fmt(c2[1])} ${fmt(p2[0])} ${fmt(p2[1])} c\n`;
  }
  return `${out}h\n`;
}

/**
 * Finds the letters of a word in its ink. A recognizer's letter boxes are only approximate, so they say which letter is which and
 * the ink says where it is. Marks that sit over one another are one letter, as with the dot on an i. Letters that touch share a
 * glyph, which stands for both of them, and the pieces of a broken letter go together.
 */
export function lettersInInk(symbols: OcrSymbol[], box: [number, number, number, number], isInk: (x: number, y: number) => boolean, minArea: number): OcrSymbol[] {
  const [bx0, by0, bx1, by1] = box;
  const w = bx1 - bx0 + 1;
  const h = by1 - by0 + 1;
  const seen = new Uint8Array(w * h);
  const blobs: Array<{ x0: number; y0: number; x1: number; y1: number; area: number }> = [];
  const stack: number[] = [];
  for (let start = 0; start < seen.length; start++) {
    if (seen[start]) continue;
    seen[start] = 1;
    const sx = start % w;
    const sy = (start - sx) / w;
    if (!isInk(bx0 + sx, by0 + sy)) continue;
    const blob = { x0: sx, y0: sy, x1: sx, y1: sy, area: 0 };
    stack.push(start);
    while (stack.length) {
      const at = stack.pop()!;
      const x = at % w;
      const y = (at - x) / w;
      blob.area++;
      blob.x0 = Math.min(blob.x0, x);
      blob.x1 = Math.max(blob.x1, x);
      blob.y0 = Math.min(blob.y0, y);
      blob.y1 = Math.max(blob.y1, y);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const [nx, ny] = [x + dx, y + dy];
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const next = ny * w + nx;
          if (seen[next]) continue;
          seen[next] = 1;
          if (isInk(bx0 + nx, by0 + ny)) stack.push(next);
        }
      }
    }
    if (blob.area >= minArea) blobs.push(blob);
  }
  blobs.sort((a, b) => a.x0 - b.x0);
  // What sits over something else goes with it.
  const merged: typeof blobs = [];
  for (const b of blobs) {
    const last = merged[merged.length - 1];
    const overlap = last ? Math.min(last.x1, b.x1) - Math.max(last.x0, b.x0) + 1 : 0;
    if (last && overlap > 0 && overlap >= 0.4 * Math.min(last.x1 - last.x0 + 1, b.x1 - b.x0 + 1)) {
      last.x0 = Math.min(last.x0, b.x0);
      last.x1 = Math.max(last.x1, b.x1);
      last.y0 = Math.min(last.y0, b.y0);
      last.y1 = Math.max(last.y1, b.y1);
      last.area += b.area;
    } else merged.push({ ...b });
  }
  if (!merged.length) return [];
  const toPage = (b: (typeof merged)[number]): Pick<OcrSymbol, 'x0' | 'y0' | 'x1' | 'y1'> => ({ x0: bx0 + b.x0, y0: by0 + b.y0, x1: bx0 + b.x1 + 1, y1: by0 + b.y1 + 1 });
  if (merged.length === symbols.length) return merged.map((b, i) => ({ ...symbols[i], ...toPage(b) }));
  // Otherwise each recognized letter goes to the ink at its middle, in order.
  const owners: number[][] = merged.map(() => []);
  let from = 0;
  for (let i = 0; i < symbols.length; i++) {
    const mid = (symbols[i].x0 + symbols[i].x1) / 2 - bx0;
    let best = from;
    let far = Infinity;
    for (let k = from; k < merged.length; k++) {
      const d = mid < merged[k].x0 ? merged[k].x0 - mid : mid > merged[k].x1 ? mid - merged[k].x1 : 0;
      if (d < far) {
        far = d;
        best = k;
      }
    }
    owners[best].push(i);
    from = best;
  }
  // Ink no letter claimed goes to the nearest that did.
  const out: OcrSymbol[] = [];
  merged.forEach((b, k) => {
    if (owners[k].length) {
      out.push({ text: owners[k].map((i) => symbols[i].text).join(''), confidence: Math.min(...owners[k].map((i) => symbols[i].confidence)), ...toPage(b) });
      return;
    }
    const last = out[out.length - 1];
    const box2 = toPage(b);
    if (last) {
      last.x1 = Math.max(last.x1, box2.x1);
      last.y0 = Math.min(last.y0, box2.y0);
      last.y1 = Math.max(last.y1, box2.y1);
    } else owners[k + 1]?.length && (merged[k + 1].x0 = b.x0, merged[k + 1].y0 = Math.min(merged[k + 1].y0, b.y0), merged[k + 1].y1 = Math.max(merged[k + 1].y1, b.y1));
  });
  return out;
}

export interface ClearScanResult {
  replaced: number;
  keptAsImage: number;
  glyphs: number;
  fonts: number;
}

/** Rebuilds a page from a raster and what was read on it. Words without letter positions, or read with little confidence, stay as they are. */
export function makePageClearScan(doc: PdfDocument, pageIndex: number, rgba: Uint8Array | Uint8ClampedArray, result: OcrPageResult, o: { minConfidence?: number; jpegQuality?: number; backgroundShrink?: number } = {}): ClearScanResult {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const crop = tree.cropBox(page);
  const { width, height } = result;
  const min = o.minConfidence ?? 60;
  const map = pixelMapper(doc, page, width, height);
  const px = new Uint8Array(rgba);
  const original = new Uint8Array(rgba);
  const gray = (x: number, y: number): number => luminance(original, (Math.max(0, Math.min(height - 1, Math.round(y))) * width + Math.max(0, Math.min(width - 1, Math.round(x)))) * 4);

  const classes = new Map<string, GlyphClass>();
  const words: PlacedWord[] = [];
  const inkShares: number[] = [];
  const pending: Array<{ w: OcrPageResult['words'][number]; letters: OcrSymbol[]; background: number; ink: number; color: [number, number, number]; share: number; box: [number, number, number, number]; fill: number[] }> = [];
  let keptAsImage = 0;
  for (const w of result.words) {
    if (!w.text.trim()) continue;
    const symbols = (w.symbols ?? []).filter((s) => s.text.trim() && s.x1 > s.x0 && s.y1 > s.y0);
    if (w.confidence < min || !symbols.length || symbols.some((s) => s.confidence < LOW_CONFIDENCE)) {
      keptAsImage++;
      continue;
    }
    // The paper around the word, and the ink in it.
    const x0 = Math.max(0, Math.floor(w.x0) - 1);
    const y0 = Math.max(0, Math.floor(w.y0) - 1);
    const x1 = Math.min(width - 1, Math.ceil(w.x1) + 1);
    const y1 = Math.min(height - 1, Math.ceil(w.y1) + 1);
    const border: number[][] = [];
    const sample = (x: number, y: number): void => {
      const p = (y * width + x) * 4;
      border.push([original[p], original[p + 1], original[p + 2]]);
    };
    for (let x = x0; x <= x1; x++) {
      sample(x, y0);
      sample(x, y1);
    }
    for (let y = y0; y <= y1; y++) {
      sample(x0, y);
      sample(x1, y);
    }
    const fill = [0, 1, 2].map((c) => median(border.map((v) => v[c])));
    const background = 0.3 * fill[0] + 0.59 * fill[1] + 0.11 * fill[2];
    const inside: Array<[number, number]> = [];
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        inside.push([luminance(original, (y * width + x) * 4), (y * width + x) * 4]);
      }
    }
    inside.sort((a, b) => Math.abs(b[0] - background) - Math.abs(a[0] - background));
    const darkest = inside.slice(0, Math.max(4, inside.length >> 4));
    const ink = median(darkest.map((v) => v[0]));
    if (Math.abs(ink - background) < 24) {
      keptAsImage++;
      continue;
    }
    const color = [0, 1, 2].map((c) => median(darkest.map((v) => original[v[1] + c])) / 255) as [number, number, number];
    const share = inside.filter((v) => Math.abs(v[0] - background) > Math.abs(ink - background) / 2).length / inside.length;
    const halfway = (background + ink) / 2;
    const dark = ink < background;
    const isInk = (x: number, y: number): boolean => {
      const v = luminance(original, (y * width + x) * 4);
      return dark ? v < halfway : v > halfway;
    };
    const letters = lettersInInk(symbols, [x0, y0, x1, y1], isInk, Math.max(2, ((y1 - y0) * (y1 - y0)) / 800));
    if (!letters.length) {
      keptAsImage++;
      continue;
    }
    inkShares.push(share);
    pending.push({ w, letters, background, ink, color, share, box: [x0, y0, x1, y1], fill });
  }
  // The baseline is where letters that do not hang below it end.
  const baselineOf = (w: OcrPageResult['words'][number], letters: OcrSymbol[]): number => {
    const sitting = letters.filter((l) => /^[a-fh-ik-or-xzA-Z0-9]+$/.test(l.text)).map((l) => l.y1);
    return sitting.length ? median(sitting) : w.baseline ?? w.y1;
  };
  // Sizes go line by line: letters above the baseline say how big the type is, however few of them a word has.
  const lineEm = new Map<number, number>();
  for (const { w, letters } of pending) {
    const base = baselineOf(w, letters);
    const rise = letters.filter((l) => /^[A-Zbdfhklt0-9]$/.test(l.text)).map((l) => base - l.y0);
    if (rise.length) lineEm.set(w.line, Math.max(lineEm.get(w.line) ?? 0, median(rise) / 0.72));
  }
  const typicalShare = median(inkShares);
  // A short word has too little to go by, and takes the baseline of the words around it.
  const lineBases = new Map<number, number[]>();
  for (const { w, letters } of pending) {
    if (letters.length >= 3) lineBases.set(w.line, [...(lineBases.get(w.line) ?? []), baselineOf(w, letters)]);
  }
  let replaced = 0;
  for (const { w, letters, background, ink, color, share, box, fill } of pending) {
    const nearby = lineBases.get(w.line);
    const base = letters.length < 3 && nearby ? median(nearby) : baselineOf(w, letters);
    const em = lineEm.get(w.line) ?? Math.max(8, (w.y1 - w.y0) / 0.9);
    const sizeBucket = Math.round(Math.log2(em) * 6);
    const bold = share > typicalShare * 1.3;
    const placed: PlacedWord = { symbols: [], baseline: base, em, color };
    for (const symbol of letters) {
      const key = `${symbol.text}|${sizeBucket}|${bold ? 1 : 0}`;
      let cls = classes.get(key);
      if (!cls) {
        cls = { text: symbol.text, sizeBucket, bold, instances: [] };
        classes.set(key, cls);
      }
      cls.instances.push({ symbol, em, baseline: base, background, ink });
      placed.symbols.push({ symbol, cls, em });
    }
    words.push(placed);
    for (let y = box[1]; y <= box[3]; y++) {
      for (let x = box[0]; x <= box[2]; x++) {
        const p = (y * width + x) * 4;
        px[p] = fill[0];
        px[p + 1] = fill[1];
        px[p + 2] = fill[2];
      }
    }
    replaced++;
  }

  // Each kind of letter: its copies lined up on the same grid and averaged, then outlined.
  const fontRefs: unknown[] = [];
  const all = [...classes.values()];
  const procs: Array<{ cls: GlyphClass; stream: string; bbox: [number, number, number, number] }> = [];
  for (const cls of all) {
    const em = median(cls.instances.map((i) => i.em));
    const scale = CELLS / em;
    const boxW = median(cls.instances.map((i) => i.symbol.x1 - i.symbol.x0));
    const boxH = median(cls.instances.map((i) => i.symbol.y1 - i.symbol.y0));
    const rise = median(cls.instances.map((i) => i.baseline - i.symbol.y0));
    const gw = Math.max(1, Math.ceil(boxW * scale));
    const gh = Math.max(1, Math.ceil(boxH * scale));
    const grid = new Float32Array(gw * gh);
    for (const inst of cls.instances) {
      const { symbol: s, background, ink } = inst;
      const sx = (s.x1 - s.x0) / gw;
      const sy = (s.y1 - s.y0) / gh;
      const span = background - ink || 1;
      for (let gy = 0; gy < gh; gy++) {
        for (let gx = 0; gx < gw; gx++) {
          // Linear between the four nearest pixels, since the grid is finer than the scan.
          const fx = s.x0 + (gx + 0.5) * sx - 0.5;
          const fy = s.y0 + (gy + 0.5) * sy - 0.5;
          const ix = Math.floor(fx);
          const iy = Math.floor(fy);
          const [dx, dy] = [fx - ix, fy - iy];
          const v = gray(ix, iy) * (1 - dx) * (1 - dy) + gray(ix + 1, iy) * dx * (1 - dy) + gray(ix, iy + 1) * (1 - dx) * dy + gray(ix + 1, iy + 1) * dx * dy;
          grid[gy * gw + gx] += Math.max(0, Math.min(1, (background - v) / span));
        }
      }
    }
    for (let i = 0; i < grid.length; i++) grid[i] /= cls.instances.length;
    const toUnits = 1000 / CELLS;
    // Grid rows run downward from the top of the box, and glyph space upward from the baseline.
    const flip = (row: number): number => ((rise * scale - (row + 0.5)) * toUnits);
    const loops = traceOutlines(grid, gw, gh).map((l) => simplifyLoop(l.map(([x, y]) => [x + 0.5, y] as [number, number]), 0.28)).filter((l) => l.length >= 3);
    const body = loops.map((l) => loopPath(l, toUnits, flip)).join('');
    const xs = loops.flat().map((p) => p[0] * toUnits);
    const ys = loops.flat().map((p) => flip(p[1]));
    const bbox: [number, number, number, number] = xs.length ? [Math.floor(Math.min(...xs)) - 1, Math.floor(Math.min(...ys)) - 1, Math.ceil(Math.max(...xs)) + 1, Math.ceil(Math.max(...ys)) + 1] : [0, 0, 0, 0];
    cls.width = Math.round((boxW / em) * 1000);
    procs.push({ cls, stream: `${cls.width} 0 ${bbox.join(' ')} d1\n${body}${body ? 'f*\n' : ''}`, bbox });
  }
  // Advances: where the next letter usually starts, for selecting and editing later. Placement goes by what was on the page.
  const advance = new Map<GlyphClass, number[]>();
  for (const w of words) {
    w.symbols.forEach((s, i) => {
      const next = w.symbols[i + 1];
      if (next) advance.set(s.cls, [...(advance.get(s.cls) ?? []), ((next.symbol.x0 - s.symbol.x0) / w.em) * 1000]);
    });
  }
  for (const [cls, list] of advance) cls.width = Math.round(median(list));

  // Up to 255 glyphs a font.
  const resources = new PdfDict({});
  const FONT_SIZE = 254;
  for (let f = 0; f * FONT_SIZE < procs.length; f++) {
    const part = procs.slice(f * FONT_SIZE, (f + 1) * FONT_SIZE);
    const charProcs = new PdfDict({});
    const differences: unknown[] = [1];
    const widths: number[] = [];
    const unicode: string[] = [];
    let box = [Infinity, Infinity, -Infinity, -Infinity];
    part.forEach((p, i) => {
      const code = i + 1;
      p.cls.code = code;
      p.cls.font = f;
      const name = `g${code}`;
      // The widths may have been settled since the stream was first worked out, and the file wants the two to agree.
      const stream = p.stream.replace(/^\S+/, String(p.cls.width));
      charProcs.set(name, doc.alloc(newStream(latin1Bytes(stream), new PdfDict({}))));
      differences.push(N(name));
      widths.push(p.cls.width ?? 0);
      const hex = p.cls.text.split('').map((u) => u.charCodeAt(0).toString(16).padStart(4, '0')).join('');
      unicode.push(`<${code.toString(16).padStart(2, '0')}> <${hex}>`);
      box = [Math.min(box[0], p.bbox[0]), Math.min(box[1], p.bbox[1]), Math.max(box[2], p.bbox[2]), Math.max(box[3], p.bbox[3])];
    });
    const blocks: string[] = [];
    for (let i = 0; i < unicode.length; i += 100) blocks.push(`${Math.min(100, unicode.length - i)} beginbfchar\n${unicode.slice(i, i + 100).join('\n')}\nendbfchar`);
    const toUnicode = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CMapName /FolioScan${f} def\n/CMapType 2 def\n1 begincodespacerange\n<00> <ff>\nendcodespacerange\n${blocks.join('\n')}\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n`;
    const font = new PdfDict({
      Type: N('Font'),
      Subtype: N('Type3'),
      Name: N(`FolioScan${f}`),
      FontBBox: box.map((v) => (Number.isFinite(v) ? v : 0)),
      FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
      CharProcs: charProcs,
      Encoding: new PdfDict({ Type: N('Encoding'), Differences: differences as never }),
      FirstChar: 1,
      LastChar: part.length,
      Widths: widths,
      ToUnicode: doc.alloc(newStream(latin1Bytes(toUnicode), new PdfDict({}))),
      Resources: new PdfDict({}),
    });
    const ref = doc.alloc(font);
    resources.set(`FS${f}`, ref);
    fontRefs.push(ref);
  }

  // The words, each glyph where it was on the page.
  const lines: string[] = [];
  for (const w of words) {
    let current = -1;
    let group: PlacedWord['symbols'] = [];
    const flush = (): void => {
      if (!group.length) return;
      const first = group[0];
      const [ox, oy] = map(first.symbol.x0, w.baseline);
      const [rx, ry] = map(first.symbol.x0 + w.em, w.baseline);
      const [ux, uy] = map(first.symbol.x0, w.baseline - w.em);
      const size = Math.hypot(ux - ox, uy - oy) || 1;
      const run: string[] = [];
      group.forEach((s, i) => {
        run.push(`<${s.cls.code!.toString(16).padStart(2, '0')}>`);
        const next = group[i + 1];
        if (next) {
          const wanted = ((next.symbol.x0 - s.symbol.x0) / w.em) * 1000;
          const off = (s.cls.width ?? 0) - wanted;
          if (Math.abs(off) > 0.5) run.push(fmt(Math.round(off * 10) / 10));
        }
      });
      lines.push(`/FS${first.cls.font} ${fmt(size)} Tf ${fmt((rx - ox) / size)} ${fmt((ry - oy) / size)} ${fmt((ux - ox) / size)} ${fmt((uy - oy) / size)} ${fmt(ox)} ${fmt(oy)} Tm [${run.join(' ')}] TJ`);
      group = [];
    };
    lines.push(`${fmt(w.color[0])} ${fmt(w.color[1])} ${fmt(w.color[2])} rg`);
    for (const s of w.symbols) {
      if (s.cls.font !== current) {
        flush();
        current = s.cls.font!;
      }
      group.push(s);
    }
    flush();
  }

  // With the words gone, what is left does not need the scan's resolution, and that is where most of the room goes.
  const shrink = Math.max(1, Math.round(o.backgroundShrink ?? 2));
  const [backWidth, backHeight] = [Math.ceil(width / shrink), Math.ceil(height / shrink)];
  const back = new Uint8Array(backWidth * backHeight * 4);
  for (let y = 0; y < backHeight; y++) {
    for (let x = 0; x < backWidth; x++) {
      const sum = [0, 0, 0];
      let n = 0;
      for (let sy = y * shrink; sy < Math.min(height, (y + 1) * shrink); sy++) {
        for (let sx = x * shrink; sx < Math.min(width, (x + 1) * shrink); sx++) {
          const p = (sy * width + sx) * 4;
          sum[0] += px[p];
          sum[1] += px[p + 1];
          sum[2] += px[p + 2];
          n++;
        }
      }
      const q = (y * backWidth + x) * 4;
      back[q] = sum[0] / n;
      back[q + 1] = sum[1] / n;
      back[q + 2] = sum[2] / n;
      back[q + 3] = 255;
    }
  }
  const stream = new PdfStream(new PdfDict({ Type: N('XObject'), Subtype: N('Image') }), new Uint8Array(0));
  writeImagePixels(doc, stream, back, backWidth, backHeight, { jpegQuality: o.jpegQuality ?? 60 });
  page.set('Resources', new PdfDict({ XObject: new PdfDict({ Back: doc.alloc(stream) }), Font: resources }));
  page.delete('PieceInfo');
  page.delete('Group');
  const content = `q ${fmt(crop.x1 - crop.x0)} 0 0 ${fmt(crop.y1 - crop.y0)} ${fmt(crop.x0)} ${fmt(crop.y0)} cm /Back Do Q\nBT\n${lines.join('\n')}\nET\n`;
  tree.setContentBytes(page, latin1Bytes(content));
  return { replaced, keptAsImage, glyphs: procs.length, fonts: fontRefs.length };
}
