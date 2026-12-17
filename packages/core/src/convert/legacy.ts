// Word, Excel and PowerPoint kept their files in one container until 2007: a small file system inside a file
// (OLE2), holding records in each program's own binary format. This reads enough of them to make a faithful PDF
// with no Office on the machine. The formats are the published ones: MS-CFB, MS-DOC, MS-XLS and MS-PPT.
import { zipSync } from 'fflate';
import { PdfDocument } from '../document';
import { formatCellValue } from './numfmt';
import { Rect } from '../geometry';
import { officeMetafileBlip, pictureFromFile, sniffMetafile } from './metafile';
import { pptAsPptx } from './ppt-deck';
import { docAsDocx } from './doc-book';
import { xlsAsXlsx } from './xls-book';
import { readXlsx } from './xlsx';
import { readDocx } from './docx';
import { readPptx } from './pptx';
import { sniffImage } from '../images/codecs';
import { addXObjectResource } from '../edit/stamping';
import { formatNumber as fmt, Str } from '../objects';
import { pagesOf } from '../pages';
import { FlowBlock, FlowLayout, FlowParagraph, PageSetup, TextStyle } from './import';

export interface LegacyResult {
  doc: PdfDocument;
  /** What did not come across, in words for the person converting. */
  notes: string[];
}

const SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

export const isCompoundFile = (b: Uint8Array): boolean => SIGNATURE.every((v, i) => b[i] === v);

const u16 = (b: Uint8Array, at: number): number => (b[at] | (b[at + 1] << 8)) >>> 0;
const i16 = (b: Uint8Array, at: number): number => (u16(b, at) << 16) >> 16;
const u32 = (b: Uint8Array, at: number): number => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
const i32 = (b: Uint8Array, at: number): number => u32(b, at) | 0;

const utf16 = (b: Uint8Array): string => new TextDecoder('utf-16le').decode(b);
const ansi = (b: Uint8Array): string => new TextDecoder('windows-1252').decode(b);
const latin1 = (b: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
};

const damaged = (what: string): Error => new Error(`This ${what} is damaged and cannot be read`);

// ------------------------------------------------------------------ the container

const LAST_SECTOR = 0xfffffffa;

const NAMES = ['WordDocument', '0Table', '1Table', 'Data', 'Workbook', 'Book', 'PowerPoint Document', 'Current User', 'Pictures', 'EncryptedSummary', 'PP40'];

/** Stream names are not case-sensitive, and some programs write them all in capitals. */
const canonicalName = (name: string): string => NAMES.find((n) => n.toLowerCase() === name.toLowerCase()) ?? name;

/** Reads the streams at the top of a compound file, by name. */
export function readCompoundFile(bytes: Uint8Array): Map<string, Uint8Array> {
  if (bytes.length < 512 || !isCompoundFile(bytes)) throw new Error('This is not an Office 97-2003 file');
  const sectorSize = 1 << u16(bytes, 0x1e);
  const miniSize = 1 << u16(bytes, 0x20);
  if (sectorSize !== 512 && sectorSize !== 4096) throw damaged('file');
  const sector = (n: number): Uint8Array => bytes.subarray((n + 1) * sectorSize, (n + 2) * sectorSize);

  const fatSectors: number[] = [];
  for (let i = 0; i < 109; i++) {
    const s = u32(bytes, 0x4c + i * 4);
    if (s < LAST_SECTOR) fatSectors.push(s);
  }
  const perSector = sectorSize / 4;
  const walked = new Set<number>();
  for (let d = u32(bytes, 0x44); d < LAST_SECTOR && !walked.has(d); ) {
    walked.add(d);
    const list = sector(d);
    if (list.length < sectorSize) break;
    for (let i = 0; i < perSector - 1; i++) {
      const s = u32(list, i * 4);
      if (s < LAST_SECTOR) fatSectors.push(s);
    }
    d = u32(list, (perSector - 1) * 4);
  }
  const fat: number[] = [];
  for (const s of fatSectors) {
    const list = sector(s);
    for (let i = 0; i + 4 <= list.length; i += 4) fat.push(u32(list, i));
  }

  const chain = (start: number, links: number[], read: (n: number) => Uint8Array, unit: number, size: number): Uint8Array => {
    const out = new Uint8Array(Math.min(size, links.length * unit));
    let at = 0;
    const seen = new Set<number>();
    for (let s = start; s < LAST_SECTOR && at < out.length; s = links[s]) {
      if (s >= links.length || seen.has(s)) throw damaged('file');
      seen.add(s);
      const chunk = read(s);
      out.set(chunk.subarray(0, out.length - at), at);
      at += chunk.length;
    }
    return out.subarray(0, Math.min(at, out.length));
  };

  const dir = chain(u32(bytes, 0x30), fat, sector, sectorSize, fat.length * sectorSize);
  const entry = (i: number): Uint8Array => dir.subarray(i * 128, i * 128 + 128);
  const root = entry(0);
  if (root.length < 128) throw damaged('file');
  const mini = chain(u32(root, 116), fat, sector, sectorSize, u32(root, 120));
  const miniFatBytes = chain(u32(bytes, 0x3c), fat, sector, sectorSize, fat.length * sectorSize);
  const miniFat: number[] = [];
  for (let i = 0; i + 4 <= miniFatBytes.length; i += 4) miniFat.push(u32(miniFatBytes, i));
  const miniSector = (n: number): Uint8Array => mini.subarray(n * miniSize, (n + 1) * miniSize);
  const cutoff = u32(bytes, 0x38);

  const streams = new Map<string, Uint8Array>();
  const seen = new Set<number>();
  const stack = [u32(root, 76)];
  while (stack.length) {
    const i = stack.pop()!;
    if (i >= LAST_SECTOR || seen.has(i) || i * 128 + 128 > dir.length) continue;
    seen.add(i);
    const e = entry(i);
    stack.push(u32(e, 68), u32(e, 72));
    if (e[66] !== 2) continue;
    const name = canonicalName(utf16(e.subarray(0, Math.max(0, u16(e, 64) - 2))));
    const size = u32(e, 120);
    streams.set(name, size < cutoff ? chain(u32(e, 116), miniFat, miniSector, miniSize, size) : chain(u32(e, 116), fat, sector, sectorSize, size));
  }
  return streams;
}

/** Which kind of Office file this is, from what is inside it. */
export function compoundFileKind(bytes: Uint8Array): 'doc' | 'xls' | 'ppt' | null {
  try {
    const names = readCompoundFile(bytes);
    if (names.has('WordDocument')) return 'doc';
    if (names.has('Workbook') || names.has('Book')) return 'xls';
    if (names.has('PowerPoint Document') || names.has('PP40')) return 'ppt';
  } catch {
    /* not one of ours */
  }
  return null;
}

/** Title and author, from the summary every Office file carries. */
function applySummary(doc: PdfDocument, streams: Map<string, Uint8Array>): void {
  const s = streams.get('\u0005SummaryInformation');
  if (!s || s.length < 52) return;
  const section = u32(s, 44);
  const count = u32(s, section + 4);
  const props = new Map<number, number>();
  for (let i = 0; i < Math.min(count, 100); i++) props.set(u32(s, section + 8 + i * 8), section + u32(s, section + 12 + i * 8));
  const page = props.get(1);
  const codePage = page !== undefined ? u16(s, page + 4) : 1252;
  const text = (id: number): string | undefined => {
    const at = props.get(id);
    if (at === undefined || at + 8 > s.length) return undefined;
    const type = u32(s, at);
    const n = u32(s, at + 4);
    if (type === 0x1e) {
      const raw = s.subarray(at + 8, at + 8 + n);
      return (codePage === 1200 ? utf16(raw) : ansi(raw)).replace(/\0+$/, '').trim() || undefined;
    }
    if (type === 0x1f) return utf16(s.subarray(at + 8, at + 8 + n * 2)).replace(/\0+$/, '').trim() || undefined;
    return undefined;
  };
  const title = text(2);
  const author = text(4);
  if (title) doc.info.set('Title', Str(title));
  if (author) doc.info.set('Author', Str(author));
}

// ------------------------------------------------------------------ pictures, stored the same way in Word and PowerPoint

interface Picture {
  bytes: Uint8Array;
}

/** A picture's bytes from its record, or null when it is a kind that cannot be read here, like a Mac PICT. */
function blipBytes(b: Uint8Array, at: number): Picture | null {
  const inst = u16(b, at) >> 4;
  const type = u16(b, at + 2);
  const len = u32(b, at + 4);
  const body = at + 8;
  if (type === 0xf01a || type === 0xf01b) {
    const unpacked = officeMetafileBlip(b.subarray(body + 16 * (inst & 1 ? 2 : 1), body + len));
    return unpacked && sniffMetafile(unpacked.bytes) ? { bytes: unpacked.bytes } : null;
  }
  // Odd instances carry a second identifier.
  const skip = 16 * (inst & 1 ? 2 : 1) + 1;
  const data = b.subarray(body + skip, body + len);
  if (type === 0xf01d || type === 0xf02a || type === 0xf01e || type === 0xf029) return sniffImage(data) === 'unknown' ? null : { bytes: data };
  if (type === 0xf01f && data.length > 40) {
    // A device-independent bitmap is a BMP file without its first 14 bytes.
    const header = u32(data, 0);
    const bits = u16(data, 14);
    const colors = u32(data, 32) || (bits <= 8 ? 1 << bits : 0);
    const masks = u32(data, 16) === 3 && header === 40 ? 12 : 0;
    const out = new Uint8Array(14 + data.length);
    out[0] = 0x42;
    out[1] = 0x4d;
    new DataView(out.buffer).setUint32(2, out.length, true);
    new DataView(out.buffer).setUint32(10, 14 + header + masks + colors * 4, true);
    out.set(data, 14);
    return { bytes: out };
  }
  return null;
}

const isBlip = (type: number): boolean => type >= 0xf018 && type <= 0xf117;

function findBlip(b: Uint8Array, start: number, end: number): { picture: Picture | null; found: boolean } {
  let i = start;
  let guard = 0;
  while (i + 8 <= end && guard++ < 10000) {
    const head = u16(b, i);
    const type = u16(b, i + 2);
    const len = u32(b, i + 4);
    if (isBlip(type)) return { picture: blipBytes(b, i), found: true };
    if (type === 0xf007) {
      i += 8 + 36 + b[i + 8 + 33];
      continue;
    }
    i += (head & 15) === 15 ? 8 : 8 + len;
  }
  return { picture: null, found: false };
}

// ------------------------------------------------------------------ Word

type Grpprl = Uint8Array;

function eachSprm(b: Uint8Array, visit: (op: number, at: number, len: number) => void): void {
  let i = 0;
  while (i + 2 <= b.length) {
    const op = u16(b, i);
    i += 2;
    let len = [1, 1, 2, 4, 2, 2, 0, 3][op >> 13];
    if (op >> 13 === 6) {
      if (op === 0xd608) {
        len = Math.max(0, u16(b, i) - 1 + 2);
      } else {
        len = b[i] + 1;
      }
      if (op === 0xc615 && b[i] === 255) return;
    }
    if (i + len > b.length) return;
    visit(op, i, len);
    i += len;
  }
}

interface Chp {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  underline?: boolean;
  size?: number;
  color?: number[];
  font?: number;
  hidden?: boolean;
  special?: boolean;
  data?: boolean;
  object?: boolean;
  picture?: number;
  symbol?: number;
  style?: number;
}

interface Pap {
  style?: number;
  inTable?: boolean;
  rowEnd?: boolean;
  innerRowEnd?: boolean;
  innerCell?: boolean;
  align?: number;
  list?: number;
  level?: number;
  left?: number;
  firstLine?: number;
  before?: number;
  after?: number;
  line?: number;
  outline?: number;
  widths?: number[];
}

const ICO: Array<number[] | undefined> = [undefined, [0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0], [1, 0, 1], [1, 0, 0], [1, 1, 0], [1, 1, 1], [0, 0, 0.5], [0, 0.5, 0.5], [0, 0.5, 0], [0.5, 0, 0.5], [0.5, 0, 0], [0.5, 0.5, 0], [0.5, 0.5, 0.5], [0.75, 0.75, 0.75]];

function applyChp(chp: Chp, g: Grpprl): void {
  const toggle = (current: boolean | undefined, v: number): boolean | undefined => (v === 0 ? false : v === 1 ? true : v === 0x81 ? !current : current);
  eachSprm(g, (op, at) => {
    switch (op) {
      case 0x0835: chp.bold = toggle(chp.bold, g[at]); break;
      case 0x0836: chp.italic = toggle(chp.italic, g[at]); break;
      case 0x0837: chp.strike = toggle(chp.strike, g[at]); break;
      case 0x2a3e: chp.underline = g[at] !== 0; break;
      case 0x4a43: chp.size = u16(g, at); break;
      case 0x2a42: chp.color = ICO[g[at]]; break;
      case 0x6870: chp.color = g[at + 3] === 0xff ? undefined : [g[at] / 255, g[at + 1] / 255, g[at + 2] / 255]; break;
      case 0x4a4f: chp.font = u16(g, at); break;
      case 0x083c: chp.hidden = toggle(chp.hidden, g[at]); break;
      case 0x0800: if (g[at]) chp.hidden = true; break;
      case 0x0855: chp.special = g[at] !== 0; break;
      case 0x0806: chp.data = g[at] !== 0; break;
      case 0x0856: case 0x080a: chp.object = g[at] !== 0; break;
      case 0x6a03: chp.picture = u32(g, at); break;
      case 0x6a09: chp.symbol = u16(g, at + 2); break;
      case 0x4a30: chp.style = u16(g, at); break;
    }
  });
}

function applyPap(pap: Pap, g: Grpprl): void {
  eachSprm(g, (op, at) => {
    switch (op) {
      case 0x2416: pap.inTable = g[at] !== 0; break;
      case 0x2417: pap.rowEnd = g[at] !== 0; break;
      case 0x244b: pap.innerCell = g[at] !== 0; break;
      case 0x244c: pap.innerRowEnd = g[at] !== 0; break;
      case 0x2403: case 0x2461: pap.align = g[at]; break;
      case 0x460b: pap.list = i16(g, at); break;
      case 0x260a: pap.level = g[at]; break;
      case 0x845e: case 0x840f: pap.left = i16(g, at); break;
      case 0x8460: case 0x8411: pap.firstLine = i16(g, at); break;
      case 0xa413: pap.before = u16(g, at); break;
      case 0xa414: pap.after = u16(g, at); break;
      case 0x6412: pap.line = i16(g, at + 2) ? i16(g, at) / 240 : undefined; break;
      case 0x2640: pap.outline = g[at]; break;
      case 0xd608: {
        const n = g[at + 2];
        const xs: number[] = [];
        for (let i = 0; i <= n; i++) xs.push(i16(g, at + 3 + i * 2));
        pap.widths = xs.slice(1).map((x, i) => Math.max(1, (x - xs[i]) / 20));
        break;
      }
    }
  });
}

interface Style {
  sti: number;
  base: number;
  chp?: Grpprl;
  pap?: Grpprl;
}

function readStyles(table: Uint8Array, fc: number, lcb: number): Style[] {
  const out: Style[] = [];
  if (!lcb || fc + lcb > table.length) return out;
  const size = u16(table, fc);
  const count = u16(table, fc + 2);
  const baseSize = u16(table, fc + 4);
  let at = fc + 2 + size;
  for (let i = 0; i < count && at + 2 <= fc + lcb; i++) {
    const cb = u16(table, at);
    at += 2;
    if (cb) {
      const std = table.subarray(at, at + cb);
      const style: Style = { sti: u16(std, 0) & 0xfff, base: u16(std, 2) >> 4 };
      const kind = u16(std, 2) & 15;
      const parts = u16(std, 4) & 15;
      let p = baseSize + 2 + u16(std, baseSize) * 2 + 2;
      if (p & 1) p++;
      const upx: Uint8Array[] = [];
      for (let n = 0; n < parts && p + 2 <= std.length; n++) {
        const len = u16(std, p);
        upx.push(std.subarray(p + 2, p + 2 + len));
        p += 2 + len + (len & 1);
      }
      if (kind === 1) {
        style.pap = upx[0]?.subarray(2);
        style.chp = upx[1];
      } else if (kind === 2) style.chp = upx[0];
      out[i] = style;
    }
    at += cb;
  }
  return out;
}

interface FkpRun<T> {
  from: number;
  to: number;
  props: T;
}

function readBin<T>(word: Uint8Array, table: Uint8Array, fc: number, lcb: number, read: (page: Uint8Array, count: number, j: number) => T): Array<FkpRun<T>> {
  const out: Array<FkpRun<T>> = [];
  if (lcb < 12 || fc + lcb > table.length) return out;
  const n = (lcb - 4) / 8;
  for (let i = 0; i < n; i++) {
    const pn = u32(table, fc + (n + 1) * 4 + i * 4) & 0x3fffff;
    const page = word.subarray(pn * 512, (pn + 1) * 512);
    if (page.length < 512) continue;
    const count = page[511];
    for (let j = 0; j < count; j++) out.push({ from: u32(page, j * 4), to: u32(page, (j + 1) * 4), props: read(page, count, j) });
  }
  return out.sort((a, b) => a.from - b.from);
}

function runAt<T>(runs: Array<FkpRun<T>>, fc: number): T | undefined {
  let lo = 0;
  let hi = runs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (fc < runs[mid].from) hi = mid - 1;
    else if (fc >= runs[mid].to) lo = mid + 1;
    else return runs[mid].props;
  }
  return undefined;
}

/** How list numbers look: a counter for each level of each list in the document. */
class WordLists {
  private lists = new Map<number, Array<{ start: number; format: number; template: string; left?: number; hanging?: number }>>();
  private overrides: number[] = [];
  private counters = new Map<number, number[]>();

  constructor(table: Uint8Array, fcLst: number, lcbLst: number, fcLfo: number, lcbLfo: number) {
    if (lcbLst >= 2 && fcLst + lcbLst <= table.length) {
      const n = i16(table, fcLst);
      let at = fcLst + 2 + n * 28;
      for (let i = 0; i < n && at < table.length; i++) {
        const entry = fcLst + 2 + i * 28;
        const simple = table[entry + 26] & 1;
        const levels: Array<{ start: number; format: number; template: string; left?: number; hanging?: number }> = [];
        for (let l = 0; l < (simple ? 1 : 9) && at + 28 <= table.length; l++) {
          const start = i32(table, at);
          const format = table[at + 4];
          const cbChp = table[at + 24];
          const cbPap = table[at + 25];
          const pap: Pap = {};
          applyPap(pap, table.subarray(at + 28, at + 28 + cbPap));
          at += 28 + cbPap + cbChp;
          const cch = u16(table, at);
          levels.push({ start, format, template: utf16(table.subarray(at + 2, at + 2 + cch * 2)), left: pap.left, hanging: pap.firstLine });
          at += 2 + cch * 2;
        }
        this.lists.set(i32(table, entry), levels);
      }
    }
    if (lcbLfo >= 4 && fcLfo + lcbLfo <= table.length) {
      const n = i32(table, fcLfo);
      for (let i = 0; i < n && fcLfo + 4 + (i + 1) * 16 <= table.length; i++) this.overrides.push(i32(table, fcLfo + 4 + i * 16));
    }
  }

  private static letter(n: number, upper: boolean): string {
    const s = String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.floor((n - 1) / 26) + 1);
    return upper ? s.toUpperCase() : s;
  }

  private static roman(n: number, upper: boolean): string {
    const parts: Array<[number, string]> = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
    let s = '';
    for (const [v, r] of parts) while (n >= v) {
      s += r;
      n -= v;
    }
    return upper ? s.toUpperCase() : s;
  }

  private static render(n: number, format: number): string {
    switch (format) {
      case 1: return WordLists.roman(n, true);
      case 2: return WordLists.roman(n, false);
      case 3: return WordLists.letter(n, true);
      case 4: return WordLists.letter(n, false);
      default: return String(n);
    }
  }

  /** The marker for the next paragraph in this list, with the indents the list sets. */
  next(ilfo: number, level: number): { marker: string; left?: number; hanging?: number } {
    const lsid = this.overrides[ilfo - 1];
    const levels = lsid === undefined ? undefined : this.lists.get(lsid);
    const lvl = levels?.[level] ?? levels?.[0];
    if (!lvl) return { marker: '•' };
    if (lvl.format === 23 || lvl.format === 255) return { marker: lvl.format === 23 ? '•' : '', left: lvl.left, hanging: lvl.hanging };
    const counts = this.counters.get(lsid) ?? Array<number>(9).fill(0);
    this.counters.set(lsid, counts);
    counts[level] = counts[level] ? counts[level] + 1 : lvl.start;
    for (let l = level + 1; l < 9; l++) counts[l] = 0;
    let marker = '';
    for (const ch of lvl.template) {
      const code = ch.charCodeAt(0);
      if (code <= 8) {
        const of = levels![code] ?? lvl;
        marker += WordLists.render(counts[code] || of.start, of.format);
      } else marker += ch;
    }
    return { marker, left: lvl.left, hanging: lvl.hanging };
  }
}

const SYMBOL_BULLETS = new Set([0xf0b7, 0xf0a7, 0xf0a8, 0xf0d8, 0xf0fc, 0xf06e, 0xf076, 0xf0b0, 0x00b7]);

const LINE = 1.17;

/** Word 97 to 2003, from the piece table: text, styles, lists, tables, pictures in line, footnotes and hyperlinks. */
export function docToPdf(bytes: Uint8Array, o: PageSetup = {}): LegacyResult {
  const streams = readCompoundFile(bytes);
  const word = streams.get('WordDocument');
  if (!word || word.length < 0x9a) throw damaged('Word document');
  if (u16(word, 0) !== 0xa5ec) throw damaged('Word document');
  const nFib = u16(word, 2);
  const flags = u16(word, 0x0a);
  if (flags & 0x100) throw new Error('This Word document is password protected. Open it in Word and remove the password first.');
  if (nFib < 0xc0) return oldWordToPdf(word, streams, o);
  const table = streams.get(flags & 0x200 ? '1Table' : '0Table');
  if (!table) throw damaged('Word document');
  const data = streams.get('Data');
  const pair = (i: number): [number, number] => [u32(word, 0x9a + i * 8), u32(word, 0x9e + i * 8)];
  const notes: string[] = [];

  // Through the code for new-style files where that can be done, for headers, sections, floating shapes and all the rest.
  // If some part of an odd file defeats that, the plainer way below still gets its text out.
  if (!o.size) {
    try {
      const converted = docAsDocx({ word, table, data });
      const { doc, notes: laidOut } = readDocx(converted.bytes);
      if (pagesOf(doc).count > 0) {
        applySummary(doc, streams);
        return { doc, notes: [...converted.notes, ...laidOut] };
      }
    } catch {
      // The plainer way follows.
    }
  }

  const ccpText = u32(word, 0x4c);
  const ccpFtn = u32(word, 0x50);
  const ccpHdd = u32(word, 0x54);

  // The piece table says where each stretch of text lives, as one-byte or two-byte characters.
  const [fcClx, lcbClx] = pair(33);
  if (fcClx + lcbClx > table.length) throw damaged('Word document');
  const prcs: Grpprl[] = [];
  let at = fcClx;
  const clxEnd = fcClx + lcbClx;
  while (at < clxEnd && table[at] === 1) {
    const n = u16(table, at + 1);
    prcs.push(table.subarray(at + 3, at + 3 + n));
    at += 3 + n;
  }
  if (table[at] !== 2) throw damaged('Word document');
  const pcdSize = u32(table, at + 1);
  const pieceCount = Math.floor((pcdSize - 4) / 12);
  const plc = at + 5;
  const total = ccpText + ccpFtn;
  // Each character takes at least a byte of the stream, so a larger count is a false one, and would be a huge allocation.
  if (total > word.length) throw damaged('Word document');
  const units: string[] = [];
  const fcs = new Uint32Array(total + 1);
  const pieceProps: Array<{ from: number; to: number; grpprl: Grpprl }> = [];
  for (let i = 0; i < pieceCount; i++) {
    const from = u32(table, plc + i * 4);
    const to = Math.min(u32(table, plc + (i + 1) * 4), total);
    if (from >= total) break;
    const pcd = plc + (pieceCount + 1) * 4 + i * 8;
    const raw = u32(table, pcd + 2);
    const compressed = (raw & 0x40000000) !== 0;
    const fc = compressed ? (raw & 0x3fffffff) / 2 : raw & 0x3fffffff;
    const count = to - from;
    const stored = word.subarray(fc, fc + count * (compressed ? 1 : 2));
    units.push(compressed ? ansi(stored) : utf16(stored));
    for (let k = 0; k < count && from + k < fcs.length; k++) fcs[from + k] = fc + k * (compressed ? 1 : 2);
    const prm = u16(table, pcd + 6);
    if (prm & 1 && prcs[prm >> 1]) pieceProps.push({ from, to, grpprl: prcs[prm >> 1] });
  }
  const text = units.join('');

  const styles = readStyles(table, ...pair(1));
  const memoChp = new Map<number, Chp>();
  const memoPap = new Map<number, Pap>();
  const styleChp = (istd: number, depth = 0): Chp => {
    const known = memoChp.get(istd);
    if (known) return known;
    const st = styles[istd];
    const chp: Chp = st && st.base !== 0xfff && depth < 12 ? { ...styleChp(st.base, depth + 1) } : { size: 20 };
    if (st?.chp) applyChp(chp, st.chp);
    memoChp.set(istd, chp);
    return chp;
  };
  const stylePap = (istd: number, depth = 0): Pap => {
    const known = memoPap.get(istd);
    if (known) return known;
    const st = styles[istd];
    const pap: Pap = st && st.base !== 0xfff && depth < 12 ? { ...stylePap(st.base, depth + 1) } : {};
    if (st?.pap) applyPap(pap, st.pap);
    memoPap.set(istd, pap);
    return pap;
  };

  const chpRuns = readBin<Grpprl>(word, table, ...pair(12), (page, count, j) => {
    const off = page[(count + 1) * 4 + j];
    return off ? page.subarray(off * 2 + 1, off * 2 + 1 + page[off * 2]) : new Uint8Array(0);
  });
  const papRuns = readBin<{ istd: number; grpprl: Grpprl }>(word, table, ...pair(13), (page, count, j) => {
    const off = page[(count + 1) * 4 + j * 13];
    if (!off) return { istd: 0, grpprl: new Uint8Array(0) };
    let p = off * 2;
    let cb = page[p++];
    let len: number;
    if (cb === 0) {
      cb = page[p++];
      len = cb * 2;
    } else len = cb * 2 - 1;
    return { istd: u16(page, p), grpprl: page.subarray(p + 2, p + len) };
  });

  // Font names, for telling serif, sans and fixed-width apart.
  const fonts: string[] = [];
  const [fcFonts, lcbFonts] = pair(15);
  if (lcbFonts > 4 && fcFonts + lcbFonts <= table.length) {
    const count = u16(table, fcFonts);
    let p = fcFonts + 4;
    for (let i = 0; i < count && p < fcFonts + lcbFonts; i++) {
      const cb = table[p];
      const name = table.subarray(p + 40, p + 1 + cb);
      fonts.push(utf16(name).split('\0')[0]);
      p += cb + 1;
    }
  }

  const lists = new WordLists(table, ...pair(73), ...pair(74));

  // The first section sets the page; later ones may only start new pages.
  const setup: PageSetup = { ...o };
  const [fcSed, lcbSed] = pair(6);
  const sectionEnds = new Map<number, number>();
  if (lcbSed >= 16 && fcSed + lcbSed <= table.length) {
    const n = Math.floor((lcbSed - 4) / 16);
    for (let i = 0; i < n; i++) {
      const sed = fcSed + (n + 1) * 4 + i * 12;
      const fcSepx = i32(table, sed + 2);
      const sep = { bkc: 2, width: 12240, height: 15840, top: 1440, bottom: 1440, left: 1800, right: 1800 };
      if (fcSepx > 0 && fcSepx + 2 <= word.length) {
        const g = word.subarray(fcSepx + 2, fcSepx + 2 + u16(word, fcSepx));
        eachSprm(g, (op, a) => {
          switch (op) {
            case 0x3009: sep.bkc = g[a]; break;
            case 0xb01f: sep.width = u16(g, a); break;
            case 0xb020: sep.height = u16(g, a); break;
            case 0xb021: sep.left = u16(g, a); break;
            case 0xb022: sep.right = u16(g, a); break;
            case 0x9023: sep.top = Math.abs(i16(g, a)); break;
            case 0x9024: sep.bottom = Math.abs(i16(g, a)); break;
          }
        });
      }
      if (i === 0 && !o.size) Object.assign(setup, { size: [sep.width / 20, sep.height / 20], marginTop: sep.top / 20, marginBottom: sep.bottom / 20, marginLeft: sep.left / 20, marginRight: sep.right / 20 });
      if (i > 0) sectionEnds.set(u32(table, fcSed + i * 4) - 1, sep.bkc);
    }
  }

  const flow = new FlowLayout(setup);
  let metafiles = 0;
  let floating = 0;
  let footnotes = 0;

  const styleOf = (chp: Chp, href?: string): TextStyle => {
    const family = chp.font !== undefined ? fonts[chp.font] : undefined;
    return { fontSize: (chp.size ?? 20) / 2, bold: chp.bold, italic: chp.italic, strike: chp.strike, underline: chp.underline && !href, color: chp.color, fontFamily: family };
  };

  type Run = FlowParagraph['runs'][number];
  type Image = Extract<FlowBlock, { kind: 'image' }>;
  interface Para {
    runs: Run[];
    images: Image[];
    pap: Pap;
    istd: number;
    end: number;
    endCp: number;
  }

  const readStory = (start: number, end: number, onPara: (p: Para) => void, marker: () => string): void => {
    let runs: Run[] = [];
    let images: Image[] = [];
    const fields: Array<{ code: string; result: boolean; href?: string }> = [];
    let pending = '';
    let style: TextStyle | null = null;
    let lastGrpprl: Grpprl | null = null;
    let lastIstd = -1;
    let lastChp: Chp = {};
    const flush = (): void => {
      if (pending) runs.push({ text: pending, style: style ?? undefined, href: fields.find((f) => f.href)?.href });
      pending = '';
    };
    for (let cp = start; cp < end; cp++) {
      const ch = text.charCodeAt(cp);
      if (Number.isNaN(ch)) break;
      const fc = fcs[cp];
      const isEnd = ch === 0x0d || ch === 0x07 || ch === 0x0c;
      if (isEnd) {
        flush();
        const found = runAt(papRuns, fc);
        const istd = found?.istd ?? 0;
        const pap: Pap = { ...stylePap(istd) };
        if (found) applyPap(pap, found.grpprl);
        for (const pp of pieceProps) if (cp >= pp.from && cp < pp.to) applyPap(pap, pp.grpprl);
        onPara({ runs, images, pap, istd, end: ch, endCp: cp });
        runs = [];
        images = [];
        style = null;
        lastGrpprl = null;
        continue;
      }
      const grpprl = runAt(chpRuns, fc) ?? null;
      const paraIstd = runAt(papRuns, fc)?.istd ?? 0;
      if (grpprl !== lastGrpprl || paraIstd !== lastIstd) {
        const chp: Chp = { ...styleChp(paraIstd) };
        if (grpprl) {
          const direct: Chp = {};
          applyChp(direct, grpprl);
          if (direct.style !== undefined && styles[direct.style]) Object.assign(chp, styleChp(direct.style));
          applyChp(chp, grpprl);
        }
        for (const pp of pieceProps) if (cp >= pp.from && cp < pp.to) applyChp(chp, pp.grpprl);
        if (lastGrpprl !== null || style !== null) flush();
        lastChp = chp;
        style = null;
        lastGrpprl = grpprl;
        lastIstd = paraIstd;
      }
      const chp = lastChp;
      if (ch === 0x13) {
        flush();
        fields.push({ code: '', result: false });
        continue;
      }
      if (ch === 0x14) {
        flush();
        const f = fields[fields.length - 1];
        if (f) {
          f.result = true;
          f.href = /^\s*HYPERLINK\s+"([^"]+)"/.exec(f.code)?.[1];
        }
        continue;
      }
      if (ch === 0x15) {
        flush();
        fields.pop();
        continue;
      }
      const top = fields[fields.length - 1];
      if (top && !top.result) {
        top.code += text[cp];
        continue;
      }
      if (chp.hidden) continue;
      if (chp.special || ch < 0x20) {
        if (ch === 0x01 && chp.special) {
          if (!chp.data && !chp.object && chp.picture !== undefined && data) {
            const fcPic = chp.picture;
            if (fcPic + 0x44 <= data.length) {
              const lcb = i32(data, fcPic);
              const header = u16(data, fcPic + 4);
              const mm = i16(data, fcPic + 6);
              const scale = (goal: number, by: number): number => (goal * (by || 1000)) / 1000 / 20;
              const width = scale(u16(data, fcPic + 0x1c), u16(data, fcPic + 0x20));
              const height = scale(u16(data, fcPic + 0x1e), u16(data, fcPic + 0x22));
              let p = fcPic + header;
              if (mm === 0x66) p += 1 + data[p];
              const blip = findBlip(data, p, Math.min(data.length, fcPic + lcb));
              if (blip.picture) images.push({ kind: 'image', bytes: blip.picture.bytes, width: width || undefined, height: height || undefined });
              else if (blip.found) metafiles++;
              else if (mm === 8 && sniffMetafile(data.subarray(p, Math.min(data.length, fcPic + lcb)))) {
                // The oldest way: a Windows metafile right after the picture's header.
                images.push({ kind: 'image', bytes: data.subarray(p, Math.min(data.length, fcPic + lcb)), width: width || undefined, height: height || undefined });
              }
            }
          }
          continue;
        }
        if (ch === 0x08 && chp.special) {
          floating++;
          continue;
        }
        if (ch === 0x02 && chp.special) {
          const m = marker();
          flush();
          runs.push({ text: m, style: { ...styleOf(chp), fontSize: ((chp.size ?? 20) / 2) * 0.72 } });
          continue;
        }
        if (ch === 0x28 && chp.symbol !== undefined) {
          style ??= styleOf(chp, top?.href);
          pending += SYMBOL_BULLETS.has(chp.symbol) ? '•' : String.fromCharCode(chp.symbol & 0xff);
          continue;
        }
        style ??= styleOf(chp, top?.href);
        if (ch === 0x09) pending += '    ';
        else if (ch === 0x0b) pending += '\n';
        else if (ch === 0x1e) pending += '-';
        else if (ch >= 0x20) pending += text[cp];
        continue;
      }
      style ??= styleOf(chp, fields.find((f) => f.href)?.href);
      pending += ch >= 0xf000 && ch <= 0xf0ff ? (SYMBOL_BULLETS.has(ch) ? '•' : String.fromCharCode(ch - 0xf000)) : text[cp];
    }
    flush();
    if (runs.length || images.length) onPara({ runs, images, pap: {}, istd: 0, end: 0x0d, endCp: end });
  };

  const toParagraph = (p: Para, inCell: boolean): FlowParagraph => {
    const sti = styles[p.istd]?.sti ?? 0;
    const heading = !inCell ? (sti >= 1 && sti <= 9 ? sti : p.pap.outline !== undefined && p.pap.outline < 9 ? p.pap.outline + 1 : undefined) : undefined;
    const para: FlowParagraph = {
      runs: p.runs.length ? p.runs : [{ text: ' ', style: styleOf(styleChp(p.istd)) }],
      heading: p.runs.length ? heading : undefined,
      spaceBefore: p.pap.before !== undefined ? p.pap.before / 20 : undefined,
      spaceAfter: p.pap.after !== undefined ? p.pap.after / 20 : inCell ? 0 : 2,
      lineHeight: (p.pap.line ?? 1) * LINE,
    };
    if (p.pap.align === 1) para.align = 'center';
    else if (p.pap.align === 2) para.align = 'right';
    else if (p.pap.align === 3) para.align = 'justify';
    if (p.pap.left) para.indent = Math.max(0, p.pap.left / 20);
    if (p.pap.firstLine) para.firstLine = p.pap.firstLine / 20;
    if (p.pap.list) {
      const m = lists.next(p.pap.list, p.pap.level ?? 0);
      if (m.marker) para.bullet = m.marker;
      const left = p.pap.left ?? m.left;
      para.indent = Math.max(18, (left ?? 18 * ((p.pap.level ?? 0) + 1)) / (left !== undefined ? 20 : 1));
      para.firstLine = undefined;
    }
    return para;
  };

  let rows: Array<Array<FlowParagraph[] | string>> = [];
  let row: Array<FlowParagraph[] | string> = [];
  let cell: FlowParagraph[] = [];
  let widths: number[] | undefined;
  const endTable = (): void => {
    if (cell.length) row.push(cell);
    if (row.length) rows.push(row);
    if (rows.length) flow.addBlock({ kind: 'table', rows, columnWidths: widths, header: false });
    rows = [];
    row = [];
    cell = [];
    widths = undefined;
  };
  let breakNext = false;

  readStory(0, ccpText, (p) => {
    if (p.pap.inTable) {
      if (p.pap.innerRowEnd) return;
      if (p.pap.rowEnd) {
        if (cell.length) row.push(cell);
        widths ??= p.pap.widths;
        rows.push(row);
        row = [];
        cell = [];
        return;
      }
      if (p.images.length) notes.push('A picture inside a table was left out.');
      cell.push(toParagraph(p, true));
      if (p.end === 0x07 && !p.pap.innerCell) {
        row.push(cell);
        cell = [];
      }
      return;
    }
    if (rows.length || row.length || cell.length) endTable();
    const hasText = p.runs.some((r) => r.text.trim());
    if (hasText || !p.images.length) {
      const para = toParagraph(p, false);
      if (breakNext) para.pageBreakBefore = true;
      breakNext = false;
      flow.addParagraph(para);
    }
    for (const im of p.images) flow.addBlock(im);
    if (p.end === 0x0c) {
      const bkc = sectionEnds.get(p.endCp);
      breakNext = bkc === undefined ? p.endCp < ccpText - 1 : bkc >= 2;
    }
  }, () => `[${++footnotes}]`);
  endTable();

  if (ccpFtn > 1) {
    flow.addBlock({ kind: 'rule' });
    let shown = 0;
    readStory(ccpText, ccpText + ccpFtn, (p) => {
      if (p.runs.some((r) => r.text.trim())) flow.addParagraph(toParagraph(p, false));
    }, () => `[${++shown}] `);
  }

  if (metafiles) notes.push(`${metafiles} ${metafiles === 1 ? 'picture is in a form this cannot read, and was' : 'pictures are in a form this cannot read, and were'} left out.`);
  if (floating) notes.push(`${floating} floating ${floating === 1 ? 'shape was' : 'shapes were'} left out.`);
  if (ccpHdd > 1) notes.push('Page headers and footers were left out.');
  const doc = flow.finish();
  applySummary(doc, streams);
  return { doc, notes };
}

/** Word 6 and 95 keep text in one-byte characters. Their formatting is in a different format, which is not read. */
function oldWordToPdf(word: Uint8Array, streams: Map<string, Uint8Array>, o: PageSetup): LegacyResult {
  const from = u32(word, 0x18);
  const count = u32(word, 0x34);
  if (word.length < 0x168) throw damaged('Word document');
  let text = '';
  if (u16(word, 0x0a) & 4) {
    // Saved quickly: the text is in pieces, listed by a table in the same stream.
    let at = u32(word, 0x160);
    const end = at + u32(word, 0x164);
    while (at < end && word[at] === 1) at += 3 + u16(word, at + 1);
    if (word[at] !== 2) throw damaged('Word document');
    const pieces = Math.floor((u32(word, at + 1) - 4) / 12);
    const plc = at + 5;
    for (let i = 0; i < pieces; i++) {
      const start = u32(word, plc + i * 4);
      if (start >= count) break;
      const stop = Math.min(u32(word, plc + (i + 1) * 4), count);
      const raw = u32(word, plc + (pieces + 1) * 4 + i * 8 + 2);
      const fc = raw & 0x40000000 ? (raw & 0x3fffffff) / 2 : raw;
      text += ansi(word.subarray(fc, fc + stop - start));
    }
  } else {
    if (from + count > word.length) throw damaged('Word document');
    text = ansi(word.subarray(from, from + count));
  }
  const flow = new FlowLayout(o);
  for (const line of text.split(/[\r\x0c]/)) {
    const clean = line.replace(/\x13[^\x14\x15]*\x14?|\x15/g, '').replace(/\x07/g, '   ').replace(/\x0b/g, '\n').replace(/[\x00-\x08\x0e-\x1f]/g, '');
    flow.addParagraph({ runs: [{ text: clean || ' ', style: { fontSize: 11 } }], spaceAfter: 4 });
  }
  const doc = flow.finish();
  applySummary(doc, streams);
  return { doc, notes: ['This is an older Word format. Its text was kept, without its formatting.'] };
}

// ------------------------------------------------------------------ number formats, for both spreadsheet formats

const BUILT_IN_FORMATS: Record<number, string> = {
  1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 5: '$#,##0_);($#,##0)', 6: '$#,##0_);($#,##0)', 7: '$#,##0.00_);($#,##0.00)', 8: '$#,##0.00_);($#,##0.00)',
  9: '0%', 10: '0.00%', 11: '0.00E+00', 14: 'm/d/yyyy', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss', 22: 'm/d/yyyy h:mm',
  37: '#,##0_);(#,##0)', 38: '#,##0_);(#,##0)', 39: '#,##0.00_);(#,##0.00)', 40: '#,##0.00_);(#,##0.00)', 41: '#,##0_);(#,##0)', 42: '$#,##0_);($#,##0)', 43: '#,##0.00_);(#,##0.00)', 44: '$#,##0.00_);($#,##0.00)',
  45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mm:ss.0', 48: '##0.0E+0',
};

export const builtInNumberFormat = (id: number): string | undefined => BUILT_IN_FORMATS[id];

/** Shows a number the way a spreadsheet's format code asks. */
export function formatSpreadsheetNumber(value: number, code: string | undefined, date1904 = false): string {
  const shown = formatCellValue(value, code, date1904);
  return shown.hashes ? '#####' : shown.text.trim();
}

// ------------------------------------------------------------------ Excel

const XLS_ERRORS: Record<number, string> = { 0x00: '#NULL!', 0x07: '#DIV/0!', 0x0f: '#VALUE!', 0x17: '#REF!', 0x1d: '#NAME?', 0x24: '#NUM!', 0x2a: '#N/A' };

export interface XlsCell {
  row: number;
  col: number;
  /** What is stored: a number, a string or a true or false. */
  value: number | string | boolean;
  /** What a reader sees, with the number format applied. */
  text: string;
}

export interface XlsSheet {
  name: string;
  hidden: boolean;
  cells: XlsCell[];
  /** Column widths where the sheet sets them, in characters. */
  columns: Map<number, number>;
  hiddenColumns: Set<number>;
  hiddenRows: Set<number>;
}

interface BiffRecord {
  id: number;
  at: number;
  data: Uint8Array;
}

function biffRecords(stream: Uint8Array, start: number): BiffRecord[] {
  const out: BiffRecord[] = [];
  let at = start;
  while (at + 4 <= stream.length) {
    const id = u16(stream, at);
    const len = u16(stream, at + 2);
    out.push({ id, at, data: stream.subarray(at + 4, at + 4 + len) });
    at += 4 + len;
  }
  return out;
}

function readSst(chunks: Uint8Array[]): string[] {
  const out: string[] = [];
  let ci = 0;
  let at = 8;
  const unique = u32(chunks[0], 4);
  const more = (): boolean => {
    while (ci < chunks.length && at >= chunks[ci].length) {
      ci++;
      at = 0;
    }
    return ci < chunks.length;
  };
  const u8 = (): number => (more() ? chunks[ci][at++] : 0);
  const word = (): number => u8() | (u8() << 8);
  const skip = (n: number): void => {
    while (n > 0 && more()) {
      const k = Math.min(n, chunks[ci].length - at);
      at += k;
      n -= k;
    }
  };
  for (let i = 0; i < unique && more(); i++) {
    const cch = word();
    const flags = u8();
    let wide = (flags & 1) !== 0;
    const runs = flags & 8 ? word() : 0;
    const ext = flags & 4 ? word() | (word() * 65536) : 0;
    let s = '';
    let left = cch;
    while (left > 0) {
      if (at >= chunks[ci]?.length) {
        ci++;
        at = 0;
        if (ci >= chunks.length) break;
        wide = (chunks[ci][at++] & 1) !== 0;
      }
      const chunk = chunks[ci];
      if (!chunk) break;
      const size = wide ? 2 : 1;
      const n = Math.min(left, Math.floor((chunk.length - at) / size));
      if (n <= 0) break;
      const raw = chunk.subarray(at, at + n * size);
      s += wide ? utf16(raw) : latin1(raw);
      at += n * size;
      left -= n;
    }
    skip(runs * 4 + ext);
    out.push(s);
  }
  return out;
}

const rk = (v: number): number => {
  const scale = v & 1 ? 100 : 1;
  if (v & 2) return (v >> 2) / scale;
  const b = new ArrayBuffer(8);
  new DataView(b).setUint32(4, (v & 0xfffffffc) >>> 0, true);
  return new DataView(b).getFloat64(0, true) / scale;
};

/** Whether this is an Excel file from before 95, which is one stream of records with no container around it. */
export function isOldExcel(b: Uint8Array): boolean {
  if (b.length < 8 || b[0] !== 0x09 || (b[1] !== 0x00 && b[1] !== 0x02 && b[1] !== 0x04)) return false;
  // What kind of file it says it is, in each version's own place.
  const kind = u16(b, b[1] === 0x00 ? 6 : 6);
  return u16(b, 2) >= 4 && u16(b, 2) <= 16 && ((kind & 0xff00) !== 0xff00);
}

/** Reads Excel 2, 3 and 4, for which the cells are what can be kept: they go by their own record numbers, and their sheets have no names. */
function readOldWorkbook(bytes: Uint8Array): { sheets: XlsSheet[]; streams: Map<string, Uint8Array> } {
  const records = biffRecords(bytes, 0);
  const formats: string[] = [];
  const xfFormats: number[] = [];
  const sheets: XlsSheet[] = [];
  let sheet: XlsSheet | null = null;
  let date1904 = false;
  let extendedXf = 0;
  let lastFormula: { row: number; col: number } | null = null;
  const put = (row: number, col: number, value: XlsCell['value'], text: string): void => {
    if (sheet && col <= 255 && row <= 65535) sheet.cells.push({ row, col, value, text });
  };
  const numberAt = (d: Uint8Array, at: number): number => new DataView(d.buffer, d.byteOffset + at, 8).getFloat64(0, true);
  const number = (v: number, format: number | undefined): string => formatSpreadsheetNumber(v, format === undefined ? undefined : formats[format], date1904);
  // In Excel 2 a cell carries its format itself. Later on it says which of the file's cell styles it has.
  const format2 = (d: Uint8Array): number | undefined => d[5] & 0x3f;
  const format34 = (d: Uint8Array): number | undefined => xfFormats[u16(d, 4)];
  void extendedXf;
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    const d = r.data;
    switch (r.id) {
      case 0x0009:
      case 0x0209:
      case 0x0409: {
        const kind = u16(d, 2);
        if (kind === 0x0010) {
          sheet = { name: `Sheet ${sheets.length + 1}`, hidden: false, cells: [], columns: new Map(), hiddenColumns: new Set(), hiddenRows: new Set() };
          sheets.push(sheet);
        } else if (kind !== 0x0100) {
          // A chart or a macro sheet is not cells.
          while (i + 1 < records.length && records[i].id !== 0x000a) i++;
        }
        break;
      }
      case 0x000a:
        sheet = null;
        break;
      case 0x002f:
        throw new Error('This Excel workbook is password protected. Open it in Excel and remove the password first.');
      case 0x0022:
        date1904 = u16(d, 0) === 1;
        break;
      case 0x001e:
        formats.push(ansi(d.subarray(1, 1 + d[0])));
        break;
      case 0x041e:
        formats.push(ansi(d.subarray(3, 3 + d[2])));
        break;
      case 0x0043:
        xfFormats.push(d[2] & 0x3f);
        break;
      case 0x0243:
      case 0x0443:
        xfFormats.push(d[1]);
        break;
      case 0x0044:
        extendedXf = u16(d, 0);
        break;
      case 0x0024:
        if (sheet) for (let c = d[0]; c <= d[1]; c++) sheet.columns.set(c, u16(d, 2) / 256);
        break;
      case 0x007d:
        if (sheet) {
          for (let c = u16(d, 0); c <= u16(d, 2) && c < 256; c++) {
            sheet.columns.set(c, u16(d, 4) / 256);
            if (u16(d, 8) & 1) sheet.hiddenColumns.add(c);
          }
        }
        break;
      case 0x0002:
        put(u16(d, 0), u16(d, 2), u16(d, 7), number(u16(d, 7), format2(d)));
        break;
      case 0x0003: {
        const v = numberAt(d, 7);
        put(u16(d, 0), u16(d, 2), v, number(v, format2(d)));
        break;
      }
      case 0x0004: {
        const s = ansi(d.subarray(8, 8 + d[7]));
        put(u16(d, 0), u16(d, 2), s, s);
        break;
      }
      case 0x0005:
      case 0x0205: {
        const at = r.id === 0x0005 ? 7 : 6;
        if (d[at + 1]) put(u16(d, 0), u16(d, 2), `#${d[at]}`, ({ 0: '#NULL!', 7: '#DIV/0!', 15: '#VALUE!', 23: '#REF!', 29: '#NAME?', 36: '#NUM!', 42: '#N/A' } as Record<number, string>)[d[at]] ?? '#ERROR!');
        else put(u16(d, 0), u16(d, 2), d[at] !== 0, d[at] ? 'TRUE' : 'FALSE');
        break;
      }
      case 0x0203: {
        const v = numberAt(d, 6);
        put(u16(d, 0), u16(d, 2), v, number(v, format34(d)));
        break;
      }
      case 0x0204: {
        const n = u16(d, 6);
        const s = ansi(d.subarray(8, 8 + n));
        put(u16(d, 0), u16(d, 2), s, s);
        break;
      }
      case 0x027e: {
        const v = rk(u32(d, 6));
        put(u16(d, 0), u16(d, 2), v, number(v, format34(d)));
        break;
      }
      case 0x0006:
      case 0x0206:
      case 0x0406: {
        const old = r.id === 0x0006;
        const at = old ? 7 : 6;
        const row = u16(d, 0);
        const col = u16(d, 2);
        lastFormula = null;
        if (d[at + 6] === 0xff && d[at + 7] === 0xff) {
          if (d[at] === 0) lastFormula = { row, col };
          else if (d[at] === 1) put(row, col, d[at + 2] !== 0, d[at + 2] ? 'TRUE' : 'FALSE');
          else if (d[at] === 2) put(row, col, `#${d[at + 2]}`, '#ERROR!');
        } else {
          const v = numberAt(d, at);
          put(row, col, v, number(v, old ? format2(d) : format34(d)));
        }
        break;
      }
      case 0x0007:
      case 0x0207:
        if (lastFormula) {
          const s = r.id === 0x0007 ? ansi(d.subarray(1, 1 + d[0])) : ansi(d.subarray(2, 2 + u16(d, 0)));
          put(lastFormula.row, lastFormula.col, s, s);
          lastFormula = null;
        }
        break;
      default:
        break;
    }
  }
  if (!sheets.length) throw damaged('Excel workbook');
  return { sheets, streams: new Map() };
}

/** Reads every sheet of a BIFF5 or BIFF8 workbook: what each cell holds and how it looks. */
export function readXls(bytes: Uint8Array): { sheets: XlsSheet[]; streams: Map<string, Uint8Array> } {
  if (isOldExcel(bytes)) return readOldWorkbook(bytes);
  const streams = readCompoundFile(bytes);
  const book = streams.get('Workbook') ?? streams.get('Book');
  if (!book) throw new Error('This is not an Excel workbook');
  const records = biffRecords(book, 0);
  const first = records[0];
  if (!first || (first.id & 0xff) !== 0x09) throw damaged('Excel workbook');
  const biff8 = u16(first.data, 0) === 0x0600;

  let date1904 = false;
  const formats = new Map<number, string>();
  const xfs: number[] = [];
  const bound: Array<{ at: number; name: string; hidden: boolean; kind: number }> = [];
  let sst: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (r.id === 0x000a) break;
    switch (r.id) {
      case 0x002f:
        throw new Error('This Excel workbook is password protected. Open it in Excel and remove the password first.');
      case 0x0022:
        date1904 = u16(r.data, 0) === 1;
        break;
      case 0x041e: {
        const id = u16(r.data, 0);
        if (biff8) {
          const n = u16(r.data, 2);
          const raw = r.data.subarray(5);
          formats.set(id, r.data[4] & 1 ? utf16(raw.subarray(0, n * 2)) : latin1(raw.subarray(0, n)));
        } else formats.set(id, ansi(r.data.subarray(3, 3 + r.data[2])));
        break;
      }
      case 0x00e0:
        xfs.push(u16(r.data, 2));
        break;
      case 0x0085: {
        const n = r.data[6];
        const name = biff8 ? (r.data[7] & 1 ? utf16(r.data.subarray(8, 8 + n * 2)) : latin1(r.data.subarray(8, 8 + n))) : ansi(r.data.subarray(7, 7 + n));
        bound.push({ at: u32(r.data, 0), name, hidden: (r.data[4] & 3) !== 0, kind: r.data[5] });
        break;
      }
      case 0x00fc: {
        const chunks = [r.data];
        while (records[i + 1]?.id === 0x003c) chunks.push(records[++i].data);
        sst = readSst(chunks);
        break;
      }
    }
  }

  const formatOf = (xf: number): string | undefined => {
    const id = xfs[xf];
    return id === undefined ? undefined : formats.get(id) ?? BUILT_IN_FORMATS[id];
  };
  const number = (v: number, xf: number): string => formatSpreadsheetNumber(v, formatOf(xf), date1904);

  const sheets: XlsSheet[] = [];
  for (const b of bound) {
    if (b.kind !== 0 || b.at >= book.length) continue;
    const sheet: XlsSheet = { name: b.name, hidden: b.hidden, cells: [], columns: new Map(), hiddenColumns: new Set(), hiddenRows: new Set() };
    sheets.push(sheet);
    // The format allows 256 columns and 65,536 rows. Anything beyond is false, and would make a page wider than any table.
    const put = (row: number, col: number, value: XlsCell['value'], text: string): void => {
      if (col <= 255 && row <= 65535) sheet.cells.push({ row, col, value, text });
    };
    const list = biffRecords(book, b.at);
    for (let i = 1; i < list.length; i++) {
      const r = list[i];
      const d = r.data;
      if (r.id === 0x000a) break;
      switch (r.id) {
        case 0x0809: {
          // A chart in the sheet has records of its own, up to its own end, and they are not cells.
          for (let depth = 1; depth && ++i < list.length; ) {
            if (list[i].id === 0x0809) depth++;
            else if (list[i].id === 0x000a) depth--;
          }
          break;
        }
        case 0x00fd:
          put(u16(d, 0), u16(d, 2), sst[u32(d, 6)] ?? '', sst[u32(d, 6)] ?? '');
          break;
        case 0x0203: {
          const v = new DataView(d.buffer, d.byteOffset + 6, 8).getFloat64(0, true);
          put(u16(d, 0), u16(d, 2), v, number(v, u16(d, 4)));
          break;
        }
        case 0x027e: {
          const v = rk(u32(d, 6));
          put(u16(d, 0), u16(d, 2), v, number(v, u16(d, 4)));
          break;
        }
        case 0x00bd: {
          const row = u16(d, 0);
          const firstCol = u16(d, 2);
          const n = Math.floor((d.length - 6) / 6);
          for (let k = 0; k < n; k++) {
            const v = rk(u32(d, 4 + k * 6 + 2));
            put(row, firstCol + k, v, number(v, u16(d, 4 + k * 6)));
          }
          break;
        }
        case 0x0204: {
          const n = u16(d, 6);
          const s = biff8 ? (d[8] & 1 ? utf16(d.subarray(9, 9 + n * 2)) : latin1(d.subarray(9, 9 + n))) : ansi(d.subarray(8, 8 + n));
          put(u16(d, 0), u16(d, 2), s, s);
          break;
        }
        case 0x00d6: {
          // RSTRING, a string with formatting runs, from BIFF5.
          const n = u16(d, 6);
          const s = ansi(d.subarray(8, 8 + n));
          put(u16(d, 0), u16(d, 2), s, s);
          break;
        }
        case 0x0205: {
          const row = u16(d, 0);
          const col = u16(d, 2);
          if (d[7]) put(row, col, XLS_ERRORS[d[6]] ?? '#ERROR', XLS_ERRORS[d[6]] ?? '#ERROR');
          else put(row, col, d[6] !== 0, d[6] ? 'TRUE' : 'FALSE');
          break;
        }
        case 0x0006:
        case 0x0206:
        case 0x0406: {
          const row = u16(d, 0);
          const col = u16(d, 2);
          if (d[12] === 0xff && d[13] === 0xff) {
            const type = d[6];
            if (type === 0) {
              // Shared formulas and arrays may come between a formula and its text.
              let ahead = i + 1;
              while (list[ahead] && [0x04bc, 0x0221, 0x0236].includes(list[ahead].id)) ahead++;
              const next = list[ahead];
              if (next?.id === 0x0207) {
                i = ahead;
                const n = u16(next.data, 0);
                let s: string;
                if (biff8) {
                  const raw = next.data.subarray(3);
                  s = next.data[2] & 1 ? utf16(raw.subarray(0, n * 2)) : latin1(raw.subarray(0, n));
                  for (let cont = list[i + 1]; cont?.id === 0x003c; cont = list[i + 1]) {
                    i++;
                    const rest = cont.data.subarray(1);
                    s += cont.data[0] & 1 ? utf16(rest) : latin1(rest);
                  }
                } else s = ansi(next.data.subarray(2, 2 + n));
                put(row, col, s, s);
              }
            } else if (type === 1) put(row, col, d[8] !== 0, d[8] ? 'TRUE' : 'FALSE');
            else if (type === 2) put(row, col, XLS_ERRORS[d[8]] ?? '#ERROR', XLS_ERRORS[d[8]] ?? '#ERROR');
          } else {
            const v = new DataView(d.buffer, d.byteOffset + 6, 8).getFloat64(0, true);
            put(row, col, v, number(v, u16(d, 4)));
          }
          break;
        }
        case 0x007d: {
          const from = u16(d, 0);
          const to = Math.min(u16(d, 2), 255);
          for (let c = from; c <= to; c++) {
            sheet.columns.set(c, u16(d, 4) / 256);
            if (u16(d, 8) & 1) sheet.hiddenColumns.add(c);
          }
          break;
        }
        case 0x0208:
          if (u16(d, 12) & 0x20) sheet.hiddenRows.add(u16(d, 0));
          break;
      }
    }
  }
  return { sheets, streams };
}

/** Excel 95 to 2003, sheet by sheet, showing what would print: values as their formats show them, without what is hidden. */
/** Cells as a workbook of the new kind, so that a file too old to say much about its looks still prints as a sheet does: long text running on into the empty cells beside it, and numbers to the right. */
function sheetsAsXlsx(sheets: XlsSheet[]): Uint8Array {
  const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ');
  const columnName = (c: number): string => (c < 26 ? String.fromCharCode(65 + c) : String.fromCharCode(64 + Math.floor(c / 26)) + String.fromCharCode(65 + (c % 26)));
  const encoder = new TextEncoder();
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const files: Record<string, Uint8Array> = {};
  files['[Content_Types].xml'] = encoder.encode(`${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`);
  files['_rels/.rels'] = encoder.encode(`${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  files['xl/workbook.xml'] = encoder.encode(`${head}<workbook xmlns="${main}" xmlns:r="${rel}"><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`);
  files['xl/_rels/workbook.xml.rels'] = encoder.encode(`${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="${rel}/styles" Target="styles.xml"/></Relationships>`);
  files['xl/styles.xml'] = encoder.encode(`${head}<styleSheet xmlns="${main}"><fonts count="1"><font><sz val="10"/><name val="Arial"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="right"/></xf></cellXfs></styleSheet>`);
  sheets.forEach((sheet, i) => {
    const rows = new Map<number, XlsCell[]>();
    for (const c of sheet.cells) {
      const list = rows.get(c.row);
      if (list) list.push(c);
      else rows.set(c.row, [c]);
    }
    const cols = [...sheet.columns].sort((a, b) => a[0] - b[0]).map(([c, w]) => `<col min="${c + 1}" max="${c + 1}" width="${w}" customWidth="1"${sheet.hiddenColumns.has(c) ? ' hidden="1"' : ''}/>`).join('');
    const body = [...rows.keys()].sort((a, b) => a - b).map((r) => `<row r="${r + 1}">${rows.get(r)!.sort((a, b) => a.col - b.col).map((c) => {
      const right = typeof c.value === 'number';
      return `<c r="${columnName(c.col)}${r + 1}" t="str"${right ? ' s="1"' : ''}><v>${esc(c.text)}</v></c>`;
    }).join('')}</row>`).join('');
    files[`xl/worksheets/sheet${i + 1}.xml`] = encoder.encode(`${head}<worksheet xmlns="${main}">${cols ? `<cols>${cols}</cols>` : ''}<sheetData>${body}</sheetData></worksheet>`);
  });
  return zipSync(files, { level: 0 });
}

export function xlsToPdf(bytes: Uint8Array, o: PageSetup = {}): LegacyResult {
  const { sheets, streams } = readXls(bytes);
  if (isOldExcel(bytes) && !o.size) {
    try {
      const { doc, notes } = readXlsx(sheetsAsXlsx(sheets));
      if (pagesOf(doc).count > 0) return { doc, notes: ['This is a very old Excel file. Its cells are all here, and fonts, borders and colors are not.', ...notes] };
    } catch {
      // The plainer way follows.
    }
  }
  // Printed as Excel prints, through the code for new-style files. If some part of an odd file defeats that,
  // the plainer way below still gets every cell out.
  const book = streams.get('Workbook') ?? streams.get('Book');
  if (book && !o.size) {
    try {
      const converted = xlsAsXlsx(book);
      const { doc, notes } = readXlsx(converted.bytes);
      if (pagesOf(doc).count > 0) {
        applySummary(doc, streams);
        return { doc, notes: [...converted.notes, ...notes] };
      }
    } catch {
      // The plainer way follows.
    }
  }
  const flow = new FlowLayout({ size: 'Letter', landscape: true, margin: 36, ...o });
  const notes: string[] = [];
  const hidden = sheets.filter((s) => s.hidden).length;
  if (hidden) notes.push(`${hidden} hidden ${hidden === 1 ? 'sheet was' : 'sheets were'} left out.`);
  let started = false;
  for (const sheet of sheets) {
    if (sheet.hidden) continue;
    const seen = sheet.cells.filter((c) => !sheet.hiddenRows.has(c.row) && !sheet.hiddenColumns.has(c.col) && c.text !== '');
    if (!seen.length) continue;
    const used = [...new Set(seen.map((c) => c.col))].sort((a, b) => a - b);
    const lastCol = used[used.length - 1];
    const columns = Array.from({ length: lastCol + 1 }, (_, c) => c).filter((c) => !sheet.hiddenColumns.has(c));
    const place = new Map(columns.map((c, i) => [c, i]));
    const byRow = new Map<number, string[]>();
    for (const c of seen) {
      const row = byRow.get(c.row) ?? Array<string>(columns.length).fill('');
      byRow.set(c.row, row);
      row[place.get(c.col)!] = c.text;
    }
    const rows = [...byRow.keys()].sort((a, b) => a - b).map((r) => byRow.get(r)!);
    if (started) flow.newPage();
    started = true;
    flow.addParagraph({ runs: [{ text: sheet.name, style: { fontSize: 14, bold: true } }], heading: 1, spaceAfter: 8 });
    const widths = columns.map((c) => Math.max(4, sheet.columns.get(c) ?? 9));
    flow.addBlock({ kind: 'table', rows, columnWidths: widths, header: false });
  }
  const doc = flow.finish();
  applySummary(doc, streams);
  return { doc, notes };
}

// ------------------------------------------------------------------ PowerPoint

const enum Ppt {
  Document = 0x03e8,
  DocumentAtom = 0x03e9,
  Slide = 0x03ee,
  MainMaster = 0x03f8,
  SlidePersist = 0x03f3,
  Drawing = 0x040c,
  DrawingGroup = 0x040b,
  OutlineRef = 0x0f9e,
  TextHeader = 0x0f9f,
  TextChars = 0x0fa0,
  StyleTextProp = 0x0fa1,
  MasterStyle = 0x0fa3,
  TextBytes = 0x0fa8,
  SlideList = 0x0ff0,
  UserEdit = 0x0ff5,
  PersistDirectory = 0x1772,
}

interface PptRecord {
  type: number;
  inst: number;
  /** Where the content starts, after the header. */
  at: number;
  len: number;
  container: boolean;
}

function pptChildren(b: Uint8Array, start: number, end: number): PptRecord[] {
  const out: PptRecord[] = [];
  let i = start;
  while (i + 8 <= end && out.length < 200000) {
    const head = u16(b, i);
    const len = u32(b, i + 4);
    out.push({ type: u16(b, i + 2), inst: head >> 4, at: i + 8, len, container: (head & 15) === 15 });
    i += 8 + len;
  }
  return out;
}

interface ParaStyle {
  level?: number;
  align?: number;
  bullet?: boolean;
  bulletChar?: number;
  left?: number;
  indent?: number;
  before?: number;
  after?: number;
  line?: number;
}

interface CharStyle {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  size?: number;
  color?: number[];
}

function readParaException(b: Uint8Array, start: number, out: ParaStyle): number {
  let i = start;
  const mask = u32(b, i);
  i += 4;
  if (mask & 0xf) {
    const flags = u16(b, i);
    i += 2;
    if (mask & 1) out.bullet = (flags & 1) !== 0;
  }
  if (mask & 0x80) {
    out.bulletChar = u16(b, i);
    i += 2;
  }
  if (mask & 0x10) i += 2;
  if (mask & 0x40) i += 2;
  if (mask & 0x20) i += 4;
  if (mask & 0x800) {
    out.align = u16(b, i);
    i += 2;
  }
  if (mask & 0x1000) {
    out.line = i16(b, i);
    i += 2;
  }
  if (mask & 0x2000) {
    out.before = i16(b, i);
    i += 2;
  }
  if (mask & 0x4000) {
    out.after = i16(b, i);
    i += 2;
  }
  if (mask & 0x100) {
    out.left = i16(b, i);
    i += 2;
  }
  if (mask & 0x400) {
    out.indent = i16(b, i);
    i += 2;
  }
  if (mask & 0x8000) i += 2;
  if (mask & 0x100000) i += 2 + u16(b, i) * 4;
  if (mask & 0x10000) i += 2;
  if (mask & 0xe0000) i += 2;
  if (mask & 0x200000) i += 2;
  return i;
}

function readCharException(b: Uint8Array, start: number, out: CharStyle): number {
  let i = start;
  const mask = u32(b, i);
  i += 4;
  if (mask & 0xffff) {
    const style = u16(b, i);
    i += 2;
    if (mask & 1) out.bold = (style & 1) !== 0;
    if (mask & 2) out.italic = (style & 2) !== 0;
    if (mask & 4) out.underline = (style & 4) !== 0;
  }
  if (mask & 0x10000) i += 2;
  if (mask & 0x200000) i += 2;
  if (mask & 0x400000) i += 2;
  if (mask & 0x800000) i += 2;
  if (mask & 0x20000) {
    out.size = u16(b, i);
    i += 2;
  }
  if (mask & 0x40000) {
    if (b[i + 3] === 0xfe) out.color = [b[i] / 255, b[i + 1] / 255, b[i + 2] / 255];
    i += 4;
  }
  if (mask & 0x80000) i += 2;
  return i;
}

interface TextBlock {
  type: number;
  text: string;
  paras: Array<{ count: number; style: ParaStyle }>;
  chars: Array<{ count: number; style: CharStyle }>;
}

function readStyleRuns(b: Uint8Array, start: number, end: number, length: number): Pick<TextBlock, 'paras' | 'chars'> {
  const paras: TextBlock['paras'] = [];
  const chars: TextBlock['chars'] = [];
  let i = start;
  for (let seen = 0; seen <= length && i + 10 <= end; ) {
    const count = u32(b, i);
    const style: ParaStyle = { level: u16(b, i + 4) };
    i = readParaException(b, i + 6, style);
    paras.push({ count, style });
    if (!count) break;
    seen += count;
  }
  for (let seen = 0; seen <= length && i + 8 <= end; ) {
    const count = u32(b, i);
    const style: CharStyle = {};
    i = readCharException(b, i + 4, style);
    chars.push({ count, style });
    if (!count) break;
    seen += count;
  }
  return { paras, chars };
}

/** Reads the text atoms in a list of records into text blocks. */
function readTextAtoms(b: Uint8Array, records: PptRecord[], onBlock: (t: TextBlock) => void, onSeparator?: (r: PptRecord) => void): void {
  let current: TextBlock | null = null;
  const finish = (): void => {
    if (current) onBlock(current);
    current = null;
  };
  for (const r of records) {
    switch (r.type) {
      case Ppt.TextHeader:
        finish();
        current = { type: u32(b, r.at), text: '', paras: [], chars: [] };
        break;
      case Ppt.TextChars:
        current ??= { type: 4, text: '', paras: [], chars: [] };
        current.text = utf16(b.subarray(r.at, r.at + r.len));
        break;
      case Ppt.TextBytes:
        current ??= { type: 4, text: '', paras: [], chars: [] };
        current.text = latin1(b.subarray(r.at, r.at + r.len));
        break;
      case Ppt.StyleTextProp:
        if (current) Object.assign(current, readStyleRuns(b, r.at, r.at + r.len, current.text.length));
        break;
      default:
        if (onSeparator && r.type === Ppt.SlidePersist) {
          finish();
          onSeparator(r);
        }
    }
  }
  finish();
}

type Transform = (x: number, y: number) => [number, number];

interface SlideItem {
  rect: Rect;
  text?: TextBlock;
  picture?: number;
}

function pptPicture(b: Uint8Array, bstore: PptRecord | undefined, pictures: Uint8Array | undefined): (index: number) => { picture: Picture | null; found: boolean } {
  const list = bstore ? pptChildren(b, bstore.at, bstore.at + bstore.len).filter((r) => r.type === 0xf007) : [];
  return (index) => {
    const fbse = list[index - 1];
    if (!fbse) return { picture: null, found: false };
    if (fbse.len > 36) {
      const named = 36 + b[fbse.at + 33];
      const embedded = findBlip(b, fbse.at + named, fbse.at + fbse.len);
      if (embedded.found) return embedded;
    }
    const offset = u32(b, fbse.at + 28);
    if (!pictures || offset >= pictures.length) return { picture: null, found: false };
    return findBlip(pictures, offset, Math.min(pictures.length, offset + 8 + u32(pictures, offset + 4)));
  };
}

function walkShapes(b: Uint8Array, start: number, end: number, map: Transform, outline: TextBlock[], out: SlideItem[], depth = 0): void {
  if (depth > 32) return;
  let groupMap = map;
  for (const r of pptChildren(b, start, end)) {
    if (r.type === 0xf003) {
      walkShapes(b, r.at, r.at + r.len, groupMap, outline, out, depth + 1);
      continue;
    }
    if (r.type !== 0xf004) continue;
    const parts = pptChildren(b, r.at, r.at + r.len);
    const fsp = parts.find((p) => p.type === 0xf00a);
    const flags = fsp ? u32(b, fsp.at + 4) : 0;
    const client = parts.find((p) => p.type === 0xf010);
    const child = parts.find((p) => p.type === 0xf00f);
    const box = (): { l: number; t: number; r: number; b: number } | null => {
      if (client && client.len >= 16) return { t: i32(b, client.at), l: i32(b, client.at + 4), r: i32(b, client.at + 8), b: i32(b, client.at + 12) };
      if (client && client.len >= 8) return { t: i16(b, client.at), l: i16(b, client.at + 2), r: i16(b, client.at + 4), b: i16(b, client.at + 6) };
      if (child && child.len >= 16) {
        const [l, t] = map(i32(b, child.at), i32(b, child.at + 4));
        const [rr, bb] = map(i32(b, child.at + 8), i32(b, child.at + 12));
        return { l, t, r: rr, b: bb };
      }
      return null;
    };
    if (flags & 1) {
      // The first shape in a group says what its coordinates mean.
      const spgr = parts.find((p) => p.type === 0xf009);
      const outer = box();
      if (spgr && outer) {
        const g = { l: i32(b, spgr.at), t: i32(b, spgr.at + 4), r: i32(b, spgr.at + 8), b: i32(b, spgr.at + 12) };
        const sx = (outer.r - outer.l) / (g.r - g.l || 1);
        const sy = (outer.b - outer.t) / (g.b - g.t || 1);
        groupMap = (x, y) => [outer.l + (x - g.l) * sx, outer.t + (y - g.t) * sy];
      }
      continue;
    }
    const where = child && !client ? (() => {
      const [l, t] = groupMap(i32(b, child.at), i32(b, child.at + 4));
      const [rr, bb] = groupMap(i32(b, child.at + 8), i32(b, child.at + 12));
      return { l, t, r: rr, b: bb };
    })() : box();
    if (!where || flags & 8) continue;
    const rect: Rect = { x0: where.l, y0: where.t, x1: where.r, y1: where.b };
    const options = parts.find((p) => p.type === 0xf00b);
    if (options) {
      for (let i = 0; i < options.inst; i++) {
        const at = options.at + i * 6;
        if ((u16(b, at) & 0x3fff) === 0x0104) {
          const index = u32(b, at + 2);
          if (index) out.push({ rect, picture: index });
        }
      }
    }
    const box2 = parts.find((p) => p.type === 0xf00d);
    if (box2) {
      const inner = pptChildren(b, box2.at, box2.at + box2.len);
      const ref = inner.find((p) => p.type === Ppt.OutlineRef);
      if (ref) {
        const t = outline[u32(b, ref.at)];
        if (t) out.push({ rect, text: t });
      } else readTextAtoms(b, inner, (t) => out.push({ rect, text: t }));
    }
  }
}

/** Sizes and alignment each kind of text takes from the slide master. */
type MasterStyles = Map<number, Array<{ para: ParaStyle; char: CharStyle }>>;

function readMasterStyles(b: Uint8Array, master: PptRecord): MasterStyles {
  const out: MasterStyles = new Map();
  for (const r of pptChildren(b, master.at, master.at + master.len)) {
    if (r.type !== Ppt.MasterStyle) continue;
    const levels: Array<{ para: ParaStyle; char: CharStyle }> = [];
    let i = r.at + 2;
    const count = Math.min(u16(b, r.at), 5);
    for (let l = 0; l < count && i < r.at + r.len; l++) {
      if (r.inst >= 5) i += 2;
      const para: ParaStyle = {};
      const char: CharStyle = {};
      i = readParaException(b, i, para);
      i = readCharException(b, i, char);
      levels.push({ para, char });
    }
    out.set(r.inst, levels);
  }
  return out;
}

const MASTER_FALLBACK: Record<number, number> = { 5: 1, 6: 0, 7: 1, 8: 1 };

function masterLevel(styles: MasterStyles, type: number, level: number): { para: ParaStyle; char: CharStyle } {
  const pick = (t: number): { para: ParaStyle; char: CharStyle } | undefined => {
    const l = styles.get(t);
    return l?.[Math.min(level, l.length - 1)];
  };
  const base = pick(MASTER_FALLBACK[type] ?? type);
  const own = pick(type);
  const para = { ...base?.para, ...own?.para };
  const char = { ...base?.char, ...own?.char };
  return { para, char };
}

const DEFAULT_SIZES: Record<number, number[]> = { 0: [44], 6: [44], 1: [32, 28, 24, 20, 20], 5: [32, 28, 24, 20, 20], 7: [28, 24, 20, 18, 18], 8: [24, 20, 18, 16, 16] };

/** PowerPoint 97 to 2003, slide by slide: text in its place and pictures. */
export function pptToPdf(bytes: Uint8Array): LegacyResult {
  const streams = readCompoundFile(bytes);
  const b = streams.get('PowerPoint Document');
  if (!b && streams.has('PP40')) throw new Error('This is a PowerPoint 95 file, which Folio cannot read. Open it in PowerPoint and save it in a newer format first.');
  if (!b) throw new Error('This is not a PowerPoint presentation');
  if (streams.has('EncryptedSummary')) throw new Error('This presentation is password protected. Open it in PowerPoint and remove the password first.');
  const current = streams.get('Current User');
  if (current && current.length >= 20 && u32(current, 12) === 0xf3d1c4df) throw new Error('This presentation is password protected. Open it in PowerPoint and remove the password first.');

  // Edits are appended to the file, and the last one written says where everything now lives.
  const persist = new Map<number, number>();
  let documentRef: number | undefined;
  if (current && current.length >= 20) {
    const seen = new Set<number>();
    for (let edit = u32(current, 16); edit + 36 <= b.length && !seen.has(edit); ) {
      seen.add(edit);
      if (u16(b, edit + 2) !== Ppt.UserEdit) break;
      const body = edit + 8;
      documentRef ??= u32(b, body + 16);
      const dir = u32(b, body + 12);
      if (dir + 8 <= b.length && u16(b, dir + 2) === Ppt.PersistDirectory) {
        const end = Math.min(b.length, dir + 8 + u32(b, dir + 4));
        for (let i = dir + 8; i + 4 <= end; ) {
          const head = u32(b, i);
          const id = head & 0xfffff;
          const n = head >>> 20;
          i += 4;
          for (let k = 0; k < n && i + 4 <= end; k++, i += 4) if (!persist.has(id + k)) persist.set(id + k, u32(b, i));
        }
      }
      const previous = u32(b, body + 8);
      if (!previous) break;
      edit = previous;
    }
  }
  const recordAt = (offset: number): PptRecord | null => {
    if (offset + 8 > b.length) return null;
    const head = u16(b, offset);
    return { type: u16(b, offset + 2), inst: head >> 4, at: offset + 8, len: u32(b, offset + 4), container: (head & 15) === 15 };
  };

  const top = pptChildren(b, 0, b.length);
  let documentRecord = documentRef !== undefined ? recordAt(persist.get(documentRef) ?? -1 >>> 0) : null;
  if (documentRecord?.type !== Ppt.Document) documentRecord = [...top].reverse().find((r) => r.type === Ppt.Document) ?? null;
  if (!documentRecord) throw damaged('presentation');
  const children = pptChildren(b, documentRecord.at, documentRecord.at + documentRecord.len);
  const atom = children.find((r) => r.type === Ppt.DocumentAtom);
  const W = atom ? Math.max(72, i32(b, atom.at) / 8) : 720;
  const H = atom ? Math.max(72, i32(b, atom.at + 4) / 8) : 540;

  const group = children.find((r) => r.type === Ppt.DrawingGroup);
  let bstore: PptRecord | undefined;
  if (group) {
    const dgg = pptChildren(b, group.at, group.at + group.len).find((r) => r.type === 0xf000);
    if (dgg) bstore = pptChildren(b, dgg.at, dgg.at + dgg.len).find((r) => r.type === 0xf001);
  }
  const picture = pptPicture(b, bstore, streams.get('Pictures'));

  // The master first, for sizes that slides leave to it.
  let master: MasterStyles = new Map();
  const masterList = children.find((r) => r.type === Ppt.SlideList && r.inst === 1);
  if (masterList) {
    for (const r of pptChildren(b, masterList.at, masterList.at + masterList.len)) {
      if (r.type !== Ppt.SlidePersist) continue;
      const rec = recordAt(persist.get(u32(b, r.at)) ?? -1 >>> 0);
      if (rec?.type === Ppt.MainMaster) {
        master = readMasterStyles(b, rec);
        break;
      }
    }
  }

  const slides: Array<{ record: PptRecord; outline: TextBlock[] }> = [];
  const list = children.find((r) => r.type === Ppt.SlideList && r.inst === 0);
  if (list) {
    let entry: { record: PptRecord; outline: TextBlock[] } | null = null;
    const pending: TextBlock[] = [];
    readTextAtoms(b, pptChildren(b, list.at, list.at + list.len), (t) => (entry ? entry.outline : pending).push(t), (r) => {
      const rec = recordAt(persist.get(u32(b, r.at)) ?? -1 >>> 0);
      entry = { record: rec?.type === Ppt.Slide ? rec : { type: 0, inst: 0, at: 0, len: 0, container: true }, outline: [] };
      slides.push(entry);
    });
  }
  if (!slides.some((s) => s.record.type === Ppt.Slide)) {
    // Without a usable directory, the slides are still there to find, in the order written.
    slides.length = 0;
    for (const r of top) if (r.type === Ppt.Slide) slides.push({ record: r, outline: [] });
  }

  // Slides, masters and drawings go through the code for new-style files. If some part of an odd file defeats that,
  // the plainer way below still gets the words and pictures out.
  try {
    const converted = pptAsPptx({ bytes: b, pictures: streams.get('Pictures'), persist, document: documentRecord });
    const { doc, notes } = readPptx(converted.bytes);
    if (pagesOf(doc).count >= slides.filter((s) => s.record.type === Ppt.Slide).length * 0.5 && pagesOf(doc).count > 0) {
      applySummary(doc, streams);
      return { doc, notes: [...converted.notes, ...notes] };
    }
  } catch {
    // The plainer way follows.
  }

  const flow = new FlowLayout({ size: [W, H], margin: 0 });
  let metafiles = 0;
  slides.forEach((slide, si) => {
    if (si > 0) flow.newPage();
    const items: SlideItem[] = [];
    if (slide.record.type === Ppt.Slide) {
      const drawing = pptChildren(b, slide.record.at, slide.record.at + slide.record.len).find((r) => r.type === Ppt.Drawing);
      if (drawing) {
        const dg = pptChildren(b, drawing.at, drawing.at + drawing.len).find((r) => r.type === 0xf002);
        if (dg) walkShapes(b, dg.at, dg.at + dg.len, (x, y) => [x, y], slide.outline, items);
      }
    } else {
      // A slide with no drawing still has its outline.
      items.push(...slide.outline.map((text, i) => ({ rect: { x0: 400, y0: 400 + i * 1200, x1: W * 8 - 400, y1: 400 + (i + 1) * 1200 }, text })));
    }
    for (const item of items) {
      const rect: Rect = { x0: item.rect.x0 / 8, x1: item.rect.x1 / 8, y1: H - item.rect.y0 / 8, y0: H - item.rect.y1 / 8 };
      if (item.picture !== undefined) {
        const found = picture(item.picture);
        if (found.picture) flow.placeImage(found.picture.bytes, rect);
        else if (found.found) metafiles++;
      }
      if (item.text) flow.placeBox(rect, slideParagraphs(item.text, master), item.text.type === 0 || item.text.type === 6 ? 'middle' : 'top');
    }
  });
  const notes = ['Slide backgrounds, drawn shapes and what comes from the slide master are not shown.'];
  if (metafiles) notes.push(`${metafiles} ${metafiles === 1 ? 'picture is in a form this cannot read, and was' : 'pictures are in a form this cannot read, and were'} left out.`);
  const doc = flow.finish();
  applySummary(doc, streams);
  return { doc, notes };
}

function slideParagraphs(block: TextBlock, master: MasterStyles): FlowParagraph[] {
  const out: FlowParagraph[] = [];
  let at = 0;
  let paraIndex = 0;
  let paraLeft = block.paras[0]?.count ?? 0;
  let charIndex = 0;
  let charLeft = block.chars[0]?.count ?? 0;
  for (const line of block.text.split('\r')) {
    const paraStyle = block.paras[paraIndex]?.style ?? {};
    const level = paraStyle.level ?? 0;
    const m = masterLevel(master, block.type, level);
    const merged = { ...m.para, ...paraStyle };
    const defaultSize = DEFAULT_SIZES[block.type]?.[Math.min(level, 4)] ?? 18;
    const runs: FlowParagraph['runs'] = [];
    let pending = '';
    const styleAt = (): TextStyle => {
      const c = { ...m.char, ...(block.chars[charIndex]?.style ?? {}) };
      // Backgrounds are not drawn, so white text would disappear.
      const color = c.color && c.color.every((v) => v > 0.9) ? undefined : c.color;
      return { fontSize: c.size ?? defaultSize, bold: c.bold, italic: c.italic, underline: c.underline, color };
    };
    let style = styleAt();
    for (let i = 0; i <= line.length; i++) {
      if (i < line.length) pending += line[i] === '\x0b' ? '\n' : line[i];
      const advanced = --charLeft <= 0;
      if (advanced || i === line.length) {
        if (pending) runs.push({ text: pending, style });
        pending = '';
      }
      if (advanced) {
        charIndex++;
        charLeft = block.chars[charIndex]?.count ?? Infinity;
        style = styleAt();
      }
    }
    at += line.length + 1;
    paraLeft -= line.length + 1;
    while (paraLeft <= 0 && paraIndex < block.paras.length - 1) {
      paraIndex++;
      paraLeft += block.paras[paraIndex].count;
    }
    const size = runs[0]?.style?.fontSize ?? defaultSize;
    const para: FlowParagraph = { runs: runs.length ? runs : [{ text: ' ', style: { fontSize: size } }], lineHeight: 1.15, spaceAfter: size * 0.2 };
    para.align = merged.align === 1 ? 'center' : merged.align === 2 ? 'right' : merged.align === 3 ? 'justify' : undefined;
    const body = block.type === 1 || block.type === 5 || block.type === 7 || block.type === 8;
    if (line.trim() && (merged.bullet ?? (body && !master.size))) {
      const code = merged.bulletChar;
      // Letters and private characters are pictures from a symbol font, not text.
      const shown = code && code >= 0x20 && !(code >= 0xf000 && code <= 0xf0ff) ? String.fromCharCode(code) : '•';
      para.bullet = /[A-Za-z0-9]/.test(shown) ? '•' : shown;
    }
    if (merged.left !== undefined && merged.left > 0) para.indent = merged.left / 8;
    else if (para.bullet) para.indent = size * 0.9 + level * 22;
    out.push(para);
  }
  void at;
  return out;
}

/** Slides draw with their own coordinates, so these help on one page rather than flowing down it. */
export function drawImageAt(doc: PdfDocument, pageIndex: number, bytes: Uint8Array, rect: Rect): string {
  const img = pictureFromFile(doc, bytes);
  const page = pagesOf(doc).page(pageIndex).dict;
  const name = addXObjectResource(doc, page, img.ref, 'I');
  return `q ${fmt(rect.x1 - rect.x0)} 0 0 ${fmt(rect.y1 - rect.y0)} ${fmt(rect.x0)} ${fmt(rect.y0)} cm /${name} Do Q\n`;
}
