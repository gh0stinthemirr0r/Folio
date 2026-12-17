import type { PdfDocument } from '../document';
import { GlyphBox, TextRun, analyzePage } from '../content/interpreter';
import { Rect, rectUnion } from '../geometry';
import { PdfDict } from '../objects';
import { pagesOf } from '../pages';

export interface TextWord {
  text: string;
  rect: Rect;
  run: TextRun;
}

/** One UTF-16 unit of a line's text and where it came from. A space read from a gap between glyphs has no glyph. */
export interface TextChar {
  ch: string;
  run: TextRun;
  glyph: GlyphBox | null;
}

export interface TextLine {
  text: string;
  rect: Rect;
  runs: TextRun[];
  words: TextWord[];
  /** Each character of the text, in step with it. */
  chars: TextChar[];
  /** Every glyph on the line, in order along it, with those the text has no characters for. */
  glyphs: Array<{ g: GlyphBox; run: TextRun }>;
  baseline: number;
  fontSize: number;
  fontName: string;
  bold: boolean;
  italic: boolean;
  /** Reading direction: 0 = left-to-right horizontal, otherwise the baseline angle in degrees. */
  angle: number;
}

export interface TextBlock {
  lines: TextLine[];
  rect: Rect;
  text: string;
  /** Column index, assigned during reading-order analysis. */
  column: number;
  /** Heuristic role, used by autotagging and export. */
  role: 'heading' | 'paragraph' | 'list' | 'caption' | 'header' | 'footer' | 'table';
  level?: number;
}

export interface PageText {
  pageIndex: number;
  width: number;
  height: number;
  runs: TextRun[];
  lines: TextLine[];
  blocks: TextBlock[];
  text: string;
}

const isRtl = (s: string): boolean => /[֐-ࣿיִ-﷿ﹰ-ﻼ]/.test(s);

/** Groups glyph runs into lines and words using geometry alone, so drawing order does not matter. */
/**
 * What starts a list item: a bullet of the shapes Word and PowerPoint use, among them arrows, ticks and squares, and the Symbol and
 * Wingdings codes some files keep for them, or a number or letter with a full stop or bracket.
 */
const LIST_MARKER = /^([•‣◦⁃∙·\-*–—▪■□●○◆◇❖➢➤►▶▸✓✔→>]|[\uf0a7\uf0a8\uf0b7\uf0d8\uf0e0\uf0fc\uf076\uf06e\uf0a0]|\d{1,3}[.)]|[a-zA-Z][.)])\s/;

export function buildLines(runs: TextRun[]): TextLine[] {
  const visible = runs.filter((r) => r.text.length > 0 || r.glyphs.length > 0);
  type Bucket = { angle: number; dirX: number; dirY: number; baseline: number; size: number; runs: TextRun[] };
  const buckets: Bucket[] = [];
  for (const r of visible) {
    const angle = Math.round((Math.atan2(r.dir.y, r.dir.x) * 180) / Math.PI);
    const baseline = -r.dir.y * r.trm[4] + r.dir.x * r.trm[5];
    const tol = Math.max(1, r.renderedSize * 0.45);
    let found: Bucket | undefined;
    for (let i = buckets.length - 1; i >= 0 && i >= buckets.length - 200; i--) {
      const b = buckets[i];
      if (b.angle === angle && Math.abs(b.baseline - baseline) < Math.max(tol, b.size * 0.45)) {
        found = b;
        break;
      }
    }
    if (found) {
      found.runs.push(r);
      found.size = Math.max(found.size, r.renderedSize);
    } else buckets.push({ angle, dirX: r.dir.x, dirY: r.dir.y, baseline, size: r.renderedSize, runs: [r] });
  }
  const lines: TextLine[] = [];
  for (const b of buckets) {
    // Split one geometric baseline into separate lines at wide gaps (columns, table cells).
    const along = (x: number, y: number): number => b.dirX * x + b.dirY * y;
    type G = { g: TextRun['glyphs'][number]; run: TextRun; s: number };
    const glyphs: G[] = [];
    for (const r of b.runs) for (const g of r.glyphs) glyphs.push({ g, run: r, s: along(g.x, g.y) });
    glyphs.sort((p, q) => p.s - q.s);
    let cur: G[] = [];
    const flush = (): void => {
      if (cur.length) lines.push(makeLine(cur, b.angle, b.baseline));
      cur = [];
    };
    for (let i = 0; i < glyphs.length; i++) {
      const gl = glyphs[i];
      if (cur.length) {
        const prev = cur[cur.length - 1];
        const gap = gl.s - (prev.s + prev.g.adv);
        if (gap > b.size * 2.5) flush();
      }
      cur.push(gl);
    }
    flush();
  }
  return lines;
}

function makeLine(glyphs: Array<{ g: TextRun['glyphs'][number]; run: TextRun; s: number }>, angle: number, baseline: number): TextLine {
  const words: TextWord[] = [];
  let text = '';
  let chars: TextChar[] = [];
  let wText = '';
  let wRect: Rect | null = null;
  let wRun: TextRun | null = null;
  const flushWord = (): void => {
    if (wText && wRect && wRun) words.push({ text: wText, rect: wRect, run: wRun });
    wText = '';
    wRect = null;
    wRun = null;
  };
  const runs = new Set<TextRun>();
  let rect: Rect | null = null;
  let prevEnd = Infinity;
  const size = Math.max(...glyphs.map((g) => g.run.renderedSize));
  for (const { g, run, s } of glyphs) {
    runs.add(run);
    rect = rect ? rectUnion(rect, g.rect) : g.rect;
    if (prevEnd !== Infinity && s - prevEnd > size * 0.18 && !text.endsWith(' ')) {
      // Positional gap wide enough to read as a space even though no space glyph exists.
      flushWord();
      text += ' ';
      chars.push({ ch: ' ', run, glyph: null });
    }
    if (g.isSpace) {
      flushWord();
      if (!text.endsWith(' ')) {
        text += ' ';
        chars.push({ ch: ' ', run, glyph: g });
      }
    } else {
      text += g.text;
      for (const unit of g.text.split('')) chars.push({ ch: unit, run, glyph: g });
      wText += g.text;
      wRect = wRect ? rectUnion(wRect, g.rect) : g.rect;
      wRun = wRun ?? run;
    }
    prevEnd = s + g.adv;
  }
  flushWord();
  // Keep the logical order for right-to-left scripts, which geometry reverses.
  if (isRtl(text)) {
    text = [...words].reverse().map((w) => [...w.text].reverse().join('')).join(' ');
    chars = text.split('').map((ch) => ({ ch, run: glyphs[0].run, glyph: null }));
  }
  const first = glyphs[0].run;
  const lead = text.length - text.trimStart().length;
  const trimmed = text.trim();
  return {
    text: trimmed,
    rect: rect!,
    runs: [...runs],
    words,
    chars: chars.slice(lead, lead + trimmed.length),
    glyphs: glyphs.map(({ g, run }) => ({ g, run })),
    baseline,
    fontSize: size,
    fontName: first.font.displayName,
    bold: first.font.isBold || first.renderMode === 2,
    italic: first.font.isItalic,
    angle,
  };
}

/** Median of a numeric list, used for line pitch and font size. */
function median(v: number[]): number {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  return s[s.length >> 1];
}

/** The size carrying the most characters: unlike a per-line median, one heading cannot outvote a paragraph. */
function dominantSize(lines: TextLine[]): number {
  const weight = new Map<number, number>();
  for (const l of lines) {
    const k = Math.round(l.fontSize * 2) / 2;
    weight.set(k, (weight.get(k) ?? 0) + l.text.length);
  }
  let best = 0;
  let bestW = -1;
  for (const [k, w] of weight) {
    if (w > bestW) {
      best = k;
      bestW = w;
    }
  }
  return best;
}

/** Groups lines into blocks with an XY-cut so that multi-column pages read correctly. */
export function buildBlocks(lines: TextLine[], pageWidth: number, pageHeight: number): TextBlock[] {
  const horizontal = lines.filter((l) => l.text.length > 0);
  if (!horizontal.length) return [];
  const bodySize = dominantSize(horizontal) || 12;

  const xyCut = (group: TextLine[], column: number): TextBlock[] => {
    if (group.length <= 1) return group.length ? paragraphs(group, column, bodySize) : [];
    const cutV = bestGap(group, 'x', Math.max(bodySize * 1.2, pageWidth * 0.018));
    const cutH = bestGap(group, 'y', bodySize * 2.2);
    if (cutH && (!cutV || cutH.size >= cutV.size)) {
      const above = group.filter((l) => (l.rect.y0 + l.rect.y1) / 2 >= cutH.at);
      const below = group.filter((l) => (l.rect.y0 + l.rect.y1) / 2 < cutH.at);
      if (above.length && below.length) return [...xyCut(above, column), ...xyCut(below, column)];
    }
    if (cutV) {
      const left = group.filter((l) => (l.rect.x0 + l.rect.x1) / 2 < cutV.at);
      const right = group.filter((l) => (l.rect.x0 + l.rect.x1) / 2 >= cutV.at);
      if (left.length && right.length) return [...xyCut(left, column), ...xyCut(right, column + 1)];
    }
    return paragraphs(group, column, bodySize);
  };
  const blocks = xyCut(horizontal, 0);
  // Page furniture: short lines repeating the top and bottom margins.
  for (const b of blocks) {
    if (b.lines.length <= 2 && b.rect.y0 > pageHeight * 0.93) b.role = 'header';
    else if (b.lines.length <= 2 && b.rect.y1 < pageHeight * 0.07) b.role = 'footer';
  }
  return blocks;
}

function bestGap(lines: TextLine[], axis: 'x' | 'y', minGap: number): { at: number; size: number } | null {
  const spans = lines.map((l) => (axis === 'x' ? [l.rect.x0, l.rect.x1] : [l.rect.y0, l.rect.y1])).sort((a, b) => a[0] - b[0]);
  let reach = spans[0][1];
  let best: { at: number; size: number } | null = null;
  for (let i = 1; i < spans.length; i++) {
    const gap = spans[i][0] - reach;
    if (gap >= minGap && (!best || gap > best.size)) best = { at: reach + gap / 2, size: gap };
    reach = Math.max(reach, spans[i][1]);
  }
  return best;
}

function paragraphs(lines: TextLine[], column: number, bodySize: number): TextBlock[] {
  const sorted = [...lines].sort((a, b) => b.rect.y1 - a.rect.y1 || a.rect.x0 - b.rect.x0);
  const out: TextBlock[] = [];
  let cur: TextLine[] = [];
  const finish = (): void => {
    if (!cur.length) return;
    let rect = cur[0].rect;
    for (const l of cur) rect = rectUnion(rect, l.rect);
    const text = cur.map((l) => l.text).join(' ');
    const size = median(cur.map((l) => l.fontSize));
    let role: TextBlock['role'] = 'paragraph';
    let level: number | undefined;
    const short = cur.length <= 2 && text.length < 120 && !/[.;:,]$/.test(text);
    if (short && size >= bodySize * 1.5) {
      role = 'heading';
      level = 1;
    } else if (short && size >= bodySize * 1.2) {
      role = 'heading';
      level = 2;
    } else if (short && size >= bodySize * 1.02 && cur[0].bold) {
      role = 'heading';
      level = 3;
    } else if (cur.length <= 6 && LIST_MARKER.test(text)) {
      role = 'list';
    } else if (/^(figure|fig\.|table)\s+\d/i.test(text) && text.length < 200) {
      role = 'caption';
    }
    out.push({ lines: cur, rect, text, column, role, level });
    cur = [];
  };
  for (const l of sorted) {
    if (cur.length) {
      const prev = cur[cur.length - 1];
      const pitch = prev.rect.y0 - l.rect.y0;
      const sameSize = Math.abs(prev.fontSize - l.fontSize) < 1.5;
      const bullet = /^(•|‣|◦|⁃|∙|-|\*|\d{1,3}[.)])\s/.test(l.text);
      const gapped = prev.rect.y0 - l.rect.y1 > l.fontSize * 0.7;
      const indented = l.rect.x0 - prev.rect.x0 > l.fontSize * 1.2 && prev.rect.x1 - prev.rect.x0 > l.rect.x1 - l.rect.x0;
      const headingLike = prev.fontSize > l.fontSize * 1.15 || prev.bold !== l.bold;
      if (!sameSize || gapped || bullet || indented || headingLike || pitch > l.fontSize * 2) finish();
    }
    cur.push(l);
  }
  finish();
  return out;
}

export function extractPageText(doc: PdfDocument, page: PdfDict, pageIndex = 0): PageText {
  const tree = pagesOf(doc);
  const content = analyzePage(doc, page);
  const crop = tree.cropBox(page);
  const lines = buildLines(content.texts);
  const width = crop.x1 - crop.x0;
  const height = crop.y1 - crop.y0;
  const shifted = lines.filter((l) => Math.abs(l.angle) < 2 || Math.abs(Math.abs(l.angle) - 180) < 2);
  const blocks = buildBlocks(shifted, width, height);
  const rotated = lines.filter((l) => !shifted.includes(l));
  for (const r of rotated) {
    blocks.push({ lines: [r], rect: r.rect, text: r.text, column: 0, role: 'paragraph' });
  }
  const body = blocks.map((b) => b.text).join('\n\n');
  return { pageIndex, width, height, runs: content.texts, lines, blocks, text: body };
}

export function extractDocumentText(doc: PdfDocument, pages?: number[]): PageText[] {
  const tree = pagesOf(doc);
  const list = pages ?? tree.list().map((_, i) => i);
  return list.map((i) => extractPageText(doc, tree.page(i).dict, i));
}

/** The words a text mark covers, in reading order. Quad points come in eights, as annotations hold them. */
export function extractTextInQuads(doc: PdfDocument, page: PdfDict, pageIndex: number, quads: number[]): string {
  const boxes: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  for (let i = 0; i + 8 <= quads.length; i += 8) {
    const xs = [quads[i], quads[i + 2], quads[i + 4], quads[i + 6]];
    const ys = [quads[i + 1], quads[i + 3], quads[i + 5], quads[i + 7]];
    boxes.push({ x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) });
  }
  const words: string[] = [];
  for (const line of extractPageText(doc, page, pageIndex).lines) {
    for (const w of line.words) {
      const cx = (w.rect.x0 + w.rect.x1) / 2;
      const cy = (w.rect.y0 + w.rect.y1) / 2;
      if (boxes.some((b) => cx >= b.x0 && cx <= b.x1 && cy >= b.y0 && cy <= b.y1)) words.push(w.text);
    }
  }
  return words.join(' ').trim();
}
