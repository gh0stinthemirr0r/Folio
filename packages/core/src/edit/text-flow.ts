// Text editing: what a person sees as paragraphs in a block, and what a change does to them. A change rewrites as little
// as it can. Lines it does not touch keep their glyphs and kerning, and move only when what is above them grows or shrinks.
import type { PdfDocument } from '../document';
import { colorOp, hexString } from '../annots/appearance';
import { ContentItem, PageContent, PaintColor, PathItem, TextRun, analyzePage } from '../content/interpreter';
import { ContentOp, parseContentStream } from '../content/parser';
import { FontHandle, fontsOf } from '../fonts/embed';
import { Matrix, Rect, invert, mul, rectUnion, translate } from '../geometry';
import { PdfDict, formatNumber as fmt, isName } from '../objects';
import { pagesOf } from '../pages';
import { TextBlock, TextChar, TextLine, buildBlocks, buildLines } from '../text/extract';
import { GlyphFate, PageRewriter, itemId, textOpWithFates } from './rewrite';
import { addExtGState, addFontResource } from './stamping';

type Rgb = [number, number, number];
type Align = 'left' | 'center' | 'right' | 'justify';

export type ListKind = 'bullet' | 'number' | 'letter' | 'roman';

export interface EditableParagraph {
  text: string;
  /** Room above it, beyond the usual distance between lines. */
  spaceBefore: number;
  /** Its left edge, from the left of the block. */
  indent: number;
  /** How much further in its first line starts. */
  firstIndent: number;
  list?: { kind: ListKind; marker: string; hang: number };
}

/** A stretch of a block's text that looks the same throughout. Offsets are into the block's text. */
export interface EditableSpan {
  from: number;
  to: number;
  fontName: string;
  fontSize: number;
  bold: boolean;
  italic: boolean;
  color: Rgb;
  rise: number;
}

export interface EditableTextBlock {
  id: string;
  kind: 'text';
  rect: Rect;
  /** Paragraphs, one to a line. Lines that wrapped on the page are joined, so that text flows when it changes. */
  text: string;
  paragraphs: EditableParagraph[];
  spans: EditableSpan[];
  lines: Array<{ text: string; rect: Rect; baseline: number; x: number }>;
  fontName: string;
  fontSize: number;
  bold: boolean;
  italic: boolean;
  color: Rgb;
  lineHeight: number;
  align: Align;
  angle: number;
  role: TextBlock['role'];
  /** Whether the embedded font can draw any new text, or edits will swap fonts. */
  fontEmbedded: boolean;
}

export interface EditableObject {
  id: string;
  kind: 'image' | 'path' | 'shading' | 'form';
  rect: Rect;
  pixelWidth?: number;
  pixelHeight?: number;
  ppi?: number;
  fill?: Rgb | null;
  stroke?: Rgb | null;
}

export interface PageEditModel {
  pageIndex: number;
  blocks: EditableTextBlock[];
  objects: EditableObject[];
}

export interface TextStyleChange {
  fontFamily?: string;
  fontSize?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  superscript?: boolean;
  subscript?: boolean;
  color?: Rgb;
}

/** A change of look for part of the new text. Offsets are into the text given with it. */
export interface TextStyleSpan extends TextStyleChange {
  from: number;
  to: number;
}

export interface TextEdit extends TextStyleChange {
  text: string;
  spans?: TextStyleSpan[];
  align?: Align;
  lineHeight?: number;
  paragraphSpacing?: number;
  characterSpacing?: number;
  horizontalScale?: number;
  /** Bulleted or numbered list formatting, or 'none' to take it off. */
  list?: ListKind | 'none';
  listMarker?: string;
  listStart?: number;
  leftIndent?: number;
  firstLineIndent?: number;
  rightIndent?: number;
  /** New block position: when moved or resized. */
  rect?: Rect;
  /** Blocks, in order, that text runs on into when it no longer fits. Their own text follows it. */
  flowInto?: string[];
  /** Moves what is below the block, in its column, by as much as the block grows or shrinks. */
  pushBelow?: boolean;
}

export interface TextEditResult {
  ok: boolean;
  /** Lines of text the block now has. */
  lines: number;
  /** Of those, how many were written anew. The rest are the original glyphs. */
  rewritten: number;
  /** Other blocks and objects moved to make room. */
  moved: number;
  /** Points past the foot of the page that the text now runs. */
  overflow: number;
  /** Blocks below that it now runs into. */
  overlaps: number;
  /** Fonts from the document that could not draw all of the new text, which came from another font instead. */
  replacedFonts: string[];
  /** Characters that no font to hand could draw. */
  missing: string[];
}

// ------------------------------------------------------------------ reading

interface SourceChar extends TextChar {
  /** How far off the baseline of its line, in points. */
  rise: number;
}

interface OldLine {
  source: TextLine;
  text: string;
  chars: SourceChar[];
  /** Pen position at its start and end. */
  x: number;
  end: number;
  baseline: number;
  size: number;
  /** Where it lies in the text of its block. */
  start: number;
  stop: number;
}

interface Marker {
  kind: ListKind;
  text: string;
  /** Characters to where the text after it starts. */
  length: number;
  /** Points from the marker to the text beside it. */
  hang: number;
}

interface OldParagraph {
  start: number;
  stop: number;
  lines: OldLine[];
  spaceBefore: number;
  indent: number;
  firstIndent: number;
  marker: Marker | null;
}

interface ReadBlock {
  id: string;
  block: TextBlock;
  lines: OldLine[];
  paragraphs: OldParagraph[];
  text: string;
  chars: SourceChar[];
  left: number;
  right: number;
  align: Align;
  lineHeight: number;
  angle: number;
}

interface PageRead {
  index: number;
  dict: PdfDict;
  content: PageContent;
  blocks: ReadBlock[];
  crop: Rect;
}

const MARKER = /^(?:([•‣◦⁃∙▪■□●○–—*-])|(\d{1,3}[.)])|([ivxlcIVXLC]{2,6}[.)])|([a-zA-Z][.)]))([ \t]+)/;
const CJK = /[　-〿぀-ヿ㐀-鿿가-힯豈-﫿]/;

function blockId(pageIndex: number, b: TextBlock): string {
  const r = b.rect;
  return `b${pageIndex}:${Math.round(r.x0)}:${Math.round(r.y1)}:${b.lines.length}:${b.text.length}`;
}

function detectAlign(b: TextBlock, crop: Rect): Align {
  if (b.lines.length < 2) {
    // A single line can say only that it sits in the middle of the page, away from both margins.
    const before = b.rect.x0 - crop.x0;
    const after = crop.x1 - b.rect.x1;
    return Math.abs(before - after) < 1.5 && before > (crop.x1 - crop.x0) * 0.12 ? 'center' : 'left';
  }
  const left = b.lines.map((l) => l.rect.x0);
  const right = b.lines.map((l) => l.rect.x1);
  const spread = (v: number[]): number => Math.max(...v) - Math.min(...v);
  const size = b.lines[0].fontSize || 10;
  const body = b.lines.slice(0, -1);
  const leftTight = spread(left) < size * 0.4;
  const rightTight = spread(right) < size * 0.4;
  const centers = b.lines.map((l) => (l.rect.x0 + l.rect.x1) / 2);
  if (leftTight && spread(body.map((l) => l.rect.x1)) < size * 0.4 && body.length >= 2) return 'justify';
  if (leftTight) return 'left';
  if (rightTight) return 'right';
  if (spread(centers) < size * 0.5) return 'center';
  return 'left';
}

function readLine(l: TextLine): OldLine {
  // Most of a line's glyphs sit on its baseline. Those that do not are raised or lowered.
  const tally = new Map<number, { y: number; n: number }>();
  for (const { g } of l.glyphs) {
    const k = Math.round(g.y * 10);
    const t = tally.get(k);
    if (t) t.n++;
    else tally.set(k, { y: g.y, n: 1 });
  }
  let baseline = l.glyphs[0]?.g.y ?? l.baseline;
  let most = 0;
  for (const t of tally.values()) {
    if (t.n > most) {
      most = t.n;
      baseline = t.y;
    }
  }
  const horizontal = Math.abs(l.angle) < 2;
  if (!horizontal) baseline = l.glyphs[0]?.g.y ?? baseline;
  const riseOf = (y: number): number => (horizontal ? Math.round((y - baseline) * 100) / 100 : 0);
  const chars: SourceChar[] = [];
  const listed = new Set(l.chars.map((c) => c.glyph));
  const rtl = l.chars.length > 0 && l.chars.every((c) => !c.glyph);
  // A glyph with no character behind it stands for itself, so that it survives when the text around it moves.
  let next = 0;
  for (const { g, run } of rtl ? [] : l.glyphs) {
    while (next < l.chars.length && !l.chars[next].glyph) {
      chars.push({ ...l.chars[next], rise: 0 });
      next++;
    }
    if (listed.has(g)) {
      const units = g.text.split('');
      if (units.length === 1) run.font.learn(g.text, g.code);
      while (next < l.chars.length && l.chars[next].glyph === g) {
        chars.push({ ...l.chars[next], rise: riseOf(g.y) });
        next++;
      }
    } else if (!g.isSpace && !g.text.trim() && next > 0 && next < l.chars.length) {
      const stand = String.fromCharCode(0xe000 + (g.code & 0x17ff));
      run.font.learn(stand, g.code);
      chars.push({ ch: stand, run, glyph: g, rise: riseOf(g.y) });
    }
  }
  if (rtl) for (const c of l.chars) chars.push({ ...c, rise: 0 });
  else for (; next < l.chars.length; next++) chars.push({ ...l.chars[next], rise: 0 });
  const last = l.glyphs[l.glyphs.length - 1];
  return {
    source: l,
    text: chars.map((c) => c.ch).join(''),
    chars,
    x: l.glyphs[0]?.g.x ?? l.rect.x0,
    end: horizontal && last ? last.g.x + last.g.adv : l.rect.x1,
    baseline,
    size: l.fontSize,
    start: 0,
    stop: 0,
  };
}

function markerIn(text: string): { kind: ListKind; text: string; length: number } | null {
  const m = MARKER.exec(text);
  if (!m) return null;
  const kind: ListKind = m[1] ? 'bullet' : m[2] ? 'number' : m[3] ? 'roman' : 'letter';
  return { kind, text: m[1] ?? m[2] ?? m[3] ?? m[4], length: m[0].length };
}

function readBlock(pageIndex: number, b: TextBlock, crop: Rect, vocabulary: Set<string>): ReadBlock {
  const lines = b.lines.map(readLine);
  const left = Math.min(...lines.map((l) => l.x));
  const right = Math.max(...lines.map((l) => l.end));
  const align = detectAlign(b, crop);
  const pitches: number[] = [];
  for (let i = 1; i < lines.length; i++) pitches.push(Math.abs(lines[i - 1].baseline - lines[i].baseline));
  const lineHeight = pitches.length ? [...pitches].sort((p, q) => p - q)[pitches.length >> 1] : lines[0].size * 1.2;

  // A line wrapped if the first word of the next would not have fit beside it.
  const wrapped = (a: OldLine, c: OldLine): boolean => {
    if (!c.source.words.length || MARKER.test(`${c.text} `)) return false;
    if (Math.abs(a.size - c.size) > 1.5 || a.baseline - c.baseline > lineHeight * 1.4 + 0.5) return false;
    const word = c.source.words[0].rect;
    const room = align === 'center' ? right - left - (a.end - a.x) : right - a.end;
    return word.x1 - word.x0 + a.size * 0.2 > room + 0.5;
  };
  const brokenWord = (a: OldLine, c: OldLine): boolean => {
    const end = /(\p{L}+)-$/u.exec(a.text);
    const start = /^(\p{Ll}+)/u.exec(c.text);
    if (!end || !start) return false;
    const whole = end[1] + start[1];
    // A compound stays one when the page shows it so, or uses its parts by themselves and not the word they would make.
    if (vocabulary.has(`${end[1]}-${start[1]}`.toLowerCase())) return false;
    return vocabulary.has(whole.toLowerCase()) || !(vocabulary.has(end[1].toLowerCase()) && vocabulary.has(start[1].toLowerCase()));
  };

  const paragraphs: OldParagraph[] = [];
  let text = '';
  const chars: SourceChar[] = [];
  const add = (c: SourceChar): void => {
    text += c.ch;
    chars.push(c);
  };
  let current: OldParagraph | null = null;
  lines.forEach((line, i) => {
    const prev = lines[i - 1];
    const lastRun = chars[chars.length - 1]?.run ?? line.chars[0]?.run ?? b.lines[0].runs[0];
    if (prev && current && wrapped(prev, line)) {
      if (brokenWord(prev, line)) {
        text = text.slice(0, -1);
        chars.pop();
        prev.stop = text.length;
      } else if (!/\p{L}-$/u.test(prev.text) && !(CJK.test(prev.text.slice(-1)) && CJK.test(line.text.charAt(0)))) {
        add({ ch: ' ', run: lastRun, glyph: null, rise: 0 });
      }
    } else {
      if (prev) add({ ch: '\n', run: lastRun, glyph: null, rise: 0 });
      current = { start: text.length, stop: text.length, lines: [], spaceBefore: 0, indent: 0, firstIndent: 0, marker: null };
      paragraphs.push(current);
    }
    line.start = text.length;
    for (const c of line.chars) add(c);
    line.stop = text.length;
    current!.lines.push(line);
    current!.stop = text.length;
  });
  paragraphs.forEach((p, i) => {
    const [first, second] = p.lines;
    const found = markerIn(text.slice(p.start, p.stop));
    if (found) {
      const beside = second ? second.x - first.x : (first.source.words[found.text.includes(' ') ? 2 : 1]?.rect.x0 ?? first.x) - first.x;
      p.marker = { ...found, hang: Math.max(beside, 0) };
      p.indent = first.x - left;
    } else {
      p.indent = (second ?? first).x - left;
      p.firstIndent = first.x - (second ?? first).x;
    }
    if (i) {
      const before = paragraphs[i - 1].lines[paragraphs[i - 1].lines.length - 1];
      const extra = before.baseline - first.baseline - lineHeight;
      p.spaceBefore = extra > 0.5 ? extra : 0;
    }
  });
  return { id: blockId(pageIndex, b), block: b, lines, paragraphs, text, chars, left, right, align, lineHeight, angle: b.lines[0].angle };
}

/** The items of a list are blocks of their own to everything else, and one text to a person editing it. */
function joinLists(blocks: TextBlock[]): TextBlock[] {
  const out: TextBlock[] = [];
  for (const b of blocks) {
    const a = out[out.length - 1];
    if (a && a.column === b.column && markerIn(`${a.lines[0].text} `)) {
      const last = a.lines[a.lines.length - 1];
      const next = b.lines[0];
      const close = Math.abs(last.baseline - next.baseline) < next.fontSize * 2 && Math.abs(last.fontSize - next.fontSize) < 1;
      const beside = a.lines[0].words[1]?.rect.x0 ?? Infinity;
      const item = !!markerIn(`${next.text} `) && Math.abs(next.rect.x0 - a.lines[0].rect.x0) < 1;
      const hanging = Math.abs(next.rect.x0 - beside) < 1 || (a.lines.length > 1 && Math.abs(next.rect.x0 - a.lines[1].rect.x0) < 1);
      if (close && (item || hanging)) {
        out[out.length - 1] = { ...a, lines: [...a.lines, ...b.lines], rect: rectUnion(a.rect, b.rect), text: `${a.text} ${b.text}`, role: 'list' };
        continue;
      }
    }
    out.push(b);
  }
  return out;
}

function readPage(doc: PdfDocument, pageIndex: number): PageRead {
  const tree = pagesOf(doc);
  const dict = tree.page(pageIndex).dict;
  const content = analyzePage(doc, dict);
  const crop = tree.cropBox(dict);
  const lines = buildLines(content.texts);
  const horizontal = lines.filter((l) => Math.abs(l.angle) < 2);
  const blocks = joinLists(buildBlocks(horizontal, crop.x1 - crop.x0, crop.y1 - crop.y0));
  for (const l of lines) {
    if (Math.abs(l.angle) >= 2) blocks.push({ lines: [l], rect: l.rect, text: l.text, column: 0, role: 'paragraph' });
  }
  const vocabulary = new Set<string>();
  for (const l of lines) for (const w of l.words) vocabulary.add(w.text.toLowerCase());
  return { index: pageIndex, dict, content, crop, blocks: blocks.map((b) => readBlock(pageIndex, b, crop, vocabulary)) };
}

const isBold = (run: TextRun): boolean => run.font.isBold || run.renderMode === 2;

function spansOf(b: ReadBlock): EditableSpan[] {
  const out: EditableSpan[] = [];
  b.chars.forEach((c, i) => {
    const span = out[out.length - 1];
    const size = Math.round(c.run.renderedSize * 100) / 100;
    if (span && span.fontName === c.run.font.displayName && span.fontSize === size && span.rise === c.rise && span.color.join() === c.run.fill.rgb.join()) {
      span.to = i + 1;
      return;
    }
    if (span && (c.ch === ' ' || c.ch === '\n')) {
      span.to = i + 1;
      return;
    }
    out.push({ from: i, to: i + 1, fontName: c.run.font.displayName, fontSize: size, bold: isBold(c.run), italic: c.run.font.isItalic, color: c.run.fill.rgb, rise: c.rise });
  });
  return out;
}

/** Everything the Edit PDF tool shows as selectable on a page. */
export function buildEditModel(doc: PdfDocument, pageIndex: number): PageEditModel {
  const read = readPage(doc, pageIndex);
  const model: PageEditModel = { pageIndex, blocks: [], objects: [] };
  for (const r of read.blocks) {
    const first = r.block.lines[0];
    const run = first.runs[0];
    model.blocks.push({
      id: r.id,
      kind: 'text',
      rect: r.block.rect,
      text: r.text,
      paragraphs: r.paragraphs.map((p) => ({
        text: r.text.slice(p.start, p.stop),
        spaceBefore: p.spaceBefore,
        indent: p.indent,
        firstIndent: p.firstIndent,
        list: p.marker ? { kind: p.marker.kind, marker: p.marker.text, hang: p.marker.hang } : undefined,
      })),
      spans: spansOf(r),
      lines: r.lines.map((l) => ({ text: l.text, rect: l.source.rect, baseline: l.baseline, x: l.source.rect.x0 })),
      fontName: first.fontName,
      fontSize: Math.round(first.fontSize * 100) / 100,
      bold: first.bold,
      italic: first.italic,
      color: run.fill.rgb,
      lineHeight: r.lineHeight,
      align: r.align,
      angle: first.angle,
      role: r.block.role,
      fontEmbedded: run.font.embedded,
    });
  }
  for (const it of read.content.items) {
    if (it.kind === 'image') {
      model.objects.push({ id: itemId(it), kind: 'image', rect: it.bbox, pixelWidth: it.pixelWidth, pixelHeight: it.pixelHeight, ppi: Math.round(it.effectivePpi) });
    } else if (it.kind === 'path') {
      model.objects.push({ id: itemId(it), kind: 'path', rect: it.bbox, fill: it.fill ? it.fillColor.rgb : null, stroke: it.stroke ? it.strokeColor.rgb : null });
    } else if (it.kind === 'shading' && it.bbox) {
      model.objects.push({ id: itemId(it), kind: 'shading', rect: it.bbox });
    }
  }
  return model;
}

// ------------------------------------------------------------------ what text looks like

interface Look {
  key: string;
  family: string;
  size: number;
  bold: boolean;
  italic: boolean;
  /** The color as it was, if it has not changed, so that what is not RGB stays what it was. */
  paint: PaintColor | null;
  color: Rgb;
  stroke: { paint: PaintColor; width: number } | null;
  underline: boolean;
  strike: boolean;
  rise: number;
  charSpace: number;
  wordSpace: number;
  scale: number;
  mode: number;
  /** The run whose font it can draw with, when the font has not changed. */
  run: TextRun | null;
  alpha: number;
}

function keyed(l: Omit<Look, 'key'>): Look {
  const key = [l.family, l.size, l.bold, l.italic, l.color.join(), l.paint?.comps.join() ?? '', l.underline, l.strike, l.rise, l.charSpace, l.wordSpace, l.scale, l.mode, l.run?.fontKey ?? '', l.run?.scope.id ?? '', l.alpha].join('|');
  return { ...l, key };
}

function lookOfRun(run: TextRun, rise: number): Look {
  const gs = run.state;
  const fs = gs.fontSize || 1;
  const th = gs.hScale || 1;
  const across = Math.hypot(run.trm[2], run.trm[3]);
  const along = Math.hypot(run.trm[0], run.trm[1]);
  const scale = across ? Math.round((along / across) * 1000) / 10 : 100;
  const unit = along / (fs * th) / (scale / 100 || 1);
  const stroked = run.renderMode === 1 || run.renderMode === 2;
  return keyed({
    family: run.font.displayName,
    size: Math.round(run.renderedSize * 1000) / 1000,
    bold: isBold(run),
    italic: run.font.isItalic,
    paint: run.fill.pattern ? null : run.fill,
    color: run.fill.rgb,
    stroke: stroked ? { paint: run.stroke, width: gs.lineWidth * Math.sqrt(Math.abs(gs.ctm[0] * gs.ctm[3] - gs.ctm[1] * gs.ctm[2])) } : null,
    underline: false,
    strike: false,
    rise,
    charSpace: gs.charSpace * unit,
    wordSpace: gs.wordSpace * unit,
    scale,
    mode: stroked ? run.renderMode : 0,
    run,
    alpha: run.alpha,
  });
}

function changedLook(look: Look, c: TextStyleChange): Look {
  const out: Omit<Look, 'key'> = { ...look };
  if (c.fontFamily && c.fontFamily !== look.family) {
    out.family = c.fontFamily;
    out.run = null;
  }
  if (c.bold !== undefined && c.bold !== look.bold) {
    out.bold = c.bold;
    out.run = null;
    if (!c.bold && out.mode === 2) out.mode = 0;
  }
  if (c.italic !== undefined && c.italic !== look.italic) {
    out.italic = c.italic;
    out.run = null;
  }
  if (c.fontSize !== undefined) out.size = c.fontSize;
  if (c.color) {
    out.color = c.color;
    out.paint = null;
  }
  if (c.underline !== undefined) out.underline = c.underline;
  if (c.strike !== undefined) out.strike = c.strike;
  if (c.superscript) {
    out.rise = out.size * 0.33;
    out.size *= 0.7;
  } else if (c.subscript) {
    out.rise = -out.size * 0.15;
    out.size *= 0.7;
  } else if (c.superscript === false || c.subscript === false) {
    out.rise = 0;
  }
  return keyed(out);
}

interface Face {
  source: TextRun | null;
  handle: FontHandle | null;
  hasSpace: boolean;
  width(text: string, size: number): number;
  hex(text: string): string;
  ascent: number;
}

class Faces {
  private reused = new Map<string, Face>();
  private names = new Map<PdfDict, Map<string, string>>();
  readonly replaced = new Set<string>();
  readonly missing = new Set<string>();

  constructor(private doc: PdfDocument) {}

  of(look: Look, text: string): Face {
    const run = look.run;
    const glyphs = text.replace(/ /g, '');
    if (run && run.font.canEncode(glyphs)) {
      const key = `${run.scope.id}/${run.fontKey}`;
      let face = this.reused.get(key);
      if (!face) {
        const f = run.font;
        face = {
          source: run,
          handle: null,
          hasSpace: f.canEncode(' '),
          width: (s, size) => (f.widthOfText(s) * size) / 1000,
          hex: (s) => `<${[...(f.encode(s) ?? new Uint8Array(0))].map((x) => x.toString(16).padStart(2, '0')).join('')}>`,
          ascent: f.ascent || 800,
        };
        this.reused.set(key, face);
      }
      return face;
    }
    if (run) this.replaced.add(run.font.displayName);
    const handle = this.other(look, text);
    if (!handle.canDisplay(text.replace(/\s/g, ''))) {
      for (const ch of text) if (ch.trim() && !handle.canDisplay(ch)) this.missing.add(ch);
    }
    return { source: null, handle, hasSpace: true, width: (s, size) => handle.widthOf(s, size), hex: (s) => hexString(handle.encodeString(s)), ascent: handle.ascent };
  }

  private other(look: Look, text: string): FontHandle {
    return fontsOf(this.doc).forText(look.family, text, { bold: look.bold, italic: look.italic });
  }

  /**
   * Splits text by which font draws it. The document's own font draws what it can. A word it cannot draw goes whole to
   * another font, unless that font cannot draw it either, when only the characters the document's font lacks do.
   */
  split(look: Look, text: string): string[] {
    const font = look.run?.font;
    if (!font) return text ? [text] : [];
    const out: string[] = [];
    let group = '';
    let able: boolean | null = null;
    const add = (part: string, can: boolean): void => {
      if (able !== null && can !== able && group) {
        out.push(group);
        group = '';
      }
      able = can;
      group += part;
    };
    for (const word of text.split(/( +)/)) {
      if (!word) continue;
      if (word[0] === ' ') {
        group += word;
        continue;
      }
      if (font.canEncode(word)) {
        add(word, true);
        continue;
      }
      if (this.other(look, word).canDisplay(word)) {
        add(word, false);
        continue;
      }
      for (const ch of word) add(ch, font.canEncode(ch));
    }
    if (group) out.push(group);
    return out;
  }

  /** The name of a face's font in the resources of a page, adding it there if need be. */
  resource(face: Face, page: PdfDict): string {
    if (face.handle) return addFontResource(this.doc, page, face.handle);
    const run = face.source!;
    let names = this.names.get(page);
    if (!names) {
      names = new Map();
      this.names.set(page, names);
    }
    const key = `${run.scope.id}/${run.fontKey}`;
    let name = names.get(key);
    if (!name) {
      name = this.reuseResource(page, run);
      names.set(key, name);
    }
    return name;
  }

  private reuseResource(page: PdfDict, run: TextRun): string {
    const res = pagesOf(this.doc).resources(page);
    let fonts = this.doc.dictOf(res.get('Font'));
    if (!fonts) {
      fonts = new PdfDict();
      res.set('Font', fonts);
    }
    const source = this.doc.dictOf(run.scope.resources.get('Font'))?.get(run.fontKey);
    if (source === undefined) throw new Error('A font of this page could not be found');
    const existing = fonts.get(run.fontKey);
    if (existing === source) return run.fontKey;
    if (existing === undefined) {
      fonts.set(run.fontKey, source);
      return run.fontKey;
    }
    let i = fonts.size;
    while (fonts.has(`Re${i}`)) i++;
    fonts.set(`Re${i}`, source);
    return `Re${i}`;
  }
}

// ------------------------------------------------------------------ comparing old text with new

/** For each place in the new text, the place in the old text it came from, or -1 where it is new. */
function alignText(old: string, next: string): Int32Array {
  const map = new Int32Array(next.length).fill(-1);
  let head = 0;
  while (head < old.length && head < next.length && old[head] === next[head]) {
    map[head] = head;
    head++;
  }
  let tail = 0;
  while (tail < old.length - head && tail < next.length - head && old[old.length - 1 - tail] === next[next.length - 1 - tail]) {
    map[next.length - 1 - tail] = old.length - 1 - tail;
    tail++;
  }
  const n = old.length - head - tail;
  const m = next.length - head - tail;
  if (!n || !m || n * m > 4_000_000) return map;
  // Longest common subsequence of what lies between.
  const table = new Uint16Array((n + 1) * (m + 1));
  const at = (i: number, j: number): number => i * (m + 1) + j;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[at(i, j)] = old[head + i] === next[head + j] ? table[at(i + 1, j + 1)] + 1 : Math.max(table[at(i + 1, j)], table[at(i, j + 1)]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (old[head + i] === next[head + j]) {
      map[head + j] = head + i;
      i++;
      j++;
    } else if (table[at(i + 1, j)] >= table[at(i, j + 1)]) i++;
    else j++;
  }
  return map;
}

const letterOf = (n: number): string => {
  let s = '';
  for (let v = n; v > 0; v = Math.floor((v - 1) / 26)) s = String.fromCharCode(97 + ((v - 1) % 26)) + s;
  return s;
};

const romanOf = (n: number): string => {
  const parts: Array<[number, string]> = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
  let v = n;
  let s = '';
  for (const [value, name] of parts) {
    while (v >= value) {
      s += name;
      v -= value;
    }
  }
  return s;
};

function withList(text: string, e: TextEdit): string {
  if (!e.list) return text;
  let n = e.listStart ?? 1;
  return text.split(/\r?\n/).map((p) => {
    const bare = p.replace(MARKER, '');
    if (!bare.trim() || e.list === 'none') return bare;
    if (e.list === 'bullet') return `${e.listMarker ?? '•'} ${bare}`;
    if (e.list === 'number') return `${n++}. ${bare}`;
    if (e.list === 'letter') return `${letterOf(n++)}. ${bare}`;
    return `${romanOf(n++)}. ${bare}`;
  }).join('\n');
}

// ------------------------------------------------------------------ laying text out

interface Frame {
  page: PageRead;
  left: number;
  right: number;
  /** Baseline of the first line. */
  first: number;
  bottom: number;
}

interface Piece {
  text: string;
  look: Look;
  face: Face;
  width: number;
  /** Room with nothing drawn in it, from a tab or beside a list marker. */
  gap?: number;
}

interface PlacedLine {
  frame: Frame;
  x: number;
  y: number;
  pieces: Piece[];
  /** More room for each space, to justify the line. */
  stretch: number;
}

interface StoryLine {
  line: OldLine;
  start: number;
  stop: number;
  block: ReadBlock;
  page: PageRead;
}

interface Layout {
  frames: Frame[];
  text: string;
  looks: Look[];
  faces: Faces;
  align: Align;
  lineHeight: number;
  baseSize: number;
  angle: number;
  rightIndent: number;
  /** How a paragraph that starts at an offset of the new text should be set. */
  format(offset: number): { indent: number; firstIndent: number; spaceBefore: number; hang: number | null };
  /** An old line that can stay as it is if the text at this offset is what it says. */
  keep(offset: number): StoryLine | undefined;
  /** The old line before another, where there is one. */
  before(line: StoryLine): StoryLine | undefined;
  /** How far kept lines move sideways. */
  dx: number;
}

const piecesWidth = (look: Look, face: Face, text: string): number => {
  const spaces = text.split(' ').length - 1;
  const drawn = face.hasSpace ? text : text.replace(/ /g, '');
  const missing = face.hasSpace ? 0 : spaces * look.size * 0.28;
  return ((drawn ? face.width(drawn, look.size) : 0) + missing + look.charSpace * [...drawn].length + look.wordSpace * spaces) * (look.scale / 100);
};

function layOut(o: Layout): { placed: PlacedLine[]; kept: Map<OldLine, [number, number]> } {
  const { text, looks, faces, frames } = o;
  const placed: PlacedLine[] = [];
  const kept = new Map<OldLine, [number, number]>();

  const measure = (from: number, to: number): number => {
    let w = 0;
    let i = from;
    while (i < to) {
      let j = i + 1;
      while (j < to && looks[j].key === looks[i].key) j++;
      for (const part of faces.split(looks[i], text.slice(i, j))) w += piecesWidth(looks[i], faces.of(looks[i], part), part);
      i = j;
    }
    return w;
  };

  /** The next run of text that stays together on a line. */
  const tokenEnd = (i: number, end: number): number => {
    const c = text[i];
    if (c === ' ') {
      let j = i + 1;
      while (j < end && text[j] === ' ') j++;
      return j;
    }
    if (c === '\t') return i + 1;
    const unit = text.codePointAt(i)! > 0xffff ? 2 : 1;
    if (CJK.test(text.slice(i, i + unit))) return i + unit;
    let j = i + unit;
    while (j < end) {
      const d = text[j];
      if (d === ' ' || d === '\t' || CJK.test(d)) break;
      if (d === '-' && j + 1 < end && /\p{L}/u.test(text[j + 1])) return j + 1;
      j++;
    }
    return j;
  };

  const piecesOf = (from: number, to: number): Piece[] => {
    const out: Piece[] = [];
    let i = from;
    while (i < to) {
      if (text[i] === '\t') {
        i++;
        continue;
      }
      let j = i + 1;
      while (j < to && text[j] !== '\t' && looks[j].key === looks[i].key) j++;
      const look = looks[i];
      for (const group of faces.split(look, text.slice(i, j))) {
        const face = faces.of(look, group);
        out.push({ text: group, look, face, width: piecesWidth(look, face, group) });
      }
      i = j;
    }
    return out;
  };

  const tabStop = 36;
  let frameIndex = 0;
  let y: number | null = null;
  let last: StoryLine | null = null;
  let pos = 0;
  let paragraphStart = true;
  let format = o.format(0);
  let hangNow: number | null = null;

  for (;;) {
    const lineEnd = ((): number => {
      const k = text.indexOf('\n', pos);
      return k < 0 ? text.length : k;
    })();
    if (paragraphStart) {
      format = o.format(pos);
      hangNow = null;
    }
    const old = o.keep(pos);
    if (old) {
      const before = last && o.before(old) === last ? last : null;
      const prior = o.before(old);
      let at: number;
      if (y === null) at = frames[0].first;
      else if (before) at = y - (before.line.baseline - old.line.baseline);
      else if (prior) at = y - (prior.line.baseline - old.line.baseline);
      else at = y - o.lineHeight - format.spaceBefore;
      kept.set(old.line, [o.dx, at - old.line.baseline]);
      y = at;
      last = old;
      pos = pos + (old.stop - old.start);
      if (pos >= text.length) break;
      if (text[pos] === '\n') {
        pos++;
        paragraphStart = true;
      } else {
        while (text[pos] === ' ') pos++;
        paragraphStart = false;
      }
      continue;
    }

    // Which frame the line goes in.
    const size = looks[Math.min(pos, looks.length - 1)]?.size ?? o.baseSize;
    let nextY: number = y === null ? frames[0].first : y - o.lineHeight - (paragraphStart ? format.spaceBefore : 0);
    if (y !== null && frameIndex < frames.length - 1 && nextY - size * 0.2 < frames[frameIndex].bottom - 0.5) {
      frameIndex++;
      nextY = frames[frameIndex].first;
    }
    const frame = frames[frameIndex];
    const wrap = Math.abs(o.angle) < 2;
    let x = frame.left + format.indent + (paragraphStart ? format.firstIndent : 0);
    const pieces: Piece[] = [];
    let used = 0;
    let i = pos;

    // A list marker sits on its own, with the text beside it and all the lines below lined up with that text.
    if (paragraphStart) {
      const found = markerIn(text.slice(pos, lineEnd));
      if (found) {
        const markerEnd = pos + found.text.length;
        const markerPieces = piecesOf(pos, markerEnd);
        const width = markerPieces.reduce((a, p) => a + p.width, 0);
        const hang = Math.max(format.hang ?? Math.max(size * 1.25, width + size * 0.35), width + size * 0.2);
        hangNow = hang;
        pieces.push(...markerPieces, { text: '', look: looks[pos], face: markerPieces[0].face, width: hang - width, gap: hang - width });
        used = hang;
        i = pos + found.length;
      }
    } else if (hangNow !== null) {
      x += hangNow;
    }
    const avail = wrap ? frame.right - o.rightIndent - x : Infinity;

    let lineStop = i;
    let pending = 0;
    let scan = i;
    let spaces = 0;
    let pendingSpaces = 0;
    const chunks: Array<[number, number]> = [];
    let chunkStart = i;
    while (scan < lineEnd) {
      const stop = tokenEnd(scan, lineEnd);
      if (text[scan] === ' ') {
        pending += measure(scan, stop);
        pendingSpaces += stop - scan;
        scan = stop;
        continue;
      }
      if (text[scan] === '\t') {
        const reached = used + pending;
        const to = (Math.floor(reached / tabStop) + 1) * tabStop;
        chunks.push([chunkStart, lineStop]);
        pieces.push(...piecesOf(chunkStart, scan));
        pieces.push({ text: '', look: looks[scan], face: faces.of(looks[scan], 'a'), width: to - reached, gap: to - reached });
        used = to;
        pending = 0;
        pendingSpaces = 0;
        scan = stop;
        chunkStart = stop;
        lineStop = stop;
        continue;
      }
      const w = measure(scan, stop);
      const room = avail - used - pending;
      if (w > room && used + pending > 0 && lineStop > pos) break;
      if (w > avail - used - pending && !(used + pending > 0 && lineStop > pos)) {
        // A word wider than the line has to break somewhere.
        let cut = scan + 1;
        while (cut < stop && measure(scan, cut + 1) <= room) cut++;
        used += pending + measure(scan, cut);
        spaces += pendingSpaces;
        pending = 0;
        pendingSpaces = 0;
        lineStop = cut;
        scan = cut;
        if (cut < stop) break;
        continue;
      }
      used += pending + w;
      spaces += pendingSpaces;
      pending = 0;
      pendingSpaces = 0;
      lineStop = stop;
      scan = stop;
    }
    pieces.push(...piecesOf(chunkStart, lineStop));

    // Bigger text on the line needs more room above it.
    const biggest = pieces.reduce((a, p) => Math.max(a, p.look.size), 0);
    if (y !== null && biggest > o.baseSize * 1.01 && placed[placed.length - 1]?.frame === frame) nextY -= o.lineHeight * (biggest / o.baseSize - 1);
    const atEndOfParagraph = lineStop >= lineEnd || !text.slice(lineStop, lineEnd).trim();
    let stretch = 0;
    if (wrap && avail !== Infinity) {
      const slack = avail - used;
      if (o.align === 'center') x += slack / 2;
      else if (o.align === 'right') x += slack;
      else if (o.align === 'justify' && !atEndOfParagraph && spaces) stretch = slack / spaces;
    }
    placed.push({ frame, x, y: nextY, pieces, stretch });
    y = nextY;
    last = null;

    pos = lineStop;
    while (text[pos] === ' ') pos++;
    if (pos >= lineEnd) {
      if (lineEnd >= text.length) break;
      pos = lineEnd + 1;
      paragraphStart = true;
    } else paragraphStart = false;
  }
  return { placed, kept };
}

// ------------------------------------------------------------------ writing it

function paintOp(doc: PdfDocument, look: Look, page: PdfDict, stroke: boolean): string {
  const paint = stroke ? look.stroke?.paint ?? null : look.paint;
  const rgb = stroke ? paint?.rgb ?? look.color : look.color;
  if (!paint) return colorOp(rgb, stroke);
  const family = paint.space.family;
  if (family === 'DeviceGray' || family === 'DeviceRGB' || family === 'DeviceCMYK' || family === 'ICCBased' || family === 'CalGray' || family === 'CalRGB') {
    if (paint.comps.length === 1 || paint.comps.length === 3 || paint.comps.length === 4) return colorOp(paint.comps, stroke);
  }
  const run = look.run;
  if (run) {
    const name = colorSpaceName(run, stroke);
    const space = name ? doc.dictOf(run.scope.resources.get('ColorSpace'))?.get(name) : undefined;
    if (name && space !== undefined) {
      const res = pagesOf(doc).resources(page);
      let spaces = doc.dictOf(res.get('ColorSpace'));
      if (!spaces) {
        spaces = new PdfDict();
        res.set('ColorSpace', spaces);
      }
      let own = name;
      for (let i = 1; spaces.has(own) && spaces.get(own) !== space; i++) own = `${name}_${i}`;
      spaces.set(own, space);
      return `/${own} ${stroke ? 'CS' : 'cs'}\n${paint.comps.map(fmt).join(' ')} ${stroke ? 'SCN' : 'scn'}\n`;
    }
  }
  return colorOp(rgb, stroke);
}

/** The name a run's color space goes by, from the operator that last set it. */
function colorSpaceName(run: TextRun, stroke: boolean): string | null {
  const ops = run.scope.ops;
  const wanted = stroke ? 'CS' : 'cs';
  for (let i = run.opIndex; i >= 0; i--) {
    if (ops[i].op === wanted) {
      const a = ops[i].args[0];
      return isName(a) ? a.name : null;
    }
  }
  return null;
}

function writeLines(doc: PdfDocument, faces: Faces, page: PdfDict, lines: PlacedLine[], origin: { x: number; y: number; angle: number }): string {
  const rad = (origin.angle * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const toPage = (x: number, y: number): [number, number] => [origin.x + c * (x - origin.x) - s * (y - origin.y), origin.y + s * (x - origin.x) + c * (y - origin.y)];
  let body = 'BT\n0 Tw\n';
  let current = '';
  const marks: string[] = [];
  for (const line of lines) {
    if (!line.pieces.length) continue;
    const [px, py] = toPage(line.x, line.y);
    body += `${fmt(c)} ${fmt(s)} ${fmt(-s)} ${fmt(c)} ${fmt(px)} ${fmt(py)} Tm\n`;
    let pen = line.x;
    for (const piece of line.pieces) {
      const { look, face } = piece;
      const name = faces.resource(face, page);
      const state = `${look.key}/${name}`;
      if (state !== current) {
        current = state;
        body += `/${name} ${fmt(look.size)} Tf\n${paintOp(doc, look, page, false)}${fmt(look.charSpace)} Tc\n${fmt(look.scale)} Tz\n${fmt(look.rise)} Ts\n${look.mode} Tr\n`;
        if (look.stroke) body += `${paintOp(doc, look, page, true)}${fmt(look.stroke.width)} w\n`;
      }
      const toTj = -1000 / (look.size * (look.scale / 100));
      if (piece.gap !== undefined) {
        body += `[${fmt(piece.gap * toTj)}] TJ\n`;
        pen += piece.gap;
        continue;
      }
      const items: string[] = [];
      let width = piece.width;
      let chunk = '';
      const flush = (): void => {
        if (chunk) items.push(face.hex(chunk));
        chunk = '';
      };
      for (const part of piece.text.split(/( +)/)) {
        if (!part) continue;
        if (part[0] !== ' ') {
          chunk += part;
          continue;
        }
        if (face.hasSpace) chunk += part;
        const room = ((face.hasSpace ? 0 : look.size * 0.28 * part.length) + look.wordSpace * part.length) * (look.scale / 100) + line.stretch * part.length;
        if (room) {
          flush();
          items.push(fmt(room * toTj));
        }
        width += line.stretch * part.length;
      }
      flush();
      body += `[${items.join(' ')}] TJ\n`;
      if (look.underline || look.strike) {
        const thick = Math.max(0.4, look.size * 0.05);
        const draw = (dy: number): void => {
          const [ax, ay] = toPage(pen, line.y + dy);
          const [bx, by] = toPage(pen + width, line.y + dy);
          marks.push(`${colorOp(look.color, true)}${fmt(thick)} w ${fmt(ax)} ${fmt(ay)} m ${fmt(bx)} ${fmt(by)} l S\n`);
        };
        if (look.underline) draw(look.rise - look.size * 0.12);
        if (look.strike) draw(look.rise + look.size * 0.28);
      }
      pen += width;
    }
  }
  return `${body}ET\n${marks.join('')}`;
}

/** The marked content open at a place in a list of operators. */
function openMarks(ops: ContentOp[], upTo: number): ContentOp[] {
  const stack: ContentOp[] = [];
  for (let i = 0; i < upTo && i < ops.length; i++) {
    if (ops[i].op === 'BDC' || ops[i].op === 'BMC') stack.push(ops[i]);
    else if (ops[i].op === 'EMC') stack.pop();
  }
  return stack;
}

/**
 * Puts new text where the old text was in the order of painting, under what was painted after it and in the marked
 * content it belonged to, so that it stays in the document's tags and its layers. That place has a clip and a CTM of its
 * own, which is undone, and when the text would pass outside the clip it goes on top of the page instead.
 */
function placeBody(rw: PageRewriter, body: string, anchor: TextRun | null, bounds: Rect | null): boolean {
  if (!anchor || anchor.scope.kind !== 'page') return false;
  const ops = anchor.scope.ops;
  let et = anchor.opIndex;
  while (et < ops.length && ops[et].op !== 'ET') et++;
  if (et >= ops.length) return false;
  const inverse = invert(anchor.state.ctm);
  if (!inverse) return false;
  const clip = anchor.state.clip;
  if (clip && bounds && (bounds.x0 < clip.x0 - 0.5 || bounds.x1 > clip.x1 + 0.5 || bounds.y0 < clip.y0 - 0.5 || bounds.y1 > clip.y1 + 0.5)) return false;
  const before = openMarks(ops, anchor.opIndex);
  const after = openMarks(ops, et);
  let common = 0;
  while (common < before.length && common < after.length && before[common] === after[common]) common++;
  const reopened = before.slice(common);
  const encode = (s: string): ContentOp[] => parseContentStream(new TextEncoder().encode(s));
  rw.insertAfter(anchor.scope, et, [
    ...encode(`q\n${inverse.map(fmt).join(' ')} cm\n`),
    ...reopened,
    ...encode(body),
    ...reopened.map((): ContentOp => ({ op: 'EMC', args: [] })),
    { op: 'Q', args: [] },
  ]);
  return true;
}

function appendBody(doc: PdfDocument, page: PageRead, body: string, alpha: number): void {
  let head = 'q\n';
  if (alpha < 1) head += `/${addExtGState(doc, page.dict, { ca: alpha })} gs\n`;
  pagesOf(doc).addContent(page.dict, new TextEncoder().encode(`${head}${body}Q\n`));
}

const opRange = (item: ContentItem): [number, number] => (item.kind === 'path' ? [(item as PathItem).startOp, item.opIndex] : [item.opIndex, item.opIndex]);

function shiftItem(rw: PageRewriter, item: ContentItem, t: Matrix): void {
  const ctm = (item.state as { ctm: Matrix }).ctm;
  const inv = invert(ctm);
  if (!inv) return;
  const local = mul(mul(ctm, t), inv);
  const [from, to] = opRange(item);
  const ops = item.scope.ops;
  const first: ContentOp[] = [{ op: 'q', args: [] }, { op: 'cm', args: [...local] }, ops[from]];
  if (from === to) rw.replaceOp(item.scope, from, [...first, { op: 'Q', args: [] }]);
  else {
    rw.replaceOp(item.scope, from, first);
    rw.replaceOp(item.scope, to, [ops[to], { op: 'Q', args: [] }]);
  }
}

/** Removing a text operator is safe when what comes next does not draw from where it left the pen. */
const penResets = (ops: ContentOp[], i: number): boolean => ['ET', 'Tm', 'Td', 'TD', 'T*'].includes(ops[i + 1]?.op ?? 'ET');

function rewriteRuns(rw: PageRewriter, fates: Map<TextRun, Map<number, GlyphFate>>): void {
  for (const [run, fate] of fates) {
    const allGone = run.glyphs.every((_, i) => fate.get(i) === 'remove');
    const op = run.scope.ops[run.opIndex].op;
    if (allGone && (op === 'Tj' || op === 'TJ') && penResets(run.scope.ops, run.opIndex)) rw.removeOp(run.scope, run.opIndex);
    else rw.replaceOp(run.scope, run.opIndex, textOpWithFates(run, (i) => fate.get(i) ?? 'keep'));
  }
}

function markLine(fates: Map<TextRun, Map<number, GlyphFate>>, positions: Map<TextRun, Map<unknown, number>>, line: OldLine, fate: GlyphFate): void {
  for (const { g, run } of line.source.glyphs) {
    let index = positions.get(run);
    if (!index) {
      index = new Map(run.glyphs.map((one, i) => [one, i]));
      positions.set(run, index);
    }
    let map = fates.get(run);
    if (!map) {
      map = new Map();
      fates.set(run, map);
    }
    map.set(index.get(g)!, fate);
  }
}

/** Moves the annotations below a place along with the text they sit on. */
function shiftAnnotations(doc: PdfDocument, page: PageRead, left: number, right: number, below: number, dy: number): number {
  const annots = doc.resolve(page.dict.get('Annots'));
  if (!Array.isArray(annots)) return 0;
  let moved = 0;
  for (const ref of annots) {
    const a = doc.dictOf(ref);
    const rect = a ? doc.resolve(a.get('Rect')) : undefined;
    if (!a || !Array.isArray(rect) || rect.length < 4) continue;
    const r = rect.map((v) => Number(doc.resolve(v)));
    if (Math.max(r[1], r[3]) > below + 1 || Math.max(r[0], r[2]) < left || Math.min(r[0], r[2]) > right) continue;
    a.set('Rect', [r[0], r[1] + dy, r[2], r[3] + dy]);
    const quads = doc.resolve(a.get('QuadPoints'));
    if (Array.isArray(quads)) a.set('QuadPoints', quads.map((v, i) => Number(doc.resolve(v)) + (i % 2 ? dy : 0)));
    moved++;
  }
  return moved;
}

const FAILED: TextEditResult = { ok: false, lines: 0, rewritten: 0, moved: 0, overflow: 0, overlaps: 0, replacedFonts: [], missing: [] };

/** Whether one block seems to carry on with the same paragraph as the block before it. */
function continues(a: ReadBlock, b: ReadBlock): boolean {
  const last = a.lines[a.lines.length - 1];
  const first = b.lines[0];
  if (!last || !first || /[.!?:;]["')\]]?$/.test(last.text) || markerIn(`${first.text} `)) return false;
  return a.right - last.end < last.size * 2 && /^\p{Ll}/u.test(first.text);
}

/** How far a single line may grow to the right, or both ways when it is centered: up to what is beside it. */
function roomFor(page: PageRead, b: ReadBlock): { left: number; right: number } {
  const margin = Math.min(36, (page.crop.x1 - page.crop.x0) * 0.08);
  let right = page.crop.x1 - margin;
  const rect = b.block.rect;
  for (const other of page.blocks) {
    if (other === b) continue;
    const r = other.block.rect;
    if (r.x0 >= rect.x1 - 0.5 && r.y0 < rect.y1 && r.y1 > rect.y0) right = Math.min(right, r.x0 - 6);
  }
  if (b.align !== 'center') return { left: b.left, right: Math.max(right, b.right) };
  const middle = (b.left + b.right) / 2;
  const half = Math.max(Math.min(middle - page.crop.x0 - margin, page.crop.x1 - margin - middle), (b.right - b.left) / 2);
  return { left: middle - half, right: middle + half };
}

/** Rewrites a block's text. What has not changed stays as it was, and the rest flows around it. */
export function editTextBlock(doc: PdfDocument, pageIndex: number, id: string, e: TextEdit): TextEditResult {
  const pages = new Map<number, PageRead>();
  const read = (i: number): PageRead => {
    let r = pages.get(i);
    if (!r) {
      r = readPage(doc, i);
      pages.set(i, r);
    }
    return r;
  };
  const home = read(pageIndex);
  const block = home.blocks.find((b) => b.id === id);
  if (!block) return { ...FAILED };
  const chain: Array<{ page: PageRead; block: ReadBlock }> = [{ page: home, block }];
  for (const other of e.flowInto ?? []) {
    const m = /^b(\d+):/.exec(other);
    if (!m || Number(m[1]) >= pagesOf(doc).count) continue;
    const page = read(Number(m[1]));
    const found = page.blocks.find((b) => b.id === other);
    if (found && !chain.some((c) => c.block === found)) chain.push({ page, block: found });
  }

  // The old text of the whole chain, and the new.
  let oldText = '';
  const oldChars: SourceChar[] = [];
  const story: StoryLine[] = [];
  const paragraphAt = new Map<number, OldParagraph>();
  chain.forEach((link, k) => {
    if (k) {
      const sep = continues(chain[k - 1].block, link.block) ? ' ' : '\n';
      oldText += sep;
      oldChars.push({ ch: sep, run: oldChars[oldChars.length - 1].run, glyph: null, rise: 0 });
    }
    const base = oldText.length;
    oldText += link.block.text;
    oldChars.push(...link.block.chars);
    for (const line of link.block.lines) story.push({ line, start: base + line.start, stop: base + line.stop, block: link.block, page: link.page });
    for (const p of link.block.paragraphs) paragraphAt.set(base + p.start, p);
  });
  const body = withList(e.text.replace(/\r\n?/g, '\n'), e);
  const text = body + oldText.slice(block.text.length);

  const size = block.lines[0].size;
  const differs = <T>(v: T | undefined, was: T): boolean => v !== undefined && v !== was;
  const firstRun = block.lines[0].source.runs[0];
  const restyled = !!e.fontFamily && e.fontFamily !== block.lines[0].source.fontName
    || differs(e.fontSize, Math.round(size * 100) / 100)
    || differs(e.bold, block.lines[0].source.bold)
    || differs(e.italic, block.lines[0].source.italic)
    || !!e.underline || !!e.strike || !!e.superscript || !!e.subscript
    || (!!e.color && e.color.join() !== firstRun.fill.rgb.join())
    || e.characterSpacing !== undefined || e.horizontalScale !== undefined;
  const reformatted = differs(e.align, block.align) || differs(e.lineHeight, block.lineHeight) || e.paragraphSpacing !== undefined
    || !!e.list || e.leftIndent !== undefined || e.firstLineIndent !== undefined || !!e.rightIndent;
  const rect = block.block.rect;
  const resized = !!e.rect && Math.abs(e.rect.x1 - e.rect.x0 - (rect.x1 - rect.x0)) > 0.01;
  if (text === oldText && !restyled && !reformatted && !e.rect && !e.spans?.length && chain.length === 1) {
    return { ok: true, lines: block.lines.length, rewritten: 0, moved: 0, overflow: 0, overlaps: 0, replacedFonts: [], missing: [] };
  }

  // Each new character looks like the old one it matches, and new ones like what is before them.
  const map = alignText(oldText, text);
  const looks: Look[] = new Array(text.length);
  const memo = new Map<string, Look>();
  const lookOfOld = (c: SourceChar): Look => {
    const key = `${c.run.scope.id}#${c.run.opIndex}#${c.rise}`;
    let look = memo.get(key);
    if (!look) {
      look = lookOfRun(c.run, c.rise);
      memo.set(key, look);
    }
    return look;
  };
  let prior: Look | null = null;
  for (let i = 0; i < text.length; i++) {
    const j = map[i];
    if (j >= 0) prior = lookOfOld(oldChars[j]);
    if (prior) looks[i] = prior;
  }
  const opening = lookOfOld(oldChars[0] ?? { ch: '', run: firstRun, glyph: null, rise: 0 });
  for (let i = 0; i < text.length && !looks[i]; i++) looks[i] = opening;

  // What the edit asks of all of it, and of parts of it.
  const whole: TextStyleChange = { fontFamily: e.fontFamily, fontSize: e.fontSize, bold: e.bold, italic: e.italic, underline: e.underline, strike: e.strike, superscript: e.superscript, subscript: e.subscript, color: e.color };
  const changes = new Map<string, Look>();
  const change = (look: Look, c: TextStyleChange, tag: string): Look => {
    const key = `${look.key}~${tag}`;
    let out = changes.get(key);
    if (!out) {
      out = changedLook(look, c);
      changes.set(key, out);
    }
    return out;
  };
  const scaleBy: Partial<Look> = {};
  if (e.characterSpacing !== undefined) scaleBy.charSpace = e.characterSpacing;
  if (e.horizontalScale !== undefined) scaleBy.scale = e.horizontalScale;
  const adjust = (look: Look): Look => (Object.keys(scaleBy).length ? keyed({ ...look, ...scaleBy }) : look);
  if (restyled) {
    const relevant: TextStyleChange = { ...whole };
    if (!differs(e.bold, block.lines[0].source.bold)) delete relevant.bold;
    if (!differs(e.italic, block.lines[0].source.italic)) delete relevant.italic;
    if (e.color && e.color.join() === firstRun.fill.rgb.join()) delete relevant.color;
    const tag = JSON.stringify(relevant);
    for (let i = 0; i < text.length; i++) looks[i] = adjust(change(looks[i], relevant, tag));
  }
  let spanStart = text.length;
  let spanEnd = 0;
  if (e.spans?.length) {
    // Offsets were given in the text before a list was applied to it.
    const through = body === e.text ? null : alignText(e.text, body);
    const place = (offset: number): number => {
      if (!through) return offset;
      for (let i = 0; i < through.length; i++) if (through[i] >= offset) return i;
      return body.length;
    };
    for (const span of e.spans) {
      const from = Math.max(0, place(span.from));
      const to = Math.min(body.length, place(span.to));
      const { from: _from, to: _to, ...style } = span;
      const tag = JSON.stringify(style);
      for (let i = from; i < to; i++) looks[i] = change(looks[i], style, tag);
      spanStart = Math.min(spanStart, from);
      spanEnd = Math.max(spanEnd, to);
    }
  }

  // Which old lines can stay: those before the first change and those after the last.
  const byStart = new Map<number, StoryLine>();
  story.forEach((s) => byStart.set(s.start, s));
  const delta = oldText.length - text.length;
  let same = 0;
  while (same < oldText.length && same < text.length && oldText[same] === text[same]) same++;
  let tail = 0;
  while (tail < oldText.length - same && tail < text.length - same && oldText[oldText.length - 1 - tail] === text[text.length - 1 - tail]) tail++;
  same = Math.min(same, spanStart);
  if (spanEnd > 0) tail = Math.min(tail, text.length - spanEnd);
  const unchanged = text === oldText && !spanEnd;
  const rewriteAll = restyled || reformatted || resized;
  let keepBefore = unchanged ? Infinity : 0;
  if (rewriteAll) keepBefore = 0;
  else if (!unchanged) {
    const holder = story.find((s) => s.start <= same && same <= s.stop) ?? story[story.length - 1];
    keepBefore = holder.start;
    // A shorter first word might now fit on the line above, so that line goes around again too.
    const within = oldText.slice(holder.start, same);
    const index = story.indexOf(holder);
    const above = story[index - 1];
    if (above && !within.includes(' ') && oldText[above.stop] === ' ') keepBefore = above.start;
  }
  const keepFrom = rewriteAll || chain.length > 1 ? Infinity : text.length - tail;
  const previous = new Map<StoryLine, StoryLine>();
  story.forEach((s, i) => {
    if (i && story[i - 1].block === s.block) previous.set(s, story[i - 1]);
  });

  // The frames text goes in.
  const dyOfRect = e.rect ? e.rect.y1 - rect.y1 : 0;
  const rotated = Math.abs(block.angle) >= 2;
  const lone = block.lines.length === 1 && !rotated && chain.length === 1 && !e.rect;
  const room = lone ? roomFor(home, block) : { left: block.left, right: block.right };
  const frames: Frame[] = chain.map((link, k) => {
    const r = link.block.block.rect;
    if (k === 0) {
      return {
        page: link.page,
        left: e.rect ? e.rect.x0 : room.left,
        right: rotated ? Infinity : e.rect ? e.rect.x1 : room.right,
        first: link.block.lines[0].baseline + dyOfRect,
        bottom: e.rect ? e.rect.y0 : r.y0,
      };
    }
    return { page: link.page, left: link.block.left, right: link.block.right, first: link.block.lines[0].baseline, bottom: r.y0 };
  });

  // How paragraphs are set: as they were, or as the edit says.
  const lookScale = e.fontSize && !e.lineHeight ? e.fontSize / size : 1;
  const lineHeight = e.lineHeight ?? block.lineHeight * lookScale;
  const faces = new Faces(doc);
  const alignment = e.align ?? block.align;
  const format = (offset: number): { indent: number; firstIndent: number; spaceBefore: number; hang: number | null } => {
    let from = -1;
    for (let i = offset; i < text.length && text[i] !== '\n' && from < 0; i++) from = map[i];
    let para: OldParagraph | undefined;
    if (from >= 0) {
      for (const [start, p] of paragraphAt) if (start <= from && from <= start + (p.stop - p.start)) para = p;
    }
    if (!para) {
      for (let i = offset - 1; i >= 0 && !para; i--) {
        if (map[i] < 0) continue;
        for (const [start, p] of paragraphAt) if (start <= map[i] && map[i] <= start + (p.stop - p.start)) para = p;
      }
    }
    const base = para ?? block.paragraphs[0];
    const flush = alignment === 'center' || alignment === 'right';
    return {
      indent: e.leftIndent ?? (flush ? 0 : base.indent),
      firstIndent: e.firstLineIndent ?? (e.list || flush ? 0 : base.firstIndent),
      spaceBefore: e.paragraphSpacing ?? (offset === 0 ? 0 : base.spaceBefore),
      hang: base.marker?.hang || null,
    };
  };
  const dx = e.rect ? e.rect.x0 - block.left : 0;
  const hasText = text.trim().length > 0;
  const laid = hasText
    ? layOut({
        frames,
        text,
        looks,
        faces,
        align: alignment,
        lineHeight,
        baseSize: size,
        angle: block.angle,
        rightIndent: e.rightIndent ?? 0,
        format,
        keep: (offset) => {
          const direct = byStart.get(offset);
          if (direct && direct.start < keepBefore && direct.stop <= same) return direct;
          if (offset >= keepFrom) {
            const line = byStart.get(offset + delta);
            if (line && line.start >= oldText.length - tail) return line;
          }
          return undefined;
        },
        before: (line) => previous.get(line),
        dx,
      })
    : { placed: [], kept: new Map<OldLine, [number, number]>() };

  // What becomes of each page.
  let moved = 0;
  let overflow = 0;
  let overlaps = 0;
  const touched = new Set(chain.map((c) => c.page));
  let lowest = Infinity;
  for (const page of touched) {
    const rw = new PageRewriter(doc, page.dict);
    const fates = new Map<TextRun, Map<number, GlyphFate>>();
    const positions = new Map<TextRun, Map<unknown, number>>();
    const lines = story.filter((s) => s.page === page);
    let anchor: TextRun | null = null;
    for (const s of lines) {
      const fate = laid.kept.get(s.line);
      if (fate && !fate[0] && !fate[1]) continue;
      if (!fate) {
        for (const { run } of s.line.source.glyphs) {
          if (run.scope.kind === 'page' && (!anchor || run.opIndex < anchor.opIndex)) anchor = run;
          else if (!anchor) anchor = run;
        }
      }
      markLine(fates, positions, s.line, fate ?? 'remove');
    }
    anchor ??= lines[0]?.line.source.glyphs[0]?.run ?? null;
    const here = laid.placed.filter((l) => l.frame.page === page);

    // Where the block ends now, to see what that does to what is below it.
    const keptHere = lines.filter((s) => laid.kept.has(s.line)).map((s) => s.line.baseline + laid.kept.get(s.line)![1]);
    const ys = [...here.map((l) => l.y), ...keptHere];
    const bottomNow = ys.length ? Math.min(...ys) : null;
    if (bottomNow !== null) lowest = Math.min(lowest, bottomNow);
    const blocksHere = chain.filter((c) => c.page === page).map((c) => c.block);
    const lastBlock = blocksHere[blocksHere.length - 1];
    const oldBottom = lastBlock.lines[lastBlock.lines.length - 1].baseline;
    const span = {
      x0: e.rect ? e.rect.x0 : Math.min(...blocksHere.map((b) => b.block.rect.x0)),
      x1: e.rect ? e.rect.x1 : Math.max(...blocksHere.map((b) => b.block.rect.x1)),
      y0: lastBlock.block.rect.y0,
    };
    const others = page.blocks.filter((b) => !blocksHere.includes(b) && b.block.role !== 'header' && b.block.role !== 'footer' && b.block.rect.y1 <= span.y0 + 1 && b.block.rect.x0 < span.x1 && b.block.rect.x1 > span.x0);
    const grownBy = bottomNow === null ? 0 : bottomNow - oldBottom;
    if (bottomNow !== null) overlaps += others.filter((b) => b.block.rect.y1 > bottomNow - size * 0.25).length;
    if (e.pushBelow && Math.abs(grownBy) > 0.01 && chain.length === 1) {
      for (const b of others) {
        for (const line of b.lines) markLine(fates, positions, line, [0, grownBy]);
        moved++;
      }
      const tall = (page.crop.y1 - page.crop.y0) * 0.6;
      for (const it of page.content.items) {
        if (it.kind === 'text') continue;
        const box = (it as { bbox?: Rect }).bbox;
        if (!box || box.y1 > span.y0 + 1 || box.x0 >= span.x1 || box.x1 <= span.x0 || box.y1 - box.y0 > tall) continue;
        shiftItem(rw, it, translate(0, grownBy));
        moved++;
      }
      shiftAnnotations(doc, page, span.x0, span.x1, span.y0, grownBy);
      overlaps = 0;
    }
    rewriteRuns(rw, fates);

    let appended: string | null = null;
    if (here.length) {
      const origin = { x: frames[0].left, y: frames[0].first, angle: block.angle };
      const bodyText = writeLines(doc, faces, page.dict, here, origin);
      const bounds: Rect | null = rotated ? null : {
        x0: Math.min(...here.map((l) => l.x)),
        x1: Math.max(...here.map((l) => l.x + l.pieces.reduce((a, p) => a + p.width, 0))),
        y0: Math.min(...here.map((l) => l.y)) - size * 0.3,
        y1: Math.max(...here.map((l) => l.y)) + size,
      };
      if (!placeBody(rw, bodyText, anchor, bounds)) appended = bodyText;
    }
    rw.commit();
    if (appended) appendBody(doc, page, appended, anchor?.alpha ?? 1);
  }
  const lastPage = chain[chain.length - 1].page;
  if (lowest !== Infinity) overflow = Math.max(0, lastPage.crop.y0 - (lowest - size * 0.25));
  return {
    ok: true,
    lines: laid.placed.length + laid.kept.size,
    rewritten: laid.placed.filter((l) => l.pieces.length).length,
    moved,
    overflow,
    overlaps,
    replacedFonts: [...faces.replaced],
    missing: [...faces.missing],
  };
}

/** Replaces a text block's content, re-laying it out inside the block with its formatting. */
export function applyTextEdit(doc: PdfDocument, pageIndex: number, blockIdValue: string, e: TextEdit): boolean {
  return editTextBlock(doc, pageIndex, blockIdValue, e).ok;
}

export interface NewTextBox {
  rect: Rect;
  text: string;
  fontFamily?: string;
  fontSize?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  color?: Rgb;
  align?: Align;
  lineHeight?: number;
}

/** "Add Text": new page content, indistinguishable from native text. */
export function addTextBox(doc: PdfDocument, pageIndex: number, o: NewTextBox): void {
  if (!o.text.trim()) return;
  const size = o.fontSize ?? 12;
  const tree = pagesOf(doc);
  const dict = tree.page(pageIndex).dict;
  const page: PageRead = { index: pageIndex, dict, content: { items: [], texts: [], images: [], paths: [], root: undefined as never, forms: [] }, blocks: [], crop: tree.cropBox(dict) };
  const text = o.text.replace(/\r\n?/g, '\n');
  const look = keyed({
    family: o.fontFamily ?? 'Helvetica',
    size,
    bold: !!o.bold,
    italic: !!o.italic,
    paint: null,
    color: o.color ?? [0, 0, 0],
    stroke: null,
    underline: !!o.underline,
    strike: false,
    rise: 0,
    charSpace: 0,
    wordSpace: 0,
    scale: 100,
    mode: 0,
    run: null,
    alpha: 1,
  });
  const faces = new Faces(doc);
  const ascent = faces.of(look, text.replace(/\s+/g, '') || 'a').ascent;
  const frame: Frame = { page, left: o.rect.x0, right: o.rect.x1, first: o.rect.y1 - (ascent * size) / 1000, bottom: o.rect.y0 };
  const laid = layOut({
    frames: [frame],
    text,
    looks: new Array(text.length).fill(look),
    faces,
    align: o.align ?? 'left',
    lineHeight: o.lineHeight ?? size * 1.2,
    baseSize: size,
    angle: 0,
    rightIndent: 0,
    format: () => ({ indent: 0, firstIndent: 0, spaceBefore: 0, hang: null }),
    keep: () => undefined,
    before: () => undefined,
    dx: 0,
  });
  appendBody(doc, page, writeLines(doc, faces, dict, laid.placed, { x: frame.left, y: frame.first, angle: 0 }), 1);
}
