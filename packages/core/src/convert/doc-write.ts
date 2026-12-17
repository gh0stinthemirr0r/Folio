// Writes a Word 97-2003 document (MS-DOC): the same headings, paragraphs, tables and pictures the .docx export finds, in the old
// binary form that some systems still ask for. A compound file holds the text, its formatting in runs that point back into it,
// and a table of styles and fonts. Checked by opening what this writes in real Word: see tools/office-fidelity/doc_export_check.ps1.
import { PdfDocument } from '../document';
import { md5 } from '../crypto/primitives';
import { TextBlock, TextLine } from '../text/extract';
import { DetectedTable, tableToRows } from '../text/tables';
import { analyzeLayout, ExportOptions, LayoutImage } from './export';

// ------------------------------------------------------------------ the compound file around it

const SECTOR = 512;
const MINI_SECTOR = 64;
const MINI_CUTOFF = 4096;
const END = 0xfffffffe;
const FREE = 0xffffffff;
const FAT_SECTOR = 0xfffffffd;
const DIFAT_SECTOR = 0xfffffffc;

const padTo = (b: Uint8Array, size: number): Uint8Array => {
  const left = b.length % size;
  if (!left) return b;
  const out = new Uint8Array(b.length + size - left);
  out.set(b);
  return out;
};

class Bytes {
  private parts: Uint8Array[] = [];
  length = 0;

  add(b: Uint8Array | number[]): this {
    const u = b instanceof Uint8Array ? b : Uint8Array.from(b);
    this.parts.push(u);
    this.length += u.length;
    return this;
  }

  u8(v: number): this {
    return this.add([v & 255]);
  }

  u16(v: number): this {
    return this.add([v & 255, (v >> 8) & 255]);
  }

  u32(v: number): this {
    return this.add([v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]);
  }

  zero(n: number): this {
    return this.add(new Uint8Array(n));
  }

  utf16(s: string): this {
    for (let i = 0; i < s.length; i++) this.u16(s.charCodeAt(i));
    return this;
  }

  done(): Uint8Array {
    const out = new Uint8Array(this.length);
    let at = 0;
    for (const p of this.parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }
}

/** Names sort by length and then by their upper-case letters, which is what the directory's tree goes by. */
const compareNames = (a: string, b: string): number => {
  if (a.length !== b.length) return a.length - b.length;
  const [x, y] = [a.toUpperCase(), b.toUpperCase()];
  return x < y ? -1 : x > y ? 1 : 0;
};

/** Writes streams into a compound file (MS-CFB, version 3), with the class of a Word document. */
export function writeCompoundFile(streams: Array<[string, Uint8Array]>, clsid: Uint8Array): Uint8Array {
  const big = streams.filter(([, d]) => d.length >= MINI_CUTOFF);
  const small = streams.filter(([, d]) => d.length < MINI_CUTOFF);
  // The small ones share a stream of their own, in smaller sectors.
  const miniFat: number[] = [];
  const miniParts = new Bytes();
  const miniStart = new Map<string, number>();
  for (const [name, data] of small) {
    if (!data.length) continue;
    const padded = padTo(data, MINI_SECTOR);
    miniStart.set(name, miniFat.length);
    const count = padded.length / MINI_SECTOR;
    for (let i = 0; i < count; i++) miniFat.push(i === count - 1 ? END : miniFat.length + 1);
    miniParts.add(padded);
  }
  const miniStream = padTo(miniParts.done(), SECTOR);
  const miniFatBytes = new Bytes();
  for (const v of miniFat) miniFatBytes.u32(v);
  while (miniFatBytes.length % SECTOR) miniFatBytes.u32(FREE);
  const miniFatData = miniFatBytes.done();

  const dirEntries = streams.length + 1;
  const dirSectors = Math.ceil((dirEntries * 128) / SECTOR);
  const sectorsOf = (n: number): number => Math.ceil(n / SECTOR);
  const contentSectors = dirSectors + sectorsOf(miniFatData.length) + sectorsOf(miniStream.length) + big.reduce((n, [, d]) => n + sectorsOf(d.length), 0);
  // The table of sectors counts its own sectors, and past 109 of those, the sectors that list them.
  let fatSectors = 1;
  let difatSectors = 0;
  for (;;) {
    const total = contentSectors + fatSectors + difatSectors;
    const neededFat = Math.ceil(total / (SECTOR / 4));
    const neededDifat = neededFat > 109 ? Math.ceil((neededFat - 109) / (SECTOR / 4 - 1)) : 0;
    if (neededFat === fatSectors && neededDifat === difatSectors) break;
    fatSectors = neededFat;
    difatSectors = neededDifat;
  }
  const fat: number[] = [];
  const difatStart = difatSectors ? fat.length : END;
  for (let i = 0; i < difatSectors; i++) fat.push(DIFAT_SECTOR);
  const fatList: number[] = [];
  for (let i = 0; i < fatSectors; i++) {
    fatList.push(fat.length);
    fat.push(FAT_SECTOR);
  }
  const claim = (count: number): number => {
    if (!count) return END;
    const first = fat.length;
    for (let i = 0; i < count; i++) fat.push(i === count - 1 ? END : fat.length + 1);
    return first;
  };
  const dirStart = claim(dirSectors);
  const miniFatStart = claim(sectorsOf(miniFatData.length));
  const miniStreamStart = claim(sectorsOf(miniStream.length));
  const bigStart = new Map(big.map(([name, d]) => [name, claim(sectorsOf(d.length))]));
  while (fat.length % (SECTOR / 4)) fat.push(FREE);

  // The directory: a balanced tree of the streams under the root, by name.
  const ordered = [...streams].sort((a, b) => compareNames(a[0], b[0]));
  const links = new Map<string, { left: number; right: number }>();
  const idOf = new Map(streams.map(([name], i) => [name, i + 1]));
  const build = (lo: number, hi: number): number => {
    if (lo > hi) return FREE;
    const mid = (lo + hi) >> 1;
    const name = ordered[mid][0];
    links.set(name, { left: build(lo, mid - 1), right: build(mid + 1, hi) });
    return idOf.get(name)!;
  };
  const rootChild = build(0, ordered.length - 1);
  const entry = (name: string, type: number, left: number, right: number, child: number, start: number, size: number, cls?: Uint8Array): Uint8Array => {
    const b = new Bytes();
    const units = name.length;
    const encoded = new Bytes().utf16(name).done();
    b.add(encoded).zero(64 - encoded.length);
    b.u16((units + 1) * 2).u8(type).u8(1);
    b.u32(left).u32(right).u32(child);
    b.add(cls ?? new Uint8Array(16)).u32(0).zero(16);
    b.u32(start).u32(size).u32(0);
    return b.done();
  };
  const directory = new Bytes();
  directory.add(entry('Root Entry', 5, FREE, FREE, rootChild, miniStream.length ? miniStreamStart : END, miniParts.length, clsid));
  for (const [name, data] of streams) {
    const l = links.get(name)!;
    const start = data.length >= MINI_CUTOFF ? bigStart.get(name)! : data.length ? miniStart.get(name)! : END;
    directory.add(entry(name, 2, l.left, l.right, FREE, start, data.length));
  }
  while (directory.length % SECTOR) directory.add(entry('', 0, FREE, FREE, FREE, 0, 0));

  const header = new Bytes();
  header.add([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).zero(16);
  header.u16(0x3e).u16(3).u16(0xfffe).u16(9).u16(6).zero(6);
  header.u32(0).u32(fatSectors).u32(dirStart).u32(0).u32(MINI_CUTOFF);
  header.u32(miniFatStart).u32(sectorsOf(miniFatData.length)).u32(difatStart).u32(difatSectors);
  for (let i = 0; i < 109; i++) header.u32(fatList[i] ?? FREE);

  const out = new Bytes().add(header.done());
  // What does not fit in the header goes in sectors chained from it.
  if (difatSectors) {
    const perSector = SECTOR / 4 - 1;
    for (let s = 0; s < difatSectors; s++) {
      const piece = new Bytes();
      for (let i = 0; i < perSector; i++) piece.u32(fatList[109 + s * perSector + i] ?? FREE);
      piece.u32(s === difatSectors - 1 ? END : difatStart + s + 1);
      out.add(piece.done());
    }
  }
  const fatBytes = new Bytes();
  for (const v of fat) fatBytes.u32(v);
  out.add(fatBytes.done());
  out.add(directory.done()).add(miniFatData).add(miniStream);
  for (const [, d] of big) out.add(padTo(d, SECTOR));
  return out.done();
}

// ------------------------------------------------------------------ the document, before it is written out

interface CharFormat {
  font: number;
  size: number;
  bold: boolean;
  italic: boolean;
  /** 0xRRGGBB. */
  color: number;
}

interface DocRun {
  text: string;
  format: CharFormat;
  /** A picture, whose text is the one marker character. */
  picture?: number;
}

interface DocParagraph {
  runs: DocRun[];
  style: number;
  align: 0 | 1 | 2 | 3;
  after: number;
  inTable?: boolean;
  /** The mark that ends a row, with the row's layout. */
  rowEnd?: { columns: number[] };
  /** Ends in a cell mark, not a paragraph mark. */
  cellEnd?: boolean;
}

const STYLE_NORMAL = 0;
const STYLE_LIST = 11;
const STANDARD_FORMAT: CharFormat = { font: 0, size: 22, bold: false, italic: false, color: 0 };

const SPRM = {
  bold: 0x0835,
  italic: 0x0836,
  size: 0x4a43,
  fontAscii: 0x4a4f,
  fontFarEast: 0x4a50,
  fontOther: 0x4a51,
  color: 0x6870,
  special: 0x0855,
  pictureAt: 0x6a03,
  justify: 0x2403,
  spaceAfter: 0xa414,
  inTable: 0x2416,
  rowEnd: 0x2417,
  tableDef: 0xd608,
  tableGap: 0x9602,
  tableBorders: 0xd605,
  pageWidth: 0xb01f,
  pageHeight: 0xb020,
  marginLeft: 0xb021,
  marginRight: 0xb022,
  marginTop: 0x9023,
  marginBottom: 0x9024,
  orientation: 0x301d,
};

const CELL_MARK = '\u0007';
const PICTURE_MARK = '\u0001';
const PAGE_BREAK = '\u000c';

/** What can stand in Word's text: no control characters, and a paragraph's own mark only at its end. */
const plain = (s: string): string => s.replace(/[\u0000-\u0008\u000a-\u001f￾￿]/g, ' ');

const cleanFontName = (n: string): string => n.replace(/^[A-Z]{6}\+/, '').replace(/[,+].*$/, '').replace(/-(Bold|Italic|BoldItalic|Regular|Oblique|Roman).*$/i, '').replace(/([a-z])([A-Z])/g, '$1 $2').trim() || 'Times New Roman';

function charGrpprl(f: CharFormat): Uint8Array {
  const b = new Bytes();
  if (f.bold) b.u16(SPRM.bold).u8(1);
  if (f.italic) b.u16(SPRM.italic).u8(1);
  b.u16(SPRM.fontAscii).u16(f.font);
  b.u16(SPRM.fontFarEast).u16(f.font);
  b.u16(SPRM.fontOther).u16(f.font);
  b.u16(SPRM.size).u16(f.size);
  if (f.color) {
    // COLORREF, in blue green red order, with the top byte clear.
    b.u16(SPRM.color).u8((f.color >> 16) & 255).u8((f.color >> 8) & 255).u8(f.color & 255).u8(0);
  }
  return b.done();
}

function paragraphGrpprl(p: DocParagraph): Uint8Array {
  const b = new Bytes();
  if (p.align) b.u16(SPRM.justify).u8(p.align);
  if (p.after) b.u16(SPRM.spaceAfter).u16(p.after);
  if (p.inTable) b.u16(SPRM.inTable).u8(1);
  if (p.rowEnd) {
    b.u16(SPRM.rowEnd).u8(1);
    b.u16(SPRM.tableGap).u16(108);
    // The edges of the columns, in twips. Eight bytes of border for each of six edges would do; all are single gray lines here.
    const n = p.rowEnd.columns.length - 1;
    const brc = [8, 1, 16, 0];
    b.u16(SPRM.tableBorders).u8(24);
    for (let i = 0; i < 6; i++) b.add(brc);
    const def = new Bytes();
    def.u8(n);
    for (const x of p.rowEnd.columns) def.u16(x & 0xffff);
    def.zero(n * 20);
    b.u16(SPRM.tableDef).u16(def.length + 1).add(def.done());
  }
  return b.done();
}

/** A run of formatting pages, the way both kinds lay out: positions from the front, the formatting itself from the back. */
function charPages(runs: Array<{ start: number; end: number; grpprl: Uint8Array }>, textEnd: number): Uint8Array[] {
  const pages: Uint8Array[] = [];
  let i = 0;
  while (i < runs.length) {
    const page = new Uint8Array(SECTOR);
    const view = new DataView(page.buffer);
    // Fit as many runs as there is room for, keeping identical formatting in one place.
    const chosen: Array<{ start: number; end: number; offset: number }> = [];
    let back = SECTOR - 1;
    const placed = new Map<string, number>();
    while (i < runs.length && chosen.length < 101) {
      const key = runs[i].grpprl.join(',');
      const reuse = placed.get(key);
      const needed = reuse === undefined ? 1 + runs[i].grpprl.length + 1 : 0;
      const front = (chosen.length + 2) * 4 + (chosen.length + 1);
      if (back - needed < front + 1) break;
      let offset = reuse;
      if (offset === undefined) {
        let at = back - (1 + runs[i].grpprl.length);
        if (at % 2) at--;
        page[at] = runs[i].grpprl.length;
        page.set(runs[i].grpprl, at + 1);
        back = at;
        offset = at / 2;
        placed.set(key, offset);
      }
      chosen.push({ start: runs[i].start, end: runs[i].end, offset });
      i++;
    }
    chosen.forEach((c, k) => view.setUint32(k * 4, c.start, true));
    view.setUint32(chosen.length * 4, chosen[chosen.length - 1]?.end ?? textEnd, true);
    chosen.forEach((c, k) => {
      page[(chosen.length + 1) * 4 + k] = c.offset;
    });
    page[SECTOR - 1] = chosen.length;
    pages.push(page);
  }
  return pages;
}

function paragraphPages(paras: Array<{ start: number; end: number; style: number; grpprl: Uint8Array }>): Uint8Array[] {
  const pages: Uint8Array[] = [];
  let i = 0;
  while (i < paras.length) {
    const page = new Uint8Array(SECTOR);
    const view = new DataView(page.buffer);
    const chosen: Array<{ start: number; end: number; offset: number }> = [];
    let back = SECTOR - 1;
    while (i < paras.length && chosen.length < 29) {
      const p = paras[i];
      const body = 2 + p.grpprl.length;
      // An odd length says its size in one byte, and an even one with a zero before it.
      const size = body % 2 ? 1 + body : 2 + body;
      const front = (chosen.length + 2) * 4 + (chosen.length + 1) * 13;
      let at = back - size;
      if (at % 2) at--;
      if (at < front) break;
      if (body % 2) {
        page[at] = (body + 1) / 2;
        view.setUint16(at + 1, p.style, true);
        page.set(p.grpprl, at + 3);
      } else {
        page[at] = 0;
        page[at + 1] = body / 2;
        view.setUint16(at + 2, p.style, true);
        page.set(p.grpprl, at + 4);
      }
      back = at;
      chosen.push({ start: p.start, end: p.end, offset: at / 2 });
      i++;
    }
    if (!chosen.length) throw new Error('A paragraph of this table is too complicated to write');
    chosen.forEach((c, k) => view.setUint32(k * 4, c.start, true));
    view.setUint32(chosen.length * 4, chosen[chosen.length - 1].end, true);
    chosen.forEach((c, k) => {
      page[(chosen.length + 1) * 4 + k * 13] = c.offset;
    });
    page[SECTOR - 1] = chosen.length;
    pages.push(page);
  }
  return pages;
}

function pageTable(starts: number[], end: number, firstPage: number): Uint8Array {
  const b = new Bytes();
  for (const s of starts) b.u32(s);
  b.u32(end);
  starts.forEach((_, i) => b.u32(firstPage + i));
  return b.done();
}

/** One style: its fixed part, its name, and what it sets. */
function style(o: { sti: number; kind: 1 | 2; base: number; next: number; name: string; paragraph?: Uint8Array; char?: Uint8Array; istd: number }): Uint8Array {
  const body = new Bytes();
  const cupx = o.kind === 1 ? 2 : 1;
  const name = new Bytes().u16(o.name.length).utf16(o.name).u16(0);
  const upx = new Bytes();
  if (o.kind === 1) {
    const papx = new Bytes().u16(o.istd).add(o.paragraph ?? new Uint8Array(0)).done();
    upx.u16(papx.length).add(papx);
    if (papx.length % 2) upx.u8(0);
  }
  const chpx = o.char ?? new Uint8Array(0);
  upx.u16(chpx.length).add(chpx);
  if (chpx.length % 2) upx.u8(0);
  const total = 10 + name.length + upx.length;
  body.u16(o.sti & 0xfff);
  body.u16(o.kind | (o.base << 4));
  body.u16(cupx | (o.next << 4));
  body.u16(total);
  body.u16(0);
  body.add(name.done()).add(upx.done());
  return new Bytes().u16(total).add(body.done()).done();
}

const NO_STYLE = 0xfff;

function styleSheet(heading: Array<{ size: number }>): Uint8Array {
  const count = 12;
  const out = new Bytes();
  // The fixed part: how many styles, how long the base of each, and the default fonts.
  out.u16(18);
  out.u16(count).u16(10).u16(1).u16(0x5b).u16(15).u16(0).u16(0).u16(0).u16(0);
  const base = charGrpprlSize(11 * 2);
  out.add(style({ sti: 0, kind: 1, base: NO_STYLE, next: 0, name: 'Normal', char: base, istd: 0 }));
  for (let i = 0; i < 9; i++) {
    const size = heading[i]?.size ?? 24;
    const level = new Bytes().u16(0x2640).u8(i).u16(SPRM.spaceAfter).u16(120).done();
    const char = new Bytes().u16(SPRM.bold).u8(1).u16(SPRM.size).u16(size).done();
    out.add(style({ sti: i + 1, kind: 1, base: 0, next: 0, name: `heading ${i + 1}`, paragraph: level, char, istd: i + 1 }));
  }
  out.add(style({ sti: 65, kind: 2, base: NO_STYLE, next: 10, name: 'Default Paragraph Font', istd: 10 }));
  out.add(style({ sti: 0xffe, kind: 1, base: 0, next: STYLE_LIST, name: 'List Paragraph', paragraph: new Bytes().u16(0x840f).u16(720).done(), istd: STYLE_LIST }));
  return out.done();
}

const charGrpprlSize = (halfPoints: number): Uint8Array => new Bytes().u16(SPRM.size).u16(halfPoints).done();

function fontTable(fonts: string[]): Uint8Array {
  const out = new Bytes();
  out.u16(fonts.length).u16(0);
  for (const name of fonts) {
    const ffn = new Bytes();
    // TrueType, variable pitch, of no family in particular.
    ffn.u8(0x06).u16(400).u8(0).u8(0).zero(10).zero(24);
    ffn.utf16(name).u16(0);
    out.u8(ffn.length).add(ffn.done());
  }
  return out.done();
}

/** A picture as Word holds one in line: a header, then a little drawing that holds the image. */
function pictureRecord(img: LayoutImage, widthTwips: number, heightTwips: number): Uint8Array {
  const bytes = img.jpeg ?? img.png!;
  const isJpeg = !!img.jpeg;
  const id = md5(bytes);
  const blip = new Bytes();
  const blipBody = bytes.length + 17;
  // Version 0; the instance says which kind of picture; then the record's type and size.
  blip.u16(isJpeg ? 0x46a << 4 : 0x6e0 << 4).u16(isJpeg ? 0xf01d : 0xf01e).u32(blipBody);
  blip.add(id).u8(0xff).add(bytes);
  const entry = new Bytes();
  const bseKind = isJpeg ? 5 : 6;
  entry.u16(0x0002 | (bseKind << 4)).u16(0xf007).u32(36 + blip.length);
  entry.u8(bseKind).u8(bseKind).add(id).u16(0xff).u32(blip.length).u32(1).u32(0).u8(0).u8(0).u8(0).u8(0);
  entry.add(blip.done());
  const spec = new Bytes();
  spec.u16(0x0002 | (75 << 4)).u16(0xf00a).u32(8).u32(1025).u32(0xa00);
  const options = new Bytes().u16(0x4104).u32(1);
  spec.u16(0x0003 | (1 << 4)).u16(0xf00b).u32(options.length).add(options.done());
  const container = new Bytes().u16(0x000f).u16(0xf004).u32(spec.length).add(spec.done());
  const header = new Bytes();
  const total = 68 + container.length + entry.length;
  header.u32(total).u16(68).u16(0x64).u16(0).u16(0).u16(0).u32(0).u32(0).u16(0).u32(0);
  header.u16(Math.min(32767, widthTwips)).u16(Math.min(32767, heightTwips)).u16(1000).u16(1000);
  header.u16(0).u16(0).u16(0).u16(0).u8(0).u8(0);
  header.zero(16).u16(0).u16(0).u16(0);
  return new Bytes().add(header.done()).add(container.done()).add(entry.done()).done();
}

// ------------------------------------------------------------------ from the page to the document

/** Converts to a Word 97-2003 document. The layout is found the same way as for .docx, so the two say the same thing. */
export function exportDoc(doc: PdfDocument, o: ExportOptions = {}): Uint8Array {
  const layouts = analyzeLayout(doc, o.pages, o);
  const fonts = ['Times New Roman', 'Symbol', 'Arial'];
  const fontIndex = (name: string): number => {
    const clean = cleanFontName(name).slice(0, 31);
    let i = fonts.indexOf(clean);
    if (i < 0) {
      i = fonts.length;
      fonts.push(clean);
    }
    return i;
  };
  const dataStream = new Bytes();
  const paragraphs: DocParagraph[] = [];
  // Table cells have no lines to go by here, so they take the look of the text around them.
  let bodyFormat = STANDARD_FORMAT;
  const formatOf = (l: TextLine): CharFormat => {
    const rgb = l.runs[0]?.fill.rgb ?? [0, 0, 0];
    const color = (Math.round(rgb[0] * 255) << 16) | (Math.round(rgb[1] * 255) << 8) | Math.round(rgb[2] * 255);
    return { font: fontIndex(l.fontName), size: Math.max(2, Math.round(l.fontSize * 2)), bold: l.bold, italic: l.italic, color };
  };
  const addBlock = (b: TextBlock, pageWidth: number): void => {
    const center = (b.rect.x0 + b.rect.x1) / 2;
    const centered = Math.abs(center - pageWidth / 2) < pageWidth * 0.02 && b.rect.x1 - b.rect.x0 < pageWidth * 0.75 && b.lines.length <= 3;
    const runs: DocRun[] = [];
    b.lines.forEach((l, i) => {
      const text = plain(i < b.lines.length - 1 ? `${l.text} ` : l.text);
      if (text) runs.push({ text, format: formatOf(l) });
    });
    if (b.role === 'paragraph' && runs[0]) bodyFormat = { ...runs[0].format, bold: false, italic: false, color: 0 };
    paragraphs.push({ runs, style: b.role === 'heading' && b.level ? Math.min(9, b.level) : b.role === 'list' ? STYLE_LIST : STYLE_NORMAL, align: centered ? 1 : 0, after: 120 });
  };
  const addTable = (t: DetectedTable): void => {
    const rows = tableToRows(t);
    const width = Math.round(((t.rect.x1 - t.rect.x0) * 20) / t.cols);
    const columns = Array.from({ length: t.cols + 1 }, (_, i) => i * width);
    rows.forEach((row, ri) => {
      for (const cell of row) {
        const format = { ...bodyFormat, bold: ri === 0 };
        paragraphs.push({ runs: cell ? [{ text: plain(cell), format }] : [], style: STYLE_NORMAL, align: 0, after: 0, inTable: true, cellEnd: true });
      }
      paragraphs.push({ runs: [], style: STYLE_NORMAL, align: 0, after: 0, inTable: true, cellEnd: true, rowEnd: { columns } });
    });
    paragraphs.push({ runs: [], style: STYLE_NORMAL, align: 0, after: 0 });
  };
  layouts.forEach((pg, pi) => {
    for (const el of pg.elements) {
      if (el.kind === 'block') {
        if (el.block.role === 'header' || el.block.role === 'footer') continue;
        addBlock(el.block, pg.width);
      } else if (el.kind === 'table') addTable(el.table);
      else {
        const w = Math.round((el.image.rect.x1 - el.image.rect.x0) * 20);
        const h = Math.round((el.image.rect.y1 - el.image.rect.y0) * 20);
        const at = dataStream.length;
        dataStream.add(pictureRecord(el.image, w, h));
        paragraphs.push({ runs: [{ text: PICTURE_MARK, format: STANDARD_FORMAT, picture: at }], style: STYLE_NORMAL, align: 0, after: 120 });
      }
    }
    if (o.keepPageBreaks !== false && pi < layouts.length - 1) paragraphs.push({ runs: [{ text: PAGE_BREAK, format: STANDARD_FORMAT }], style: STYLE_NORMAL, align: 0, after: 0 });
  });
  // A document always ends in a paragraph that is not in a table.
  if (!paragraphs.length || paragraphs[paragraphs.length - 1].inTable) paragraphs.push({ runs: [], style: STYLE_NORMAL, align: 0, after: 0 });

  // The text, and where each run and paragraph falls in it, in bytes from the start of the stream.
  const TEXT_START = 1024;
  const text = new Bytes();
  const charRuns: Array<{ start: number; end: number; grpprl: Uint8Array }> = [];
  const paraRuns: Array<{ start: number; end: number; style: number; grpprl: Uint8Array }> = [];
  let at = TEXT_START;
  const addRun = (s: string, grpprl: Uint8Array): void => {
    text.utf16(s);
    const end = at + s.length * 2;
    const last = charRuns[charRuns.length - 1];
    if (last && last.end === at && sameBytes(last.grpprl, grpprl)) last.end = end;
    else charRuns.push({ start: at, end, grpprl });
    at = end;
  };
  const plainMark = charGrpprl(STANDARD_FORMAT);
  for (const p of paragraphs) {
    const start = at;
    for (const r of p.runs) {
      const grpprl = r.picture !== undefined ? new Bytes().add(charGrpprl(r.format)).u16(SPRM.pictureAt).u32(r.picture).u16(SPRM.special).u8(1).done() : charGrpprl(r.format);
      addRun(r.text, grpprl);
    }
    addRun(p.cellEnd ? CELL_MARK : '\r', p.runs[p.runs.length - 1]?.picture === undefined && p.runs.length ? charGrpprl(p.runs[p.runs.length - 1].format) : plainMark);
    paraRuns.push({ start, end: at, style: p.style, grpprl: paragraphGrpprl(p) });
  }
  const textBytes = text.done();
  const charCount = textBytes.length / 2;

  // Formatting pages follow the text, each on a boundary of its own.
  const afterText = Math.ceil((TEXT_START + textBytes.length) / SECTOR) * SECTOR;
  const chpxPages = charPages(charRuns, at);
  const papxPages = paragraphPages(paraRuns);
  const firstChpx = afterText / SECTOR;
  const firstPapx = firstChpx + chpxPages.length;
  const first = layouts[0];
  const sectionAt = (firstPapx + papxPages.length) * SECTOR;
  const portrait = !first || first.height >= first.width;
  const sepx = new Bytes();
  sepx.u16(SPRM.pageWidth).u16(Math.min(31680, Math.round((first?.width ?? 612) * 20)));
  sepx.u16(SPRM.pageHeight).u16(Math.min(31680, Math.round((first?.height ?? 792) * 20)));
  sepx.u16(SPRM.marginLeft).u16(1440).u16(SPRM.marginRight).u16(1440).u16(SPRM.marginTop).u16(1440).u16(SPRM.marginBottom).u16(1440);
  if (!portrait) sepx.u16(SPRM.orientation).u8(2);
  const sepxBytes = sepx.done();

  // The table stream.
  const table = new Bytes();
  const place = (data: Uint8Array): [number, number] => {
    const start = table.length;
    table.add(data);
    return [start, data.length];
  };
  const stsh = place(styleSheet([{ size: 48 }, { size: 38 }, { size: 31 }, { size: 26 }, { size: 23 }, { size: 22 }]));
  const bteChpx = place(pageTable(chpxPages.map((_, i) => (i === 0 ? TEXT_START : chpxStart(chpxPages[i]))), at, firstChpx));
  const btePapx = place(pageTable(papxPages.map((_, i) => (i === 0 ? TEXT_START : chpxStart(papxPages[i]))), at, firstPapx));
  const sed = place(new Bytes().u32(0).u32(charCount).u16(0).u32(sectionAt).u16(0).u32(0xffffffff).done());
  const ffn = place(fontTable(fonts));
  const dop = new Uint8Array(500);
  const dopView = new DataView(dop.buffer);
  dopView.setUint16(10, 720, true);
  dopView.setUint16(14, 360, true);
  const dopPlace = place(dop);
  const clx = new Bytes();
  clx.u8(2).u32(4 + 4 + 8);
  clx.u32(0).u32(charCount);
  clx.u16(0).u32(TEXT_START).u16(0);
  const clxPlace = place(clx.done());

  // The stream with the text in it, starting with the block that says where everything is.
  const fcLcb = new Array<number>(186).fill(0);
  const set = (index: number, where: [number, number]): void => {
    fcLcb[index * 2] = where[0];
    fcLcb[index * 2 + 1] = where[1];
  };
  set(0, stsh);
  set(1, stsh);
  set(6, sed);
  set(12, bteChpx);
  set(13, btePapx);
  set(15, ffn);
  set(31, dopPlace);
  set(33, clxPlace);
  const streamEnd = sectionAt + 2 + sepxBytes.length;
  const fib = new Bytes();
  const flags = 0x0200 | 0x1000 | (dataStream.length ? 0x0008 : 0);
  fib.u16(0xa5ec).u16(0x00c1).u16(0).u16(0x0409).u16(0).u16(flags).u16(0x00bf).u32(0).u8(0).u8(0).u16(0).u16(0).u32(0).u32(0);
  fib.u16(14).zero(26).u16(0x0409);
  fib.u16(22);
  const rgLw = new Array<number>(22).fill(0);
  rgLw[0] = streamEnd;
  rgLw[3] = charCount;
  for (const v of rgLw) fib.u32(v);
  fib.u16(93);
  for (const v of fcLcb) fib.u32(v);
  fib.u16(0);

  const word = new Uint8Array(streamEnd);
  word.set(fib.done());
  word.set(textBytes, TEXT_START);
  chpxPages.forEach((p, i) => word.set(p, (firstChpx + i) * SECTOR));
  papxPages.forEach((p, i) => word.set(p, (firstPapx + i) * SECTOR));
  new DataView(word.buffer).setUint16(sectionAt, sepxBytes.length, true);
  word.set(sepxBytes, sectionAt + 2);

  const streams: Array<[string, Uint8Array]> = [['WordDocument', word], ['1Table', table.done()]];
  if (dataStream.length) streams.push(['Data', dataStream.done()]);
  // The class of a Word document, so that the system knows what opens it.
  const clsid = Uint8Array.from([0x06, 0x09, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46]);
  return writeCompoundFile(streams, clsid);
}

const chpxStart = (page: Uint8Array): number => new DataView(page.buffer, page.byteOffset).getUint32(0, true);

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
