import { svgToPdf } from './svg';
import { unzipSync } from 'fflate';
import { readXlsx } from './xlsx';
import { readDocx } from './docx';
import { pptxToPdf } from './pptx';
import { xpsToPdf } from './xps';
import { compoundFileKind, docToPdf, drawImageAt, isCompoundFile, isOldExcel, pptToPdf, xlsToPdf } from './legacy';
import { PdfDocument } from '../document';
import { PAGE_SIZES, Rect } from '../geometry';
import { pagesOf } from '../pages';
import { fontsOf, FontHandle } from '../fonts/embed';
import { addFontResource, addXObjectResource } from '../edit/stamping';
import { imageXObjectFromRaster } from '../images/xobject';
import { metafileToPdf, pictureFromFile, sniffMetafile } from './metafile';
import { decodeImageFile, sniffImage, tiffPageCount } from '../images/codecs';
import { colorOp, hexString } from '../annots/appearance';
import { N, PdfDict, Str, formatNumber as fmt, PdfRef } from '../objects';
import { writeBookmarks, BookmarkInput } from '../nav';

export interface PageSetup {
  size?: [number, number] | keyof typeof PAGE_SIZES;
  margin?: number;
  marginTop?: number;
  marginBottom?: number;
  marginLeft?: number;
  marginRight?: number;
  landscape?: boolean;
}

function pageSize(o: PageSetup): [number, number] {
  const s = typeof o.size === 'string' ? PAGE_SIZES[o.size] : (o.size ?? PAGE_SIZES.Letter);
  return o.landscape ? [Math.max(s[0], s[1]), Math.min(s[0], s[1])] : [s[0], s[1]];
}

export interface TextStyle {
  fontFamily?: string;
  fontSize?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  color?: number[];
}

export interface FlowParagraph {
  runs: Array<{ text: string; style?: TextStyle; href?: string }>;
  align?: 'left' | 'center' | 'right' | 'justify';
  spaceBefore?: number;
  spaceAfter?: number;
  indent?: number;
  firstLine?: number;
  lineHeight?: number;
  heading?: number;
  keepWithNext?: boolean;
  bullet?: string;
  pageBreakBefore?: boolean;
}

export type FlowBlock =
  | ({ kind: 'paragraph' } & FlowParagraph)
  | { kind: 'image'; bytes: Uint8Array; width?: number; height?: number; align?: 'left' | 'center' | 'right' }
  | { kind: 'table'; rows: Array<Array<FlowParagraph[] | string>>; columnWidths?: number[]; header?: boolean; borderColor?: number[] }
  | { kind: 'pagebreak' }
  | { kind: 'rule' };

/**
 * A small document layout engine: paragraphs with mixed runs, images, tables, pagination.
 * It is the fallback when no word processor is on the machine and the base for text and Markdown.
 */
export class FlowLayout {
  readonly doc: PdfDocument;
  private x0: number;
  private x1: number;
  private top: number;
  private bottom: number;
  private y = 0;
  private pageIndex = -1;
  private buffer = '';
  private W: number;
  private H: number;
  private bookmarks: Array<{ level: number; title: string; page: number; y: number }> = [];

  constructor(o: PageSetup = {}, doc?: PdfDocument) {
    this.doc = doc ?? PdfDocument.create();
    [this.W, this.H] = pageSize(o);
    const m = o.margin ?? 54;
    this.x0 = o.marginLeft ?? m;
    this.x1 = this.W - (o.marginRight ?? m);
    this.top = this.H - (o.marginTop ?? m);
    this.bottom = o.marginBottom ?? m;
    this.newPage();
  }

  private flush(): void {
    if (this.pageIndex >= 0 && this.buffer) {
      pagesOf(this.doc).addContent(pagesOf(this.doc).page(this.pageIndex).dict, new TextEncoder().encode(this.buffer));
      this.buffer = '';
    }
  }

  newPage(): void {
    this.flush();
    pagesOf(this.doc).addPage([this.W, this.H]);
    this.pageIndex = pagesOf(this.doc).count - 1;
    this.y = this.top;
  }

  private font(style: TextStyle, text: string): FontHandle {
    return fontsOf(this.doc).forFamily(style.fontFamily ?? 'Helvetica', text, { bold: style.bold, italic: style.italic });
  }

  private ensure(h: number): void {
    if (this.y - h < this.bottom) this.newPage();
  }

  get contentWidth(): number {
    return this.x1 - this.x0;
  }

  addBlock(b: FlowBlock): void {
    switch (b.kind) {
      case 'paragraph':
        this.addParagraph(b);
        break;
      case 'image':
        this.addImage(b);
        break;
      case 'table':
        this.addTable(b);
        break;
      case 'pagebreak':
        this.newPage();
        break;
      case 'rule':
        this.ensure(12);
        this.y -= 6;
        this.buffer += `q 0.8 G 0.75 w ${fmt(this.x0)} ${fmt(this.y)} m ${fmt(this.x1)} ${fmt(this.y)} l S Q\n`;
        this.y -= 6;
        break;
    }
  }

  private layoutParagraph(p: FlowParagraph, x0: number, x1: number): Array<{ pieces: Array<{ text: string; style: TextStyle; href?: string; width: number; font: FontHandle }>; width: number; height: number; ascent: number }> {
    const size0 = p.runs[0]?.style?.fontSize ?? 11;
    const words: Array<{ text: string; style: TextStyle; href?: string; font: FontHandle; width: number; space: boolean; hard?: boolean }> = [];
    for (const r of p.runs) {
      const style = r.style ?? {};
      for (const tok of r.text.split(/(\s+)/)) {
        if (!tok) continue;
        const isSpace = /^\s+$/.test(tok);
        if (isSpace && tok.includes('\n')) {
          words.push({ text: '', style, font: this.font(style, ' '), width: 0, space: true, hard: true });
          continue;
        }
        const f = this.font(style, tok);
        const size = style.fontSize ?? size0;
        const text = isSpace ? ' ' : tok;
        words.push({ text, style, href: r.href, font: f, width: f.widthOf(text, size), space: isSpace });
      }
    }
    const lines: Array<{ pieces: Array<{ text: string; style: TextStyle; href?: string; width: number; font: FontHandle }>; width: number; height: number; ascent: number }> = [];
    const avail = x1 - x0 - (p.indent ?? 0);
    let cur: typeof words = [];
    let w = 0;
    const flushLine = (): void => {
      while (cur.length && cur[cur.length - 1].space) {
        w -= cur[cur.length - 1].width;
        cur.pop();
      }
      if (!cur.length && lines.length === 0 && !words.length) return;
      const pieces: Array<{ text: string; style: TextStyle; href?: string; width: number; font: FontHandle }> = [];
      for (const c of cur) {
        const last = pieces[pieces.length - 1];
        if (last && last.style === c.style && last.font === c.font && last.href === c.href) {
          last.text += c.text;
          last.width += c.width;
        } else pieces.push({ text: c.text, style: c.style, href: c.href, width: c.width, font: c.font });
      }
      const maxSize = Math.max(size0, ...cur.map((c) => c.style.fontSize ?? size0));
      const asc = Math.max(0.75, ...cur.map((c) => c.font.ascent / 1000));
      lines.push({ pieces, width: w, height: maxSize * (p.lineHeight ?? 1.3), ascent: maxSize * asc });
      cur = [];
      w = 0;
    };
    for (const word of words) {
      if (word.hard) {
        flushLine();
        continue;
      }
      if (word.space && !cur.length) continue;
      const first = lines.length === 0 ? (p.firstLine ?? 0) : 0;
      if (w + word.width > avail - first && cur.length) flushLine();
      if (word.width > avail && !word.space) {
        // A token wider than the column breaks mid-word.
        let piece = '';
        const size = word.style.fontSize ?? size0;
        for (const ch of word.text) {
          if (word.font.widthOf(piece + ch, size) > avail - w && piece) {
            cur.push({ ...word, text: piece, width: word.font.widthOf(piece, size) });
            w += word.font.widthOf(piece, size);
            flushLine();
            piece = ch;
          } else piece += ch;
        }
        cur.push({ ...word, text: piece, width: word.font.widthOf(piece, size) });
        w += word.font.widthOf(piece, size);
        continue;
      }
      cur.push(word);
      w += word.width;
    }
    flushLine();
    return lines;
  }

  addParagraph(p: FlowParagraph, region?: { x0: number; x1: number; draw?: boolean }): number {
    const x0 = region?.x0 ?? this.x0;
    const x1 = region?.x1 ?? this.x1;
    if (p.pageBreakBefore && !region) this.newPage();
    const lines = this.layoutParagraph(p, x0, x1);
    if (p.spaceBefore && this.y !== this.top) this.y -= p.spaceBefore;
    if (p.heading && !region) {
      const title = p.runs.map((r) => r.text).join('');
      this.ensure((lines[0]?.height ?? 14) * 2);
      this.bookmarks.push({ level: p.heading, title, page: this.pageIndex, y: this.y });
    }
    let total = 0;
    const page = pagesOf(this.doc).page(Math.max(0, this.pageIndex)).dict;
    lines.forEach((l, li) => {
      if (!region) this.ensure(l.height);
      const baseline = this.y - l.ascent;
      const left = x0 + (p.indent ?? 0) + (li === 0 ? (p.firstLine ?? 0) : 0);
      const avail = x1 - left;
      let x = left;
      if (p.align === 'center') x += (avail - l.width) / 2;
      else if (p.align === 'right') x += avail - l.width;
      const targetPage = pagesOf(this.doc).page(this.pageIndex).dict;
      if (li === 0 && p.bullet) {
        const bf = this.font({}, p.bullet);
        const res = addFontResource(this.doc, targetPage, bf);
        // The marker matches its text, and steps left as far as it needs.
        const size = p.runs[0]?.style?.fontSize ?? 11;
        const gap = Math.max(12, bf.widthOf(p.bullet, size) + size * 0.4);
        this.buffer += `BT /${res} ${fmt(size)} Tf 1 0 0 1 ${fmt(Math.max(x0, left - gap))} ${fmt(baseline)} Tm ${hexString(bf.encodeString(p.bullet))} Tj ET\n`;
      }
      const justify = p.align === 'justify' && li < lines.length - 1;
      const spaces = justify ? l.pieces.reduce((n, q) => n + (q.text.match(/ /g) ?? []).length, 0) : 0;
      const extra = spaces ? (avail - l.width) / spaces : 0;
      for (const piece of l.pieces) {
        const size = piece.style.fontSize ?? p.runs[0]?.style?.fontSize ?? 11;
        const res = addFontResource(this.doc, targetPage, piece.font);
        const color = piece.style.color ?? (piece.href ? [0.1, 0.3, 0.8] : [0]);
        const tw = extra && !(piece.font.embedded) ? `${fmt(extra)} Tw ` : '';
        this.buffer += `BT ${colorOp(color, false).trim()} ${tw}/${res} ${fmt(size)} Tf 1 0 0 1 ${fmt(x)} ${fmt(baseline)} Tm ${hexString(piece.font.encodeString(piece.text))} Tj ET\n`;
        const pieceW = piece.width + (extra ? (piece.text.match(/ /g) ?? []).length * extra : 0);
        if (piece.style.underline || piece.href) this.buffer += `q ${colorOp(color, true).trim()} ${fmt(Math.max(0.4, size * 0.05))} w ${fmt(x)} ${fmt(baseline - size * 0.12)} m ${fmt(x + pieceW)} ${fmt(baseline - size * 0.12)} l S Q\n`;
        if (piece.style.strike) this.buffer += `q ${colorOp(color, true).trim()} ${fmt(Math.max(0.4, size * 0.05))} w ${fmt(x)} ${fmt(baseline + size * 0.28)} m ${fmt(x + pieceW)} ${fmt(baseline + size * 0.28)} l S Q\n`;
        if (piece.href) this.linkArea(this.pageIndex, { x0: x, y0: baseline - size * 0.2, x1: x + pieceW, y1: baseline + size * 0.8 }, piece.href);
        x += pieceW;
      }
      this.y -= l.height;
      total += l.height;
    });
    void page;
    if (p.spaceAfter) {
      this.y -= p.spaceAfter;
      total += p.spaceAfter;
    }
    return total;
  }

  /** Places paragraphs in a box at a fixed spot on the current page, shrinking them if they would not fit. Slides use this. */
  placeBox(box: Rect, paragraphs: FlowParagraph[], valign: 'top' | 'middle' = 'top'): void {
    const pad = 4;
    const width = Math.max(10, box.x1 - box.x0 - pad * 2);
    const height = box.y1 - box.y0;
    const measure = (list: FlowParagraph[]): number => list.reduce((sum, p) => sum + this.layoutParagraph(p, 0, width).reduce((a, l) => a + l.height, 0) + (p.spaceAfter ?? 0), 0);
    const scaled = (by: number): FlowParagraph[] => paragraphs.map((p) => ({ ...p, spaceAfter: (p.spaceAfter ?? 0) * by, indent: p.indent, runs: p.runs.map((r) => ({ ...r, style: { ...r.style, fontSize: (r.style?.fontSize ?? 11) * by } })) }));
    let list = paragraphs;
    let used = measure(list);
    for (let by = 0.9; used > height && by > 0.35; by -= 0.1) {
      list = scaled(by);
      used = measure(list);
    }
    const y = this.y;
    this.y = box.y1 - (valign === 'middle' && used < height ? (height - used) / 2 : 0);
    for (const p of list) this.addParagraph({ ...p, heading: undefined }, { x0: box.x0 + pad, x1: box.x1 - pad });
    this.y = y;
  }

  /** Places a picture at a fixed spot on the current page. */
  placeImage(bytes: Uint8Array, box: Rect): void {
    try {
      this.buffer += drawImageAt(this.doc, this.pageIndex, bytes, box);
    } catch {
      /* A picture that cannot be read leaves its place empty. */
    }
  }

  private linkArea(pageIndex: number, r: Rect, uri: string): void {
    const page = pagesOf(this.doc).page(pageIndex).dict;
    const d = new PdfDict({ Type: N('Annot'), Subtype: N('Link'), Rect: [r.x0, r.y0, r.x1, r.y1], Border: [0, 0, 0], A: new PdfDict({ S: N('URI'), URI: Str(uri) }) });
    const ref = this.doc.alloc(d);
    const annots = this.doc.arrayOf(page.get('Annots'));
    if (annots) annots.push(ref);
    else page.set('Annots', [ref]);
  }

  private addImage(b: Extract<FlowBlock, { kind: 'image' }>): void {
    let img: { ref: PdfRef; width: number; height: number; dpiX?: number };
    try {
      img = pictureFromFile(this.doc, b.bytes);
    } catch {
      return;
    }
    const dpi = img.dpiX ?? 96;
    let w = b.width ?? (img.width * 72) / dpi;
    let h = b.height ?? (img.height * 72) / dpi;
    const maxW = this.contentWidth;
    const maxH = this.top - this.bottom;
    const s = Math.min(1, maxW / w, maxH / h);
    w *= s;
    h *= s;
    this.ensure(h + 6);
    const page = pagesOf(this.doc).page(this.pageIndex).dict;
    const name = addXObjectResource(this.doc, page, img.ref, 'I');
    const x = b.align === 'center' ? this.x0 + (maxW - w) / 2 : b.align === 'right' ? this.x1 - w : this.x0;
    this.y -= h;
    this.buffer += `q ${fmt(w)} 0 0 ${fmt(h)} ${fmt(x)} ${fmt(this.y)} cm /${name} Do Q\n`;
    this.y -= 6;
  }

  private addTable(t: Extract<FlowBlock, { kind: 'table' }>): void {
    const cols = Math.max(0, ...t.rows.map((r) => r.length));
    if (!cols) return;
    const full = this.contentWidth;
    const given = t.columnWidths;
    const totalGiven = given?.reduce((a, b) => a + b, 0);
    const widths = Array.from({ length: cols }, (_, i) => (given && totalGiven ? ((given[i] ?? 0) / totalGiven) * full : full / cols));
    const pad = 4;
    const toPara = (c: FlowParagraph[] | string, bold: boolean): FlowParagraph[] => (typeof c === 'string' ? [{ runs: [{ text: c, style: { fontSize: 10, bold } }] }] : c);
    t.rows.forEach((row, ri) => {
      const isHeader = t.header !== false && ri === 0;
      const heights = row.map((cell, ci) => {
        const w = widths[ci] - pad * 2;
        return toPara(cell, isHeader).reduce((sum, p) => sum + this.layoutParagraph(p, 0, w).reduce((a, l) => a + l.height, 0) + (p.spaceAfter ?? 0), 0);
      });
      const rowH = Math.max(14, ...heights) + pad * 2;
      this.ensure(rowH);
      const top = this.y;
      let x = this.x0;
      if (isHeader) this.buffer += `q 0.93 0.94 0.96 rg ${fmt(this.x0)} ${fmt(top - rowH)} ${fmt(full)} ${fmt(rowH)} re f Q\n`;
      row.forEach((cell, ci) => {
        this.y = top - pad;
        for (const p of toPara(cell, isHeader)) this.addParagraph(p, { x0: x + pad, x1: x + widths[ci] - pad });
        x += widths[ci];
      });
      const bc = t.borderColor ?? [0.7, 0.72, 0.75];
      this.buffer += `q ${colorOp(bc, true).trim()} 0.5 w ${fmt(this.x0)} ${fmt(top - rowH)} ${fmt(full)} ${fmt(rowH)} re S`;
      let vx = this.x0;
      for (let c = 0; c < cols - 1; c++) {
        vx += widths[c];
        this.buffer += ` ${fmt(vx)} ${fmt(top)} m ${fmt(vx)} ${fmt(top - rowH)} l S`;
      }
      this.buffer += ' Q\n';
      this.y = top - rowH;
    });
    this.y -= 8;
  }

  finish(o: { bookmarks?: boolean } = {}): PdfDocument {
    this.flush();
    if (o.bookmarks !== false && this.bookmarks.length) {
      const roots: BookmarkInput[] = [];
      const stack: Array<{ level: number; item: BookmarkInput }> = [];
      for (const b of this.bookmarks) {
        const item: BookmarkInput = { title: b.title, pageIndex: b.page, top: b.y, children: [], open: true };
        while (stack.length && stack[stack.length - 1].level >= b.level) stack.pop();
        if (stack.length) stack[stack.length - 1].item.children!.push(item);
        else roots.push(item);
        stack.push({ level: b.level, item });
      }
      writeBookmarks(this.doc, roots);
    }
    return this.doc;
  }
}

// ------------------------------------------------------------------ source formats

export function textToPdf(text: string, o: PageSetup & { fontFamily?: string; fontSize?: number; monospace?: boolean } = {}): PdfDocument {
  const flow = new FlowLayout(o);
  const size = o.fontSize ?? 11;
  const family = o.monospace ? 'Courier' : (o.fontFamily ?? 'Helvetica');
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (line.includes('\f')) {
      flow.newPage();
      continue;
    }
    flow.addParagraph({ runs: [{ text: line || ' ', style: { fontFamily: family, fontSize: size } }], lineHeight: 1.25 });
  }
  return flow.finish();
}

function inlineRuns(md: string, base: TextStyle): FlowParagraph['runs'] {
  const out: FlowParagraph['runs'] = [];
  // Underscores inside a word, and blanks made of nothing but underscores, are not emphasis.
  const re = /\*\*(.+?)\*\*|(?<![\w_])__(?=[^_\s])(.+?)(?<=[^_\s])__(?![\w_])|\*(.+?)\*|(?<![\w_])_(?=[^_\s])(.+?)(?<=[^_\s])_(?![\w_])|`([^`]+)`|\[([^\]]+)\]\(([^)]+)\)|~~(.+?)~~/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(md))) {
    if (m.index > last) out.push({ text: md.slice(last, m.index), style: base });
    if (m[1] || m[2]) out.push({ text: m[1] || m[2], style: { ...base, bold: true } });
    else if (m[3] || m[4]) out.push({ text: m[3] || m[4], style: { ...base, italic: true } });
    else if (m[5]) out.push({ text: m[5], style: { ...base, fontFamily: 'Courier' } });
    else if (m[6]) out.push({ text: m[6], style: base, href: m[7] });
    else if (m[8]) out.push({ text: m[8], style: { ...base, strike: true } });
    last = re.lastIndex;
  }
  if (last < md.length) out.push({ text: md.slice(last), style: base });
  return out.length ? out : [{ text: md, style: base }];
}

export function markdownToPdf(md: string, o: PageSetup & { images?: Record<string, Uint8Array> } = {}): PdfDocument {
  const flow = new FlowLayout(o);
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const SIZES = [24, 19, 15.5, 13, 11.5, 11];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const lv = h[1].length;
      flow.addParagraph({ runs: inlineRuns(h[2], { fontSize: SIZES[lv - 1], bold: true }), heading: lv, spaceBefore: lv <= 2 ? 14 : 10, spaceAfter: 6 });
      i++;
    } else if (/^```/.test(line)) {
      i++;
      const code: string[] = [];
      while (i < lines.length && !/^```/.test(lines[i])) code.push(lines[i++]);
      i++;
      for (const c of code) flow.addParagraph({ runs: [{ text: c || ' ', style: { fontFamily: 'Courier', fontSize: 9.5 } }], indent: 8, lineHeight: 1.2 });
      flow.addParagraph({ runs: [{ text: ' ', style: { fontSize: 6 } }] });
    } else if (/^\s*([-*+])\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]/.test(line);
      const indentLevel = Math.floor((line.match(/^\s*/)![0].length) / 2);
      const text = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '');
      const marker = ordered ? line.trim().split(/\s/)[0] : '•';
      flow.addParagraph({ runs: inlineRuns(text, { fontSize: 11 }), indent: 18 + indentLevel * 16, bullet: marker, spaceAfter: 2 });
      i++;
    } else if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1] ?? '')) {
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        if (!/^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i])) rows.push(lines[i].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
        i++;
      }
      flow.addBlock({ kind: 'table', rows });
    } else if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flow.addBlock({ kind: 'rule' });
      i++;
    } else if (/^>\s?/.test(line)) {
      const text = line.replace(/^>\s?/, '');
      flow.addParagraph({ runs: inlineRuns(text, { fontSize: 11, italic: true, color: [0.35, 0.37, 0.4] }), indent: 14, spaceAfter: 4 });
      i++;
    } else if (/^!\[([^\]]*)\]\(([^)]+)\)/.test(line)) {
      const m = /^!\[([^\]]*)\]\(([^)]+)\)/.exec(line)!;
      const bytes = o.images?.[m[2]];
      if (bytes) flow.addBlock({ kind: 'image', bytes, align: 'center' });
      else flow.addParagraph({ runs: [{ text: `[Image: ${m[1] || m[2]}]`, style: { fontSize: 10, italic: true, color: [0.4, 0.4, 0.4] } }], spaceAfter: 6 });
      i++;
    } else if (!line.trim()) {
      i++;
    } else {
      const para: string[] = [line];
      i++;
      while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|```|\s*[-*+]\s|\s*\d+[.)]\s|>|\|)/.test(lines[i])) para.push(lines[i++]);
      flow.addParagraph({ runs: inlineRuns(para.join(' '), { fontSize: 11 }), spaceAfter: 7 });
    }
  }
  return flow.finish();
}

/** Places each image on its own page sized to the image, or fitted to a chosen page size. */
export function imagesToPdf(images: Uint8Array[], o: PageSetup & { fit?: boolean } = {}): PdfDocument {
  const doc = PdfDocument.create();
  const tree = pagesOf(doc);
  for (const bytes of images) {
    const pages = sniffImage(bytes) === 'tiff' ? tiffPageCount(bytes) : 1;
    for (let i = 0; i < pages; i++) {
      const r = decodeImageFile(bytes, i);
      const ref = imageXObjectFromRaster(doc, r);
      const dpiX = r.dpiX && r.dpiX > 1 ? r.dpiX : 72;
      const dpiY = r.dpiY && r.dpiY > 1 ? r.dpiY : dpiX;
      const natW = (r.width * 72) / dpiX;
      const natH = (r.height * 72) / dpiY;
      let pw = natW;
      let ph = natH;
      let x = 0;
      let y = 0;
      let w = natW;
      let h = natH;
      if (o.size) {
        [pw, ph] = pageSize(o);
        const m = o.margin ?? 0;
        const s = Math.min((pw - 2 * m) / natW, (ph - 2 * m) / natH, o.fit === false ? 1 : Infinity);
        w = natW * s;
        h = natH * s;
        x = (pw - w) / 2;
        y = (ph - h) / 2;
      }
      const page = tree.addPage([pw, ph]);
      const name = addXObjectResource(doc, page.dict, ref, 'Im');
      tree.setContentBytes(page.dict, new TextEncoder().encode(`q ${fmt(w)} 0 0 ${fmt(h)} ${fmt(x)} ${fmt(y)} cm /${name} Do Q\n`));
    }
  }
  return doc;
}

// ------------------------------------------------------------------ DOCX

/** Word to PDF without Word installed. */
export function docxToPdf(bytes: Uint8Array, _o: PageSetup = {}): PdfDocument {
  return readDocx(bytes).doc;
}

// ------------------------------------------------------------------ XLSX

export function xlsxToPdf(bytes: Uint8Array, o: PageSetup = {}): PdfDocument {
  const size = o.size === undefined ? undefined : pageSize({ ...o, landscape: false });
  return readXlsx(bytes, { size, landscape: o.landscape }).doc;
}

export { svgToPdf };
export { pptxToPdf };

// ------------------------------------------------------------------ RTF

/** Plain RTF reader: text, paragraphs, bold, italic, underline, sizes and Unicode escapes. */
export function rtfToPdf(rtf: string, o: PageSetup = {}): PdfDocument {
  const flow = new FlowLayout(o);
  type St = { b: boolean; i: boolean; u: boolean; fs: number; skip: boolean };
  let st: St = { b: false, i: false, u: false, fs: 12, skip: false };
  const stack: St[] = [];
  let runs: FlowParagraph['runs'] = [];
  let text = '';
  const flushRun = (): void => {
    if (text) runs.push({ text, style: { bold: st.b, italic: st.i, underline: st.u, fontSize: st.fs } });
    text = '';
  };
  const para = (): void => {
    flushRun();
    flow.addParagraph({ runs: runs.length ? runs : [{ text: ' ', style: { fontSize: st.fs } }], spaceAfter: 4 });
    runs = [];
  };
  const SKIP = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer', 'footnote', 'themedata', 'colorschememapping', 'latentstyles', 'datastore', 'generator', '*']);
  let i = 0;
  let uc = 1;
  while (i < rtf.length) {
    const ch = rtf[i];
    if (ch === '{') {
      flushRun();
      stack.push({ ...st });
      i++;
    } else if (ch === '}') {
      flushRun();
      st = stack.pop() ?? st;
      i++;
    } else if (ch === '\\') {
      const n = rtf[i + 1];
      if (n === "'") {
        if (!st.skip) text += new TextDecoder('windows-1252').decode(Uint8Array.of(parseInt(rtf.substr(i + 2, 2), 16)));
        i += 4;
        continue;
      }
      if (n === '\\' || n === '{' || n === '}') {
        if (!st.skip) text += n;
        i += 2;
        continue;
      }
      if (n === '*') {
        st.skip = true;
        i += 2;
        continue;
      }
      const m = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(rtf.slice(i, i + 40));
      if (!m) {
        i += 2;
        continue;
      }
      i += m[0].length;
      const word = m[1];
      const val = m[2] !== undefined ? Number(m[2]) : undefined;
      if (SKIP.has(word)) {
        st.skip = true;
        continue;
      }
      if (st.skip) continue;
      switch (word) {
        case 'par':
          para();
          break;
        case 'line':
          text += '\n';
          break;
        case 'tab':
          text += '    ';
          break;
        case 'page':
          para();
          flow.newPage();
          break;
        case 'b':
          flushRun();
          st.b = val !== 0;
          break;
        case 'i':
          flushRun();
          st.i = val !== 0;
          break;
        case 'ul':
          flushRun();
          st.u = val !== 0;
          break;
        case 'ulnone':
          flushRun();
          st.u = false;
          break;
        case 'fs':
          flushRun();
          st.fs = (val ?? 24) / 2;
          break;
        case 'plain':
          flushRun();
          st = { ...st, b: false, i: false, u: false, fs: 12 };
          break;
        case 'uc':
          uc = val ?? 1;
          break;
        case 'u':
          text += String.fromCharCode((val ?? 0) < 0 ? (val ?? 0) + 65536 : (val ?? 0));
          i += uc;
          break;
        case 'cell':
          text += '  ';
          break;
        case 'row':
          para();
          break;
      }
    } else {
      if (ch !== '\r' && ch !== '\n' && !st.skip) text += ch;
      i++;
    }
  }
  flushRun();
  if (runs.length) para();
  return flow.finish();
}

// ------------------------------------------------------------------ dispatch

export type ImportKind = 'doc' | 'xls' | 'ppt' | 'pdf' | 'text' | 'markdown' | 'image' | 'metafile' | 'svg' | 'docx' | 'xlsx' | 'pptx' | 'xps' | 'rtf' | 'csv' | 'html' | 'unknown';

export function detectFormat(fileName: string, bytes: Uint8Array): ImportKind {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return 'pdf';
  if (sniffImage(bytes) !== 'unknown') return 'image';
  if (sniffMetafile(bytes)) return 'metafile';
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    if (ext === 'docx' || ext === 'docm' || ext === 'dotx') return 'docx';
    if (ext === 'xlsx' || ext === 'xlsm' || ext === 'xltx') return 'xlsx';
    if (ext === 'pptx' || ext === 'pptm' || ext === 'potx') return 'pptx';
    if (ext === 'xps' || ext === 'oxps') return 'xps';
    try {
      const names = Object.keys(unzipSync(bytes, { filter: (f) => /^(word|xl|ppt)\//.test(f.name) && f.name.endsWith('.xml') }));
      if (names.some((n) => n.startsWith('word/'))) return 'docx';
      if (names.some((n) => n.startsWith('xl/'))) return 'xlsx';
      if (names.some((n) => n.startsWith('ppt/'))) return 'pptx';
    } catch {
      /* falls through to extension checks */
    }
  }
  if (bytes[0] === 0x7b && bytes[1] === 0x5c && bytes[2] === 0x72) return 'rtf';
  if (isCompoundFile(bytes)) {
    const kind = compoundFileKind(bytes);
    if (kind) return kind;
  }
  if (isOldExcel(bytes)) return 'xls';
  switch (ext) {
    case 'md':
    case 'markdown':
      return 'markdown';
    case 'csv':
    case 'tsv':
      return 'csv';
    case 'svg':
      return 'svg';
    case 'html':
    case 'htm':
      return 'html';
    case 'txt':
    case 'text':
    case 'log':
    case 'json':
    case 'xml':
    case 'yaml':
    case 'yml':
    case 'ini':
    case 'cfg':
      return 'text';
  }
  return 'unknown';
}

export function csvToPdf(text: string, o: PageSetup = {}): PdfDocument {
  const delim = text.split('\n', 1)[0].includes('\t') ? '\t' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === delim) {
      row.push(cell);
      cell = '';
    } else if (c === '\n') {
      row.push(cell.replace(/\r$/, ''));
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  const flow = new FlowLayout({ size: 'Letter', landscape: true, margin: 36, ...o });
  flow.addBlock({ kind: 'table', rows });
  return flow.finish();
}

/** Converts any supported file with the built-in engine. HTML needs a browser engine, so hosts handle it. */
export function convertToPdf(fileName: string, bytes: Uint8Array, o: PageSetup = {}): PdfDocument {
  const kind = detectFormat(fileName, bytes);
  const text = (): string => new TextDecoder().decode(bytes);
  switch (kind) {
    case 'pdf':
      return PdfDocument.load(bytes);
    case 'image':
      return imagesToPdf([bytes], o);
    case 'metafile':
      return metafileToPdf(bytes);
    case 'text':
      return textToPdf(text(), { ...o, monospace: /\.(log|json|xml|ya?ml|ini|cfg)$/i.test(fileName) });
    case 'markdown':
      return markdownToPdf(text(), o);
    case 'svg':
      return svgToPdf(text());
    case 'xps':
      return xpsToPdf(bytes).doc;
    case 'docx':
      return docxToPdf(bytes, o);
    case 'xlsx':
      return xlsxToPdf(bytes, o);
    case 'pptx':
      return pptxToPdf(bytes);
    case 'doc':
      return docToPdf(bytes, o).doc;
    case 'xls':
      return xlsToPdf(bytes, o).doc;
    case 'ppt':
      return pptToPdf(bytes).doc;
    case 'rtf':
      return rtfToPdf(text(), o);
    case 'csv':
      return csvToPdf(text(), o);
    case 'html':
      throw new Error('HTML conversion needs the browser engine: use the host converter');
    default:
      throw new Error(`Folio cannot convert this file type: ${fileName}`);
  }
}
