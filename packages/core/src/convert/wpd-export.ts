// A PDF as a WordPerfect document: its paragraphs flowing, with their fonts, sizes, bold, italic, alignment, indents and
// spacing; its tables as WordPerfect tables; the running header and footer as WordPerfect's own, with a page number
// that is only a number made WordPerfect's page numbering; footnotes found under the text and tied to their marks;
// and the pages' size and margins. Pictures, lines and boxes are left out and noted in the report.
import { PdfDocument } from '../document';
import { pagesOf } from '../pages';
import { analyzePage } from '../content/interpreter';
import { Rect } from '../geometry';
import { TextBlock, TextLine } from '../text/extract';
import { tableToRows } from '../text/tables';
import { analyzeLayout } from './export';
import { wordFontName, wordFontStyle } from './docx-layout';
import { WpBlock, WpParagraph, WpRun, writeWordPerfect } from './wpd';

export interface WordPerfectExportOptions {
  pages?: number[];
  /** Hard page breaks where the PDF's pages end, so that pages stay as they were. On unless turned off. */
  keepPageBreaks?: boolean;
}

export interface WordPerfectExportResult {
  bytes: Uint8Array;
  report: { pages: number; paragraphs: number; tables: number; footnotes: number; header: boolean; footer: boolean; pageNumbers: string; font: { name: string; size: number }; margins: [number, number, number, number]; notes: string[]; missingCharacters: string[] };
}

const hex = (rgb: readonly number[]): string => rgb.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('').toUpperCase();

/**
 * A line's text in runs of one look, superscripts and subscripts marked by where they sit against the baseline, and
 * letters with a thin rule just under them underlined, as PDFs draw underlining.
 */
function lineRuns(l: TextLine, base: { name: string; size: number }, rules: Rect[] = []): WpRun[] {
  const runs: WpRun[] = [];
  const under = rules.filter((r) => r.y1 <= l.baseline + 0.6 && r.y1 >= l.baseline - Math.max(3.5, l.fontSize * 0.35) && r.x1 > l.rect.x0 && r.x0 < l.rect.x1);
  let ruled = false;
  for (const c of l.chars) {
    const run = c.run;
    const style = wordFontStyle(run.font);
    const size = Math.round((run.renderedSize || l.fontSize || base.size) * 2) / 2;
    const rise = c.glyph ? c.glyph.y - l.baseline : 0;
    const smaller = size < l.fontSize * 0.85;
    // A space keeps the underline only between underlined words, which the next letter settles.
    if (c.glyph) ruled = under.some((r) => r.x0 - 0.6 <= c.glyph!.x && c.glyph!.x + c.glyph!.adv <= r.x1 + 0.6);
    const look: WpRun = {
      text: '',
      underline: ruled || undefined,
      bold: style.bold || undefined,
      italic: style.italic || undefined,
      // A symbol font's bullets and dashes are in every text font, and a font named for symbols is read as symbol-coded.
      font: /symbol|dingbats/i.test(wordFontName(run.font)) ? undefined : wordFontName(run.font),
      size: smaller && Math.abs(rise) > size * 0.2 ? undefined : size,
      color: hex(run.fill.rgb),
      superscript: smaller && rise > size * 0.2 ? true : undefined,
      subscript: smaller && rise < -size * 0.2 ? true : undefined,
    };
    const last = runs[runs.length - 1];
    const same = last && last.bold === look.bold && last.italic === look.italic && last.underline === look.underline && last.font === look.font && last.size === look.size && last.color === look.color && last.superscript === look.superscript && last.subscript === look.subscript;
    if (same || (!c.glyph && last)) last.text += c.ch;
    else runs.push({ ...look, text: c.ch });
  }
  return runs;
}

/** Lines of a block as a paragraph's runs: joined by a space, or straight on after a hyphen at a line's end. */
function blockRuns(b: TextBlock, base: { name: string; size: number }, rules: Rect[] = []): WpRun[] {
  const runs: WpRun[] = [];
  b.lines.forEach((l, i) => {
    const these = lineRuns(l, base, rules);
    if (i && runs.length) {
      const prev = runs[runs.length - 1];
      if (!/-$/.test(prev.text) && !/\s$/.test(prev.text)) prev.text += ' ';
    }
    for (const r of these) {
      const prev = runs[runs.length - 1];
      if (prev && prev.font === r.font && prev.size === r.size && prev.bold === r.bold && prev.italic === r.italic && prev.underline === r.underline && prev.color === r.color && prev.superscript === r.superscript && prev.subscript === r.subscript) prev.text += r.text;
      else runs.push(r);
    }
  });
  for (const r of runs) r.text = r.text.replace(/\s+/g, ' ');
  // An underlined run's trailing space stays with the plain text after it.
  for (let i = 0; i + 1 < runs.length; i++) {
    if (runs[i].underline && !runs[i + 1].underline && runs[i].text.endsWith(' ')) {
      runs[i].text = runs[i].text.slice(0, -1);
      runs[i + 1].text = ` ${runs[i + 1].text}`;
    }
  }
  return runs.filter((r) => r.text);
}

/** Thin horizontal rules on a page, which underline the text just above them. */
function rulesOf(doc: PdfDocument, pageIndex: number): Rect[] {
  const content = analyzePage(doc, pagesOf(doc).page(pageIndex).dict);
  return content.paths.filter((p) => (p.stroke || p.fill) && p.bbox.y1 - p.bbox.y0 <= 1.6 && p.bbox.x1 - p.bbox.x0 > 2).map((p) => p.bbox);
}

/** Whether any of the pages draws a picture of its own, by its resources, without decoding any. */
function hasPictures(doc: PdfDocument, pages: number[]): boolean {
  const tree = pagesOf(doc);
  return pages.some((i) => {
    const xobjects = doc.dictOf(doc.dictOf(tree.page(i).dict.get('Resources'))?.get('XObject'));
    if (!xobjects) return false;
    for (const key of xobjects.keys()) if (doc.nameOf(doc.dictOf(xobjects.get(key))?.get('Subtype')) === 'Image') return true;
    return false;
  });
}

const PAGE_NUMBER = /^\s*(page\s+)?\d{1,4}(\s+of\s+\d{1,4})?\s*$|^\s*-\s*\d{1,4}\s*-\s*$/i;

/** Converts to WordPerfect, flowing, with what WordPerfect can hold of the layout. */
export function exportWordPerfect(doc: PdfDocument, o: WordPerfectExportOptions = {}): WordPerfectExportResult {
  const layouts = analyzeLayout(doc, o.pages, { images: false, tables: true });
  const notes = new Set<string>();
  const first = layouts[0];
  const width = first?.width ?? 612;
  const height = first?.height ?? 792;
  // The usual font is the one most of the text is in.
  const counts = new Map<string, number>();
  for (const pg of layouts) for (const l of pg.lines) for (const r of l.runs) {
    const key = `${wordFontName(r.font)}|${Math.round((r.renderedSize || l.fontSize) * 2) / 2}`;
    counts.set(key, (counts.get(key) ?? 0) + r.text.length);
  }
  const [topKey] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? ['Times New Roman|12'];
  const font = { name: topKey.split('|')[0], size: Number(topKey.split('|')[1]) || 12 };

  // Margins, from where the body text sits.
  let [left, right, top, bottom] = [Infinity, 0, 0, Infinity];
  layouts.forEach((pg) => {
    for (const el of pg.elements) {
      if (el.kind !== 'block' || el.block.role === 'header' || el.block.role === 'footer') continue;
      left = Math.min(left, el.block.rect.x0);
      right = Math.max(right, el.block.rect.x1);
      top = Math.max(top, el.block.rect.y1);
      bottom = Math.min(bottom, el.block.rect.y0);
    }
  });
  const clamp = (v: number): number => Math.max(18, Math.min(216, Number.isFinite(v) ? v : 72));
  const margins: [number, number, number, number] = [clamp(height - top - 2), clamp(width - right - 2), clamp(bottom - 2), clamp(left - 2)];
  const textWidth = width - margins[1] - margins[3];

  // The running header and footer: what the first page with one has at its top and foot.
  let header: WpParagraph[] | undefined;
  let footer: WpParagraph[] | undefined;
  let pageNumbers: 'none' | 'top-center' | 'top-right' | 'bottom-center' | 'bottom-right' | 'bottom-left' = 'none';
  const furniture = (role: 'header' | 'footer'): WpParagraph[] | undefined => {
    for (const pg of layouts) {
      const blocks = pg.elements.flatMap((el) => (el.kind === 'block' && el.block.role === role ? [el.block] : []));
      if (!blocks.length) continue;
      const kept: WpParagraph[] = [];
      for (const b of blocks) {
        if (PAGE_NUMBER.test(b.text)) {
          const center = (b.rect.x0 + b.rect.x1) / 2;
          const at = center > width * 0.62 ? 'right' : center < width * 0.38 ? 'left' : 'center';
          pageNumbers = `${role === 'header' ? 'top' : 'bottom'}-${at === 'left' && role === 'header' ? 'center' : at}` as typeof pageNumbers;
          continue;
        }
        kept.push({ runs: blockRuns(b, font), align: Math.abs((b.rect.x0 + b.rect.x1) / 2 - width / 2) < width * 0.05 ? 'center' : undefined });
      }
      return kept.length ? kept : undefined;
    }
    return undefined;
  };
  header = furniture('header');
  footer = furniture('footer');

  const blocks: WpBlock[] = [];
  let paragraphs = 0;
  let tables = 0;
  let footnotes = 0;
  layouts.forEach((pg, k) => {
    const rules = rulesOf(doc, pg.index);
    const body = pg.elements.filter((el) => !(el.kind === 'block' && (el.block.role === 'header' || el.block.role === 'footer')));
    // Footnotes: small type below the text, each starting with the number of a raised mark in the text above it.
    const marks = new Map<string, WpRun>();
    const made: Array<{ el: (typeof body)[number]; para?: WpParagraph; table?: WpBlock }> = [];
    body.forEach((el, i) => {
      if (el.kind === 'image') return;
      if (el.kind === 'table') {
        const rows = tableToRows(el.table);
        const cols = el.table.cols;
        made.push({ el, table: { kind: 'table', widths: Array.from({ length: cols }, () => (el.table.rect.x1 - el.table.rect.x0) / cols), rows: rows.map((r) => r.map((c) => (c ? [{ text: c }] : []))), headerRows: 1 } });
        tables++;
        return;
      }
      const b = el.block;
      const runs = blockRuns(b, font, rules);
      if (!runs.length) return;
      for (const r of runs) if (r.superscript && /^\d{1,3}$/.test(r.text.trim())) marks.set(r.text.trim(), r);
      // Alignment, indents and spacing, from where the lines sit.
      const xs = b.lines.map((l) => l.rect.x0);
      const rest = xs.length > 1 ? Math.min(...xs.slice(1)) : xs[0];
      const center = (b.rect.x0 + b.rect.x1) / 2;
      const middle = margins[3] + textWidth / 2;
      let align: WpParagraph['align'];
      if (Math.abs(center - middle) < textWidth * 0.03 && b.rect.x1 - b.rect.x0 < textWidth * 0.9) align = 'center';
      else if (b.rect.x1 > width - margins[1] - 4 && b.rect.x0 > margins[3] + textWidth * 0.3) align = 'right';
      else if (b.lines.length > 2 && b.lines.slice(0, -1).every((l) => l.rect.x1 > b.rect.x1 - 2)) align = 'full';
      const next = body[i + 1];
      const pitch = b.lines.length > 1 ? (b.lines[0].baseline - b.lines[b.lines.length - 1].baseline) / (b.lines.length - 1) : b.lines[0].fontSize * 1.2;
      const nextTop = next?.kind === 'block' ? next.block.lines[0].baseline : next?.kind === 'table' ? next.table.rect.y1 - 10 : undefined;
      const after = nextTop !== undefined ? Math.max(0, b.lines[b.lines.length - 1].baseline - nextTop - pitch) : 0;
      const size = b.lines[0].fontSize || font.size;
      const spacing = b.lines.length > 1 ? pitch / (size * 1.15) : 1;
      made.push({
        el,
        para: {
          runs,
          align: align === 'left' ? undefined : align,
          left: align === 'center' || align === 'right' ? undefined : Math.max(0, rest - margins[3]) || undefined,
          firstLine: align === 'center' || align === 'right' ? undefined : Math.round(xs[0] - rest) || undefined,
          after: after > 1 ? Math.round(after) : undefined,
          lineSpacing: spacing > 1.3 ? Math.round(spacing * 10) / 10 : undefined,
        },
      });
    });
    // Blocks in smaller type, under the text: each line starting with a mark's number starts that mark's footnote,
    // and the lines after it, up to the next such line, are the rest of it.
    const bodyBottom = Math.min(...made.map((m) => (m.para && m.el.kind === 'block' && m.el.block.lines[0].fontSize >= font.size * 0.9 ? m.el.block.rect.y0 : Infinity)));
    for (const m of made) {
      if (!m.para || m.el.kind !== 'block') continue;
      const b = m.el.block;
      if (b.lines[0].fontSize >= font.size * 0.9 || b.rect.y1 > bodyBottom + 1) continue;
      const notes: Array<{ mark: WpRun; lines: TextLine[] }> = [];
      for (const l of b.lines) {
        const number = /^\s*(\d{1,3})(?=[.)\s]|[A-Z])/.exec(l.text)?.[1];
        const mark = number ? marks.get(number) : undefined;
        if (mark && !mark.footnote && !notes.some((n) => n.mark === mark)) notes.push({ mark, lines: [l] });
        else if (notes.length) notes[notes.length - 1].lines.push(l);
        else break;
      }
      if (!notes.length) continue;
      for (const n of notes) {
        const runs = blockRuns({ ...b, lines: n.lines, text: n.lines.map((l) => l.text).join(' ') }, font);
        // The note's own number goes, as WordPerfect numbers notes itself.
        while (runs.length && /^\s*\d{0,3}[.)]?\s*$/.test(runs[0].text)) runs.shift();
        if (runs[0]) runs[0].text = runs[0].text.replace(/^\s*\d{1,3}[.)]?\s*/, '');
        n.mark.footnote = [{ runs: runs.filter((r) => r.text) }];
        n.mark.text = '';
        footnotes++;
      }
      m.para = undefined;
    }
    for (const m of made) {
      if (m.table) blocks.push(m.table);
      else if (m.para) {
        m.para.runs = m.para.runs.filter((r) => r.text || r.footnote);
        if (m.para.runs.length) {
          blocks.push(m.para);
          paragraphs++;
        }
      }
    }
    if (o.keepPageBreaks !== false && k < layouts.length - 1) blocks.push({ kind: 'pageBreak' });
  });
  if (hasPictures(doc, layouts.map((pg) => pg.index))) notes.add('Pictures were left out: WordPerfect keeps them in graphics boxes, which Folio does not write.');
  notes.add('Lines, boxes and shading drawn on the pages were left out, as were named styles: the text keeps its fonts, sizes, bold and italic, alignment, indents and spacing as direct formatting.');
  const written = writeWordPerfect({ width, height, margins, font, blocks, header, footer, pageNumbers });
  if (written.missing.length) notes.add(`WordPerfect has no place for ${written.missing.length} of the characters used (${written.missing.slice(0, 8).join(' ')}), which became question marks.`);
  return {
    bytes: written.bytes,
    report: { pages: layouts.length, paragraphs, tables, footnotes, header: !!header, footer: !!footer, pageNumbers, font, margins, notes: [...notes], missingCharacters: written.missing },
  };
}
