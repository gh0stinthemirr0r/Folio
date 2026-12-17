/**
 * Word 97 to 2003 as a new-style document in memory, which the code for .docx files then lays out. So old files
 * get the same headers and footers, sections, numbering, tables, footnotes, text boxes and floating pictures.
 */
import { zipSync } from 'fflate';
import { sniffImage } from '../images/codecs';
import { officeMetafileBlip, sniffMetafile } from './metafile';
import { BlipStore, EscherHost, EscherShape, escherChildren, escherProp, pictureOf, readBlipStore, readDrawing, shapeHidden, shapeProperties } from './escher';

const u16 = (b: Uint8Array, at: number): number => b[at] | (b[at + 1] << 8);
const i16 = (b: Uint8Array, at: number): number => (u16(b, at) << 16) >> 16;
const u32 = (b: Uint8Array, at: number): number => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
const i32 = (b: Uint8Array, at: number): number => b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24);
const utf16 = (b: Uint8Array): string => new TextDecoder('utf-16le').decode(b);
const ansi = (b: Uint8Array): string => new TextDecoder('windows-1252').decode(b);
const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const hex = (c: number[]): string => c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
const encode = (s: string): Uint8Array => new TextEncoder().encode(s);

const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"';

function eachSprm(b: Uint8Array, visit: (op: number, at: number, len: number) => void): void {
  let i = 0;
  let guard = 0;
  while (i + 2 <= b.length && guard++ < 4096) {
    const op = u16(b, i);
    i += 2;
    let len = [1, 1, 2, 4, 2, 2, 0, 3][op >> 13];
    if (op >> 13 === 6) {
      if (op === 0xd608 || op === 0xd606) len = Math.max(0, u16(b, i) - 1 + 2);
      else if (op === 0xc615 && b[i] === 255) {
        // A long list of tabs says how long it is along the way.
        const del = b[i + 1];
        const add = b[i + 2 + del * 4];
        len = 3 + del * 4 + add * 3;
      } else len = b[i] + 1;
    }
    if (i + len > b.length) return;
    visit(op, i, len);
    i += len;
  }
}

const ICO: Array<number[] | undefined> = [undefined, [0, 0, 0], [0, 0, 255], [0, 255, 255], [0, 255, 0], [255, 0, 255], [255, 0, 0], [255, 255, 0], [255, 255, 255], [0, 0, 128], [0, 128, 128], [0, 128, 0], [128, 0, 128], [128, 0, 0], [128, 128, 0], [128, 128, 128], [192, 192, 192]];
const HIGHLIGHT = ['', 'black', 'blue', 'cyan', 'green', 'magenta', 'red', 'yellow', 'white', 'darkBlue', 'darkCyan', 'darkGreen', 'darkMagenta', 'darkRed', 'darkYellow', 'darkGray', 'lightGray'];
const UNDERLINE: Record<number, string> = { 1: 'single', 2: 'words', 3: 'double', 4: 'dotted', 6: 'thick', 7: 'dash', 9: 'dotDash', 10: 'dotDotDash', 11: 'wave', 20: 'dottedHeavy', 23: 'dashedHeavy', 25: 'dashDotHeavy', 26: 'dashDotDotHeavy', 27: 'wavyHeavy', 39: 'dashLong', 43: 'wavyDouble', 55: 'dashLongHeavy' };
const BORDER: Record<number, string> = { 1: 'single', 2: 'thick', 3: 'double', 5: 'hairline', 6: 'dotted', 7: 'dashed', 8: 'dotDash', 9: 'dotDotDash', 10: 'triple', 11: 'thinThickSmallGap', 12: 'thickThinSmallGap', 13: 'thinThickThinSmallGap', 14: 'thinThickMediumGap', 15: 'thickThinMediumGap', 16: 'thinThickThinMediumGap', 17: 'thinThickLargeGap', 18: 'thickThinLargeGap', 19: 'thinThickThinLargeGap', 20: 'wave', 21: 'doubleWave', 22: 'dashSmallGap', 23: 'dashDotStroked', 24: 'threeDEmboss', 25: 'threeDEngrave' };
const NUMBER_FORMAT: Record<number, string> = { 0: 'decimal', 1: 'upperRoman', 2: 'lowerRoman', 3: 'upperLetter', 4: 'lowerLetter', 5: 'ordinal', 6: 'cardinalText', 7: 'ordinalText', 22: 'decimalZero', 23: 'bullet', 255: 'none' };

interface Chp {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  dstrike?: boolean;
  smallCaps?: boolean;
  caps?: boolean;
  hidden?: boolean;
  outline?: boolean;
  shadow?: boolean;
  underline?: number;
  size?: number;
  color?: number[] | null;
  font?: number;
  fontFe?: number;
  fontOther?: number;
  highlight?: number;
  script?: number;
  position?: number;
  spacing?: number;
  scale?: number;
  shade?: number[];
  // Marks that are not looks.
  special?: boolean;
  data?: boolean;
  object?: boolean;
  picture?: number;
  symbol?: { font: number; char: number };
  deleted?: boolean;
}

interface BorderLook {
  type: number;
  width: number;
  color?: number[];
  space: number;
}

interface Pap {
  align?: number;
  keepNext?: boolean;
  keepLines?: boolean;
  pageBreak?: boolean;
  widow?: boolean;
  left?: number;
  right?: number;
  first?: number;
  before?: number;
  after?: number;
  beforeAuto?: boolean;
  afterAuto?: boolean;
  line?: number;
  lineMult?: boolean;
  outline?: number;
  list?: number;
  level?: number;
  contextual?: boolean;
  rtl?: boolean;
  tabs?: Map<number, { align: number; leader: number }>;
  borders?: Partial<Record<'top' | 'left' | 'bottom' | 'right' | 'between', BorderLook>>;
  shade?: number[];
  inTable?: boolean;
  rowEnd?: boolean;
  innerCell?: boolean;
  innerRowEnd?: boolean;
  depth?: number;
}

function brc80(g: Uint8Array, at: number): BorderLook {
  return { width: g[at], type: g[at + 1], color: ICO[g[at + 2]], space: g[at + 3] & 31 };
}

function brc(g: Uint8Array, at: number): BorderLook {
  return { width: g[at + 4], type: g[at + 5], color: g[at + 3] === 0xff ? undefined : [g[at], g[at + 1], g[at + 2]], space: g[at + 6] & 31 };
}

function shd80(v: number): number[] | undefined {
  // Patterned shading mixes foreground over background.
  const [fore, back, pattern] = [v & 31, (v >> 5) & 31, (v >> 11) & 63];
  if (!pattern) return undefined;
  const b = ICO[back] ?? [255, 255, 255];
  if (pattern === 1) return ICO[fore] ?? [0, 0, 0];
  const share = pattern >= 2 && pattern <= 13 ? [0.05, 0.1, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.7, 0.75, 0.8, 0.9][pattern - 2] : 0.5;
  const f = ICO[fore] ?? [0, 0, 0];
  return b.map((c, i) => c + (f[i] - c) * share);
}

function shdLong(g: Uint8Array, at: number): number[] | undefined {
  const pattern = u16(g, at + 8);
  const fore = g[at + 3] === 0xff ? [0, 0, 0] : [g[at], g[at + 1], g[at + 2]];
  const back = g[at + 7] === 0xff ? undefined : [g[at + 4], g[at + 5], g[at + 6]];
  if (pattern === 0) return back;
  if (pattern === 1) return fore;
  const share = pattern >= 2 && pattern <= 13 ? [0.05, 0.1, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.7, 0.75, 0.8, 0.9][pattern - 2] : 0.5;
  const b = back ?? [255, 255, 255];
  return b.map((c, i) => c + (fore[i] - c) * share);
}

function applyChp(chp: Chp, g: Uint8Array, style: Chp): void {
  const toggle = (name: 'bold' | 'italic' | 'strike' | 'smallCaps' | 'caps' | 'hidden' | 'outline' | 'shadow', v: number): void => {
    if (v === 0) chp[name] = false;
    else if (v === 1) chp[name] = true;
    else if (v === 0x80) chp[name] = style[name];
    else if (v === 0x81) chp[name] = !style[name];
  };
  eachSprm(g, (op, at) => {
    switch (op) {
      case 0x0835: toggle('bold', g[at]); break;
      case 0x0836: toggle('italic', g[at]); break;
      case 0x0837: toggle('strike', g[at]); break;
      case 0x0838: toggle('outline', g[at]); break;
      case 0x0839: toggle('shadow', g[at]); break;
      case 0x083a: toggle('smallCaps', g[at]); break;
      case 0x083b: toggle('caps', g[at]); break;
      case 0x083c: toggle('hidden', g[at]); break;
      case 0x2a53: chp.dstrike = g[at] !== 0; break;
      case 0x2a3e: chp.underline = g[at]; break;
      case 0x4a43: chp.size = u16(g, at); break;
      case 0x2a42: chp.color = ICO[g[at]] ?? null; break;
      case 0x6870: chp.color = g[at + 3] === 0xff ? null : [g[at], g[at + 1], g[at + 2]]; break;
      case 0x4a4f: chp.font = u16(g, at); break;
      case 0x4a50: chp.fontFe = u16(g, at); break;
      case 0x4a51: chp.fontOther = u16(g, at); break;
      case 0x2a0c: chp.highlight = g[at]; break;
      case 0x2a48: chp.script = g[at]; break;
      case 0x4845: chp.position = i16(g, at); break;
      case 0x8840: chp.spacing = i16(g, at); break;
      case 0x4852: chp.scale = u16(g, at); break;
      case 0x4866: chp.shade = shd80(u16(g, at)); break;
      case 0xca71: chp.shade = shdLong(g, at + 1); break;
      case 0x0800: if (g[at]) chp.deleted = true; break;
      case 0x0855: chp.special = g[at] !== 0; break;
      case 0x0806: chp.data = g[at] !== 0; break;
      case 0x0856: case 0x080a: chp.object = g[at] !== 0; break;
      case 0x6a03: chp.picture = u32(g, at); break;
      case 0x6a09: chp.symbol = { font: u16(g, at), char: u16(g, at + 2) }; break;
      default: break;
    }
  });
}

function applyPap(pap: Pap, g: Uint8Array): void {
  eachSprm(g, (op, at, len) => {
    switch (op) {
      case 0x2403: case 0x2461: pap.align = g[at]; break;
      case 0x2405: pap.keepLines = g[at] !== 0; break;
      case 0x2406: pap.keepNext = g[at] !== 0; break;
      case 0x2407: pap.pageBreak = g[at] !== 0; break;
      case 0x2431: pap.widow = g[at] !== 0; break;
      case 0x840e: case 0x845d: pap.right = i16(g, at); break;
      case 0x840f: case 0x845e: pap.left = i16(g, at); break;
      case 0x8411: case 0x8460: pap.first = i16(g, at); break;
      case 0xa413: pap.before = u16(g, at); break;
      case 0xa414: pap.after = u16(g, at); break;
      case 0x245b: pap.beforeAuto = g[at] !== 0; break;
      case 0x245c: pap.afterAuto = g[at] !== 0; break;
      case 0x6412: pap.line = i16(g, at); pap.lineMult = i16(g, at + 2) !== 0; break;
      case 0x2640: pap.outline = g[at]; break;
      case 0x460b: pap.list = i16(g, at); break;
      case 0x260a: pap.level = g[at]; break;
      case 0x246d: pap.contextual = g[at] !== 0; break;
      case 0x2441: pap.rtl = g[at] !== 0; break;
      case 0x2416: pap.inTable = g[at] !== 0; break;
      case 0x2417: pap.rowEnd = g[at] !== 0; break;
      case 0x244b: pap.innerCell = g[at] !== 0; break;
      case 0x244c: pap.innerRowEnd = g[at] !== 0; break;
      case 0x6649: pap.depth = i32(g, at); break;
      case 0x6424: (pap.borders ??= {}).top = brc80(g, at); break;
      case 0x6425: (pap.borders ??= {}).left = brc80(g, at); break;
      case 0x6426: (pap.borders ??= {}).bottom = brc80(g, at); break;
      case 0x6427: (pap.borders ??= {}).right = brc80(g, at); break;
      case 0x6428: (pap.borders ??= {}).between = brc80(g, at); break;
      case 0xc64e: (pap.borders ??= {}).top = brc(g, at + 1); break;
      case 0xc64f: (pap.borders ??= {}).left = brc(g, at + 1); break;
      case 0xc650: (pap.borders ??= {}).bottom = brc(g, at + 1); break;
      case 0xc651: (pap.borders ??= {}).right = brc(g, at + 1); break;
      case 0xc652: (pap.borders ??= {}).between = brc(g, at + 1); break;
      case 0x442d: pap.shade = shd80(u16(g, at)); break;
      case 0xc64d: pap.shade = shdLong(g, at + 1); break;
      case 0xc60d:
      case 0xc615: {
        const tabs = new Map(pap.tabs ?? []);
        let q = at + 1;
        const del = g[q++];
        for (let i = 0; i < del; i++) tabs.delete(i16(g, q + i * 2));
        q += del * (op === 0xc615 ? 4 : 2);
        const add = g[q++];
        for (let i = 0; i < add && q + (i + 1) * 2 + add <= at + len + 1; i++) {
          const tbd = g[q + add * 2 + i];
          tabs.set(i16(g, q + i * 2), { align: tbd & 7, leader: (tbd >> 3) & 7 });
        }
        pap.tabs = tabs;
        break;
      }
      default: break;
    }
  });
}

interface StyleRecord {
  sti: number;
  kind: number;
  base: number;
  name: string;
  chp?: Uint8Array;
  pap?: Uint8Array;
}

function readStyles(table: Uint8Array, fc: number, lcb: number): StyleRecord[] {
  const out: StyleRecord[] = [];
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
      const kind = u16(std, 2) & 15;
      const parts = u16(std, 4) & 15;
      const nameLength = u16(std, baseSize);
      const style: StyleRecord = { sti: u16(std, 0) & 0xfff, kind, base: u16(std, 2) >> 4, name: utf16(std.subarray(baseSize + 2, baseSize + 2 + nameLength * 2)) };
      let p = baseSize + 2 + nameLength * 2 + 2;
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

class Part {
  readonly rels: string[] = [];
  private count = 0;

  constructor(readonly path: string) {}

  add(type: string, target: string, external = false): string {
    const id = `rId${++this.count}`;
    this.rels.push(`<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${esc(target)}"${external ? ' TargetMode="External"' : ''}/>`);
    return id;
  }
}

interface SectionInfo {
  endCp: number;
  grpprl: Uint8Array;
}

interface Field {
  code: string;
  result: boolean;
  href?: string;
  simple?: string;
  relId?: string;
}

interface TableBuild {
  rows: Array<{ cells: string[]; tap: Uint8Array }>;
  cells: string[];
  content: string;
}

export interface DocSource {
  word: Uint8Array;
  table: Uint8Array;
  data?: Uint8Array;
}

class DocWriter {
  private readonly word: Uint8Array;
  private readonly table: Uint8Array;
  private readonly data?: Uint8Array;
  private readonly files: Record<string, Uint8Array> = {};
  private readonly notes = new Set<string>();
  private text = '';
  private fcs = new Uint32Array(0);
  private pieceProps: Array<{ from: number; to: number; grpprl: Uint8Array }> = [];
  private styles: StyleRecord[] = [];
  private fonts: string[] = [];
  private fontDefault = 0;
  private chpRuns: Array<FkpRun<Uint8Array>> = [];
  private papRuns: Array<FkpRun<{ istd: number; grpprl: Uint8Array }>> = [];
  private readonly memoChp = new Map<number, Chp>();
  private readonly memoPap = new Map<number, Pap>();
  private mediaCount = 0;
  private readonly mediaByKey = new Map<string, string>();
  private footnoteRefs: number[] = [];
  private footnoteText: number[] = [];
  private endnoteRefs: number[] = [];
  private endnoteText: number[] = [];
  private store: BlipStore = { entries: [] };
  private shapesById = new Map<number, EscherShape>();
  private spaByCp = new Map<number, Uint8Array>();
  private spaHdrByCp = new Map<number, Uint8Array>();
  private readonly ranges = { main: 0, footnote: 0, header: 0, comment: 0, endnote: 0, textbox: 0, headerTextbox: 0, end: 0 };
  private textboxCps: number[] = [];
  private headerTextboxCps: number[] = [];
  private nextDrawingId = 1;
  private inStory: 'main' | 'footnote' | 'endnote' | 'header' | 'textbox' = 'main';

  constructor(src: DocSource) {
    this.word = src.word;
    this.table = src.table;
    this.data = src.data;
  }

  private pair(i: number): [number, number] {
    return [u32(this.word, 0x9a + i * 8), u32(this.word, 0x9e + i * 8)];
  }

  private fib(): void {
    const w = this.word;
    const ccpText = u32(w, 0x4c);
    const ccpFtn = u32(w, 0x50);
    const ccpHdd = u32(w, 0x54);
    const ccpMcr = u32(w, 0x58);
    const ccpAtn = u32(w, 0x5c);
    const ccpEdn = u32(w, 0x60);
    const ccpTxbx = u32(w, 0x64);
    const ccpHdrTxbx = u32(w, 0x68);
    const r = this.ranges;
    r.main = 0;
    r.footnote = ccpText;
    r.header = r.footnote + ccpFtn;
    r.comment = r.header + ccpHdd + ccpMcr;
    r.endnote = r.comment + ccpAtn;
    r.textbox = r.endnote + ccpEdn;
    r.headerTextbox = r.textbox + ccpTxbx;
    r.end = r.headerTextbox + ccpHdrTxbx;
    if (ccpFtn || ccpHdd || ccpMcr || ccpAtn || ccpEdn || ccpTxbx || ccpHdrTxbx) r.end += 1;
  }

  private pieces(): void {
    const { word, table } = this;
    const [fcClx, lcbClx] = this.pair(33);
    if (fcClx + lcbClx > table.length) throw new Error('This Word document is damaged');
    const prcs: Uint8Array[] = [];
    let at = fcClx;
    const clxEnd = fcClx + lcbClx;
    while (at < clxEnd && table[at] === 1) {
      const n = u16(table, at + 1);
      prcs.push(table.subarray(at + 3, at + 3 + n));
      at += 3 + n;
    }
    if (table[at] !== 2) throw new Error('This Word document is damaged');
    const pcdSize = u32(table, at + 1);
    const pieceCount = Math.floor((pcdSize - 4) / 12);
    const plc = at + 5;
    const total = this.ranges.end;
    if (total > word.length) throw new Error('This Word document is damaged');
    const units: string[] = [];
    this.fcs = new Uint32Array(total + 1);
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
      for (let k = 0; k < count && from + k < this.fcs.length; k++) this.fcs[from + k] = fc + k * (compressed ? 1 : 2);
      const prm = u16(table, pcd + 6);
      if (prm & 1 && prcs[prm >> 1]) this.pieceProps.push({ from, to, grpprl: prcs[prm >> 1] });
    }
    this.text = units.join('');
  }

  private readTables(): void {
    const { word, table } = this;
    this.styles = readStyles(table, ...this.pair(1));
    const [fcStsh, lcbStsh] = this.pair(1);
    if (lcbStsh > 20) this.fontDefault = u16(table, fcStsh + 2 + 12);
    this.chpRuns = readBin<Uint8Array>(word, table, ...this.pair(12), (page, count, j) => {
      const off = page[(count + 1) * 4 + j];
      return off ? page.subarray(off * 2 + 1, off * 2 + 1 + page[off * 2]) : new Uint8Array(0);
    });
    this.papRuns = readBin<{ istd: number; grpprl: Uint8Array }>(word, table, ...this.pair(13), (page, count, j) => {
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
    const [fcFonts, lcbFonts] = this.pair(15);
    if (lcbFonts > 4 && fcFonts + lcbFonts <= table.length) {
      const count = u16(table, fcFonts);
      let p = fcFonts + 4;
      for (let i = 0; i < count && p < fcFonts + lcbFonts; i++) {
        const cb = table[p];
        this.fonts.push(utf16(table.subarray(p + 40, p + 1 + cb)).split('\0')[0]);
        p += cb + 1;
      }
    }
    const plcOf = (i: number, entry: number): { cps: number[]; data: number } => {
      const [fc, lcb] = this.pair(i);
      if (lcb < 4 || fc + lcb > table.length) return { cps: [], data: 0 };
      const n = Math.floor((lcb - 4) / (4 + entry));
      const cps: number[] = [];
      for (let k = 0; k <= n; k++) cps.push(u32(table, fc + k * 4));
      return { cps, data: fc + (n + 1) * 4 };
    };
    this.footnoteRefs = plcOf(2, 2).cps;
    this.footnoteText = plcOf(3, 0).cps;
    this.endnoteRefs = plcOf(46, 2).cps;
    this.endnoteText = plcOf(47, 0).cps;
    const spa = plcOf(40, 26);
    spa.cps.slice(0, -1).forEach((cp, i) => this.spaByCp.set(cp, table.subarray(spa.data + i * 26, spa.data + (i + 1) * 26)));
    const spaHdr = plcOf(41, 26);
    spaHdr.cps.slice(0, -1).forEach((cp, i) => this.spaHdrByCp.set(cp, table.subarray(spaHdr.data + i * 26, spaHdr.data + (i + 1) * 26)));
    this.textboxCps = plcOf(56, 22).cps;
    this.headerTextboxCps = plcOf(58, 22).cps;
    this.readDrawings();
  }

  private readDrawings(): void {
    const { table } = this;
    const [fc, lcb] = this.pair(50);
    if (lcb < 8 || fc + lcb > table.length) return;
    let at = fc;
    const end = fc + lcb;
    // The group's information first, and then one drawing for the body and one for headers, each with a byte before it.
    const head = escherChildren(table, at, Math.min(end, at + 8 + u32(table, at + 4)));
    void head;
    if (u16(table, at + 2) === 0xf000) {
      const len = u32(table, at + 4);
      this.store = readBlipStore(table, at + 8, Math.min(end, at + 8 + len));
      at += 8 + len;
    }
    while (at + 9 <= end) {
      at += 1;
      if (u16(table, at + 2) !== 0xf002) break;
      const len = u32(table, at + 4);
      const { shapes } = readDrawing(table, { type: 0xf002, inst: 0, at: at + 8, len: Math.min(len, end - at - 8), container: true });
      const remember = (list: EscherShape[]): void => {
        for (const s of list) {
          if (s.id) this.shapesById.set(s.id, s);
          if (s.children) remember(s.children);
        }
      };
      remember(shapes);
      at += 8 + len;
    }
  }

  private blipFile(source: Uint8Array, at: number): Uint8Array | null {
    if (at + 8 > source.length) return null;
    const inst = u16(source, at) >> 4;
    const type = u16(source, at + 2);
    const len = u32(source, at + 4);
    const body = at + 8;
    const end = Math.min(source.length, body + len);
    if (type === 0xf01a || type === 0xf01b) {
      const unpacked = officeMetafileBlip(source.subarray(body + 16 * (inst & 1 ? 2 : 1), end));
      return unpacked && sniffMetafile(unpacked.bytes) ? unpacked.bytes : null;
    }
    const skip = 16 * (inst & 1 ? 2 : 1) + 1;
    const data = source.subarray(body + skip, end);
    if (type === 0xf01d || type === 0xf02a || type === 0xf01e || type === 0xf029) return sniffImage(data) === 'unknown' ? null : data;
    if (type === 0xf01f && data.length > 40) {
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
      return out;
    }
    return null;
  }

  private addMedia(bytes: Uint8Array, key: string): string {
    const known = this.mediaByKey.get(key);
    if (known) return known;
    const kind = sniffMetafile(bytes) ?? sniffImage(bytes);
    const name = `image${++this.mediaCount}.${kind === 'unknown' ? 'bin' : kind}`;
    this.files[`word/media/${name}`] = bytes;
    this.mediaByKey.set(key, name);
    return name;
  }

  // ---------------------------------------------------------------- styles

  private styleChp(istd: number, depth = 0): Chp {
    const known = this.memoChp.get(istd);
    if (known) return known;
    const st = this.styles[istd];
    const chp: Chp = st && st.base !== 0xfff && depth < 12 ? { ...this.styleChp(st.base, depth + 1) } : { size: 20, font: this.fontDefault };
    if (st?.chp) applyChp(chp, st.chp, chp.size !== undefined ? { ...chp } : {});
    this.memoChp.set(istd, chp);
    return chp;
  }

  private stylePap(istd: number, depth = 0): Pap {
    const known = this.memoPap.get(istd);
    if (known) return known;
    const st = this.styles[istd];
    const pap: Pap = st && st.base !== 0xfff && depth < 12 ? { ...this.stylePap(st.base, depth + 1) } : { widow: true };
    if (st?.pap) applyPap(pap, st.pap);
    this.memoPap.set(istd, pap);
    return pap;
  }

  // ---------------------------------------------------------------- properties as XML

  private fontName(i: number | undefined): string | undefined {
    return i === undefined ? undefined : this.fonts[i];
  }

  private rPr(chp: Chp): string {
    let out = '';
    const [ascii, fe, other] = [this.fontName(chp.font), this.fontName(chp.fontFe), this.fontName(chp.fontOther)];
    if (ascii || fe || other) out += `<w:rFonts${ascii ? ` w:ascii="${esc(ascii)}" w:hAnsi="${esc(ascii)}"` : ''}${fe ? ` w:eastAsia="${esc(fe)}"` : ''}${other ? ` w:cs="${esc(other)}"` : ''}/>`;
    if (chp.bold) out += '<w:b/>';
    if (chp.italic) out += '<w:i/>';
    if (chp.caps) out += '<w:caps/>';
    if (chp.smallCaps) out += '<w:smallCaps/>';
    if (chp.strike) out += '<w:strike/>';
    if (chp.dstrike) out += '<w:dstrike/>';
    if (chp.outline) out += '<w:outline/>';
    if (chp.shadow) out += '<w:shadow/>';
    if (chp.hidden) out += '<w:vanish/>';
    if (chp.color) out += `<w:color w:val="${hex(chp.color)}"/>`;
    if (chp.spacing) out += `<w:spacing w:val="${chp.spacing}"/>`;
    if (chp.scale && chp.scale !== 100) out += `<w:w w:val="${chp.scale}"/>`;
    if (chp.position) out += `<w:position w:val="${chp.position}"/>`;
    if (chp.size) out += `<w:sz w:val="${chp.size}"/><w:szCs w:val="${chp.size}"/>`;
    if (chp.highlight) out += `<w:highlight w:val="${HIGHLIGHT[chp.highlight] ?? 'yellow'}"/>`;
    if (chp.underline) out += `<w:u w:val="${UNDERLINE[chp.underline] ?? 'single'}"/>`;
    if (chp.shade) out += `<w:shd w:val="clear" w:color="auto" w:fill="${hex(chp.shade)}"/>`;
    if (chp.script) out += `<w:vertAlign w:val="${chp.script === 1 ? 'superscript' : 'subscript'}"/>`;
    return out ? `<w:rPr>${out}</w:rPr>` : '';
  }

  private borderXml(name: string, b: BorderLook | undefined): string {
    if (!b || !b.type) return '';
    return `<w:${name} w:val="${BORDER[b.type] ?? 'single'}" w:sz="${b.width}" w:space="${b.space}" w:color="${b.color ? hex(b.color) : 'auto'}"/>`;
  }

  private pPr(pap: Pap, istd: number, extra = ''): string {
    let out = '';
    const named = this.styles[istd];
    if (named && named.kind === 1 && istd !== 0) out += `<w:pStyle w:val="S${istd}"/>`;
    if (pap.keepNext) out += '<w:keepNext/>';
    if (pap.keepLines) out += '<w:keepLines/>';
    if (pap.pageBreak) out += '<w:pageBreakBefore/>';
    if (pap.widow === false) out += '<w:widowControl w:val="0"/>';
    if (pap.list) out += `<w:numPr><w:ilvl w:val="${pap.level ?? 0}"/><w:numId w:val="${pap.list}"/></w:numPr>`;
    if (pap.borders) {
      const b = pap.borders;
      const inner = this.borderXml('top', b.top) + this.borderXml('left', b.left) + this.borderXml('bottom', b.bottom) + this.borderXml('right', b.right) + this.borderXml('between', b.between);
      if (inner) out += `<w:pBdr>${inner}</w:pBdr>`;
    }
    if (pap.shade) out += `<w:shd w:val="clear" w:color="auto" w:fill="${hex(pap.shade)}"/>`;
    if (pap.tabs?.size) {
      const ALIGN = ['left', 'center', 'right', 'decimal', 'bar'];
      const LEADER = ['none', 'dot', 'hyphen', 'underscore', 'heavy', 'middleDot'];
      const tabs = [...pap.tabs.entries()].sort((a, b) => a[0] - b[0]).map(([pos, t]) => `<w:tab w:val="${ALIGN[t.align] ?? 'left'}" w:pos="${pos}"${t.leader ? ` w:leader="${LEADER[t.leader] ?? 'none'}"` : ''}/>`);
      out += `<w:tabs>${tabs.join('')}</w:tabs>`;
    }
    const lineRule = pap.line === undefined ? '' : pap.lineMult ? ` w:line="${pap.line}" w:lineRule="auto"` : pap.line < 0 ? ` w:line="${-pap.line}" w:lineRule="exact"` : pap.line ? ` w:line="${pap.line}" w:lineRule="atLeast"` : ' w:line="240" w:lineRule="auto"';
    out += `<w:spacing w:before="${pap.before ?? 0}" w:after="${pap.after ?? 0}"${lineRule || ' w:line="240" w:lineRule="auto"'}${pap.beforeAuto ? ' w:beforeAutospacing="1"' : ''}${pap.afterAuto ? ' w:afterAutospacing="1"' : ''}/>`;
    const first = pap.first ?? 0;
    out += `<w:ind w:left="${pap.left ?? 0}" w:right="${pap.right ?? 0}"${first >= 0 ? ` w:firstLine="${first}"` : ` w:hanging="${-first}"`}/>`;
    if (pap.contextual) out += '<w:contextualSpacing/>';
    if (pap.align !== undefined && pap.align !== 0) out += `<w:jc w:val="${['left', 'center', 'right', 'both', 'distribute', 'thaiDistribute'][pap.align] ?? 'left'}"/>`;
    if (pap.outline !== undefined && pap.outline < 9) out += `<w:outlineLvl w:val="${pap.outline}"/>`;
    return `<w:pPr>${out}${extra}</w:pPr>`;
  }

  // ---------------------------------------------------------------- pictures and drawings

  private inlinePicture(fcPic: number, part: Part): string {
    const data = this.data;
    if (!data || fcPic + 0x44 > data.length) return '';
    const lcb = i32(data, fcPic);
    const header = u16(data, fcPic + 4);
    const mm = i16(data, fcPic + 6);
    const scale = (goal: number, by: number): number => (goal * (by || 1000)) / 1000 / 20;
    let width = scale(u16(data, fcPic + 0x1c), u16(data, fcPic + 0x20));
    let height = scale(u16(data, fcPic + 0x1e), u16(data, fcPic + 0x22));
    const crops = [i16(data, fcPic + 0x24), i16(data, fcPic + 0x26), i16(data, fcPic + 0x28), i16(data, fcPic + 0x2a)];
    let p = fcPic + header;
    const end = Math.min(data.length, fcPic + lcb);
    if (mm === 0x66) p += 1 + data[p];
    let bytes: Uint8Array | null = null;
    if (mm === 8 && sniffMetafile(data.subarray(p, end))) bytes = data.subarray(p, end);
    else {
      let i = p;
      let guard = 0;
      while (i + 8 <= end && guard++ < 1000) {
        const head = u16(data, i);
        const type = u16(data, i + 2);
        const len = u32(data, i + 4);
        if (type >= 0xf018 && type <= 0xf117) {
          bytes = this.blipFile(data, i);
          break;
        }
        if (type === 0xf007) {
          i += 8 + 36 + data[i + 8 + 33];
          continue;
        }
        i += (head & 15) === 15 ? 8 : 8 + len;
      }
    }
    if (!bytes) {
      this.notes.add('Some pictures are in a form this cannot read, and were left out.');
      return '';
    }
    width = width || 72;
    height = height || 72;
    const name = this.addMedia(bytes, `data:${fcPic}`);
    const id = part.add('image', `media/${name}`.replace(/^media/, part.path.includes('/') ? 'media' : 'media'));
    const [cx, cy] = [Math.round(width * 12700), Math.round(height * 12700)];
    const n = this.nextDrawingId++;
    const goalW = u16(data, fcPic + 0x1c) || 1;
    const goalH = u16(data, fcPic + 0x1e) || 1;
    const src = crops.some(Boolean) ? `<a:srcRect l="${Math.round((crops[0] / goalW) * 100000)}" t="${Math.round((crops[1] / goalH) * 100000)}" r="${Math.round((crops[2] / goalW) * 100000)}" b="${Math.round((crops[3] / goalH) * 100000)}"/>` : '';
    return `<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${n}" name="Picture ${n}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${n}" name="p"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${id}"/>${src}<a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>`;
  }

  private pictureOfStore(pib: number, part: Part): string | null {
    const entry = this.store.entries[pib - 1];
    if (!entry) return null;
    let bytes: Uint8Array | null = null;
    if (entry.blipAt !== undefined) bytes = this.blipFile(this.table, entry.blipAt);
    else if (entry.offset < this.word.length) bytes = this.blipFile(this.word, entry.offset);
    if (!bytes) return null;
    return part.add('image', `media/${this.addMedia(bytes, `store:${pib}`)}`);
  }

  private floating(cp: number, part: Part, spa: Uint8Array | undefined): string {
    if (!spa) return '';
    const shape = this.shapesById.get(u32(spa, 0));
    if (!shape || shapeHidden(shape)) return '';
    const [l, t, r, bottom] = [i32(spa, 4), i32(spa, 8), i32(spa, 12), i32(spa, 16)];
    const flags = u16(spa, 20);
    const bx = (flags >> 1) & 3;
    const by = (flags >> 3) & 3;
    const wr = (flags >> 5) & 15;
    const below = !!(flags & 0x4000);
    const relativeH = ['margin', 'page', 'column'][bx] ?? 'column';
    const relativeV = ['margin', 'page', 'paragraph'][by] ?? 'paragraph';
    const emu = (twips: number): number => Math.round(twips * 635);
    const [cx, cy] = [emu(Math.abs(r - l)), emu(Math.abs(bottom - t))];
    const wrap = wr === 3 ? '<wp:wrapNone/>' : wr === 1 ? '<wp:wrapTopAndBottom/>' : wr === 4 ? '<wp:wrapTight wrapText="bothSides"><wp:wrapPolygon edited="0"><wp:start x="0" y="0"/><wp:lineTo x="21600" y="0"/><wp:lineTo x="21600" y="21600"/><wp:lineTo x="0" y="21600"/><wp:lineTo x="0" y="0"/></wp:wrapPolygon></wp:wrapTight>' : wr === 5 ? '<wp:wrapThrough wrapText="bothSides"><wp:wrapPolygon edited="0"><wp:start x="0" y="0"/><wp:lineTo x="21600" y="0"/><wp:lineTo x="21600" y="21600"/><wp:lineTo x="0" y="21600"/><wp:lineTo x="0" y="0"/></wp:wrapPolygon></wp:wrapThrough>' : '<wp:wrapSquare wrapText="bothSides"/>';
    const host: EscherHost = { palette: (i) => (ICO[i] as [number, number, number] | undefined), picture: (pib) => this.pictureOfStore(pib, part) };
    const n = this.nextDrawingId++;
    const pib = pictureOf(shape);
    let graphic: string | null = null;
    if (pib) {
      const rid = this.pictureOfStore(pib, part);
      if (rid) {
        const props = shapeProperties({ ...shape, props: { values: new Map([...shape.props.values].filter(([k]) => k < 0x180 || k >= 0x1c0)), complex: shape.props.complex } }, host, { x: 0, y: 0, w: cx, h: cy }, { fillDefault: false, lineDefault: false });
        graphic = `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${n}" name="p"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr>${props.replace(/<a:noFill\/>/, '')}</pic:spPr></pic:pic></a:graphicData>`;
      } else this.notes.add('Some pictures are in a form this cannot read, and were left out.');
    }
    if (!graphic) {
      const props = shapeProperties(shape, host, { x: 0, y: 0, w: cx, h: cy });
      let text = '';
      const lTxid = escherProp(shape, 0x80);
      if (lTxid !== undefined) {
        const list = this.inStory === 'header' ? this.headerTextboxCps : this.textboxCps;
        const base = this.inStory === 'header' ? this.ranges.headerTextbox : this.ranges.textbox;
        const index = (lTxid >>> 16) - 1;
        if (index >= 0 && index + 1 < list.length) {
          const before = this.inStory;
          this.inStory = 'textbox';
          const inner = this.storyXml(base + list[index], base + list[index + 1], part);
          this.inStory = before;
          text = `<wps:txbx><w:txbxContent>${inner || '<w:p/>'}</w:txbxContent></wps:txbx>`;
        }
      }
      const insets = ['lIns', 'tIns', 'rIns', 'bIns'].map((k, i) => `${k}="${escherProp(shape, 0x81 + i) ?? (i % 2 ? 45720 : 91440)}"`).join(' ');
      graphic = `<a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr/><wps:spPr>${props}</wps:spPr>${text}<wps:bodyPr ${insets}/></wps:wsp></a:graphicData>`;
    }
    void cp;
    return `<w:drawing><wp:anchor distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="${n}" behindDoc="${below ? 1 : 0}" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="${relativeH}"><wp:posOffset>${emu(l)}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="${relativeV}"><wp:posOffset>${emu(t)}</wp:posOffset></wp:positionV><wp:extent cx="${cx}" cy="${cy}"/>${wrap}<wp:docPr id="${n}" name="Shape ${n}"/><a:graphic>${graphic}</a:graphic></wp:anchor></w:drawing>`;
  }

  // ---------------------------------------------------------------- text

  private paragraphXml(start: number, endCp: number, part: Part, fields: Field[]): { xml: string; pap: Pap; endChar: number; istd: number; grpprlAll: Uint8Array[] } {
    const end = this.text.charCodeAt(endCp);
    const fc = this.fcs[endCp];
    const found = runAt(this.papRuns, fc);
    const istd = found?.istd ?? 0;
    const pap: Pap = { ...this.stylePap(istd) };
    const grpprlAll: Uint8Array[] = [];
    if (found) {
      applyPap(pap, found.grpprl);
      grpprlAll.push(found.grpprl);
    }
    for (const pp of this.pieceProps) {
      if (endCp >= pp.from && endCp < pp.to) {
        applyPap(pap, pp.grpprl);
        grpprlAll.push(pp.grpprl);
      }
    }
    let runs = '';
    let pending = '';
    let look: Chp | null = null;
    let lastGrpprl: Uint8Array | null | undefined;
    let lastIstd = -1;
    const flush = (): void => {
      if (!pending) return;
      runs += this.wrapLink(fields, `<w:r>${look ? this.rPr(look) : ''}${pending}</w:r>`);
      pending = '';
    };
    const chars = (s: string): void => {
      pending += `<w:t xml:space="preserve">${esc(s)}</w:t>`;
    };
    let buffer = '';
    const flushText = (): void => {
      if (buffer) chars(buffer);
      buffer = '';
    };
    for (let cp = start; cp < endCp; cp++) {
      const ch = this.text.charCodeAt(cp);
      if (Number.isNaN(ch)) break;
      const at = this.fcs[cp];
      const grpprl = runAt(this.chpRuns, at) ?? null;
      const paraIstd = runAt(this.papRuns, at)?.istd ?? istd;
      if (grpprl !== lastGrpprl || paraIstd !== lastIstd || look === null) {
        const base = this.styleChp(paraIstd);
        const chp: Chp = { ...base };
        if (grpprl) {
          const direct: Chp = {};
          applyChp(direct, grpprl, base);
          const charStyle = (grpprl.length >= 4 ? this.characterStyle(grpprl) : undefined);
          if (charStyle !== undefined) Object.assign(chp, this.styleChp(charStyle));
          applyChp(chp, grpprl, base);
        }
        for (const pp of this.pieceProps) if (cp >= pp.from && cp < pp.to) applyChp(chp, pp.grpprl, base);
        flushText();
        flush();
        look = chp;
        lastGrpprl = grpprl;
        lastIstd = paraIstd;
      }
      const chp = look;
      if (ch === 0x13) {
        flushText();
        flush();
        fields.push({ code: '', result: false });
        continue;
      }
      if (ch === 0x14) {
        flushText();
        flush();
        const f = fields[fields.length - 1];
        if (f) {
          f.result = true;
          const code = f.code.trim();
          const link = /^HYPERLINK\s+(?:\\l\s+)?"([^"]+)"/i.exec(code);
          if (link && !/\\l\s/.test(code)) f.href = link[1];
          const simple = /^(PAGE|NUMPAGES|SECTIONPAGES)\b/i.exec(code);
          if (simple) f.simple = simple[1].toUpperCase();
        }
        continue;
      }
      if (ch === 0x15) {
        flushText();
        flush();
        fields.pop();
        continue;
      }
      const top = fields[fields.length - 1];
      if (top && !top.result) {
        top.code += this.text[cp];
        continue;
      }
      if (chp.deleted) continue;
      if (top?.simple && !fields.slice(0, -1).some((f) => !f.result)) {
        // A page number's result is out of date as soon as it is laid out, so the field itself goes in.
        flushText();
        flush();
        if (!top.relId) {
          runs += `<w:fldSimple w:instr=" ${top.simple} "><w:r>${this.rPr(chp)}<w:t>1</w:t></w:r></w:fldSimple>`;
          top.relId = 'done';
        }
        continue;
      }
      if (chp.special || ch < 0x20) {
        if (ch === 0x01 && chp.special) {
          if (!chp.data && chp.picture !== undefined) {
            flushText();
            pending += this.inlinePicture(chp.picture, part);
          }
          continue;
        }
        if (ch === 0x08 && chp.special) {
          flushText();
          pending += this.floating(cp, part, this.inStory === 'header' ? this.spaHdrByCp.get(cp - this.ranges.header) : this.spaByCp.get(cp));
          continue;
        }
        if (ch === 0x02 && chp.special) {
          flushText();
          pending += this.noteReference(cp);
          continue;
        }
        if (ch === 0x05 && chp.special) continue;
        if ((ch === 0x03 || ch === 0x04) && chp.special) continue;
        if (ch === 0x28 && chp.symbol) {
          flushText();
          const font = this.fonts[chp.symbol.font];
          pending += `<w:sym w:font="${esc(font ?? 'Symbol')}" w:char="${chp.symbol.char.toString(16).toUpperCase().padStart(4, '0')}"/>`;
          continue;
        }
        if (ch === 0x09) {
          flushText();
          pending += '<w:tab/>';
          continue;
        }
        if (ch === 0x0b) {
          flushText();
          pending += '<w:br/>';
          continue;
        }
        if (ch === 0x0e) {
          flushText();
          pending += '<w:br w:type="column"/>';
          continue;
        }
        if (ch === 0x0c) {
          flushText();
          pending += '<w:br w:type="page"/>';
          continue;
        }
        if (ch === 0x1e) {
          buffer += '‑';
          continue;
        }
        if (ch === 0x1f) {
          flushText();
          pending += '<w:softHyphen/>';
          continue;
        }
        if (ch >= 0x20) buffer += this.text[cp];
        continue;
      }
      if (ch >= 0xf000 && ch <= 0xf0ff) {
        flushText();
        const font = this.fontName(chp.font) ?? 'Symbol';
        pending += `<w:sym w:font="${esc(font)}" w:char="${ch.toString(16).toUpperCase()}"/>`;
        continue;
      }
      buffer += this.text[cp];
    }
    flushText();
    flush();
    return { xml: runs, pap, endChar: end, istd, grpprlAll };
  }

  private characterStyle(g: Uint8Array): number | undefined {
    let out: number | undefined;
    eachSprm(g, (op, at) => {
      if (op === 0x4a30) out = u16(g, at);
    });
    return out !== undefined && this.styles[out] ? out : undefined;
  }

  private wrapLink(fields: Field[], run: string): string {
    const link = [...fields].reverse().find((f) => f.href && f.result);
    if (!link) return run;
    link.relId ??= this.currentPart.add('hyperlink', link.href!, true);
    return `<w:hyperlink r:id="${link.relId}">${run}</w:hyperlink>`;
  }

  private currentPart!: Part;

  private noteReference(cp: number): string {
    if (this.inStory === 'footnote') return '<w:footnoteRef/>';
    if (this.inStory === 'endnote') return '<w:endnoteRef/>';
    const fn = this.footnoteRefs.indexOf(cp);
    if (fn >= 0 && fn < this.footnoteRefs.length - 1) return `<w:footnoteReference w:id="${fn + 1}"/>`;
    const en = this.endnoteRefs.indexOf(cp);
    if (en >= 0 && en < this.endnoteRefs.length - 1) return `<w:endnoteReference w:id="${en + 1}"/>`;
    return '';
  }

  /** The XML for a stretch of text, with tables built up from their marks. */
  private storyXml(start: number, end: number, part: Part, sectionFor?: (endCp: number) => string): string {
    const savedPart = this.currentPart;
    this.currentPart = part;
    let out = '';
    const fields: Field[] = [];
    const stack: TableBuild[] = [];
    const closeTablesTo = (depth: number): void => {
      while (stack.length > depth) {
        const t = stack.pop()!;
        const xml = this.tableXml(t);
        if (stack.length) stack[stack.length - 1].content += xml;
        else out += xml;
      }
    };
    let cp = start;
    let guard = 0;
    while (cp < end && guard++ < 2_000_000) {
      let stop = cp;
      while (stop < end) {
        const c = this.text.charCodeAt(stop);
        if (Number.isNaN(c)) {
          stop = end;
          break;
        }
        if (c === 0x0d || c === 0x07) break;
        if (c === 0x0c) {
          // A section's last mark ends a paragraph. A page break is only a character within one.
          if (sectionFor?.(stop)) break;
        }
        stop++;
      }
      if (stop >= end) {
        const p = this.paragraphXml(cp, Math.min(stop, end), part, fields);
        if (p.xml) {
          closeTablesTo(0);
          out += `<w:p>${p.xml}</w:p>`;
        }
        break;
      }
      const para = this.paragraphXml(cp, stop, part, fields);
      const depth = para.pap.inTable ? Math.max(1, para.pap.depth ?? 1) : 0;
      const sect = sectionFor?.(stop) ?? '';
      const asParagraph = (): string => `<w:p>${this.pPr(para.pap, para.istd, sect)}${para.xml}</w:p>`;
      if (depth === 0) {
        closeTablesTo(0);
        out += asParagraph();
      } else {
        while (stack.length < depth) stack.push({ rows: [], cells: [], content: '' });
        closeTablesTo(depth);
        const here = stack[stack.length - 1];
        const rowEnd = depth === 1 ? !!para.pap.rowEnd : !!para.pap.innerRowEnd;
        if (rowEnd) {
          // The sprms for the whole row are on its end mark.
          const all = new Uint8Array(para.grpprlAll.reduce((a, g) => a + g.length, 0));
          let q = 0;
          for (const g of para.grpprlAll) {
            all.set(g, q);
            q += g.length;
          }
          here.rows.push({ cells: here.cells, tap: all });
          here.cells = [];
          here.content = '';
        } else {
          here.content += asParagraph();
          const cellEnd = depth === 1 ? para.endChar === 0x07 : !!para.pap.innerCell;
          if (cellEnd) {
            here.cells.push(here.content);
            here.content = '';
          }
        }
      }
      cp = stop + 1;
    }
    closeTablesTo(0);
    this.currentPart = savedPart;
    return out;
  }

  private tableXml(t: TableBuild): string {
    if (!t.rows.length) return '';
    // Column edges across all rows.
    const parsed = t.rows.map((row) => {
      const look = { centers: [] as number[], tcs: [] as Array<{ flags: number; borders: Array<BorderLook | undefined> }>, gap: 108, left: undefined as number | undefined, height: 0, header: false, cantSplit: false, jc: 0, shades: [] as Array<number[] | undefined>, tableBorders: {} as Record<string, BorderLook>, verticals: new Map<number, number>(), vAligns: new Map<number, number>(), cellBorders: new Map<number, Record<string, BorderLook>>() };
      eachSprm(row.tap, (op, at) => {
        const g = row.tap;
        switch (op) {
          case 0xd608: {
            const n = g[at + 2];
            look.centers = [];
            for (let i = 0; i <= n; i++) look.centers.push(i16(g, at + 3 + i * 2));
            let q = at + 3 + (n + 1) * 2;
            const total = u16(g, at) + at + 2 - 1;
            look.tcs = [];
            for (let i = 0; i < n; i++) {
              if (q + 20 <= total + 2 && q + 20 <= g.length) {
                look.tcs.push({ flags: u16(g, q), borders: [brc80(g, q + 4), brc80(g, q + 8), brc80(g, q + 12), brc80(g, q + 16)] });
                q += 20;
              } else look.tcs.push({ flags: 0, borders: [] });
            }
            break;
          }
          case 0x9602: look.gap = i16(g, at); break;
          case 0x9601: look.left = i16(g, at); break;
          case 0x9407: look.height = i16(g, at); break;
          case 0x3404: look.header = g[at] !== 0; break;
          case 0x3403: case 0x3466: look.cantSplit = g[at] !== 0; break;
          case 0x5400: case 0x548a: look.jc = u16(g, at); break;
          case 0xd605: {
            const names = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'];
            names.forEach((name, i) => {
              look.tableBorders[name] = brc80(g, at + 1 + i * 4);
            });
            break;
          }
          case 0xd613: {
            const names = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'];
            names.forEach((name, i) => {
              look.tableBorders[name] = brc(g, at + 1 + i * 8);
            });
            break;
          }
          case 0xd609: {
            const n = Math.floor(g[at] / 2);
            for (let i = 0; i < n; i++) look.shades[i] = shd80(u16(g, at + 1 + i * 2));
            break;
          }
          case 0xd612: {
            const n = Math.floor(g[at] / 10);
            for (let i = 0; i < n; i++) look.shades[i] = shdLong(g, at + 1 + i * 10);
            break;
          }
          case 0xd62b: look.verticals.set(g[at + 1], g[at + 2]); break;
          case 0xd62c: for (let i = g[at + 1]; i < g[at + 2]; i++) look.vAligns.set(i, g[at + 3]); break;
          case 0xd62f: {
            // Borders for a stretch of cells: which sides, and how.
            const [from, to, sides] = [g[at + 1], g[at + 2], g[at + 3]];
            const b = brc(g, at + 4);
            for (let i = from; i < to; i++) {
              const held = look.cellBorders.get(i) ?? {};
              if (sides & 1) held.top = b;
              if (sides & 2) held.left = b;
              if (sides & 4) held.bottom = b;
              if (sides & 8) held.right = b;
              look.cellBorders.set(i, held);
            }
            break;
          }
          default: break;
        }
      });
      return look;
    });
    const edges = [...new Set(parsed.flatMap((r) => r.centers))].sort((a, b) => a - b);
    if (edges.length < 2) return t.rows.map((r) => r.cells.join('')).join('');
    const grid = edges.slice(1).map((x, i) => `<w:gridCol w:w="${x - edges[i]}"/>`).join('');
    const first = parsed[0];
    const gap = first.gap;
    const tblBorders = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((n) => this.borderXml(n, first.tableBorders[n])).join('');
    const jc = first.jc ? `<w:jc w:val="${first.jc === 1 ? 'center' : first.jc === 2 ? 'right' : 'left'}"/>` : '';
    const tblPr = `<w:tblPr><w:tblW w:w="0" w:type="auto"/>${jc}<w:tblInd w:w="${(first.centers[0] ?? 0) + gap}" w:type="dxa"/>${tblBorders ? `<w:tblBorders>${tblBorders}</w:tblBorders>` : ''}<w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="${gap}" w:type="dxa"/><w:right w:w="${gap}" w:type="dxa"/></w:tblCellMar></w:tblPr>`;
    let body = '';
    t.rows.forEach((row, ri) => {
      const look = parsed[ri];
      let trPr = '';
      if (look.height) trPr += `<w:trHeight w:val="${Math.abs(look.height)}"${look.height < 0 ? ' w:hRule="exact"' : ''}/>`;
      if (look.header) trPr += '<w:tblHeader/>';
      if (look.cantSplit) trPr += '<w:cantSplit/>';
      let cells = '';
      for (let i = 0; i < look.centers.length - 1; i++) {
        const tc = look.tcs[i] ?? { flags: 0, borders: [] };
        if (tc.flags & 2) continue;
        let last = i;
        while (look.tcs[last + 1] && look.tcs[last + 1].flags & 2) last++;
        const from = edges.indexOf(look.centers[i]);
        const to = edges.indexOf(look.centers[last + 1]);
        const span = to - from;
        let tcPr = `<w:tcW w:w="${look.centers[last + 1] - look.centers[i]}" w:type="dxa"/>`;
        if (span > 1) tcPr += `<w:gridSpan w:val="${span}"/>`;
        const verticalFlag = look.verticals.get(i);
        if (verticalFlag === 1 || tc.flags & 0x20) tcPr += tc.flags & 0x40 || verticalFlag === 3 ? '<w:vMerge w:val="restart"/>' : '<w:vMerge/>';
        else if (verticalFlag === 3) tcPr += '<w:vMerge w:val="restart"/>';
        const own = look.cellBorders.get(i);
        const sideOf = (name: string, idx: number): BorderLook | undefined => own?.[name] ?? (tc.borders[idx]?.type ? tc.borders[idx] : undefined);
        const borders = ['top', 'left', 'bottom', 'right'].map((n, k) => this.borderXml(n, sideOf(n, k))).join('');
        if (borders) tcPr += `<w:tcBorders>${borders}</w:tcBorders>`;
        const shade = look.shades[i];
        if (shade) tcPr += `<w:shd w:val="clear" w:color="auto" w:fill="${hex(shade)}"/>`;
        const vAlign = look.vAligns.get(i) ?? ((tc.flags >> 7) & 3);
        if (vAlign) tcPr += `<w:vAlign w:val="${vAlign === 1 ? 'center' : 'bottom'}"/>`;
        const content = row.cells.slice(i, last + 1).join('') || '<w:p/>';
        cells += `<w:tc><w:tcPr>${tcPr}</w:tcPr>${/<\/w:p>\s*$|<w:p\/>\s*$/.test(content) ? content : `${content}<w:p/>`}</w:tc>`;
      }
      body += `<w:tr>${trPr ? `<w:trPr>${trPr}</w:trPr>` : ''}${cells}</w:tr>`;
    });
    return `<w:tbl>${tblPr}<w:tblGrid>${grid}</w:tblGrid>${body}</w:tbl>`;
  }

  // ---------------------------------------------------------------- sections

  private sections(): SectionInfo[] {
    const { table, word } = this;
    const [fc, lcb] = this.pair(6);
    const out: SectionInfo[] = [];
    if (lcb < 16 || fc + lcb > table.length) return [{ endCp: this.ranges.footnote, grpprl: new Uint8Array(0) }];
    const n = Math.floor((lcb - 4) / 16);
    for (let i = 0; i < n; i++) {
      const sed = fc + (n + 1) * 4 + i * 12;
      const fcSepx = i32(table, sed + 2);
      let grpprl: Uint8Array = new Uint8Array(0);
      if (fcSepx > 0 && fcSepx + 2 <= word.length) grpprl = word.subarray(fcSepx + 2, fcSepx + 2 + u16(word, fcSepx));
      out.push({ endCp: u32(table, fc + (i + 1) * 4) - 1, grpprl });
    }
    return out;
  }

  private headerStory(index: number): [number, number] | null {
    const [fc, lcb] = this.pair(11);
    if (lcb < 8 || fc + lcb > this.table.length) return null;
    const count = Math.floor(lcb / 4) - 1;
    if (index >= count) return null;
    const from = u32(this.table, fc + index * 4);
    const to = u32(this.table, fc + (index + 1) * 4);
    if (to <= from) return null;
    // Each ends with a mark of its own after its last paragraph.
    return [this.ranges.header + from, this.ranges.header + to - 1];
  }

  private sectPr(info: SectionInfo, index: number, parts: Part, inherited: Map<string, string>, prev: { grpprl: Uint8Array } | null): string {
    void prev;
    const g = info.grpprl;
    const s = { bkc: 2, width: 12240, height: 15840, top: 1440, bottom: 1440, left: 1800, right: 1800, gutter: 0, header: 720, footer: 720, landscape: 0, cols: 1, space: 720, title: false, pageStart: 0, restart: false, vAlign: 0, lineNumbers: 0, format: 0 };
    eachSprm(g, (op, a) => {
      switch (op) {
        case 0x3009: s.bkc = g[a]; break;
        case 0xb01f: s.width = u16(g, a); break;
        case 0xb020: s.height = u16(g, a); break;
        case 0xb021: s.left = u16(g, a); break;
        case 0xb022: s.right = u16(g, a); break;
        case 0x9023: s.top = i16(g, a); break;
        case 0x9024: s.bottom = i16(g, a); break;
        case 0xb025: s.gutter = u16(g, a); break;
        case 0xb017: s.header = u16(g, a); break;
        case 0xb018: s.footer = u16(g, a); break;
        case 0x301d: s.landscape = g[a]; break;
        case 0x500b: s.cols = u16(g, a) + 1; break;
        case 0x900c: s.space = u16(g, a); break;
        case 0x300a: s.title = g[a] !== 0; break;
        case 0x501c: s.pageStart = u16(g, a); break;
        case 0x3011: s.restart = g[a] !== 0; break;
        case 0x301a: s.vAlign = g[a]; break;
        case 0x300e: s.format = g[a]; break;
        default: break;
      }
    });
    let refs = '';
    const kinds: Array<[string, string, number]> = [['header', 'even', 0], ['header', 'default', 1], ['footer', 'even', 2], ['footer', 'default', 3], ['header', 'first', 4], ['footer', 'first', 5]];
    kinds.forEach(([kind, type, offset]) => {
      const story = this.headerStory(6 + index * 6 + offset);
      const key = `${kind}:${type}`;
      if (story) {
        const name = `${kind}${index}${type}.xml`;
        const part = new Part(`word/${name}`);
        const before = this.inStory;
        this.inStory = 'header';
        const xml = this.storyXml(story[0], story[1], part) || '<w:p/>';
        this.inStory = before;
        this.writePart(part, `<w:${kind === 'header' ? 'hdr' : 'ftr'} ${NS}>${xml}</w:${kind === 'header' ? 'hdr' : 'ftr'}>`);
        const rid = parts.add(kind, name);
        inherited.set(key, rid);
      }
      const rid = inherited.get(key);
      if (rid) refs += `<w:${kind}Reference w:type="${type}" r:id="${rid}"/>`;
    });
    const type = ['continuous', 'nextColumn', 'nextPage', 'evenPage', 'oddPage'][s.bkc] ?? 'nextPage';
    const FORMATS = ['decimal', 'upperRoman', 'lowerRoman', 'upperLetter', 'lowerLetter'];
    let out = `${refs}<w:type w:val="${type}"/><w:pgSz w:w="${s.width}" w:h="${s.height}"${s.landscape === 2 ? ' w:orient="landscape"' : ''}/><w:pgMar w:top="${s.top}" w:right="${s.right}" w:bottom="${s.bottom}" w:left="${s.left}" w:header="${s.header}" w:footer="${s.footer}" w:gutter="${s.gutter}"/>`;
    if (s.restart || s.format) out += `<w:pgNumType${s.format ? ` w:fmt="${FORMATS[s.format] ?? 'decimal'}"` : ''}${s.restart ? ` w:start="${s.pageStart || 1}"` : ''}/>`;
    if (s.cols > 1) out += `<w:cols w:num="${s.cols}" w:space="${s.space}"/>`;
    if (s.vAlign) out += `<w:vAlign w:val="${s.vAlign === 1 ? 'center' : s.vAlign === 2 ? 'both' : 'bottom'}"/>`;
    if (s.title) out += '<w:titlePg/>';
    return `<w:sectPr>${out}</w:sectPr>`;
  }

  // ---------------------------------------------------------------- numbering and styles parts

  private numbering(): string | null {
    const { table } = this;
    const [fcLst, lcbLst] = this.pair(73);
    const [fcLfo, lcbLfo] = this.pair(74);
    if (lcbLst < 2 || fcLst + lcbLst > table.length) return null;
    const n = i16(table, fcLst);
    let at = fcLst + 2 + n * 28;
    let abstract = '';
    const idByLsid = new Map<number, number>();
    for (let i = 0; i < n && at < table.length; i++) {
      const entry = fcLst + 2 + i * 28;
      const lsid = i32(table, entry);
      const simple = table[entry + 26] & 1;
      idByLsid.set(lsid, i);
      let levels = '';
      for (let l = 0; l < (simple ? 1 : 9) && at + 28 <= table.length; l++) {
        const start = i32(table, at);
        const format = table[at + 4];
        const flags = table[at + 5];
        const follow = table[at + 15];
        const cbChp = table[at + 24];
        const cbPap = table[at + 25];
        const pap: Pap = {};
        applyPap(pap, table.subarray(at + 28, at + 28 + cbPap));
        const chp: Chp = {};
        applyChp(chp, table.subarray(at + 28 + cbPap, at + 28 + cbPap + cbChp), {});
        at += 28 + cbPap + cbChp;
        const cch = u16(table, at);
        const template = utf16(table.subarray(at + 2, at + 2 + cch * 2));
        at += 2 + cch * 2;
        let text = '';
        for (const ch of template) {
          const code = ch.charCodeAt(0);
          text += code <= 8 ? `%${code + 1}` : ch;
        }
        const align = ['left', 'center', 'right'][flags & 3] ?? 'left';
        const suffix = follow === 1 ? '<w:suff w:val="space"/>' : follow === 2 ? '<w:suff w:val="nothing"/>' : '';
        const first = pap.first ?? 0;
        levels += `<w:lvl w:ilvl="${l}"><w:start w:val="${start}"/><w:numFmt w:val="${NUMBER_FORMAT[format] ?? 'decimal'}"/>${suffix}<w:lvlText w:val="${esc(text)}"/><w:lvlJc w:val="${align}"/><w:pPr><w:ind w:left="${pap.left ?? 0}"${first >= 0 ? ` w:firstLine="${first}"` : ` w:hanging="${-first}"`}/></w:pPr>${this.rPr(chp)}</w:lvl>`;
      }
      abstract += `<w:abstractNum w:abstractNumId="${i}">${levels}</w:abstractNum>`;
    }
    let nums = '';
    if (lcbLfo >= 4 && fcLfo + lcbLfo <= table.length) {
      const count = i32(table, fcLfo);
      for (let i = 0; i < count && fcLfo + 4 + (i + 1) * 16 <= table.length; i++) {
        const lsid = i32(table, fcLfo + 4 + i * 16);
        const id = idByLsid.get(lsid);
        if (id !== undefined) nums += `<w:num w:numId="${i + 1}"><w:abstractNumId w:val="${id}"/></w:num>`;
      }
    }
    return `<w:numbering ${NS}>${abstract}${nums}</w:numbering>`;
  }

  private stylesXml(): string {
    const defaultFont = this.fonts[this.fontDefault] ?? 'Times New Roman';
    let out = `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${esc(defaultFont)}" w:hAnsi="${esc(defaultFont)}" w:cs="${esc(defaultFont)}"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr></w:rPrDefault><w:pPrDefault/></w:docDefaults>`;
    this.styles.forEach((st, i) => {
      if (!st || st.kind !== 1) return;
      const chp = this.styleChp(i);
      const pap = this.stylePap(i);
      const name = st.name.split(',')[0] || `Style ${i}`;
      const look = this.rPr(chp);
      // Numbering a style carries reaches paragraphs through their own properties.
      const outline = st.sti >= 1 && st.sti <= 9 ? st.sti - 1 : pap.outline;
      const ppr = this.pPr({ ...pap, outline, list: pap.list }, 0);
      out += `<w:style w:type="paragraph" ${i === 0 ? 'w:default="1" ' : ''}w:styleId="${i === 0 ? 'S0' : `S${i}`}"><w:name w:val="${esc(i === 0 ? 'Normal' : name)}"/>${ppr}${look}</w:style>`;
    });
    return `<w:styles ${NS}>${out}</w:styles>`;
  }

  private writePart(part: Part, xml: string): void {
    this.files[part.path] = encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${xml}`);
    if (part.rels.length) {
      const name = part.path.split('/').pop()!;
      this.files[`word/_rels/${name}.rels`] = encode(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${part.rels.join('')}</Relationships>`);
    }
  }

  private notesPart(kind: 'footnote' | 'endnote', refs: number[], text: number[], base: number, main: Part): void {
    if (refs.length < 2 || text.length < 2) return;
    const part = new Part(`word/${kind}s.xml`);
    let xml = `<w:${kind} w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:${kind}><w:${kind} w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:${kind}>`;
    const before = this.inStory;
    this.inStory = kind;
    for (let i = 0; i < refs.length - 1 && i + 1 < text.length; i++) {
      const inner = this.storyXml(base + text[i], base + text[i + 1], part) || '<w:p/>';
      xml += `<w:${kind} w:id="${i + 1}">${inner}</w:${kind}>`;
    }
    this.inStory = before;
    this.writePart(part, `<w:${kind}s ${NS}>${xml}</w:${kind}s>`);
    main.add(`${kind}s`, `${kind}s.xml`);
  }

  /** Some writers leave out the lists that tie footnotes to where they are marked. The marks and the text are in order. */
  private findUnlistedNotes(): void {
    const size = this.ranges.header - this.ranges.footnote;
    if (this.footnoteRefs.length >= 2 || size < 2) return;
    const marks: number[] = [];
    for (let cp = 0; cp < this.ranges.footnote; cp++) {
      if (this.text.charCodeAt(cp) !== 0x02) continue;
      const grpprl = runAt(this.chpRuns, this.fcs[cp]);
      const chp: Chp = {};
      if (grpprl) applyChp(chp, grpprl, {});
      if (chp.special) marks.push(cp);
    }
    const starts: number[] = [];
    for (let cp = this.ranges.footnote; cp < this.ranges.header; cp++) if (this.text.charCodeAt(cp) === 0x02) starts.push(cp - this.ranges.footnote);
    if (!marks.length) return;
    const texts = starts.length === marks.length ? starts : [0];
    this.footnoteRefs = [...marks.slice(0, texts.length), this.ranges.footnote];
    this.footnoteText = [...texts, size];
  }

  build(): { files: Record<string, Uint8Array>; notes: string[] } {
    this.fib();
    this.pieces();
    this.readTables();
    const main = new Part('word/document.xml');
    const sections = this.sections();
    const inherited = new Map<string, string>();
    const sectXml = sections.map((s, i) => this.sectPr(s, i, main, inherited, i ? sections[i - 1] : null));
    const sectionAt = (cp: number): string => {
      const i = sections.findIndex((s) => s.endCp === cp);
      // The last section's properties go at the end of the body rather than on a paragraph.
      return i >= 0 && i < sections.length - 1 ? sectXml[i] : '';
    };
    this.inStory = 'main';
    this.findUnlistedNotes();
    const body = this.storyXml(0, this.ranges.footnote, main, sectionAt);
    this.notesPart('footnote', this.footnoteRefs, this.footnoteText, this.ranges.footnote, main);
    this.notesPart('endnote', this.endnoteRefs, this.endnoteText, this.ranges.endnote, main);
    this.writePart(main, `<w:document ${NS}><w:body>${body}${sectXml[sectXml.length - 1] ?? ''}</w:body></w:document>`);
    main.add('styles', 'styles.xml');
    this.files['word/styles.xml'] = encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${this.stylesXml()}`);
    const numbering = this.numbering();
    if (numbering) {
      main.add('numbering', 'numbering.xml');
      this.files['word/numbering.xml'] = encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${numbering}`);
    }
    // Even and odd headers are a setting of the whole document, kept in its document properties.
    const [fcDop, lcbDop] = this.pair(31);
    const evenAndOdd = lcbDop >= 2 && fcDop + lcbDop <= this.table.length && !!(this.table[fcDop] & 1);
    main.add('settings', 'settings.xml');
    // Old files keep a page break's paragraph mark on the far side of the break.
    this.files['word/settings.xml'] = encode(`<?xml version="1.0" encoding="UTF-8"?><w:settings ${NS}>${evenAndOdd ? '<w:evenAndOddHeaders/>' : ''}<w:compat><w:splitPgBreakAndParaMark/></w:compat></w:settings>`);
    this.writePart(main, new TextDecoder().decode(this.files[main.path]).replace(/^<\?xml[^>]*\?>/, ''));
    this.files['[Content_Types].xml'] = encode('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>');
    this.files['_rels/.rels'] = encode('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
    return { files: this.files, notes: [...this.notes] };
  }
}

/** A .doc file as a .docx file's bytes. */
export function docAsDocx(src: DocSource): { bytes: Uint8Array; notes: string[] } {
  const { files, notes } = new DocWriter(src).build();
  return { bytes: zipSync(files, { level: 0 }), notes };
}
