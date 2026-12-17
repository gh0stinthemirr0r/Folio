// Word files that keep each page as it was laid out: its size, every line of text where it stood, the lines, boxes and
// fills as shapes, and the pictures in place, all of it still editable in Word.
//
// Text goes in text boxes fixed to the page, one for each run of evenly spaced lines, and each line is a paragraph of
// its own that starts where the line did, with a tab stop wherever the PDF left a gap. Word puts a line's baseline 0.805
// of an exact line height below the line's top, as Folio measured it in Word, so each baseline lands where the PDF had
// it. Spacing the PDF added between letters is added in Word too, and fonts are named as Word knows them, the open fonts
// drawn to the same widths as Microsoft's by Microsoft's names.
import { strToU8, zipSync, Zippable } from 'fflate';
import { PdfDocument } from '../document';
import { analyzePage, GlyphBox, ImageItem, TextRun } from '../content/interpreter';
import { buildBlocks, buildLines, TextLine } from '../text/extract';
import { pagesOf } from '../pages';
import { escapeXml } from '../xml';
import { Matrix, mul, rectIntersection, rotateDeg } from '../geometry';
import { addXObjectResource, pageAsForm } from '../edit/stamping';
import { formatNumber as fmt } from '../objects';
import { applyPrintMarkup } from '../print/sheets';
import { LOOK_ALIKE, SAME_WIDTHS } from '../fonts/embed';
import { pageImage, paintOrderShapes, ShapePlace } from './export';
import type { LoadedFont } from '../fonts/loaded';

const EMU = 12700;
/** Where Word puts the baseline of a line set to an exact height, as a share of that height below its top. */
const BASELINE = 0.805;
const WPS = 'http://schemas.microsoft.com/office/word/2010/wordprocessingShape';
const xmlHeader = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NAMESPACES =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" ' +
  'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" mc:Ignorable="w14"';

const emu = (pt: number): number => Math.round(pt * EMU);
const twips = (pt: number): number => Math.round(pt * 20);
const hex = (rgb: readonly number[]): string => rgb.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
const clean = (s: string): string => escapeXml(s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, ''));

// ------------------------------------------------------------------ fonts as Word names them

const titled = (s: string): string => s.replace(/\b[a-z]/g, (c) => c.toUpperCase());
/** The open fonts Folio draws with in place of Microsoft's, back to the names Word has. */
const OPEN_TO_WORD = new Map<string, string>();
for (const table of [SAME_WIDTHS, LOOK_ALIKE]) {
  for (const [word, opens] of Object.entries(table)) for (const open of opens) if (!OPEN_TO_WORD.has(open.toLowerCase().replace(/\s+/g, ''))) OPEN_TO_WORD.set(open.toLowerCase().replace(/\s+/g, ''), titled(word));
}
const STANDARD: Record<string, string> = { helvetica: 'Arial', arial: 'Arial', times: 'Times New Roman', timesroman: 'Times New Roman', timesnewroman: 'Times New Roman', courier: 'Courier New', couriernew: 'Courier New', symbol: 'Segoe UI Symbol', zapfdingbats: 'Segoe UI Symbol' };

/** Families whose PostScript names add "MT" or "PS" that their own names do not have. Gill Sans MT and Tw Cen MT keep it. */
const MAKER_SUFFIXED = new Set(['arial', 'arialnarrow', 'timesnewroman', 'couriernew', 'bookantiqua', 'centurygothic', 'bookmanoldstyle', 'garamond', 'monotypecorsiva', 'century', 'centuryschoolbook', 'symbol', 'wingdings']);
/** Weights and widths Windows names as families of their own, as Segoe UI Semibold, Calibri Light or Arial Narrow. */
const STYLED_FAMILY = /^(semi|demi)?bold$|^(semi|demi|extra|ultra)?light$|^black$|^medium$|^thin$|^heavy$|^(semi|extra|ultra)?(condensed|narrow)$|^extrabold$/i;
const styleWords = (font: LoadedFont): string[] => font.displayName.split(/[-,]/).slice(1).join(' ').split(/(?=[A-Z])|\s+/).filter(Boolean);

/** The family Word knows a PDF font by: its PostScript name without its subset tag, style and maker's suffixes, spaced out. */
export function wordFontName(font: LoadedFont): string {
  const name = font.displayName.replace(/,.*$/, '');
  let family = name.split('-')[0];
  const stripped = family.replace(/(PSMT|PS|MT)$/, '');
  if (MAKER_SUFFIXED.has(stripped.toLowerCase()) || /PSMT$|PS$/.test(family)) family = stripped;
  const key = family.toLowerCase();
  if (STANDARD[key]) return STANDARD[key];
  if (STANDARD[stripped.toLowerCase()]) return STANDARD[stripped.toLowerCase()];
  if (OPEN_TO_WORD.has(key)) return OPEN_TO_WORD.get(key)!;
  // A name the writing program made up says nothing of the font, so it is matched by kind.
  if (!family || font.isType3 || /^(F|T|TT|C|R|Font)\d+(_\d+)?$/i.test(family)) return font.isFixedPitch ? 'Courier New' : font.isSerif ? 'Times New Roman' : 'Arial';
  const spaced = family.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/([a-z])(MT)$/, '$1 $2').replace(/([a-z])(\d+)$/, '$1 $2');
  // A weight Windows keeps as a family of its own goes in the name, and the rest of the style in bold and italic.
  const styled = styleWords(font).filter((w) => STYLED_FAMILY.test(w) && !/^bold$/i.test(w));
  return styled.length ? `${spaced} ${styled.map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase()).join(' ')}` : spaced;
}

const styleOf = (font: LoadedFont): { bold: boolean; italic: boolean } => {
  const words = styleWords(font).join(' ');
  // A semibold or a black face is its own family in Windows: Word makes it bold only where the face is bold itself.
  const ownFamily = /semibold|demibold|black|heavy|medium|light/i.test(words);
  return { bold: (font.isBold && !ownFamily) || /(^|\s)bold/i.test(words) && !/(semi|demi)\s*bold/i.test(words), italic: font.isItalic || /italic|oblique/i.test(words) };
};
export { styleOf as wordFontStyle };

// ------------------------------------------------------------------ pages that stand upright

/** A copy whose pages stand as they are shown, any /Rotate turned into the content, so that positions read straight. */
function uprightCopy(doc: PdfDocument, pages: number[]): { doc: PdfDocument; pages: number[] } {
  const tree = pagesOf(doc);
  if (!pages.some((i) => tree.rotation(tree.page(i).dict) % 360 !== 0)) return { doc, pages };
  const out = PdfDocument.create(doc.report.pdfVersion);
  const ot = pagesOf(out);
  for (const i of pages) {
    const rot = ((tree.rotation(tree.page(i).dict) % 360) + 360) % 360;
    const f = pageAsForm(out, doc, i);
    const bw = f.box.x1 - f.box.x0;
    const bh = f.box.y1 - f.box.y0;
    const [dw, dh] = rot % 180 ? [bh, bw] : [bw, bh];
    const page = ot.addPage([dw, dh]);
    const name = addXObjectResource(out, page.dict, f.ref, 'P');
    // The page's center to the origin, turned as /Rotate turns it (clockwise), then to the new page's center.
    const m: Matrix = mul([1, 0, 0, 1, -(f.box.x0 + bw / 2), -(f.box.y0 + bh / 2)], mul(rotateDeg(-rot), [1, 0, 0, 1, dw / 2, dh / 2]));
    ot.setContentBytes(page.dict, new TextEncoder().encode(`q ${m.map(fmt).join(' ')} cm /${name} Do Q\n`));
  }
  return { doc: out, pages: pages.map((_, k) => k) };
}

// ------------------------------------------------------------------ choosing a layout

/** Whether a document's pages need keeping as laid out, and why: flowing text cannot hold forms, columns or turned text. */
export function chooseDocxLayout(doc: PdfDocument, pages: number[]): { layout: 'page' | 'flow'; why: string[] } {
  const why = new Set<string>();
  const tree = pagesOf(doc);
  for (const i of pages.slice(0, 12)) {
    const page = tree.page(i).dict;
    if (tree.rotation(page) % 360) why.add('a page is turned');
    const annots = doc.arrayOf(page.get('Annots')) ?? [];
    if (annots.some((a) => doc.nameOf(doc.dictOf(a)?.get('Subtype')) === 'Widget')) why.add('it has form fields');
    const content = analyzePage(doc, page);
    if (content.items.filter((x) => x.kind === 'path' && (x.fill || x.stroke)).length >= 40) why.add('it is drawn with many lines and boxes');
    const lines = buildLines(content.texts).filter((l) => l.text.trim());
    if (lines.some((l) => Math.abs(l.angle) >= 0.5)) why.add('some text runs at an angle');
    const crop = tree.cropBox(page);
    const flat = lines.filter((l) => Math.abs(l.angle) < 0.5);
    const blocks = buildBlocks(flat, crop.x1 - crop.x0, crop.y1 - crop.y0);
    if (new Set(blocks.filter((b) => b.lines.length >= 3).map((b) => b.column)).size >= 2) why.add('it is set in columns');
    const area = (crop.x1 - crop.x0) * (crop.y1 - crop.y0);
    for (const im of content.images) {
      const b = im.bbox;
      if ((b.x1 - b.x0) * (b.y1 - b.y0) < area * 0.05) continue;
      if (flat.some((l) => l.rect.x0 < b.x1 && l.rect.x1 > b.x0 && l.rect.y0 < b.y1 && l.rect.y1 > b.y0)) why.add('text is set over pictures');
    }
  }
  return { layout: why.size ? 'page' : 'flow', why: [...why] };
}

// ------------------------------------------------------------------ text

interface Piece {
  text: string;
  run: TextRun;
  /** Where it starts along the baseline, in points from the line's start. */
  at: number;
  rise: number;
  natural: number;
  chars: number;
  /** Drawn twice, a little apart, as some programs make text look bold. */
  doubled?: boolean;
}

interface Segment {
  at: number;
  end: number;
  pieces: Piece[];
}

/** A line cut where the PDF left gaps, each part in pieces of one look, with where each starts along the baseline. */
function segmentsOf(l: TextLine, origin: { x: number; y: number }, dir: { x: number; y: number }): Segment[] {
  const along = (g: GlyphBox): number => (g.x - origin.x) * dir.x + (g.y - origin.y) * dir.y;
  const across = (g: GlyphBox): number => -(g.x - origin.x) * dir.y + (g.y - origin.y) * dir.x;
  const segments: Segment[] = [];
  let seg: Segment | null = null;
  let piece: Piece | null = null;
  let prev: { g: GlyphBox; run: TextRun } | null = null;
  let space = false;
  const lookOf = (run: TextRun, rise: number): string => `${run.fontKey}|${run.renderedSize.toFixed(2)}|${hex(run.fill.rgb)}|${run.renderMode}|${Math.round(rise * 2)}`;
  for (const c of l.chars) {
    // Spaces only mark gaps: where the words go is where their letters are. Forms often draw text over a row of
    // spaces, which would otherwise come between its letters.
    if (!c.glyph || c.glyph.isSpace || !c.ch.trim()) {
      space = true;
      continue;
    }
    const g = c.glyph;
    const size = c.run.renderedSize || l.fontSize || 10;
    const pos = along(g);
    // The same letter again where it just was is the same letter drawn twice, to look bold.
    if (prev && piece && piece.text.endsWith(c.ch) && Math.abs(pos - along(prev.g)) < Math.max(0.6, 0.12 * size)) {
      piece.doubled = true;
      continue;
    }
    const rise = Math.abs(l.angle) < 0.5 ? g.y - l.baseline : across(g);
    const jump = prev ? pos - (along(prev.g) + prev.g.adv) : 0;
    if (!seg || jump > Math.max(2, 0.8 * size)) {
      seg = { at: pos, end: pos, pieces: [] };
      segments.push(seg);
      piece = null;
      space = false;
    }
    // A gap between words goes with the words before it, whatever look the next one has. One wider or narrower than a
    // space, as justified text and set-off numbers have, is a space of its own, as wide as the gap, so that the next
    // word starts where it did.
    // Only where the text has a space: a gap with none, as in letter-spaced type, is spacing between letters.
    if (space && piece && piece.text && !piece.text.endsWith(' ')) {
      const natural = ((piece.run.font.widthOfText(' ') || 250) / 1000) * (piece.run.renderedSize || size);
      const from = prev ? along(prev.g) + prev.g.adv : pos;
      if (Math.abs(pos - from - natural) <= 0.35) {
        piece.text += ' ';
        piece.chars++;
        piece.natural += natural;
      } else {
        seg.pieces.push({ text: ' ', run: piece.run, at: from, rise: piece.rise, natural, chars: 1 });
        piece = null;
      }
    }
    space = false;
    const look = lookOf(c.run, Math.abs(rise) > 0.4 ? rise : 0);
    if (!piece || lookOf(piece.run, piece.rise) !== look) {
      piece = { text: '', run: c.run, at: pos, rise: Math.abs(rise) > 0.4 ? rise : 0, natural: 0, chars: 0 };
      seg.pieces.push(piece);
    }
    piece.text += c.ch;
    piece.chars += c.ch.length;
    const width = c.run.font.isType3 ? g.adv : (c.run.font.widthOfCode(g.code) / 1000) * size;
    piece.natural += Number.isFinite(width) && width > 0 ? width : g.adv;
    seg.end = Math.max(seg.end, pos + g.adv);
    prev = { g, run: c.run };
  }
  return segments;
}

/** A run of Word text in the look of a piece, with the spacing between letters that makes it as long as it was. */
function wordRun(p: Piece, width: number): string {
  const font = p.run.font;
  const family = escapeXml(wordFontName(font));
  const { bold, italic } = styleOf(font);
  const props: string[] = [`<w:rFonts w:ascii="${family}" w:hAnsi="${family}" w:cs="${family}" w:eastAsia="${family}"/>`];
  if (bold || p.doubled) props.push('<w:b/><w:bCs/>');
  if (italic) props.push('<w:i/><w:iCs/>');
  const stroked = p.run.renderMode === 1 || p.run.renderMode === 5;
  const color = hex((stroked ? p.run.stroke : p.run.fill).rgb);
  if (color !== '000000') props.push(`<w:color w:val="${color}"/>`);
  // Extra space the PDF put between letters, spread over each of them as Word does.
  const extra = p.chars >= 1 ? (width - p.natural) / p.chars : 0;
  const spacing = Math.max(-600, Math.min(600, Math.round(extra * 20)));
  if (Math.abs(spacing) >= 1) props.push(`<w:spacing w:val="${spacing}"/>`);
  // In the order Word's schema puts them: the raise before the size.
  if (p.rise) props.push(`<w:position w:val="${Math.round(p.rise * 2)}"/>`);
  const size = Math.max(2, Math.min(3276, Math.round((p.run.renderedSize || 10) * 2)));
  props.push(`<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>`);
  // Text that is there to be found but not seen, as over a scan, stays unseen.
  if (p.run.renderMode === 3 || p.run.renderMode === 7) props.push('<w14:textFill><w14:solidFill><w14:srgbClr w14:val="FFFFFF"><w14:alpha w14:val="100000"/></w14:srgbClr></w14:solidFill></w14:textFill>');
  return `<w:r><w:rPr>${props.join('')}</w:rPr><w:t xml:space="preserve">${clean(p.text)}</w:t></w:r>`;
}

/** A line as a paragraph of exactly its height, starting where it did, with tabs to where each later part starts. */
function lineParagraph(segments: Segment[], start: number, height: number): string {
  if (!segments.length) return `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="${Math.max(20, height)}" w:lineRule="exact"/></w:pPr></w:p>`;
  const tabs = segments.slice(1).map((s) => `<w:tab w:val="left" w:pos="${twips(s.at - start)}"/>`).join('');
  const runs: string[] = [];
  segments.forEach((s, i) => {
    if (i) runs.push('<w:r><w:tab/></w:r>');
    s.pieces.forEach((p, k) => {
      const next = s.pieces[k + 1];
      runs.push(wordRun(p, (next ? next.at : s.end) - p.at));
    });
  });
  // Tab stops come before the spacing and indents in the schema's order.
  return `<w:p><w:pPr>${tabs ? `<w:tabs>${tabs}</w:tabs>` : ''}<w:spacing w:before="0" w:after="0" w:line="${Math.max(20, height)}" w:lineRule="exact"/><w:ind w:left="${twips(segments[0].at - start)}" w:right="0" w:firstLine="0"/><w:jc w:val="left"/></w:pPr>${runs.join('')}</w:p>`;
}

/** Lines in runs of even spacing, top to bottom, each run one text box. */
function evenRuns(lines: TextLine[]): TextLine[][] {
  const sorted = [...lines].sort((a, b) => b.baseline - a.baseline || a.rect.x0 - b.rect.x0);
  const out: TextLine[][] = [];
  let cur: TextLine[] = [];
  let pitch = 0;
  for (const l of sorted) {
    const last = cur[cur.length - 1];
    if (last) {
      const gap = last.baseline - l.baseline;
      const size = Math.max(last.fontSize, l.fontSize, 1);
      if (gap > size * 0.85 && gap < size * 2.5 && (!pitch || Math.abs(gap - pitch) <= 0.6)) {
        pitch ||= gap;
        cur.push(l);
        continue;
      }
      out.push(cur);
    }
    cur = [l];
    pitch = 0;
  }
  if (cur.length) out.push(cur);
  return out;
}

// ------------------------------------------------------------------ the document

export interface DocxLayoutOptions {
  pages?: number[];
  images?: boolean;
}

export interface DocxLayoutResult {
  bytes: Uint8Array;
  pages: number;
  textBoxes: number;
  shapes: number;
  pictures: number;
  notes: string[];
}

/** Word's largest page, 22 inches a side. */
const WORD_MAX = 22 * 72;

/**
 * Converts to a Word document that keeps each page as laid out, with its text, lines, boxes and pictures editable. The
 * document given is changed as printing changes it: form fields' and comments' appearances become part of the pages.
 */
export function exportDocxLayout(copy: PdfDocument, o: DocxLayoutOptions = {}): DocxLayoutResult {
  const count = pagesOf(copy).count;
  const chosen = o.pages?.length ? o.pages.filter((i) => i >= 0 && i < count) : Array.from({ length: count }, (_, i) => i);
  // What a page shows is what goes: form fields' and comments' own appearances become part of it, as when printed.
  applyPrintMarkup(copy, 'documentAndMarkups', chosen);
  const { doc, pages } = uprightCopy(copy, chosen);
  const tree = pagesOf(doc);
  const notes = new Set<string>();
  const media: Array<{ name: string; bytes: Uint8Array; rid: string }> = [];
  let id = 1;
  let z = 251658240;
  let shapes = 0;
  let pictures = 0;
  let textBoxes = 0;
  const anchor = (sid: number, at: ShapePlace, name: string, behind: boolean, data: string): string =>
    `<w:r><w:rPr><w:noProof/><w:sz w:val="2"/></w:rPr><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${z++}" behindDoc="${behind ? 1 : 0}" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>${at.x}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>${at.y}</wp:posOffset></wp:positionV><wp:extent cx="${at.cx}" cy="${at.cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/><wp:docPr id="${sid}" name="${name} ${sid}"/><wp:cNvGraphicFramePr/><a:graphic>${data}</a:graphic></wp:anchor></w:drawing></w:r>`;
  const sections: Array<{ w: number; h: number; runs: string[] }> = [];
  for (const pageIndex of pages) {
    const page = tree.page(pageIndex).dict;
    const crop = tree.cropBox(page);
    let W = crop.x1 - crop.x0;
    let H = crop.y1 - crop.y0;
    if (W > WORD_MAX || H > WORD_MAX) {
      notes.add('A page larger than Word allows, 22 inches a side, was cut down to that size; what lay beyond its edge is off the page.');
      W = Math.min(W, WORD_MAX);
      H = Math.min(H, WORD_MAX);
    }
    const runs: string[] = [];
    // Lines, boxes, fills and pictures in the order they were painted, behind the text.
    const picture = (item: ImageItem, sid: number): string | null => {
      if (o.images === false) return null;
      const b = item.bbox;
      const shown = item.state.clip ? rectIntersection(b, item.state.clip) : b;
      if (!shown || shown.x1 - shown.x0 < 0.05 || shown.y1 - shown.y0 < 0.05) return null;
      const image = pageImage(doc, item);
      if (!image) return null;
      const ext = image.jpeg ? 'jpeg' : 'png';
      const rid = `rIdImg${media.length + 1}`;
      media.push({ name: `image${media.length + 1}.${ext}`, bytes: image.jpeg ?? image.png!, rid });
      const m = item.ctm;
      const straight = Math.abs(m[1]) < 1e-6 && Math.abs(m[2]) < 1e-6;
      if (!straight) notes.add('Pictures turned at an angle are placed upright in the space they covered.');
      const flipH = straight && m[0] < 0;
      const flipV = straight && m[3] < 0;
      const w = b.x1 - b.x0 || 1;
      const h = b.y1 - b.y0 || 1;
      // What the clip hides is cropped off, from the picture's own sides when it is flipped.
      let [l, t, r, bot] = [(shown.x0 - b.x0) / w, (b.y1 - shown.y1) / h, (b.x1 - shown.x1) / w, (shown.y0 - b.y0) / h];
      if (flipH) [l, r] = [r, l];
      if (flipV) [t, bot] = [bot, t];
      const pct = (v: number): number => Math.round(Math.max(0, v) * 100000);
      const crops = l + t + r + bot > 0.0005 ? `<a:srcRect l="${pct(l)}" t="${pct(t)}" r="${pct(r)}" b="${pct(bot)}"/>` : '';
      const at = { x: emu(shown.x0 - crop.x0), y: emu(crop.y1 - shown.y1), cx: Math.max(1, emu(shown.x1 - shown.x0)), cy: Math.max(1, emu(shown.y1 - shown.y0)) };
      pictures++;
      return anchor(sid, at, 'Picture', true, `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${sid}" name="Picture ${sid}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rid}"/>${crops}<a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm${flipH ? ' flipH="1"' : ''}${flipV ? ' flipV="1"' : ''}><a:off x="0" y="0"/><a:ext cx="${at.cx}" cy="${at.cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData>`);
    };
    const drawn = paintOrderShapes(doc, pageIndex, id, picture, {
      artifacts: true,
      shape: (sid, at, geometry, fill) => {
        shapes++;
        return anchor(sid, at, 'Shape', true, `<a:graphicData uri="${WPS}"><wps:wsp><wps:cNvSpPr/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${at.cx}" cy="${at.cy}"/></a:xfrm>${geometry}${fill}</wps:spPr><wps:bodyPr/></wps:wsp></a:graphicData>`);
      },
    });
    id = drawn.next;
    runs.push(...drawn.xml);

    // Text, in front.
    const content = analyzePage(doc, page);
    const lines = buildLines(content.texts).filter((l) => l.text.trim() && l.chars.some((c) => c.glyph));
    const flat = lines.filter((l) => Math.abs(l.angle) < 0.5);
    const turned = lines.filter((l) => Math.abs(l.angle) >= 0.5);
    const groups: TextLine[][] = [];
    const placed = new Set<TextLine>();
    for (const b of buildBlocks(flat, W, H)) {
      for (const g of evenRuns(b.lines)) {
        groups.push(g);
        g.forEach((l) => placed.add(l));
      }
    }
    for (const l of flat) if (!placed.has(l)) groups.push([l]);
    const textBox = (sid: number, at: ShapePlace, rot: number, paragraphs: string): string => {
      textBoxes++;
      return anchor(sid, at, 'Text', false, `<a:graphicData uri="${WPS}"><wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm${rot ? ` rot="${Math.round(rot * 60000)}"` : ''}><a:off x="0" y="0"/><a:ext cx="${at.cx}" cy="${at.cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></wps:spPr><wps:txbx><w:txbxContent>${paragraphs}</w:txbxContent></wps:txbx><wps:bodyPr rot="0" vert="horz" wrap="none" lIns="0" tIns="0" rIns="0" bIns="0" anchor="t" anchorCtr="0" upright="0"><a:noAutofit/></wps:bodyPr></wps:wsp></a:graphicData>`);
    };
    for (const group of groups) {
      // Each line starts at its first glyph's own origin, where Word starts it too.
      const firstGlyph = (l: TextLine): GlyphBox => l.chars.find((c) => c.glyph)!.glyph!;
      const start = Math.min(...group.map((l) => firstGlyph(l).x));
      const dir = { x: 1, y: 0 };
      const segs = group.map((l) => segmentsOf(l, { x: start, y: l.baseline }, dir));
      const size = Math.max(...group.map((l) => l.fontSize || 10));
      // Each line's exact height, so that every baseline falls where it was, in twips that add up without drifting.
      const firstPitch = group.length > 1 ? group[0].baseline - group[1].baseline : size * 1.2;
      const heights: number[] = [];
      let top = 0;
      let used = 0;
      group.forEach((l, k) => {
        if (k === 0) {
          const h = twips(Math.max(firstPitch, size * 0.85));
          heights.push(h);
          top = (crop.y1 - l.baseline) - (BASELINE * h) / 20;
          used = h;
          return;
        }
        const target = (crop.y1 - l.baseline - top) * 20;
        const h = Math.round((target - used) / BASELINE);
        heights.push(Math.max(20, h));
        used += Math.max(20, h);
      });
      const width = Math.max(...segs.map((s) => (s.length ? s[s.length - 1].end : 0))) + 2;
      const at = { x: emu(start - crop.x0), y: emu(top), cx: Math.max(1, emu(width)), cy: Math.max(1, Math.round((used / 20) * EMU)) };
      runs.push(textBox(id++, at, 0, segs.map((s, k) => lineParagraph(s, 0, heights[k])).join('')));
    }
    // Text at an angle, a box for each line, turned about its middle.
    for (const l of turned) {
      const first = l.chars.find((c) => c.glyph)!.glyph!;
      const rad = (l.angle * Math.PI) / 180;
      const dir = { x: Math.cos(rad), y: Math.sin(rad) };
      const segs = segmentsOf(l, { x: first.x, y: first.y }, dir);
      const size = l.fontSize || 10;
      const h = twips(size * 1.2);
      const length = (segs.length ? segs[segs.length - 1].end : 0) + 2;
      // From the baseline's start to the box's middle: half along, and up by what the baseline sits below the middle.
      const up = (BASELINE - 0.5) * (h / 20);
      const cx = first.x + (length / 2) * dir.x - up * dir.y;
      const cy = first.y + (length / 2) * dir.y + up * dir.x;
      const at = { x: emu(cx - crop.x0 - length / 2), y: emu(crop.y1 - cy - h / 40), cx: Math.max(1, emu(length)), cy: Math.max(1, Math.round((h / 20) * EMU)) };
      runs.push(textBox(id++, at, ((360 - l.angle) % 360 + 360) % 360, lineParagraph(segs, 0, h)));
    }
    sections.push({ w: W, h: H, runs });
  }
  if (!sections.length) sections.push({ w: 612, h: 792, runs: [] });
  const sect = (s: { w: number; h: number }): string => `<w:sectPr><w:pgSz w:w="${twips(s.w)}" w:h="${twips(s.h)}"${s.w > s.h ? ' w:orient="landscape"' : ''}/><w:pgMar w:top="360" w:right="360" w:bottom="360" w:left="360" w:header="0" w:footer="0" w:gutter="0"/><w:cols w:space="0"/></w:sectPr>`;
  // The paragraph mark's look comes before the section it ends, as the schema has it.
  const body = sections.map((s, k) => `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/><w:rPr><w:sz w:val="2"/></w:rPr>${k < sections.length - 1 ? sect(s) : ''}</w:pPr>${s.runs.join('')}</w:p>`).join('');
  const document = `${xmlHeader}<w:document ${NAMESPACES}><w:body>${body}${sect(sections[sections.length - 1])}</w:body></w:document>`;
  return { bytes: pack(document, media), pages: sections.length, textBoxes, shapes, pictures, notes: [...notes] };
}

function pack(document: string, media: Array<{ name: string; bytes: Uint8Array; rid: string }>): Uint8Array {
  const files: Zippable = {};
  const styles = `${xmlHeader}<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial" w:eastAsia="Arial"/><w:sz w:val="20"/><w:szCs w:val="20"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style></w:styles>`;
  // Laid out by Word 2013 and later's rules, which Folio measured, rather than as an older Word would.
  const settings = `${xmlHeader}<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:defaultTabStop w:val="720"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`;
  const defaults = [...new Set(media.map((i) => i.name.split('.').pop()!))].map((e) => `<Default Extension="${e}" ContentType="image/${e}"/>`).join('');
  files['[Content_Types].xml'] = strToU8(`${xmlHeader}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${defaults}<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/></Types>`);
  files['_rels/.rels'] = strToU8(`${xmlHeader}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  const rels = media.map((i) => `<Relationship Id="${i.rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${i.name}"/>`).join('');
  files['word/_rels/document.xml.rels'] = strToU8(`${xmlHeader}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rIdSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>${rels}</Relationships>`);
  files['word/document.xml'] = strToU8(document);
  files['word/styles.xml'] = strToU8(styles);
  files['word/settings.xml'] = strToU8(settings);
  for (const i of media) files[`word/media/${i.name}`] = [i.bytes, { level: 0 }];
  return zipSync(files);
}
