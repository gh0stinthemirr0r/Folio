// Gives a document a new look. Its content is read back into headings, paragraphs, lists, tables and pictures,
// then laid out afresh in a theme: the words stay as they are, and the design changes.
import { PdfDocument } from '../document';
import { addHeaderFooter } from '../edit/stamping';
import { Rect, rectContains } from '../geometry';
import { LinkView, listLinks } from '../links';
import { readInfo } from '../meta';
import { Str } from '../objects';
import { pagesOf } from '../pages';
import { analyzePage } from '../content/interpreter';
import { TextBlock, TextLine } from '../text/extract';
import { tableToRows } from '../text/tables';
import { analyzeLayout } from './export';
import { FlowLayout, FlowParagraph, TextStyle } from './import';

export interface DocumentTheme {
  name: string;
  bodyFont: string;
  headingFont: string;
  bodySize: number;
  /** Space between lines, as a multiple of the text size. */
  lineHeight: number;
  textColor: number[];
  headingColor: number[];
  accentColor: number[];
  margin: number;
  justify: boolean;
  /** A line under the largest headings. */
  headingRule: boolean;
  pageNumbers: boolean;
}

export const DOCUMENT_THEMES: Record<string, DocumentTheme> = {
  modern: { name: 'Modern', bodyFont: 'Helvetica', headingFont: 'Helvetica', bodySize: 10.5, lineHeight: 1.45, textColor: [0.13, 0.15, 0.18], headingColor: [0.04, 0.43, 0.47], accentColor: [0.04, 0.43, 0.47], margin: 64, justify: false, headingRule: false, pageNumbers: true },
  classic: { name: 'Classic', bodyFont: 'Times', headingFont: 'Times', bodySize: 11.5, lineHeight: 1.4, textColor: [0, 0, 0], headingColor: [0.1, 0.1, 0.1], accentColor: [0.45, 0.45, 0.45], margin: 72, justify: true, headingRule: true, pageNumbers: true },
  report: { name: 'Report', bodyFont: 'Times', headingFont: 'Helvetica', bodySize: 11, lineHeight: 1.45, textColor: [0.1, 0.1, 0.12], headingColor: [0.09, 0.2, 0.42], accentColor: [0.09, 0.2, 0.42], margin: 72, justify: false, headingRule: true, pageNumbers: true },
  compact: { name: 'Compact', bodyFont: 'Helvetica', headingFont: 'Helvetica', bodySize: 9.5, lineHeight: 1.25, textColor: [0.1, 0.1, 0.1], headingColor: [0, 0, 0], accentColor: [0.5, 0.5, 0.5], margin: 45, justify: false, headingRule: false, pageNumbers: true },
  large: { name: 'Large print', bodyFont: 'Helvetica', headingFont: 'Helvetica', bodySize: 16, lineHeight: 1.6, textColor: [0, 0, 0], headingColor: [0, 0, 0], accentColor: [0, 0, 0], margin: 64, justify: false, headingRule: true, pageNumbers: true },
};

const FONTS = ['Helvetica', 'Times', 'Courier'];
const clamp = (v: unknown, lo: number, hi: number, fallback: number): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
};
const color = (v: unknown, fallback: number[]): number[] => {
  const hex = typeof v === 'string' ? /^#?([0-9a-f]{6})$/i.exec(v.trim())?.[1] : undefined;
  if (hex) return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  return Array.isArray(v) && v.length === 3 && v.every((x) => Number.isFinite(x)) ? v.map((x) => clamp(x, 0, 1, 0)) : fallback;
};

/** Resolve a named theme or validate custom settings against supported fonts and layout limits. */
export function resolveTheme(theme: string | Partial<Record<keyof DocumentTheme, unknown>> | undefined): DocumentTheme {
  if (typeof theme === 'string' || theme === undefined) {
    const named = DOCUMENT_THEMES[theme ?? 'modern'];
    if (!named) throw new Error(`There is no theme called ${theme}. Choose from ${Object.keys(DOCUMENT_THEMES).join(', ')}.`);
    return named;
  }
  const base = DOCUMENT_THEMES.modern;
  const font = (v: unknown, fallback: string): string => FONTS.find((f) => f.toLowerCase() === String(v ?? '').toLowerCase()) ?? fallback;
  return {
    name: typeof theme.name === 'string' ? theme.name.slice(0, 60) : 'Custom',
    bodyFont: font(theme.bodyFont, base.bodyFont),
    headingFont: font(theme.headingFont, base.headingFont),
    bodySize: clamp(theme.bodySize, 7, 24, base.bodySize),
    lineHeight: clamp(theme.lineHeight, 1, 2.2, base.lineHeight),
    textColor: color(theme.textColor, base.textColor),
    headingColor: color(theme.headingColor, base.headingColor),
    accentColor: color(theme.accentColor, base.accentColor),
    margin: clamp(theme.margin, 18, 144, base.margin),
    justify: theme.justify === true,
    headingRule: theme.headingRule === true,
    pageNumbers: theme.pageNumbers !== false,
  };
}

const MARKER = /^\s*([•·▪◦‣*–—-]|\(?\d{1,3}[.)]|\(?[a-zA-Z][.)])\s+/;
const HEADING_SCALE = [2.1, 1.6, 1.3, 1.15, 1.05, 1];

export interface RestyleResult {
  doc: PdfDocument;
  /** What did not come across, in words for the person doing it. */
  notes: string[];
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}

/** Lays a document's content out again in a theme. The original is left as it is. */
export function restyleDocument(source: PdfDocument, themeOf?: string | Partial<Record<keyof DocumentTheme, unknown>>): RestyleResult {
  const theme = resolveTheme(themeOf);
  const tree = pagesOf(source);
  const firstPage = tree.mediaBox(tree.page(0).dict);
  const layouts = analyzeLayout(source);
  const links = listLinks(source).filter((l): l is LinkView & { uri: string } => !!l.uri);
  const flow = new FlowLayout({ size: [firstPage.x1 - firstPage.x0, firstPage.y1 - firstPage.y0], margin: theme.margin });

  const body: TextStyle = { fontFamily: theme.bodyFont, fontSize: theme.bodySize, color: theme.textColor };
  const hrefFor = (pageIndex: number, l: TextLine): string | undefined => links.find((x) => x.pageIndex === pageIndex && overlaps(x.rect, l.rect))?.uri;
  const runsOf = (pageIndex: number, lines: Array<{ line: TextLine; text: string }>, style: TextStyle): FlowParagraph['runs'] => {
    const runs: FlowParagraph['runs'] = [];
    lines.forEach(({ line, text }, i) => {
      const next = lines[i + 1];
      // A word broken at the end of a line is whole again once the lines have new ends.
      const broken = next && /[a-z]-$/.test(text) && /^[a-z]/.test(next.text);
      const piece = broken ? text.slice(0, -1) : next ? `${text} ` : text;
      const lineStyle: TextStyle = { ...style, bold: style.bold || line.bold || undefined, italic: line.italic || undefined };
      const href = hrefFor(pageIndex, line);
      const last = runs[runs.length - 1];
      if (last && last.href === href && last.style?.bold === lineStyle.bold && last.style?.italic === lineStyle.italic) last.text += piece;
      else runs.push({ text: piece, style: lineStyle, href });
    });
    return runs;
  };

  // Levels come from the sizes this document actually uses: its largest headings are its first level.
  const sizes = [...new Set(layouts.flatMap((p) => p.elements.flatMap((e) => (e.kind === 'block' && e.block.role === 'heading' ? [Math.round((e.block.lines[0]?.fontSize ?? 0) * 2)] : []))))].sort((a, b) => b - a);
  const levelOf = (b: TextBlock): number => Math.min(6, sizes.indexOf(Math.round((b.lines[0]?.fontSize ?? 0) * 2)) + 1 || (b.level ?? 2));

  let pending: { paragraph: FlowParagraph } | null = null;
  const flush = (): void => {
    if (pending) flow.addParagraph(pending.paragraph);
    pending = null;
  };
  const addBlock = (pageIndex: number, b: TextBlock, startsPage: boolean): void => {
    if (b.role === 'heading') {
      flush();
      const level = levelOf(b);
      const size = theme.bodySize * HEADING_SCALE[level - 1];
      const style: TextStyle = { fontFamily: theme.headingFont, fontSize: size, bold: true, color: theme.headingColor };
      flow.addParagraph({ runs: runsOf(pageIndex, b.lines.map((line) => ({ line, text: line.text })), style).map((r) => ({ ...r, style: { ...style, italic: r.style?.italic } })), heading: level, spaceBefore: size * 0.8, spaceAfter: size * 0.35, lineHeight: 1.2, keepWithNext: true });
      if (level === 1 && theme.headingRule) flow.addBlock({ kind: 'rule' });
      return;
    }
    if (b.role === 'list') {
      flush();
      const items: Array<{ marker: string; lines: Array<{ line: TextLine; text: string }> }> = [];
      for (const line of b.lines) {
        const m = MARKER.exec(line.text);
        if (m || !items.length) items.push({ marker: m ? m[1] : '•', lines: [{ line, text: m ? line.text.slice(m[0].length) : line.text }] });
        else items[items.length - 1].lines.push({ line, text: line.text });
      }
      for (const item of items) {
        const bullet = /^[*·▪◦‣•-]$/.test(item.marker) ? '•' : item.marker;
        flow.addParagraph({ runs: runsOf(pageIndex, item.lines, body), bullet, indent: theme.bodySize * 1.8, spaceAfter: theme.bodySize * 0.25, lineHeight: theme.lineHeight });
      }
      return;
    }
    const lines = b.lines.map((line) => ({ line, text: line.text }));
    const caption = b.role === 'caption';
    const style: TextStyle = caption ? { ...body, fontSize: theme.bodySize * 0.88, italic: true } : body;
    const runs = runsOf(pageIndex, lines, style);
    // A paragraph cut by the end of a page goes on where the next one picks it up.
    if (pending && startsPage && /^[a-z]/.test(b.text)) {
      const had = pending.paragraph.runs[pending.paragraph.runs.length - 1];
      if (had && /[a-z]-$/.test(had.text)) had.text = had.text.slice(0, -1);
      else if (had) had.text += ' ';
      pending.paragraph.runs.push(...runs);
      return;
    }
    flush();
    pending = { paragraph: { runs, align: theme.justify && !caption ? 'justify' : undefined, spaceAfter: theme.bodySize * 0.65, lineHeight: theme.lineHeight } };
  };

  let dropped = 0;
  let drawings = 0;
  let textless = 0;
  for (const page of layouts) {
    let first = true;
    if (!page.lines.length) textless++;
    for (const el of page.elements) {
      if (el.kind === 'block') {
        if (el.block.role === 'header' || el.block.role === 'footer') {
          dropped++;
          continue;
        }
        addBlock(page.index, el.block, first);
        first = false;
      } else if (el.kind === 'table') {
        flush();
        const rows = tableToRows(el.table).map((r) => r.map((text) => [{ runs: [{ text: text || ' ', style: { ...body, fontSize: theme.bodySize * 0.92 } }], lineHeight: 1.25 }]));
        flow.addBlock({ kind: 'table', rows, header: true, borderColor: theme.accentColor });
        first = false;
      } else {
        flush();
        const r = el.image.rect;
        const bytes = el.image.jpeg ?? el.image.png;
        if (bytes) flow.addBlock({ kind: 'image', bytes, width: r.x1 - r.x0, height: r.y1 - r.y0, align: 'center' });
        first = false;
      }
    }
    // Shapes that are not the lines of a table cannot be reflowed, and leaving them out should not pass quietly.
    const tables = page.elements.flatMap((e) => (e.kind === 'table' ? [e.table.rect] : []));
    const content = analyzePage(source, tree.page(page.index).dict);
    drawings += content.paths.filter((p) => p.bbox.x1 - p.bbox.x0 > 20 && p.bbox.y1 - p.bbox.y0 > 20 && !tables.some((t) => rectContains(t, p.bbox, 4))).length;
  }
  flush();

  const doc = flow.finish();
  if (theme.pageNumbers) addHeaderFooter(doc, { bottomCenter: '<<page>>', fontFamily: theme.bodyFont, fontSize: Math.max(8, theme.bodySize * 0.8), color: theme.accentColor });
  const info = readInfo(source);
  if (info.title) doc.info.set('Title', Str(info.title));
  if (info.author) doc.info.set('Author', Str(info.author));

  const notes: string[] = [];
  if (dropped) notes.push('Running headers and footers were replaced by page numbers.');
  if (drawings) notes.push(`${drawings} drawn ${drawings === 1 ? 'shape was' : 'shapes were'} left out, because shapes like charts cannot be reflowed.`);
  if (textless) notes.push(`${textless} ${textless === 1 ? 'page has' : 'pages have'} no text to restyle. Recognize the text first if ${textless === 1 ? 'it is' : 'they are'} a scan.`);
  const annots = source.dictOf(source.catalog.get('AcroForm')) ? 'Form fields' : '';
  if (annots) notes.push('Form fields were left out.');
  return { doc, notes };
}
