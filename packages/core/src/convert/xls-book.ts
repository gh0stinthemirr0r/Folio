/**
 * Excel 95 to 2003 as a new-style workbook in memory, which the code for .xlsx files then prints: its own fonts, fills,
 * borders, column widths, merged cells, page setup, pictures and charts.
 */
import { unzipSync, zipSync } from 'fflate';
import { sniffImage } from '../images/codecs';
import { officeMetafileBlip, sniffMetafile } from './metafile';
import { BlipStore, EscherHost, EscherShape, pictureOf, readBlipStore, readDrawing, shapeHidden, shapeProperties } from './escher';

const u16 = (b: Uint8Array, at: number): number => b[at] | (b[at + 1] << 8);
const i16 = (b: Uint8Array, at: number): number => (u16(b, at) << 16) >> 16;
const u32 = (b: Uint8Array, at: number): number => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
const utf16 = (b: Uint8Array): string => new TextDecoder('utf-16le').decode(b);
const latin1 = (b: Uint8Array): string => new TextDecoder('latin1').decode(b);
const ansi = (b: Uint8Array): string => new TextDecoder('windows-1252').decode(b);
const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
const encode = (s: string): Uint8Array => new TextEncoder().encode(s);
const hex = (c: number[]): string => c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
const float64 = (b: Uint8Array, at: number): number => new DataView(b.buffer, b.byteOffset + at, 8).getFloat64(0, true);

/** The columns' letters. */
const columnName = (c: number): string => {
  let out = '';
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
  return out;
};

const DEFAULT_PALETTE = ['000000', 'FFFFFF', 'FF0000', '00FF00', '0000FF', 'FFFF00', 'FF00FF', '00FFFF', '000000', 'FFFFFF', 'FF0000', '00FF00', '0000FF', 'FFFF00', 'FF00FF', '00FFFF', '800000', '008000', '000080', '808000', '800080', '008080', 'C0C0C0', '808080', '9999FF', '993366', 'FFFFCC', 'CCFFFF', '660066', 'FF8080', '0066CC', 'CCCCFF', '000080', 'FF00FF', 'FFFF00', '00FFFF', '800080', '800000', '008080', '0000FF', '00CCFF', 'CCFFFF', 'CCFFCC', 'FFFF99', '99CCFF', 'FF99CC', 'CC99FF', 'FFCC99', '3366FF', '33CCCC', '99CC00', 'FFCC00', 'FF9900', 'FF6600', '666699', '969696', '003366', '339966', '003300', '333300', '993300', '993366', '333399', '333333'];

interface Rec {
  id: number;
  data: Uint8Array;
}

function records(stream: Uint8Array, start: number): Rec[] {
  const out: Rec[] = [];
  let at = start;
  while (at + 4 <= stream.length) {
    const id = u16(stream, at);
    const len = u16(stream, at + 2);
    out.push({ id, data: stream.subarray(at + 4, at + 4 + len) });
    at += 4 + len;
    if (id === 0x000a) break;
  }
  return out;
}

const BORDER_STYLE = ['', 'thin', 'medium', 'dashed', 'dotted', 'thick', 'double', 'hair', 'mediumDashed', 'dashDot', 'mediumDashDot', 'dashDotDot', 'mediumDashDotDot', 'slantDashDot'];
const FILL_PATTERN = ['none', 'solid', 'mediumGray', 'darkGray', 'lightGray', 'darkHorizontal', 'darkVertical', 'darkDown', 'darkUp', 'darkGrid', 'darkTrellis', 'lightHorizontal', 'lightVertical', 'lightDown', 'lightUp', 'lightGrid', 'lightTrellis', 'gray125', 'gray0625'];
const HALIGN = ['general', 'left', 'center', 'right', 'fill', 'justify', 'centerContinuous', 'distributed'];
const VALIGN = ['top', 'center', 'bottom', 'justify', 'distributed'];

interface SheetLayout {
  columns: string[];
  rows: Map<number, { height?: number; hidden?: boolean; xf?: number }>;
  cells: Map<number, Map<number, string>>;
  merges: string[];
  margins: { left: number; right: number; top: number; bottom: number; header: number; footer: number };
  setup: string;
  fit: boolean;
  gridlines: boolean;
  headings: boolean;
  hCenter: boolean;
  vCenter: boolean;
  header: string;
  footer: string;
  defaultHeight: number;
  defaultWidth?: number;
  rowBreaks: number[];
  colBreaks: number[];
  columnWidths: Map<number, number>;
  drawing: Uint8Array[];
  objects: Array<{ type: number; textIndex?: number }>;
  texts: string[];
  charts: Rec[][];
}

class BookWriter {
  private readonly files: Record<string, Uint8Array> = {};
  private readonly notes = new Set<string>();
  private biff8 = true;
  private palette = [...DEFAULT_PALETTE];
  private fonts: string[] = [];
  private formats = new Map<number, string>();
  private xfs: string[] = [];
  private fills: string[] = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'];
  private borders: string[] = ['<border><left/><right/><top/><bottom/><diagonal/></border>'];
  private sst: string[] = [];
  private date1904 = false;
  private bound: Array<{ at: number; name: string; state: string; kind: number }> = [];
  private externs: Array<[number, number]> = [];
  private names: string[] = [];
  private store: BlipStore = { entries: [] };
  private groupBytes = new Uint8Array(0);
  private mediaCount = 0;
  private chartCount = 0;
  private drawingCount = 0;
  private readonly media = new Map<number, string>();

  constructor(private readonly book: Uint8Array) {}

  private color(icv: number): string {
    if (icv >= 8 && icv < 64) return `rgb="FF${this.palette[icv]}"`;
    if (icv < 8) return `rgb="FF${DEFAULT_PALETTE[icv]}"`;
    return 'auto="1"';
  }

  private readFont(d: Uint8Array): string {
    const height = u16(d, 0) / 20;
    const flags = u16(d, 2);
    const icv = u16(d, 4);
    const weight = u16(d, 6);
    const script = u16(d, 8);
    const underline = d[10];
    let name: string;
    const n = d[14];
    if (this.biff8) name = d[15] & 1 ? utf16(d.subarray(16, 16 + n * 2)) : latin1(d.subarray(16, 16 + n));
    else name = ansi(d.subarray(15, 15 + n));
    let out = '';
    if (weight >= 600) out += '<b/>';
    if (flags & 2) out += '<i/>';
    if (flags & 8) out += '<strike/>';
    if (underline === 1) out += '<u/>';
    else if (underline === 2) out += '<u val="double"/>';
    else if (underline === 0x21) out += '<u val="singleAccounting"/>';
    else if (underline === 0x22) out += '<u val="doubleAccounting"/>';
    if (script === 1) out += '<vertAlign val="superscript"/>';
    else if (script === 2) out += '<vertAlign val="subscript"/>';
    const color = icv === 0x7fff ? '' : `<color ${this.color(icv)}/>`;
    return `<font>${out}<sz val="${height}"/>${color}<name val="${esc(name)}"/></font>`;
  }

  private fillId(pattern: number, fore: number, back: number, foreRgb?: string, backRgb?: string): number {
    if (!pattern) return 0;
    const name = FILL_PATTERN[pattern] ?? 'solid';
    const xml = `<fill><patternFill patternType="${name}"><fgColor ${this.colored(foreRgb, fore)}/><bgColor ${this.colored(backRgb, back)}/></patternFill></fill>`;
    let id = this.fills.indexOf(xml);
    if (id < 0) id = this.fills.push(xml) - 1;
    return id;
  }

  private borderId(styles: number[], colors: number[], rgb: Array<string | undefined>): number {
    if (!styles.some(Boolean)) return 0;
    const side = (name: string, i: number): string => (styles[i] ? `<${name} style="${BORDER_STYLE[styles[i]] ?? 'thin'}"><color ${this.colored(rgb[i], colors[i])}/></${name}>` : `<${name}/>`);
    const xml = `<border>${side('left', 0)}${side('right', 1)}${side('top', 2)}${side('bottom', 3)}<diagonal/></border>`;
    let id = this.borders.indexOf(xml);
    if (id < 0) id = this.borders.push(xml) - 1;
    return id;
  }

  /** The raw look of each cell format, with what can only be put together once the palette is known. */
  private readonly rawXfs: Uint8Array[] = [];
  /** True colors for a format, by its number and which of them each is. */
  private readonly xfColors = new Map<number, Map<number, string>>();
  private themeColors = ['FFFFFF', '000000', 'EEECE1', '1F497D', '4F81BD', 'C0504D', '9BBB59', '8064A2', '4BACC6', 'F79646', '0000FF', '800080'];
  private themeXml: Uint8Array | null = null;

  private fullColor(d: Uint8Array, at: number): string | null {
    const type = u16(d, at);
    const tint = i16(d, at + 2) / 32767;
    const shade = (v: string): string => {
      const c = [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
      return hex(c.map((x) => (tint < 0 ? x * (1 + tint) : x + (255 - x) * tint)));
    };
    if (type === 2) return shade(hex([d[at + 4], d[at + 5], d[at + 6]]));
    if (type === 3) {
      const base = this.themeColors[u32(d, at + 4)];
      return base ? shade(base) : null;
    }
    if (type === 1) {
      const index = u32(d, at + 4);
      return index < 64 ? shade(this.palette[index]) : null;
    }
    return null;
  }

  private readXfExt(d: Uint8Array): void {
    const index = u16(d, 14);
    const count = u16(d, 18);
    let at = 20;
    const held = new Map<number, string>();
    for (let k = 0; k < count && at + 4 <= d.length; k++) {
      const type = u16(d, at);
      const size = u16(d, at + 2);
      if (type >= 4 && type <= 13 && type !== 6 && type !== 11 && type !== 12) {
        const rgb = this.fullColor(d, at + 4);
        if (rgb) held.set(type, rgb);
      }
      at += size;
    }
    if (held.size) this.xfColors.set(index, held);
  }

  private colored(rgb: string | undefined, icv: number): string {
    return rgb ? `rgb="FF${rgb}"` : this.color(icv);
  }

  private finishXfs(): void {
    for (const d of this.rawXfs) {
      const font = u16(d, 0);
      const format = u16(d, 2);
      let halign: number;
      let wrap: boolean;
      let valign: number;
      let rotation: number;
      let indent = 0;
      let styles: number[];
      let colors: number[];
      let pattern: number;
      let fore: number;
      let back: number;
      if (this.biff8) {
        const align = d[6];
        halign = align & 7;
        wrap = !!(align & 8);
        valign = (align >> 4) & 7;
        rotation = d[7];
        indent = d[8] & 15;
        const b1 = u32(d, 10);
        const b2 = u32(d, 14);
        const b3 = u16(d, 18);
        styles = [b1 & 15, (b1 >> 4) & 15, (b1 >> 8) & 15, (b1 >> 12) & 15];
        colors = [(b1 >> 16) & 127, (b1 >> 23) & 127, b2 & 127, (b2 >> 7) & 127];
        pattern = (b2 >>> 26) & 63;
        fore = b3 & 127;
        back = (b3 >> 7) & 127;
      } else {
        const align = d[6];
        halign = align & 7;
        wrap = !!(align & 8);
        valign = (align >> 4) & 7;
        rotation = 0;
        const c = u32(d, 8);
        const e = u32(d, 12);
        fore = c & 127;
        back = (c >> 7) & 127;
        pattern = (c >> 16) & 63;
        styles = [(e >> 3) & 7, (e >> 6) & 7, e & 7, (c >> 22) & 7];
        colors = [(e >> 16) & 127, (e >> 23) & 127, (e >>> 9) & 127, (c >>> 25) & 127];
      }
      const ext = this.xfColors.get(this.rawXfs.indexOf(d));
      const fill = this.fillId(pattern, fore, back, ext?.get(4), ext?.get(5));
      const border = this.borderId(styles, colors, [ext?.get(9), ext?.get(10), ext?.get(7), ext?.get(8)]);
      const attrs = [halign ? `horizontal="${HALIGN[halign] ?? 'general'}"` : '', valign !== 2 ? `vertical="${VALIGN[valign] ?? 'bottom'}"` : '', wrap ? 'wrapText="1"' : '', rotation ? `textRotation="${rotation}"` : '', indent ? `indent="${indent}"` : ''].filter(Boolean).join(' ');
      let fontId = font >= 4 ? font - 1 : font;
      const textColor = ext?.get(13);
      if (textColor && this.fonts[fontId]) {
        const recolored = /<color [^>]*\/>/.test(this.fonts[fontId]) ? this.fonts[fontId].replace(/<color [^>]*\/>/, `<color rgb="FF${textColor}"/>`) : this.fonts[fontId].replace('<name ', `<color rgb="FF${textColor}"/><name `);
        const known = this.fonts.indexOf(recolored);
        fontId = known >= 0 ? known : this.fonts.push(recolored) - 1;
      }
      this.xfs.push(`<xf numFmtId="${format}" fontId="${fontId}" fillId="${fill}" borderId="${border}" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">${attrs ? `<alignment ${attrs}/>` : ''}</xf>`);
    }
  }

  private readGlobals(list: Rec[]): void {
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      const d = r.data;
      switch (r.id) {
        case 0x002f:
          throw new Error('This Excel workbook is password protected. Open it in Excel and remove the password first.');
        case 0x0022:
          this.date1904 = u16(d, 0) === 1;
          break;
        case 0x0031:
          this.fonts.push(this.readFont(d));
          break;
        case 0x041e: {
          const id = u16(d, 0);
          if (this.biff8) {
            const n = u16(d, 2);
            this.formats.set(id, d[4] & 1 ? utf16(d.subarray(5, 5 + n * 2)) : latin1(d.subarray(5, 5 + n)));
          } else this.formats.set(id, ansi(d.subarray(3, 3 + d[2])));
          break;
        }
        case 0x0092: {
          const n = u16(d, 0);
          for (let k = 0; k < n && k < 56; k++) this.palette[8 + k] = hex([d[2 + k * 4], d[3 + k * 4], d[4 + k * 4]]);
          break;
        }
        case 0x00e0:
          this.rawXfs.push(d);
          break;
        case 0x087d:
          this.readXfExt(d);
          break;
        case 0x0896: {
          // The workbook's theme: a default one by number, or a whole theme file in a zip, perhaps in several records.
          const parts = [d.subarray(16)];
          while (list[i + 1]?.id === 0x0866 || list[i + 1]?.id === 0x003c) parts.push(list[++i].data.subarray(list[i].id === 0x0866 ? 12 : 0));
          if (u32(d, 12) === 0) {
            const whole = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
            let q = 0;
            for (const p of parts) {
              whole.set(p, q);
              q += p.length;
            }
            try {
              const zipped = unzipSync(whole);
              const name = Object.keys(zipped).find((n) => /theme\/theme\d*\.xml$/.test(n));
              if (name) {
                this.themeXml = zipped[name];
                this.themeColors = themeListOf(new TextDecoder().decode(zipped[name])) ?? this.themeColors;
              }
            } catch {
              // A theme that cannot be read leaves the default one.
            }
          }
          break;
        }
        case 0x0085: {
          const n = d[6];
          const name = this.biff8 ? (d[7] & 1 ? utf16(d.subarray(8, 8 + n * 2)) : latin1(d.subarray(8, 8 + n))) : ansi(d.subarray(7, 7 + n));
          this.bound.push({ at: u32(d, 0), name, state: d[4] & 3 ? (d[4] & 3) === 1 ? 'hidden' : 'veryHidden' : 'visible', kind: d[5] });
          break;
        }
        case 0x0017: {
          const n = u16(d, 0);
          for (let k = 0; k < n; k++) this.externs.push([u16(d, 4 + k * 6), u16(d, 6 + k * 6)]);
          break;
        }
        case 0x00fc: {
          const chunks = [d];
          while (list[i + 1]?.id === 0x003c) chunks.push(list[++i].data);
          this.sst = readSst(chunks);
          break;
        }
        case 0x00eb: {
          const parts = [d];
          while (list[i + 1]?.id === 0x003c) parts.push(list[++i].data);
          const whole = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
          let q = 0;
          for (const p of parts) {
            whole.set(p, q);
            q += p.length;
          }
          this.groupBytes = whole;
          if (u16(whole, 2) === 0xf000) this.store = readBlipStore(whole, 8, Math.min(whole.length, 8 + u32(whole, 4)));
          break;
        }
        default:
          break;
      }
    }
    this.finishXfs();
  }

  private printNames(list: Rec[]): void {
    for (const r of list) {
      if (r.id !== 0x0018 || !this.biff8) continue;
      const d = r.data;
      const flags = u16(d, 0);
      if (!(flags & 0x20)) continue;
      const nameLength = d[3];
      const cce = u16(d, 4);
      const sheetIndex = u16(d, 8);
      const nameAt = 14;
      const wide = d[nameAt] & 1;
      const kind = d[nameAt + 1];
      const formulaAt = nameAt + 1 + nameLength * (wide ? 2 : 1);
      const refs = this.refList(d.subarray(formulaAt, formulaAt + cce));
      if (!refs || !sheetIndex) continue;
      const bound = this.bound.filter((b) => b.kind === 0);
      const sheetAt = bound.indexOf(this.bound[sheetIndex - 1]);
      if (sheetAt < 0) continue;
      if (kind === 6) this.names.push(`<definedName name="_xlnm.Print_Area" localSheetId="${sheetAt}">${esc(refs)}</definedName>`);
      else if (kind === 7) this.names.push(`<definedName name="_xlnm.Print_Titles" localSheetId="${sheetAt}">${esc(refs)}</definedName>`);
    }
  }

  private sheetOfExtern(ixti: number): string | undefined {
    const pair = this.externs[ixti];
    const b = pair ? this.bound[pair[1]] : undefined;
    return b?.name;
  }

  /** References in a stored formula, as text. Only the plain kinds names and charts use. */
  private refList(p: Uint8Array): string | null {
    const parts: string[] = [];
    let i = 0;
    const quote = (s: string): string => (/^[A-Za-z_][\w.]*$/.test(s) ? s : `'${s.replace(/'/g, "''")}'`);
    while (i < p.length) {
      const t = p[i];
      const base = t & 0x9f;
      if (base === 0x1b || t === 0x3b || t === 0x5b || t === 0x7b) {
        const sheet = this.sheetOfExtern(u16(p, i + 1));
        if (!sheet) return null;
        const [r0, r1, c0, c1] = [u16(p, i + 3), u16(p, i + 5), u16(p, i + 7) & 0xff, u16(p, i + 9) & 0xff];
        // A whole row or column runs to the edge of the sheet.
        if (r0 === 0 && r1 === 65535) parts.push(`${quote(sheet)}!$${columnName(c0)}:$${columnName(c1)}`);
        else if (c0 === 0 && c1 === 255) parts.push(`${quote(sheet)}!$${r0 + 1}:$${r1 + 1}`);
        else parts.push(`${quote(sheet)}!$${columnName(c0)}$${r0 + 1}:$${columnName(c1)}$${r1 + 1}`);
        i += 11;
      } else if (t === 0x3a || t === 0x5a || t === 0x7a) {
        const sheet = this.sheetOfExtern(u16(p, i + 1));
        if (!sheet) return null;
        parts.push(`${quote(sheet)}!$${columnName(u16(p, i + 5) & 0xff)}$${u16(p, i + 3) + 1}`);
        i += 7;
      } else if (t === 0x10 || t === 0x29 || t === 0x49 || t === 0x69) {
        i += t === 0x10 ? 1 : 3;
      } else if (t === 0x15) i += 1;
      else return parts.length ? parts.join(',') : null;
    }
    return parts.length ? parts.join(',') : null;
  }

  private readSheet(start: number): SheetLayout {
    const s: SheetLayout = {
      columns: [],
      rows: new Map(),
      cells: new Map(),
      merges: [],
      margins: { left: 0.75, right: 0.75, top: 1, bottom: 1, header: 0.5, footer: 0.5 },
      setup: '',
      fit: false,
      gridlines: false,
      headings: false,
      hCenter: false,
      vCenter: false,
      header: '',
      footer: '',
      defaultHeight: 12.75,
      rowBreaks: [],
      colBreaks: [],
      columnWidths: new Map(),
      drawing: [],
      objects: [],
      texts: [],
      charts: [],
    };
    const put = (row: number, col: number, xml: string): void => {
      if (col > 255 || row > 65535) return;
      let map = s.cells.get(row);
      if (!map) {
        map = new Map();
        s.cells.set(row, map);
      }
      map.set(col, xml);
    };
    const number = (row: number, col: number, xf: number, v: number): void => put(row, col, `<c r="${columnName(col)}${row + 1}" s="${xf}"><v>${v}</v></c>`);
    const text = (row: number, col: number, xf: number, v: string): void => put(row, col, `<c r="${columnName(col)}${row + 1}" s="${xf}" t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`);
    const list = recordsWithin(this.book, start);
    for (let i = 1; i < list.length; i++) {
      const r = list[i];
      const d = r.data;
      if (r.id === 0x000a) break;
      switch (r.id) {
        case 0x0809: {
          const chart: Rec[] = [];
          for (let depth = 1; depth && ++i < list.length; ) {
            if (list[i].id === 0x0809) depth++;
            else if (list[i].id === 0x000a) depth--;
            if (depth) chart.push(list[i]);
          }
          s.charts.push(chart);
          break;
        }
        case 0x00fd:
          text(u16(d, 0), u16(d, 2), u16(d, 4), this.sst[u32(d, 6)] ?? '');
          break;
        case 0x0203:
          number(u16(d, 0), u16(d, 2), u16(d, 4), float64(d, 6));
          break;
        case 0x027e:
          number(u16(d, 0), u16(d, 2), u16(d, 4), rk(u32(d, 6)));
          break;
        case 0x00bd: {
          const row = u16(d, 0);
          const first = u16(d, 2);
          const n = Math.floor((d.length - 6) / 6);
          for (let k = 0; k < n; k++) number(row, first + k, u16(d, 4 + k * 6), rk(u32(d, 4 + k * 6 + 2)));
          break;
        }
        case 0x0204: {
          const n = u16(d, 6);
          const v = this.biff8 ? (d[8] & 1 ? utf16(d.subarray(9, 9 + n * 2)) : latin1(d.subarray(9, 9 + n))) : ansi(d.subarray(8, 8 + n));
          text(u16(d, 0), u16(d, 2), u16(d, 4), v);
          break;
        }
        case 0x00d6: {
          const n = u16(d, 6);
          text(u16(d, 0), u16(d, 2), u16(d, 4), ansi(d.subarray(8, 8 + n)));
          break;
        }
        case 0x0205: {
          const [row, col, xf] = [u16(d, 0), u16(d, 2), u16(d, 4)];
          if (d[7]) put(row, col, `<c r="${columnName(col)}${row + 1}" s="${xf}" t="e"><v>${ERRORS[d[6]] ?? '#ERROR'}</v></c>`);
          else put(row, col, `<c r="${columnName(col)}${row + 1}" s="${xf}" t="b"><v>${d[6] ? 1 : 0}</v></c>`);
          break;
        }
        case 0x0201: {
          const [row, col, xf] = [u16(d, 0), u16(d, 2), u16(d, 4)];
          put(row, col, `<c r="${columnName(col)}${row + 1}" s="${xf}"/>`);
          break;
        }
        case 0x00be: {
          const row = u16(d, 0);
          const first = u16(d, 2);
          const n = Math.floor((d.length - 6) / 2);
          for (let k = 0; k < n; k++) put(row, first + k, `<c r="${columnName(first + k)}${row + 1}" s="${u16(d, 4 + k * 2)}"/>`);
          break;
        }
        case 0x0006:
        case 0x0206:
        case 0x0406: {
          const [row, col, xf] = [u16(d, 0), u16(d, 2), u16(d, 4)];
          if (d[12] === 0xff && d[13] === 0xff) {
            const type = d[6];
            if (type === 0) {
              let ahead = i + 1;
              while (list[ahead] && [0x04bc, 0x0221, 0x0236].includes(list[ahead].id)) ahead++;
              const next = list[ahead];
              if (next?.id === 0x0207) {
                i = ahead;
                const n = u16(next.data, 0);
                let v: string;
                if (this.biff8) {
                  const raw = next.data.subarray(3);
                  v = next.data[2] & 1 ? utf16(raw.subarray(0, n * 2)) : latin1(raw.subarray(0, n));
                  for (let cont = list[i + 1]; cont?.id === 0x003c; cont = list[i + 1]) {
                    i++;
                    const rest = cont.data.subarray(1);
                    v += cont.data[0] & 1 ? utf16(rest) : latin1(rest);
                  }
                } else v = ansi(next.data.subarray(2, 2 + n));
                text(row, col, xf, v);
              }
            } else if (type === 1) put(row, col, `<c r="${columnName(col)}${row + 1}" s="${xf}" t="b"><v>${d[8] ? 1 : 0}</v></c>`);
            else if (type === 2) put(row, col, `<c r="${columnName(col)}${row + 1}" s="${xf}" t="e"><v>${ERRORS[d[8]] ?? '#ERROR'}</v></c>`);
          } else number(row, col, xf, float64(d, 6));
          break;
        }
        case 0x007d: {
          const [from, to] = [u16(d, 0), Math.min(u16(d, 2), 255)];
          const width = u16(d, 4) / 256;
          const flags = u16(d, 8);
          s.columns.push(`<col min="${from + 1}" max="${to + 1}" width="${width}"${flags & 1 ? ' hidden="1"' : ''} customWidth="1"/>`);
          for (let c = from; c <= to; c++) s.columnWidths.set(c, flags & 1 ? 0 : width);
          break;
        }
        case 0x0208: {
          const row = u16(d, 0);
          const raw = u16(d, 6);
          const flags = u32(d, 12);
          const info: { height?: number; hidden?: boolean; xf?: number } = {};
          if (!(raw & 0x8000)) info.height = (raw & 0x7fff) / 20;
          if (flags & 0x20) info.hidden = true;
          s.rows.set(row, info);
          break;
        }
        case 0x0225:
          if (d.length >= 4) s.defaultHeight = u16(d, 2) / 20 || 12.75;
          break;
        case 0x0055:
          s.defaultWidth = u16(d, 0);
          break;
        case 0x00e5: {
          const n = u16(d, 0);
          for (let k = 0; k < n; k++) {
            const q = 2 + k * 8;
            s.merges.push(`${columnName(u16(d, q + 4))}${u16(d, q) + 1}:${columnName(u16(d, q + 6))}${u16(d, q + 2) + 1}`);
          }
          break;
        }
        case 0x0026:
          s.margins.left = float64(d, 0);
          break;
        case 0x0027:
          s.margins.right = float64(d, 0);
          break;
        case 0x0028:
          s.margins.top = float64(d, 0);
          break;
        case 0x0029:
          s.margins.bottom = float64(d, 0);
          break;
        case 0x00a1: {
          const flags = u16(d, 10);
          const known = !(flags & 4);
          const attrs: string[] = [];
          if (known) {
            attrs.push(`paperSize="${u16(d, 0)}"`, `scale="${u16(d, 2)}"`, `fitToWidth="${u16(d, 6)}"`, `fitToHeight="${u16(d, 8)}"`);
            if (!(flags & 0x40)) attrs.push(`orientation="${flags & 2 ? 'portrait' : 'landscape'}"`);
          }
          if (flags & 0x80) attrs.push(`firstPageNumber="${u16(d, 4)}"`, 'useFirstPageNumber="1"');
          if (flags & 1) attrs.push('pageOrder="overThenDown"');
          s.setup = attrs.join(' ');
          s.margins.header = float64(d, 16);
          s.margins.footer = float64(d, 24);
          break;
        }
        case 0x0081:
          s.fit = !!(u16(d, 0) & 0x100);
          break;
        case 0x002b:
          s.gridlines = u16(d, 0) !== 0;
          break;
        case 0x002a:
          s.headings = u16(d, 0) !== 0;
          break;
        case 0x0083:
          s.hCenter = u16(d, 0) !== 0;
          break;
        case 0x0084:
          s.vCenter = u16(d, 0) !== 0;
          break;
        case 0x0014:
        case 0x0015: {
          if (!d.length) break;
          let v: string;
          if (this.biff8) {
            const n = u16(d, 0);
            v = d[2] & 1 ? utf16(d.subarray(3, 3 + n * 2)) : latin1(d.subarray(3, 3 + n));
          } else v = ansi(d.subarray(1, 1 + d[0]));
          if (r.id === 0x0014) s.header = v;
          else s.footer = v;
          break;
        }
        case 0x001b:
        case 0x001a: {
          if (!this.biff8) break;
          const n = u16(d, 0);
          const out = r.id === 0x001b ? s.rowBreaks : s.colBreaks;
          for (let k = 0; k < n; k++) out.push(u16(d, 2 + k * 6));
          break;
        }
        case 0x00ec: {
          s.drawing.push(d);
          break;
        }
        case 0x005d: {
          // The first part of an object says what kind it is.
          if (u16(d, 0) === 0x15 && d.length >= 6) s.objects.push({ type: u16(d, 4) });
          break;
        }
        case 0x01b6: {
          // Text for a drawn box: its length, then in the records after it the characters.
          const n = u16(d, 10);
          let v = '';
          let ahead = i + 1;
          if (list[ahead]?.id === 0x003c) {
            const c = list[ahead].data;
            v = c[0] & 1 ? utf16(c.subarray(1, 1 + n * 2)) : latin1(c.subarray(1, 1 + n));
            ahead++;
            while (list[ahead]?.id === 0x003c) ahead++;
            i = ahead - 1;
          }
          s.texts.push(v);
          break;
        }
        default:
          break;
      }
    }
    return s;
  }

  private mediaFor(pib: number): string | null {
    const known = this.media.get(pib);
    if (known !== undefined) return known || null;
    const entry = this.store.entries[pib - 1];
    let bytes: Uint8Array | null = null;
    if (entry?.blipAt !== undefined) bytes = blipFile(this.groupBytes, entry.blipAt);
    if (!bytes) {
      this.media.set(pib, '');
      this.notes.add('Some pictures are in a form this cannot read, and were left out.');
      return null;
    }
    const kind = sniffMetafile(bytes) ?? sniffImage(bytes);
    const name = `image${++this.mediaCount}.${kind === 'unknown' ? 'bin' : kind}`;
    this.files[`xl/media/${name}`] = bytes;
    this.media.set(pib, name);
    return name;
  }

  private drawingPart(s: SheetLayout): string | null {
    if (!s.drawing.length && !s.charts.length) return null;
    const whole = new Uint8Array(s.drawing.reduce((a, p) => a + p.length, 0));
    let q = 0;
    for (const p of s.drawing) {
      whole.set(p, q);
      q += p.length;
    }
    if (whole.length < 8 || u16(whole, 2) !== 0xf002) return null;
    const { shapes } = readDrawing(whole, { type: 0xf002, inst: 0, at: 8, len: Math.min(whole.length - 8, u32(whole, 4)), container: true });
    const rels: string[] = [];
    const n = ++this.drawingCount;
    let body = '';
    let objectIndex = 0;
    let chartIndex = 0;
    let textIndex = 0;
    const emuOfColumn = (c: number): number => Math.round(((s.columnWidths.get(c) ?? (s.defaultWidth ?? 8.43)) * 7 + 5) * 9525);
    const emuOfRow = (r: number): number => Math.round((s.rows.get(r)?.height ?? s.defaultHeight) * 12700);
    let id = 2;
    const walk = (list: EscherShape[]): void => {
      for (const shape of list) {
        if (shape.children?.length) {
          walk(shape.children);
          continue;
        }
        const object = shape.clientData ? s.objects[objectIndex++] : undefined;
        const text = shape.clientText ? s.texts[textIndex++] : undefined;
        if (!shape.anchor || shape.anchor.length < 18) continue;
        if (shapeHidden(shape)) continue;
        const a = shape.anchor;
        const [c0, dx0, r0, dy0, c1, dx1, r1, dy1] = [u16(a, 2), u16(a, 4), u16(a, 6), u16(a, 8), u16(a, 10), u16(a, 12), u16(a, 14), u16(a, 16)];
        const from = `<xdr:from><xdr:col>${c0}</xdr:col><xdr:colOff>${Math.round((dx0 / 1024) * emuOfColumn(c0))}</xdr:colOff><xdr:row>${r0}</xdr:row><xdr:rowOff>${Math.round((dy0 / 256) * emuOfRow(r0))}</xdr:rowOff></xdr:from>`;
        const to = `<xdr:to><xdr:col>${c1}</xdr:col><xdr:colOff>${Math.round((dx1 / 1024) * emuOfColumn(c1))}</xdr:colOff><xdr:row>${r1}</xdr:row><xdr:rowOff>${Math.round((dy1 / 256) * emuOfRow(r1))}</xdr:rowOff></xdr:to>`;
        const type = object?.type ?? 0;
        // Comments and form controls do not print as drawings.
        if ([7, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 25].includes(type)) continue;
        if (type === 5) {
          const chart = s.charts[chartIndex++];
          if (!chart) continue;
          const xml = this.chartXml(chart);
          if (!xml) continue;
          const name = `chart${++this.chartCount}.xml`;
          this.files[`xl/charts/${name}`] = encode(xml);
          const rid = `rId${rels.length + 1}`;
          rels.push(`<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/${name}"/>`);
          body += `<xdr:twoCellAnchor>${from}${to}<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${id}" name="Chart ${id}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="${rid}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`;
          id++;
          continue;
        }
        const host: EscherHost = {
          palette: (i) => {
            const v = this.palette[i >= 8 ? i : i];
            return v ? [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)] : undefined;
          },
          picture: (pib) => {
            const file = this.mediaFor(pib);
            if (!file) return null;
            const rid = `rId${rels.length + 1}`;
            rels.push(`<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${file}"/>`);
            return rid;
          },
        };
        const box = { x: 0, y: 0, w: 0, h: 0 };
        const pib = pictureOf(shape);
        if (pib) {
          const rid = host.picture!(pib);
          if (rid) body += `<xdr:twoCellAnchor>${from}${to}<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${id}" name="Picture ${id}"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:twoCellAnchor>`;
          id++;
          continue;
        }
        const props = shapeProperties(shape, host, box).replace(/<a:xfrm[^>]*>.*?<\/a:xfrm>/, '');
        const txBody = text ? `<xdr:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${text.split(/\r\n|\r|\n/).map((line) => `<a:p><a:r><a:rPr lang="en-US" sz="1000"/><a:t>${esc(line)}</a:t></a:r></a:p>`).join('')}</xdr:txBody>` : '';
        body += `<xdr:twoCellAnchor>${from}${to}<xdr:sp macro="" textlink=""><xdr:nvSpPr><xdr:cNvPr id="${id}" name="Shape ${id}"/><xdr:cNvSpPr/></xdr:nvSpPr><xdr:spPr>${props}</xdr:spPr>${txBody}</xdr:sp><xdr:clientData/></xdr:twoCellAnchor>`;
        id++;
      }
    };
    walk(shapes);
    if (!body) return null;
    const name = `drawing${n}.xml`;
    this.files[`xl/drawings/${name}`] = encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${body}</xdr:wsDr>`);
    if (rels.length) this.files[`xl/drawings/_rels/${name}.rels`] = encode(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`);
    return name;
  }

  /** A chart's records as a new-style chart: the kinds of series, their references and their looks. */
  private chartXml(list: Rec[]): string | null {
    interface Ser {
      title?: string;
      titleRef?: string;
      values?: string;
      categories?: string;
      xValues?: string;
      fill?: string;
      line?: string;
      /** Its looks as Excel 2007 and later wrote them, in the new language. */
      shape?: string;
      marker?: number;
      smooth?: boolean;
      cachedVal: Map<number, number>;
      cachedCat: Map<number, string>;
    }
    const series: Ser[] = [];
    let current: Ser | null = null;
    let kind: 'bar' | 'line' | 'pie' | 'area' | 'scatter' | 'radar' | null = null;
    let horizontal = false;
    let stacked = false;
    let percent = false;
    let gap = 150;
    let overlap = 0;
    let donut = 0;
    let legend: string | null = null;
    let title: string | null = null;
    let axisTitles: { cat?: string; val?: string } = {};
    let depth = 0;
    let seriesDepth = -1;
    let textDepth = -1;
    let textValue = '';
    let textLink = 0;
    let formatPoint: number | null = null;
    let formatSeries = -1;
    let cacheIndex = 0;
    let axisCount = 0;
    let axisGrid = false;
    // Files from before 2007 have only their palette to go by. Newer ones say more, or leave the color to the theme.
    let newLooks = false;
    let areaFor: 'plot' | 'chart' | null = 'chart';
    let plotFill: string | null = null;
    let chartFill: string | null = null;
    const hexOf = (d: Uint8Array, at: number): string => hex([d[at], d[at + 1], d[at + 2]]);
    for (const r of list) {
      const d = r.data;
      switch (r.id) {
        case 0x1033:
          depth++;
          break;
        case 0x1034:
          depth--;
          if (depth < seriesDepth) {
            current = null;
            seriesDepth = -1;
          }
          if (depth < textDepth) {
            if (textLink === 1) title = textValue;
            else if (textLink === 2) axisTitles.val = textValue;
            else if (textLink === 3) axisTitles.cat = textValue;
            textDepth = -1;
            textValue = '';
            textLink = 0;
          }
          break;
        case 0x1003:
          current = { cachedVal: new Map(), cachedCat: new Map() };
          series.push(current);
          seriesDepth = depth + 1;
          break;
        case 0x1051: {
          const ref = this.refList(d.subarray(8, 8 + u16(d, 6)));
          if (current && ref) {
            if (d[0] === 0) current.titleRef = ref;
            else if (d[0] === 1) current.values = ref;
            else if (d[0] === 2) current.categories = ref;
          }
          break;
        }
        case 0x100d: {
          const n = d[2];
          const v = this.biff8 ? (d[3] & 1 ? utf16(d.subarray(4, 4 + n * 2)) : latin1(d.subarray(4, 4 + n))) : ansi(d.subarray(3, 3 + n));
          if (textDepth >= 0) textValue = v;
          else if (current) current.title = v;
          break;
        }
        case 0x1025:
          textDepth = depth + 1;
          break;
        case 0x1027:
          textLink = u16(d, 0);
          break;
        case 0x1006:
          formatPoint = u16(d, 0);
          formatSeries = u16(d, 2);
          break;
        case 0x08a4: {
          const size = u32(d, 20);
          const target = current;
          if (target && formatPoint === 0xffff && size) {
            const inner = /<[ac]:spPr[\s\S]*<\/[ac]:spPr>/.exec(new TextDecoder().decode(d.subarray(24, 24 + size)))?.[0];
            if (inner) target.shape = inner;
            newLooks = true;
          }
          break;
        }
        case 0x1009: {
          const target = current;
          if (target && formatPoint === 0xffff) target.marker = u16(d, 8);
          break;
        }
        case 0x105d: {
          const target = current;
          if (target && formatPoint === 0xffff) target.smooth = !!(u16(d, 0) & 1);
          break;
        }
        case 0x101d:
          axisCount++;
          break;
        case 0x1021:
          if (u16(d, 0) === 1) axisGrid = true;
          break;
        case 0x1035:
          areaFor = 'plot';
          break;
        case 0x100a: {
          const target = current ?? series[formatSeries];
          const flags = u16(d, 10);
          if (!current && areaFor) {
            const value = flags & 1 ? null : u16(d, 8) === 0 ? 'none' : hexOf(d, 0);
            if (areaFor === 'plot') plotFill = value ?? (newLooks ? null : 'C0C0C0');
            else chartFill = value;
            areaFor = null;
            break;
          }
          if (target && formatPoint === 0xffff && !(flags & 1)) target.fill = u16(d, 8) === 0 ? 'none' : hexOf(d, 0);
          break;
        }
        case 0x1007: {
          const target = current ?? series[formatSeries];
          const flags = u16(d, 8);
          if (target && formatPoint === 0xffff && !(flags & 1)) target.line = u16(d, 4) === 5 ? 'none' : hexOf(d, 0);
          break;
        }
        case 0x1017:
          kind ??= 'bar';
          overlap = i16(d, 0);
          gap = u16(d, 2);
          horizontal = !!(u16(d, 4) & 1);
          stacked = !!(u16(d, 4) & 2);
          percent = !!(u16(d, 4) & 4);
          break;
        case 0x1018:
          kind ??= 'line';
          stacked = !!(u16(d, 0) & 1);
          percent = !!(u16(d, 0) & 2);
          break;
        case 0x1019:
          kind ??= 'pie';
          donut = u16(d, 2);
          break;
        case 0x101a:
          kind ??= 'area';
          stacked = !!(u16(d, 0) & 1);
          percent = !!(u16(d, 0) & 2);
          break;
        case 0x101b:
          kind ??= 'scatter';
          break;
        case 0x103e:
        case 0x1040:
          kind ??= 'radar';
          break;
        case 0x1015: {
          const pos = d[16];
          legend = pos === 0 ? 'b' : pos === 1 ? 'tr' : pos === 2 ? 't' : pos === 4 ? 'l' : 'r';
          break;
        }
        case 0x1065:
          cacheIndex = u16(d, 0);
          break;
        case 0x0203: {
          const s = series[u16(d, 2)];
          if (s && cacheIndex === 1) s.cachedVal.set(u16(d, 0), float64(d, 6));
          break;
        }
        case 0x0204: {
          const s = series[u16(d, 2)];
          const n = u16(d, 6);
          if (s && cacheIndex === 2) s.cachedCat.set(u16(d, 0), this.biff8 ? (d[8] & 1 ? utf16(d.subarray(9, 9 + n * 2)) : latin1(d.subarray(9, 9 + n))) : ansi(d.subarray(8, 8 + n)));
          break;
        }
        default:
          break;
      }
    }
    if (!kind || !series.length) {
      this.notes.add('A chart of a kind this does not read was left out.');
      return null;
    }
    const fillOf = (s: Ser, i: number): string => {
      if (s.shape) return s.shape;
      let out = '';
      // Left automatic in an old file, a series takes the next of the palette's chart colors.
      if (!newLooks && !s.fill && kind !== 'pie') {
        const auto = this.palette[(kind === 'line' || kind === 'scatter' ? 32 : 24) + (i % 8)];
        if (kind === 'line' || kind === 'scatter') s.line ??= auto;
        else s.fill = auto;
      }
      if (s.fill === 'none') out += '<a:noFill/>';
      else if (s.fill) out += `<a:solidFill><a:srgbClr val="${s.fill}"/></a:solidFill>`;
      if (s.line === 'none') out += '<a:ln><a:noFill/></a:ln>';
      else if (s.line) out += `<a:ln><a:solidFill><a:srgbClr val="${s.line}"/></a:solidFill></a:ln>`;
      return out ? `<c:spPr>${out}</c:spPr>` : '';
    };
    const cats = (s: Ser): string => {
      if (s.categories) return `<c:cat><c:strRef><c:f>${esc(s.categories)}</c:f></c:strRef></c:cat>`;
      if (s.cachedCat.size) return `<c:cat><c:strLit><c:ptCount val="${s.cachedCat.size}"/>${[...s.cachedCat].map(([i, v]) => `<c:pt idx="${i}"><c:v>${esc(v)}</c:v></c:pt>`).join('')}</c:strLit></c:cat>`;
      return '';
    };
    const vals = (s: Ser, tag: string): string => {
      if (s.values) return `<c:${tag}><c:numRef><c:f>${esc(s.values)}</c:f></c:numRef></c:${tag}>`;
      return `<c:${tag}><c:numLit><c:ptCount val="${s.cachedVal.size}"/>${[...s.cachedVal].map(([i, v]) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('')}</c:numLit></c:${tag}>`;
    };
    const serXml = series.map((s, i) => {
      const tx = s.title ? `<c:tx><c:v>${esc(s.title)}</c:v></c:tx>` : s.titleRef ? `<c:tx><c:strRef><c:f>${esc(s.titleRef)}</c:f></c:strRef></c:tx>` : '';
      const head = `<c:idx val="${i}"/><c:order val="${i}"/>${tx}${fillOf(s, i)}`;
      if (kind === 'scatter') return `<c:ser>${head}${s.categories ? `<c:xVal><c:numRef><c:f>${esc(s.categories)}</c:f></c:numRef></c:xVal>` : ''}${vals(s, 'yVal')}</c:ser>`;
      const line = kind === 'line' ? `${s.marker === 0 ? '<c:marker><c:symbol val="none"/></c:marker>' : ''}` : '';
      return `<c:ser>${head}${line}${cats(s)}${vals(s, 'val')}${kind === 'line' && s.smooth ? '<c:smooth val="1"/>' : ''}</c:ser>`;
    }).join('');
    const grouping = percent ? 'percentStacked' : stacked ? 'stacked' : kind === 'bar' ? 'clustered' : 'standard';
    let group: string;
    const axes = '<c:axId val="1"/><c:axId val="2"/>';
    switch (kind) {
      case 'bar':
        group = `<c:barChart><c:barDir val="${horizontal ? 'bar' : 'col'}"/><c:grouping val="${grouping}"/>${serXml}<c:gapWidth val="${gap}"/><c:overlap val="${overlap}"/>${axes}</c:barChart>`;
        break;
      case 'line':
        group = `<c:lineChart><c:grouping val="${grouping}"/>${serXml}<c:marker val="1"/>${axes}</c:lineChart>`;
        break;
      case 'area':
        group = `<c:areaChart><c:grouping val="${grouping}"/>${serXml}${axes}</c:areaChart>`;
        break;
      case 'scatter':
        group = `<c:scatterChart><c:scatterStyle val="lineMarker"/>${serXml}${axes}</c:scatterChart>`;
        break;
      case 'radar':
        group = `<c:radarChart><c:radarStyle val="marker"/>${serXml}${axes}</c:radarChart>`;
        break;
      default:
        group = donut ? `<c:doughnutChart><c:varyColors val="1"/>${serXml}<c:holeSize val="${donut}"/></c:doughnutChart>` : `<c:pieChart><c:varyColors val="1"/>${serXml}</c:pieChart>`;
    }
    const axisTitle = (t: string | undefined): string => (t ? `<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>${esc(t)}</a:t></a:r></a:p></c:rich></c:tx></c:title>` : '');
    // Axes a chart had taken away have no records at all, though their gridlines may.
    const gone = axisCount === 0 ? '1' : '0';
    const grid = axisGrid ? '<c:majorGridlines/>' : '';
    const axesXml = kind === 'pie'
      ? ''
      : kind === 'scatter'
        ? `<c:valAx><c:axId val="1"/><c:scaling/><c:delete val="${gone}"/><c:axPos val="b"/>${axisTitle(axisTitles.cat)}<c:tickLblPos val="nextTo"/><c:crossAx val="2"/></c:valAx><c:valAx><c:axId val="2"/><c:scaling/><c:delete val="${gone}"/><c:axPos val="l"/>${grid}${axisTitle(axisTitles.val)}<c:tickLblPos val="nextTo"/><c:crossAx val="1"/></c:valAx>`
        : `<c:catAx><c:axId val="1"/><c:scaling/><c:delete val="${gone}"/><c:axPos val="${horizontal ? 'l' : 'b'}"/>${axisTitle(axisTitles.cat)}<c:tickLblPos val="nextTo"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:scaling/><c:delete val="${gone}"/><c:axPos val="${horizontal ? 'b' : 'l'}"/>${grid}${axisTitle(axisTitles.val)}<c:tickLblPos val="nextTo"/><c:crossAx val="1"/></c:valAx>`;
    const titleXml = title ? `<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>${esc(title)}</a:t></a:r></a:p></c:rich></c:tx></c:title>` : '<c:autoTitleDeleted val="1"/>';
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><c:roundedCorners val="0"/><c:chart>${titleXml}<c:plotArea><c:layout/>${group}${axesXml}${plotFill ? `<c:spPr>${plotFill === 'none' ? '<a:noFill/>' : `<a:solidFill><a:srgbClr val="${plotFill}"/></a:solidFill>`}</c:spPr>` : ''}</c:plotArea>${legend ? `<c:legend><c:legendPos val="${legend}"/></c:legend>` : ''}<c:plotVisOnly val="1"/></c:chart>${chartFill ? `<c:spPr>${chartFill === 'none' ? '<a:noFill/>' : `<a:solidFill><a:srgbClr val="${chartFill}"/></a:solidFill>`}</c:spPr>` : ''}</c:chartSpace>`;
  }

  private sheetXml(s: SheetLayout, drawingRel: boolean): string {
    const rows = [...new Set([...s.cells.keys(), ...s.rows.keys()])].sort((a, b) => a - b);
    let data = '';
    let lastRow = 0;
    let lastCol = 0;
    for (const row of rows) {
      const info = s.rows.get(row);
      const cells = s.cells.get(row);
      if (!cells && !info?.height && !info?.hidden) continue;
      const attrs = [`r="${row + 1}"`, info?.height !== undefined ? `ht="${info.height}" customHeight="1"` : '', info?.hidden ? 'hidden="1"' : ''].filter(Boolean).join(' ');
      const sorted = cells ? [...cells.entries()].sort((a, b) => a[0] - b[0]) : [];
      if (sorted.length) lastCol = Math.max(lastCol, sorted[sorted.length - 1][0]);
      lastRow = Math.max(lastRow, row);
      data += `<row ${attrs}>${sorted.map((c) => c[1]).join('')}</row>`;
    }
    const sheetPr = s.fit ? '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>' : '';
    const format = `<sheetFormatPr defaultRowHeight="${s.defaultHeight}"${s.defaultWidth ? ` baseColWidth="${s.defaultWidth}"` : ''}/>`;
    const print = s.gridlines || s.headings || s.hCenter || s.vCenter ? `<printOptions${s.gridlines ? ' gridLines="1"' : ''}${s.headings ? ' headings="1"' : ''}${s.hCenter ? ' horizontalCentered="1"' : ''}${s.vCenter ? ' verticalCentered="1"' : ''}/>` : '';
    const m = s.margins;
    const breaks = (tag: string, list: number[]): string => (list.length ? `<${tag} count="${list.length}" manualBreakCount="${list.length}">${list.map((b) => `<brk id="${b}" max="${tag === 'rowBreaks' ? 16383 : 1048575}" man="1"/>`).join('')}</${tag}>` : '');
    const headers = s.header || s.footer ? `<headerFooter>${s.header ? `<oddHeader>${esc(s.header)}</oddHeader>` : ''}${s.footer ? `<oddFooter>${esc(s.footer)}</oddFooter>` : ''}</headerFooter>` : '';
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${sheetPr}<dimension ref="A1:${columnName(lastCol)}${lastRow + 1}"/>${format}${s.columns.length ? `<cols>${s.columns.join('')}</cols>` : ''}<sheetData>${data}</sheetData>${s.merges.length ? `<mergeCells count="${s.merges.length}">${s.merges.map((r) => `<mergeCell ref="${r}"/>`).join('')}</mergeCells>` : ''}${print}<pageMargins left="${m.left}" right="${m.right}" top="${m.top}" bottom="${m.bottom}" header="${m.header}" footer="${m.footer}"/>${s.setup ? `<pageSetup ${s.setup}/>` : ''}${headers}${breaks('rowBreaks', s.rowBreaks)}${breaks('colBreaks', s.colBreaks)}${drawingRel ? '<drawing r:id="rId1"/>' : ''}</worksheet>`;
  }

  build(): { files: Record<string, Uint8Array>; notes: string[] } {
    const first = recordsWithin(this.book, 0);
    if (!first[0] || (first[0].id & 0xff) !== 0x09) throw new Error('This Excel workbook is damaged and cannot be read');
    this.biff8 = u16(first[0].data, 0) === 0x0600;
    this.readGlobals(first);
    this.printNames(first);
    const sheets: string[] = [];
    const workbookRels: string[] = [];
    let n = 0;
    const hidden = this.bound.filter((b) => b.kind === 0 && b.state !== 'visible').length;
    if (hidden) this.notes.add(`${hidden} hidden ${hidden === 1 ? 'sheet was' : 'sheets were'} left out.`);
    for (const b of this.bound) {
      if (b.kind !== 0 || b.at >= this.book.length) continue;
      n++;
      const layout = this.readSheet(b.at);
      const drawing = this.drawingPart(layout);
      this.files[`xl/worksheets/sheet${n}.xml`] = encode(this.sheetXml(layout, !!drawing));
      if (drawing) this.files[`xl/worksheets/_rels/sheet${n}.xml.rels`] = encode(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/${drawing}"/></Relationships>`);
      sheets.push(`<sheet name="${esc(b.name)}" sheetId="${n}"${b.state !== 'visible' ? ` state="${b.state}"` : ''} r:id="rId${n + 1}"/>`);
      workbookRels.push(`<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${n}.xml"/>`);
    }
    const numFmts = [...this.formats].map(([id, code]) => `<numFmt numFmtId="${id}" formatCode="${esc(code)}"/>`).join('');
    this.files['xl/styles.xml'] = encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${numFmts ? `<numFmts count="${this.formats.size}">${numFmts}</numFmts>` : ''}<fonts count="${this.fonts.length}">${this.fonts.join('')}</fonts><fills count="${this.fills.length}">${this.fills.join('')}</fills><borders count="${this.borders.length}">${this.borders.join('')}</borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${this.xfs.length}">${this.xfs.join('')}</cellXfs></styleSheet>`);
    this.files['xl/workbook.xml'] = encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${this.date1904 ? '<workbookPr date1904="1"/>' : ''}<sheets>${sheets.join('')}</sheets>${this.names.length ? `<definedNames>${this.names.join('')}</definedNames>` : ''}</workbook>`);
    this.files['xl/theme/theme1.xml'] = this.themeXml ?? encode(DEFAULT_THEME);
    this.files['xl/_rels/workbook.xml.rels'] = encode(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rIdTheme" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>${workbookRels.join('')}</Relationships>`);
    this.files['[Content_Types].xml'] = encode('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>');
    this.files['_rels/.rels'] = encode('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
    return { files: this.files, notes: [...this.notes] };
  }
}

/** The theme Excel files have when they name none: Office's of 2007. */
const DEFAULT_THEME = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F497D"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2><a:accent1><a:srgbClr val="4F81BD"/></a:accent1><a:accent2><a:srgbClr val="C0504D"/></a:accent2><a:accent3><a:srgbClr val="9BBB59"/></a:accent3><a:accent4><a:srgbClr val="8064A2"/></a:accent4><a:accent5><a:srgbClr val="4BACC6"/></a:accent5><a:accent6><a:srgbClr val="F79646"/></a:accent6><a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink></a:clrScheme><a:fontScheme name="Office"><a:majorFont><a:latin typeface="Cambria"/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme><a:fmtScheme name="Office"><a:fillStyleLst/><a:lnStyleLst/><a:effectStyleLst/><a:bgFillStyleLst/></a:fmtScheme></a:themeElements></a:theme>`;

/** A theme's colors in the order cell formats number them: light before dark in each pair. */
function themeListOf(xml: string): string[] | null {
  const pick = (name: string): string | undefined => {
    const m = new RegExp(`<a:${name}>\\s*<a:(?:srgbClr val|sysClr[^>]*lastClr)="([0-9A-Fa-f]{6})"`).exec(xml);
    return m?.[1].toUpperCase();
  };
  const list = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'].map(pick);
  return list.every(Boolean) ? (list as string[]) : null;
}

const ERRORS: Record<number, string> = { 0x00: '#NULL!', 0x07: '#DIV/0!', 0x0f: '#VALUE!', 0x17: '#REF!', 0x1d: '#NAME?', 0x24: '#NUM!', 0x2a: '#N/A' };

function recordsWithin(stream: Uint8Array, start: number): Rec[] {
  // Stops at this stream's end: a chart's inner end is taken care of where it is read.
  const out: Rec[] = [];
  let at = start;
  let depth = 0;
  while (at + 4 <= stream.length) {
    const id = u16(stream, at);
    const len = u16(stream, at + 2);
    out.push({ id, data: stream.subarray(at + 4, at + 4 + len) });
    at += 4 + len;
    if (id === 0x0809) depth++;
    if (id === 0x000a && --depth <= 0) break;
  }
  return out;
}

function blipFile(source: Uint8Array, at: number): Uint8Array | null {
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

const rk = (v: number): number => {
  const scale = v & 1 ? 100 : 1;
  if (v & 2) return (v >> 2) / scale;
  const b = new ArrayBuffer(8);
  new DataView(b).setUint32(4, (v & 0xfffffffc) >>> 0, true);
  return new DataView(b).getFloat64(0, true) / scale;
};

function readSst(chunks: Uint8Array[]): string[] {
  let ci = 0;
  let at = 8;
  const unique = chunks[0].length >= 8 ? u32(chunks[0], 4) : 0;
  const out: string[] = [];
  const need = (n: number): void => {
    while (at + n > (chunks[ci]?.length ?? 0) && ci < chunks.length - 1 && at >= chunks[ci].length) {
      ci++;
      at = 0;
    }
  };
  const skip = (n: number): void => {
    let left = n;
    while (left > 0 && ci < chunks.length) {
      const here = Math.min(left, chunks[ci].length - at);
      at += here;
      left -= here;
      if (left > 0) {
        ci++;
        at = 0;
      }
    }
  };
  for (let i = 0; i < unique && ci < chunks.length; i++) {
    need(3);
    if (!chunks[ci] || at + 3 > chunks[ci].length) break;
    const count = u16(chunks[ci], at);
    const flags = chunks[ci][at + 2];
    at += 3;
    let runs = 0;
    let ext = 0;
    if (flags & 8) {
      need(2);
      runs = u16(chunks[ci], at);
      at += 2;
    }
    if (flags & 4) {
      need(4);
      ext = u32(chunks[ci], at);
      at += 4;
    }
    let wide = (flags & 1) !== 0;
    let left = count;
    let s = '';
    while (left > 0) {
      if (at >= chunks[ci].length) {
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

/** A .xls workbook stream as a .xlsx file's bytes. */
export function xlsAsXlsx(book: Uint8Array): { bytes: Uint8Array; notes: string[] } {
  const { files, notes } = new BookWriter(book).build();
  return { bytes: zipSync(files, { level: 0 }), notes };
}

void records;
