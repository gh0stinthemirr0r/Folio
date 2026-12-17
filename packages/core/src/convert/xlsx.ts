/**
 * Excel to PDF, as Excel prints: its column widths, row heights, fonts, fills and borders, its print areas,
 * titles, headers and footers, and its tables, conditional formats, charts and pictures, down the page and
 * then across. Formulas show the value Excel stored, and those with none are worked out here.
 */
import { unzipSync } from 'fflate';
import { PdfDocument } from '../document';
import { N, PdfDict, Str, formatNumber as fmt } from '../objects';
import { pagesOf } from '../pages';
import { XmlNode, localName, xmlChild, xmlChildren, xmlDescend, xmlText } from '../xml';
import { FontHandle, fontsOf } from '../fonts/embed';
import { addFontResource } from '../edit/stamping';
import { hexString } from '../annots/appearance';
import { builtInNumberFormat } from './legacy';
import { ShownValue, formatCellValue, generalNumber } from './numfmt';
import { FormulaRange, FormulaScalar, evaluateFormula, evaluateToScalar, parseCellRef, shiftFormula } from './formula';
import { alternateBranch, Box, DrawContext, DrawingReader, EMU, OfficePackage, Part, Rgb, Theme, fromHsl, readTheme, toHsl, withBox } from './drawingml';
import { drawChart } from './chart';
import { drawChartEx, isChartEx } from './chartex';

export { evaluateFormula, parseCellRef, shiftFormula } from './formula';

interface FontStyle {
  id: number;
  family: string;
  size: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  color: Rgb;
  /** Whether a color was named at all, since a table's color yields only to one that was. */
  colored: boolean;
  script?: string;
}

interface BorderEdge {
  color: Rgb;
  width: number;
  dash?: string;
  double?: boolean;
}

interface Borders {
  left?: BorderEdge;
  right?: BorderEdge;
  top?: BorderEdge;
  bottom?: BorderEdge;
  horizontal?: BorderEdge;
  vertical?: BorderEdge;
  diagonal?: BorderEdge;
  up?: boolean;
  down?: boolean;
}

interface CellStyle {
  numFmt: number;
  font: FontStyle;
  fill?: Rgb;
  border: Borders;
  hAlign?: string;
  vAlign?: string;
  wrap: boolean;
  indent: number;
  rotation: number;
  shrink: boolean;
}

interface RichRun {
  text: string;
  font?: Partial<FontStyle>;
}

interface Cell {
  value: FormulaScalar;
  isError: boolean;
  style: number;
  runs?: RichRun[];
  shown: ShownValue;
  /** A value kept in the file, which stands unless there is reason to work it out again. */
  stored: boolean;
}

/** A differential format, as conditional formats and table styles give them. */
interface Dxf {
  font?: { bold?: boolean; italic?: boolean; underline?: boolean; strike?: boolean; color?: Rgb };
  fill?: Rgb;
  border?: Borders;
  numFmt?: string;
}

interface Rect {
  c0: number;
  r0: number;
  c1: number;
  r1: number;
}

interface CfRule {
  type: string;
  dxf?: Dxf;
  priority: number;
  stop: boolean;
  operator?: string;
  formulas: string[];
  node: XmlNode;
}

interface CfBlock {
  ranges: Rect[];
  rules: CfRule[];
}

interface TableInfo {
  rect: Rect;
  header: number;
  totals: number;
  look: TableLook | null;
  firstColumn: boolean;
  lastColumn: boolean;
  rowStripes: boolean;
  columnStripes: boolean;
}

interface TablePart {
  fill?: Rgb;
  color?: Rgb;
  bold?: boolean;
  italic?: boolean;
  border?: Borders;
}

interface TableLook {
  whole?: TablePart;
  header?: TablePart;
  totals?: TablePart;
  stripe1?: TablePart;
  stripe2?: TablePart;
  column1?: TablePart;
  column2?: TablePart;
  firstColumn?: TablePart;
  lastColumn?: TablePart;
}

interface Sheet {
  name: string;
  index: number;
  part: Part;
  cells: Map<string, Cell>;
  formulas: Map<string, string>;
  colWidths: Map<number, number>;
  hiddenCols: Set<number>;
  rowHeights: Map<number, number>;
  hiddenRows: Set<number>;
  defaultRowHeight: number;
  customRowHeight: boolean;
  showZeros: boolean;
  defaultColWidth?: number;
  baseColWidth: number;
  merges: Rect[];
  rows: number;
  cols: number;
  setup: SheetSetup;
  tables: TableInfo[];
  conditions: CfBlock[];
  links: Array<{ rect: Rect; uri: string }>;
  headerFooter?: XmlNode;
  drawing?: Part | null;
  rowBreaks: Set<number>;
  colBreaks: Set<number>;
}

export interface SheetSetup {
  landscape: boolean;
  paper?: [number, number];
  margins: { left: number; right: number; top: number; bottom: number; header: number; footer: number };
  fit: boolean;
  fitToWidth: number;
  fitToHeight: number;
  gridLines: boolean;
  scale: number;
  centerH: boolean;
  centerV: boolean;
  overThenDown: boolean;
  firstPage?: number;
}

const PAPER: Record<number, [number, number]> = { 1: [612, 792], 3: [792, 1224], 4: [1224, 792], 5: [612, 1008], 6: [396, 612], 7: [522, 756], 8: [842, 1191], 9: [595, 842], 11: [420, 595], 12: [729, 1032], 13: [516, 729] };

const INDEXED = '000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF 000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF 800000 008000 000080 808000 800080 008080 C0C0C0 808080 9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC CCCCFF 000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF 00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF FFCC99 3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696 003366 339966 003300 333300 993300 993366 333399 333333'.split(' ');

const hex = (h: string): Rgb => {
  const v = parseInt(h.slice(-6), 16);
  return [(v >> 16) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
};

/** A cell's tint works on lightness alone. */
function tinted(c: Rgb, tint: number): Rgb {
  if (!tint) return c;
  const [h, s, l] = toHsl(c);
  return fromHsl(h, s, tint < 0 ? l * (1 + tint) : l * (1 - tint) + tint);
}

const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

const rectOf = (ref: string): Rect | null => {
  const [a, b] = ref.replace(/\$/g, '').split(':');
  const p = parseCellRef(a);
  const q = parseCellRef(b ?? a);
  return p && q ? { c0: Math.min(p.col, q.col), r0: Math.min(p.row, q.row), c1: Math.max(p.col, q.col), r1: Math.max(p.row, q.row) } : null;
};

const inRect = (r: Rect, c: number, row: number): boolean => c >= r.c0 && c <= r.c1 && row >= r.r0 && row <= r.r1;

const key = (c: number, r: number): string => `${c},${r}`;

const BLANK: ShownValue = { text: '' };

/**
 * Excel lays a sheet out again for the printer, in units of 1/600 inch, which makes rows and columns a little
 * different from the screen. These are what a real copy printed for common default fonts, as the height of a
 * row and the height the same row has on screen. Other fonts are worked out by the rule these follow.
 */
const PRINTED_ROWS: Record<string, [number, number]> = {
  'calibri 11': [14.52, 15],
  'aptos narrow 11': [15.24, 15],
  'calibri 12': [15.6, 15.75],
  'calibri 10': [13.1, 12.75],
  'arial 10': [12.35, 12.75],
  'arial 11': [13.67, 14.25],
  'times new roman 11': [13.9, 15],
  'cambria 11': [13.8, 14.25],
  'gill sans mt 11': [16.55, 17.25],
  'tahoma 10': [12.95, 12.75],
  'verdana 10': [12.95, 12.75],
  'book antiqua 11': [14.4, 16.5],
};

/** Widths of a digit and heights of a line, as shares of the size, for when a stand-in font is all there is. */
const FONT_SHARES: Record<string, { digit: number; line: number }> = {
  calibri: { digit: 0.5068, line: 1.2207 },
  cambria: { digit: 0.5547, line: 1.1724 },
  arial: { digit: 0.5562, line: 1.1499 },
  'times new roman': { digit: 0.5, line: 1.1499 },
  'courier new': { digit: 0.6001, line: 1.1328 },
  tahoma: { digit: 0.5459, line: 1.2069 },
  verdana: { digit: 0.6357, line: 1.2153 },
};

class XlsxReader {
  private readonly pkg: OfficePackage;
  private dr!: DrawingReader;
  private doc!: PdfDocument;
  private shared: Array<{ text: string; runs?: RichRun[] }> = [];
  private styles: CellStyle[] = [];
  private dxfs: Dxf[] = [];
  private customFormats = new Map<number, string>();
  private customTables = new Map<string, TableLook>();
  private indexed: string[] = INDEXED;
  private theme: Rgb[] = [];
  private drawingTheme!: Theme;
  private date1904 = false;
  private fullCalc = false;
  private sheets: Sheet[] = [];
  private names = new Map<string, string>();
  private printAreas = new Map<number, string>();
  private printTitles = new Map<number, string>();
  /** The width of a digit in the workbook's default font, which column widths are counted in, as printed and on screen. */
  private digit = 5.64;
  private screenDigit = 7;
  /** A row in the default font as printed, and what stored heights are scaled by to match. */
  private printedRow = 14.52;
  private rowFactor = 0.968;
  private defaultFont: FontStyle = { id: 0, family: 'Helvetica', size: 11, bold: false, italic: false, underline: false, strike: false, color: [0, 0, 0], colored: false };
  private pageJobs: Array<{ sheet: Sheet; page: PdfDict; width: number; height: number; number: number; first: boolean }> = [];

  constructor(bytes: Uint8Array) {
    this.pkg = new OfficePackage(unzipSync(bytes));
  }

  private get notes(): Set<string> {
    return this.dr.notes;
  }

  private colorOf(n: XmlNode | undefined): Rgb | undefined {
    if (!n) return undefined;
    const tint = Number(n.attrs.tint ?? 0);
    if (n.attrs.rgb) return tinted(hex(n.attrs.rgb), tint);
    if (n.attrs.theme !== undefined) {
      const c = this.theme[Number(n.attrs.theme)];
      return c ? tinted(c, tint) : undefined;
    }
    if (n.attrs.indexed !== undefined) {
      const i = Number(n.attrs.indexed);
      if (i === 64) return [0, 0, 0];
      if (i === 65) return undefined;
      const h = this.indexed[i];
      return h ? tinted(hex(h), tint) : undefined;
    }
    return undefined;
  }

  private readTheme(): void {
    const file = Object.keys(this.pkg.zip).find((k) => /^xl\/theme\/theme\d*\.xml$/.test(k));
    const part = file ? this.pkg.part(file) : null;
    this.drawingTheme = readTheme(part);
    // The file lists dark first, and cell colors count from light first.
    const order = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];
    this.theme = order.map((name) => this.drawingTheme.colors.get(name) ?? [0, 0, 0]);
  }

  private fontOf(f: XmlNode, id: number): FontStyle {
    const flag = (name: string): boolean => {
      const c = xmlChild(f, name);
      return !!c && c.attrs.val !== '0' && c.attrs.val !== 'false';
    };
    const color = this.colorOf(xmlChild(f, 'color'));
    const u = xmlChild(f, 'u');
    return {
      id,
      family: xmlChild(f, 'name')?.attrs.val ?? xmlChild(f, 'rFont')?.attrs.val ?? this.defaultFont.family,
      size: Number(xmlChild(f, 'sz')?.attrs.val ?? this.defaultFont.size),
      bold: flag('b'),
      italic: flag('i'),
      underline: !!u && u.attrs.val !== 'none',
      strike: flag('strike'),
      color: color ?? [0, 0, 0],
      colored: !!color,
      script: xmlChild(f, 'vertAlign')?.attrs.val,
    };
  }

  private bordersOf(b: XmlNode): Borders {
    const edge = (side: string): BorderEdge | undefined => {
      const e = xmlChild(b, side);
      const style = e?.attrs.style;
      if (!e || !style || style === 'none') return undefined;
      const width = /^medium/i.test(style) ? 1 : style === 'thick' ? 1.5 : style === 'hair' ? 0.25 : style === 'double' ? 0.5 : 0.5;
      return { color: this.colorOf(xmlChild(e, 'color')) ?? [0, 0, 0], width, dash: /dash|dot/i.test(style) ? style : undefined, double: style === 'double' };
    };
    return { left: edge('left'), right: edge('right'), top: edge('top'), bottom: edge('bottom'), horizontal: edge('horizontal'), vertical: edge('vertical'), diagonal: edge('diagonal'), up: b.attrs.diagonalUp === '1', down: b.attrs.diagonalDown === '1' };
  }

  private fillOf(f: XmlNode, dxf = false): Rgb | undefined {
    const p = xmlChild(f, 'patternFill');
    if (p) {
      const type = p.attrs.patternType;
      if (type === 'none') return undefined;
      const fg = this.colorOf(xmlChild(p, 'fgColor'));
      const bg = this.colorOf(xmlChild(p, 'bgColor'));
      // In a differential format, a solid fill's color is the one called background.
      if (dxf && (!type || type === 'solid')) return bg ?? fg;
      if (!type) return undefined;
      if (type === 'solid') return fg ?? bg;
      const share: Record<string, number> = { gray125: 0.125, gray0625: 0.0625, lightGray: 0.25, mediumGray: 0.5, darkGray: 0.75 };
      return mix(bg ?? [1, 1, 1], fg ?? [0, 0, 0], share[type] ?? 0.4);
    }
    const g = xmlChild(f, 'gradientFill');
    if (g) {
      const stops = xmlChildren(g, 'stop').map((s) => this.colorOf(xmlChild(s, 'color'))).filter((c): c is Rgb => !!c);
      if (stops.length) return mix(stops[0], stops[stops.length - 1], 0.5);
    }
    return undefined;
  }

  private readStyles(): void {
    const plain: CellStyle = { numFmt: 0, font: this.defaultFont, border: {}, wrap: false, indent: 0, rotation: 0, shrink: false };
    const part = this.pkg.part('xl/styles.xml');
    if (!part) {
      this.styles = [plain];
      return;
    }
    const root = part.root;
    const colors = xmlChild(root, 'colors');
    const palette = colors ? xmlChild(colors, 'indexedColors') : undefined;
    if (palette) this.indexed = xmlChildren(palette, 'rgbColor').map((c) => c.attrs.rgb ?? '000000');
    const numFmts = xmlChild(root, 'numFmts');
    for (const f of numFmts ? xmlChildren(numFmts, 'numFmt') : []) this.customFormats.set(Number(f.attrs.numFmtId), f.attrs.formatCode ?? '');
    const fontsNode = xmlChild(root, 'fonts');
    const fonts = (fontsNode ? xmlChildren(fontsNode, 'font') : []).map((f, i) => this.fontOf(f, i));
    if (fonts[0]) this.defaultFont = fonts[0];
    const fillsNode = xmlChild(root, 'fills');
    const fills = (fillsNode ? xmlChildren(fillsNode, 'fill') : []).map((f) => this.fillOf(f));
    const bordersNode = xmlChild(root, 'borders');
    const borders = (bordersNode ? xmlChildren(bordersNode, 'border') : []).map((b) => this.bordersOf(b));
    const xfs = xmlChild(root, 'cellXfs');
    this.styles = (xfs ? xmlChildren(xfs, 'xf') : []).map((x) => {
      const a = xmlChild(x, 'alignment');
      return {
        numFmt: Number(x.attrs.numFmtId ?? 0),
        font: fonts[Number(x.attrs.fontId ?? 0)] ?? this.defaultFont,
        fill: fills[Number(x.attrs.fillId ?? 0)],
        border: borders[Number(x.attrs.borderId ?? 0)] ?? {},
        hAlign: a?.attrs.horizontal,
        vAlign: a?.attrs.vertical,
        wrap: a?.attrs.wrapText === '1' || a?.attrs.wrapText === 'true',
        indent: Number(a?.attrs.indent ?? 0),
        rotation: Number(a?.attrs.textRotation ?? 0),
        shrink: a?.attrs.shrinkToFit === '1',
      };
    });
    if (!this.styles.length) this.styles = [plain];
    const dxfNode = xmlChild(root, 'dxfs');
    this.dxfs = (dxfNode ? xmlChildren(dxfNode, 'dxf') : []).map((d) => {
      const out: Dxf = {};
      const font = xmlChild(d, 'font');
      if (font) {
        const flag = (name: string): boolean | undefined => {
          const c = xmlChild(font, name);
          return c ? c.attrs.val !== '0' && c.attrs.val !== 'false' : undefined;
        };
        out.font = { bold: flag('b'), italic: flag('i'), strike: flag('strike'), underline: xmlChild(font, 'u') ? xmlChild(font, 'u')!.attrs.val !== 'none' : undefined, color: this.colorOf(xmlChild(font, 'color')) };
      }
      const fill = xmlChild(d, 'fill');
      if (fill) out.fill = this.fillOf(fill, true);
      const border = xmlChild(d, 'border');
      if (border) out.border = this.bordersOf(border);
      const nf = xmlChild(d, 'numFmt');
      if (nf?.attrs.formatCode) out.numFmt = nf.attrs.formatCode;
      return out;
    });
    const tableStyles = xmlChild(root, 'tableStyles');
    for (const t of tableStyles ? xmlChildren(tableStyles, 'tableStyle') : []) {
      const look: TableLook = {};
      for (const e of xmlChildren(t, 'tableStyleElement')) {
        const dxf = this.dxfs[Number(e.attrs.dxfId ?? -1)];
        if (!dxf) continue;
        const piece: TablePart = { fill: dxf.fill, color: dxf.font?.color, bold: dxf.font?.bold, italic: dxf.font?.italic, border: dxf.border };
        const names: Record<string, keyof TableLook> = { wholeTable: 'whole', headerRow: 'header', totalRow: 'totals', firstRowStripe: 'stripe1', secondRowStripe: 'stripe2', firstColumnStripe: 'column1', secondColumnStripe: 'column2', firstColumn: 'firstColumn', lastColumn: 'lastColumn' };
        const name = names[e.attrs.type];
        if (name) look[name] = piece;
      }
      if (t.attrs.name) this.customTables.set(t.attrs.name, look);
    }
  }

  /** Excel's own table styles are not in the file. These are drawn from the same accents, close to how each looks. */
  private builtInTable(name: string): TableLook | null {
    const m = /^TableStyle(Light|Medium|Dark)(\d+)$/.exec(name);
    if (!m) return null;
    const family = m[1];
    const n = Number(m[2]);
    const accent = (i: number): Rgb => (i === 0 ? this.theme[1] : this.theme[3 + i]);
    const white: Rgb = this.theme[0];
    const dark: Rgb = this.theme[1];
    const line = (color: Rgb, width = 0.5): BorderEdge => ({ color, width });
    const gray: Rgb = [0.85, 0.85, 0.85];
    if (family === 'Light') {
      if (n <= 7) {
        const c = accent(n - 1);
        return { whole: { border: { top: line(c), bottom: line(c) } }, header: { bold: true, border: { bottom: line(c) } }, totals: { bold: true, border: { top: line(c) } }, stripe1: { fill: n === 1 ? gray : tinted(c, 0.8) }, firstColumn: { bold: true }, lastColumn: { bold: true } };
      }
      if (n <= 14) {
        const c = accent(n - 8);
        return { whole: { border: { top: line(c), bottom: line(c), left: line(c), right: line(c) } }, header: { fill: c, color: white, bold: true }, totals: { bold: true, border: { top: { ...line(c), double: true } } }, stripe1: { border: { top: line(c), bottom: line(c) } }, firstColumn: { bold: true }, lastColumn: { bold: true } };
      }
      const c = accent(n - 15);
      return { whole: { border: { top: line(c), bottom: line(c), left: line(c), right: line(c), horizontal: line(c), vertical: line(c) } }, header: { bold: true, border: { bottom: line(c, 1) } }, totals: { bold: true, border: { top: { ...line(c), double: true } } }, stripe1: { fill: n === 15 ? gray : tinted(c, 0.8) }, firstColumn: { bold: true }, lastColumn: { bold: true } };
    }
    if (family === 'Medium') {
      if (n <= 7) {
        const c = accent(n - 1);
        const soft = n === 1 ? dark : tinted(c, 0.4);
        return { whole: { border: { top: line(soft), bottom: line(soft), left: line(soft), right: line(soft), horizontal: line(soft) } }, header: { fill: c, color: white, bold: true }, totals: { bold: true, border: { top: { ...line(c), double: true } } }, stripe1: { fill: n === 1 ? gray : tinted(c, 0.8) }, firstColumn: { bold: true }, lastColumn: { bold: true } };
      }
      if (n <= 14) {
        const c = accent(n - 8);
        const wash = n === 8 ? gray : tinted(c, 0.8);
        return { whole: { fill: wash, color: dark, border: { left: line(white), right: line(white), top: line(white), bottom: line(white), horizontal: line(white), vertical: line(white) } }, header: { fill: c, color: white, bold: true, border: { bottom: line(white, 1.5) } }, totals: { fill: c, color: white, bold: true, border: { top: line(white, 1.5) } }, stripe1: { fill: n === 8 ? [0.65, 0.65, 0.65] : tinted(c, 0.6) }, firstColumn: { fill: c, color: white, bold: true }, lastColumn: { fill: c, color: white, bold: true } };
      }
      if (n <= 21) {
        const c = accent(n - 15);
        return { whole: { border: { top: line(dark), bottom: line(dark) } }, header: { fill: c, color: white, bold: true, border: { bottom: line(dark) } }, totals: { bold: true, border: { top: { ...line(dark), double: true } } }, stripe1: { fill: gray }, firstColumn: { fill: c, color: white, bold: true }, lastColumn: { fill: c, color: white, bold: true } };
      }
      const c = accent(n - 22);
      const soft = n === 22 ? dark : tinted(c, 0.4);
      return { whole: { fill: n === 22 ? gray : tinted(c, 0.8), color: dark, border: { top: line(soft), bottom: line(soft), left: line(soft), right: line(soft), horizontal: line(soft), vertical: line(soft) } }, header: { bold: true, border: { bottom: line(c, 1) } }, totals: { bold: true, border: { top: { ...line(c), double: true } } }, stripe1: { fill: n === 22 ? [0.65, 0.65, 0.65] : tinted(c, 0.6) }, firstColumn: { bold: true }, lastColumn: { bold: true } };
    }
    if (n <= 7) {
      const c = accent(n - 1);
      return { whole: { fill: n === 1 ? [0.45, 0.45, 0.45] : c, color: white }, header: { fill: dark, color: white, bold: true, border: { bottom: line(white, 1) } }, totals: { fill: tinted(c, -0.5), color: white, bold: true, border: { top: line(white, 1) } }, stripe1: { fill: n === 1 ? [0.25, 0.25, 0.25] : tinted(c, -0.25) }, firstColumn: { bold: true }, lastColumn: { bold: true } };
    }
    const [c, d] = n === 8 ? [dark, dark] : [accent(2 * (n - 9) + 1), accent(2 * (n - 9) + 2)];
    return { whole: { fill: n === 8 ? gray : tinted(c, 0.8), color: dark }, header: { fill: d, color: white, bold: true }, totals: { fill: tinted(d, -0.25), color: white, bold: true }, stripe1: { fill: n === 8 ? [0.65, 0.65, 0.65] : tinted(c, 0.6) }, firstColumn: { bold: true }, lastColumn: { bold: true } };
  }

  private readSharedStrings(): void {
    const part = this.pkg.part('xl/sharedStrings.xml');
    if (!part) return;
    for (const si of xmlChildren(part.root, 'si')) {
      const direct = xmlChild(si, 't');
      const runs = xmlChildren(si, 'r');
      if (runs.length) {
        const list: RichRun[] = runs.map((r) => {
          const pr = xmlChild(r, 'rPr');
          return { text: xmlText(xmlChild(r, 't')), font: pr ? this.richFont(pr) : undefined };
        });
        if (direct && xmlText(direct)) list.unshift({ text: xmlText(direct) });
        this.shared.push({ text: list.map((r) => r.text).join(''), runs: list });
      } else this.shared.push({ text: xmlText(direct) });
    }
  }

  private richFont(pr: XmlNode): Partial<FontStyle> {
    const f = this.fontOf(pr, -1);
    const out: Partial<FontStyle> = { bold: f.bold, italic: f.italic, underline: f.underline, strike: f.strike, script: f.script };
    if (xmlChild(pr, 'rFont')) out.family = f.family;
    if (xmlChild(pr, 'sz')) out.size = f.size;
    if (f.colored) {
      out.color = f.color;
      out.colored = true;
    }
    return out;
  }

  private readSheet(name: string, index: number, part: Part): Sheet {
    const ws = part.root;
    const format = xmlChild(ws, 'sheetFormatPr');
    const pageMargins = xmlChild(ws, 'pageMargins');
    const pageSetup = xmlChild(ws, 'pageSetup');
    const printOptions = xmlChild(ws, 'printOptions');
    const sheetPr = xmlChild(ws, 'sheetPr');
    const props = sheetPr ? xmlChild(sheetPr, 'pageSetUpPr') : undefined;
    const inch = (v: string | undefined, d: number): number => (v !== undefined ? Number(v) * 72 : d);
    const sheet: Sheet = {
      name,
      index,
      part,
      cells: new Map(),
      formulas: new Map(),
      colWidths: new Map(),
      hiddenCols: new Set(),
      rowHeights: new Map(),
      hiddenRows: new Set(),
      defaultRowHeight: Number(format?.attrs.defaultRowHeight ?? 15),
      customRowHeight: format?.attrs.customHeight === '1',
      showZeros: xmlDescend(ws, 'sheetView')[0]?.attrs.showZeros !== '0',
      defaultColWidth: format?.attrs.defaultColWidth ? Number(format.attrs.defaultColWidth) : undefined,
      baseColWidth: Number(format?.attrs.baseColWidth ?? 8),
      merges: [],
      rows: 0,
      cols: 0,
      setup: {
        landscape: pageSetup?.attrs.orientation === 'landscape',
        paper: PAPER[Number(pageSetup?.attrs.paperSize ?? 0)],
        margins: { left: inch(pageMargins?.attrs.left, 50.4), right: inch(pageMargins?.attrs.right, 50.4), top: inch(pageMargins?.attrs.top, 54), bottom: inch(pageMargins?.attrs.bottom, 54), header: inch(pageMargins?.attrs.header, 21.6), footer: inch(pageMargins?.attrs.footer, 21.6) },
        fit: props?.attrs.fitToPage === '1',
        fitToWidth: Number(pageSetup?.attrs.fitToWidth ?? 1),
        fitToHeight: Number(pageSetup?.attrs.fitToHeight ?? 1),
        gridLines: printOptions?.attrs.gridLines === '1',
        scale: Number(pageSetup?.attrs.scale ?? 100) / 100,
        centerH: printOptions?.attrs.horizontalCentered === '1',
        centerV: printOptions?.attrs.verticalCentered === '1',
        overThenDown: pageSetup?.attrs.pageOrder === 'overThenDown',
        firstPage: pageSetup?.attrs.useFirstPageNumber === '1' ? Number(pageSetup.attrs.firstPageNumber ?? 1) : undefined,
      },
      tables: [],
      conditions: [],
      links: [],
      headerFooter: xmlChild(ws, 'headerFooter'),
      rowBreaks: new Set(),
      colBreaks: new Set(),
    };
    const cols = xmlChild(ws, 'cols');
    for (const c of cols ? xmlChildren(cols, 'col') : []) {
      const from = Number(c.attrs.min) - 1;
      const to = Math.min(Number(c.attrs.max) - 1, from + 2000);
      for (let i = from; i <= to; i++) {
        if (c.attrs.width) sheet.colWidths.set(i, Number(c.attrs.width));
        if (c.attrs.hidden === '1') sheet.hiddenCols.add(i);
      }
    }
    const rows = xmlChild(ws, 'sheetData');
    const shape = new Map<string, { formula: string; col: number; row: number }>();
    let nextRow = 0;
    for (const r of rows ? xmlChildren(rows, 'row') : []) {
      const rowIndex = r.attrs.r ? Number(r.attrs.r) - 1 : nextRow;
      nextRow = rowIndex + 1;
      if (rowIndex > 1048575) continue;
      if (r.attrs.ht) sheet.rowHeights.set(rowIndex, Number(r.attrs.ht));
      if (r.attrs.hidden === '1') sheet.hiddenRows.add(rowIndex);
      let nextCol = 0;
      for (const c of xmlChildren(r, 'c')) {
        const at = c.attrs.r ? parseCellRef(c.attrs.r) : { col: nextCol, row: rowIndex };
        if (!at || at.col > 16383) continue;
        nextCol = at.col + 1;
        const place = key(at.col, rowIndex);
        const styleIndex = Number(c.attrs.s ?? 0);
        const raw = xmlText(xmlChild(c, 'v'));
        const t = c.attrs.t;
        const f = xmlChild(c, 'f');
        if (f) {
          let formula = xmlText(f);
          // A shared formula is written once, and the others say only which it is.
          if (f.attrs.t === 'shared' && f.attrs.si !== undefined) {
            const first = shape.get(f.attrs.si);
            if (formula) shape.set(f.attrs.si, { formula, col: at.col, row: rowIndex });
            else if (first) formula = shiftFormula(first.formula, at.col - first.col, rowIndex - first.row);
          }
          if (formula) sheet.formulas.set(place, formula);
        }
        let value: FormulaScalar = null;
        let runs: RichRun[] | undefined;
        if (t === 's') {
          const s = this.shared[Number(raw)];
          value = s?.text ?? '';
          runs = s?.runs;
        } else if (t === 'inlineStr') {
          const is = xmlChild(c, 'is');
          const pieces = is ? xmlChildren(is, 'r') : [];
          if (pieces.length) {
            runs = pieces.map((p) => {
              const pr = xmlChild(p, 'rPr');
              return { text: xmlText(xmlChild(p, 't')), font: pr ? this.richFont(pr) : undefined };
            });
            value = runs.map((x) => x.text).join('');
          } else value = is ? xmlText(xmlChild(is, 't')) : '';
        } else if (t === 'str') value = raw;
        else if (t === 'b') value = raw === '1';
        else if (t === 'e') value = raw;
        else if (raw !== '') {
          const n = Number(raw);
          value = Number.isFinite(n) ? n : raw;
        }
        if (value === null && !f && styleIndex === 0) continue;
        sheet.cells.set(place, { value, isError: t === 'e', style: styleIndex, runs, shown: BLANK, stored: raw !== '' || t === 'inlineStr' });
        sheet.rows = Math.max(sheet.rows, rowIndex + 1);
        sheet.cols = Math.max(sheet.cols, at.col + 1);
      }
    }
    const merges = xmlChild(ws, 'mergeCells');
    for (const m of merges ? xmlChildren(merges, 'mergeCell') : []) {
      const rect = rectOf(m.attrs.ref ?? '');
      if (rect) sheet.merges.push(rect);
    }
    const breaks = (name2: string, into: Set<number>): void => {
      const list = xmlChild(ws, name2);
      for (const b of list ? xmlChildren(list, 'brk') : []) into.add(Number(b.attrs.id));
    };
    breaks('rowBreaks', sheet.rowBreaks);
    breaks('colBreaks', sheet.colBreaks);
    const linkList = xmlChild(ws, 'hyperlinks');
    for (const h of linkList ? xmlChildren(linkList, 'hyperlink') : []) {
      const rel = h.attrs['r:id'] ? part.rels.get(h.attrs['r:id']) : undefined;
      const rect = rectOf(h.attrs.ref ?? '');
      if (rect && rel?.external && /^(https?:|mailto:)/i.test(rel.target)) sheet.links.push({ rect, uri: rel.target });
    }
    const drawing = xmlChild(ws, 'drawing');
    if (drawing) sheet.drawing = this.pkg.byId(part, drawing.attrs['r:id']);
    const parts = xmlChild(ws, 'tableParts');
    for (const t of parts ? xmlChildren(parts, 'tablePart') : []) {
      const table = this.pkg.byId(part, t.attrs['r:id']);
      if (!table) continue;
      const rect = rectOf(table.root.attrs.ref ?? '');
      if (!rect) continue;
      const info = xmlChild(table.root, 'tableStyleInfo');
      const styleName = info?.attrs.name ?? '';
      sheet.tables.push({
        rect,
        header: Number(table.root.attrs.headerRowCount ?? 1),
        totals: Number(table.root.attrs.totalsRowCount ?? 0),
        look: styleName ? (this.customTables.get(styleName) ?? this.builtInTable(styleName)) : null,
        firstColumn: info?.attrs.showFirstColumn === '1',
        lastColumn: info?.attrs.showLastColumn === '1',
        rowStripes: info?.attrs.showRowStripes === '1',
        columnStripes: info?.attrs.showColumnStripes === '1',
      });
    }
    for (const block of xmlChildren(ws, 'conditionalFormatting')) {
      const ranges = (block.attrs.sqref ?? '').split(/\s+/).map(rectOf).filter((r): r is Rect => !!r);
      const rules: CfRule[] = xmlChildren(block, 'cfRule').map((r) => ({
        type: r.attrs.type ?? '',
        dxf: this.dxfs[Number(r.attrs.dxfId ?? -1)],
        priority: Number(r.attrs.priority ?? 0),
        stop: r.attrs.stopIfTrue === '1',
        operator: r.attrs.operator,
        formulas: xmlChildren(r, 'formula').map(xmlText),
        node: r,
      }));
      if (ranges.length && rules.length) sheet.conditions.push({ ranges, rules });
    }
    return sheet;
  }

  // ---------------------------------------------------------------- values

  private sheetNamed(name: string | undefined, fallback: Sheet): Sheet {
    if (name === undefined) return fallback;
    return this.sheets.find((s) => s.name.toLowerCase() === name.toLowerCase()) ?? fallback;
  }

  private formulaOptions(sheet: Sheet, col?: number, row?: number): Parameters<typeof evaluateFormula>[2] {
    return {
      at: col !== undefined && row !== undefined ? { col, row, sheet: sheet.name } : { col: 0, row: 0, sheet: sheet.name },
      names: (name) => this.names.get(name.toLowerCase()),
      size: (s) => {
        const target = this.sheetNamed(s, sheet);
        return { rows: Math.max(1, target.rows), cols: Math.max(1, target.cols) };
      },
    };
  }

  private working = new Set<string>();
  private failed = new Set<string>();

  private cellValue(sheet: Sheet, col: number, row: number, depth: number): FormulaScalar {
    const place = key(col, row);
    const cell = sheet.cells.get(place);
    const formula = sheet.formulas.get(place);
    if (!formula) {
      if (cell?.isError) throw new Error(String(cell.value));
      return cell ? cell.value : null;
    }
    const id = `${sheet.index}!${place}`;
    const wants = !cell?.stored || cell.isError || this.fullCalc || /\b(TODAY|NOW)\s*\(/i.test(formula);
    if (cell && (!wants || this.failed.has(id))) {
      if (cell.isError) throw new Error(String(cell.value));
      return cell.value;
    }
    if (this.working.has(id)) throw new Error('#REF!');
    if (depth > 150) throw new DeepFormula();
    this.working.add(id);
    try {
      const v = evaluateToScalar(formula, (s, c, r) => this.cellValue(this.sheetNamed(s, sheet), c, r, depth + 1), this.formulaOptions(sheet, col, row));
      if (cell) {
        cell.value = v === null ? 0 : v;
        cell.isError = false;
        cell.stored = true;
      }
      this.failed.add(id);
      return v === null ? 0 : v;
    } catch (e) {
      if (e instanceof DeepFormula) throw e;
      const message = (e as Error).message;
      this.failed.add(id);
      // What cannot be worked out here keeps what was stored, and only what could be tells of an error of its own.
      if (cell?.stored && !/^#(DIV\/0!|VALUE!|REF!|N\/A|NUM!)$/.test(message)) {
        if (cell.isError) throw new Error(String(cell.value));
        return cell.value;
      }
      if (cell) {
        if (/^#NAME/.test(message) || !/^#/.test(message)) {
          cell.value = cell.stored ? cell.value : null;
          this.notes.add('Some formulas use functions this does not work out, and show empty.');
        } else {
          cell.value = message;
          cell.isError = true;
          cell.stored = true;
        }
      }
      if (/^#/.test(message)) throw e;
      return null;
    } finally {
      this.working.delete(id);
    }
  }

  /** Formulas with no stored value get one, and every cell gets the text it shows. */
  private finishCells(): void {
    // Chains deeper than the stack allows come out on later passes, from the far end.
    for (let pass = 0; pass < 6; pass++) {
      let deep = false;
      for (const sheet of this.sheets) {
        for (const place of sheet.formulas.keys()) {
          const [col, row] = place.split(',').map(Number);
          try {
            this.cellValue(sheet, col, row, 0);
          } catch (e) {
            if (e instanceof DeepFormula) deep = true;
          }
        }
      }
      if (!deep) break;
    }
    for (const sheet of this.sheets) {
      for (const cell of sheet.cells.values()) {
        const style = this.styles[cell.style] ?? this.styles[0];
        const v = cell.value;
        if (typeof v === 'boolean') cell.shown = { text: v ? 'TRUE' : 'FALSE' };
        else if (cell.isError) cell.shown = { text: String(v) };
        else if (v === null) cell.shown = BLANK;
        else {
          const code = this.customFormats.get(style.numFmt) ?? builtInNumberFormat(style.numFmt);
          // A sheet can hide its zeros, except where a format has a word of its own for zero.
          cell.shown = v === 0 && !sheet.showZeros && (code ?? '').split(';').length < 3 ? BLANK : formatCellValue(v, code, this.date1904);
        }
      }
    }
  }

  // ---------------------------------------------------------------- measure

  private fontHandle(f: { family: string; bold: boolean; italic: boolean }, text: string): FontHandle {
    return fontsOf(this.doc).forFamily(f.family, text || ' ', { bold: f.bold, italic: f.italic });
  }

  private columnWidth(sheet: Sheet, col: number): number {
    if (sheet.hiddenCols.has(col)) return 0;
    const w = sheet.colWidths.get(col);
    if (w !== undefined) return w * this.digit;
    if (sheet.defaultColWidth !== undefined) return sheet.defaultColWidth * this.digit;
    // Eight digits with their padding, rounded up to a multiple of eight pixels on screen.
    return ((Math.ceil((sheet.baseColWidth * this.screenDigit + 5) / 8) * 8) / this.screenDigit) * this.digit;
  }

  /** Print measures for the workbook's default font. */
  private measureDefaultFont(): void {
    const f = this.defaultFont;
    const handle = this.fontHandle(f, '0');
    const known = FONT_SHARES[f.family.toLowerCase()];
    const digitShare = handle.embedded ? handle.widthOf('0', 1) : (known?.digit ?? handle.widthOf('0', 1));
    this.digit = Math.round(digitShare * Math.round((f.size * 600) / 72)) * 0.12;
    this.screenDigit = Math.max(1, Math.round((digitShare * f.size * 96) / 72));
    const measured = PRINTED_ROWS[`${f.family.toLowerCase()} ${f.size}`];
    if (measured) {
      this.printedRow = measured[0];
      this.rowFactor = measured[0] / measured[1];
    } else {
      this.printedRow = this.lineHeightOf(f);
      const onScreen = (Math.ceil(this.lineShare(f) * Math.round((f.size * 96) / 72)) + 1) * 0.75;
      this.rowFactor = this.printedRow / onScreen;
    }
  }

  private lineShare(f: { family: string; size: number; bold: boolean; italic: boolean }): number {
    const m = this.fontHandle(f, ' ').lineMetrics;
    return m ? (m.ascent + m.descent + m.gap) / 1000 : (FONT_SHARES[f.family.toLowerCase()]?.line ?? 1.2);
  }

  /** A line of text as printed: the font's height, with a little to spare, in units of 1/600 inch. */
  private lineHeightOf(f: { family: string; size: number; bold: boolean; italic: boolean }): number {
    return (Math.ceil(this.lineShare(f) * Math.round((f.size * 600) / 72)) + 8) * 0.12;
  }

  private rowHeights(sheet: Sheet, lastRow: number, widths: (c: number) => number): number[] {
    const merged = new Set<string>();
    for (const m of sheet.merges) for (let r = m.r0; r <= m.r1; r++) for (let c = m.c0; c <= m.c1; c++) merged.add(key(c, r));
    const heights = new Array<number>(lastRow + 1);
    const need = new Map<number, number>();
    for (const [place, cell] of sheet.cells) {
      const [c, r] = place.split(',').map(Number);
      if (r > lastRow || sheet.rowHeights.has(r) || merged.has(place) || !cell.shown.text) continue;
      const style = this.styles[cell.style] ?? this.styles[0];
      const fonts = cell.runs?.map((x) => ({ ...style.font, ...x.font })) ?? [style.font];
      let h = Math.max(...fonts.map((f) => this.lineHeightOf(f)));
      if (style.wrap) {
        const lines = this.layoutCell(cell, style, Math.max(4, widths(c) - this.digit * 0.71)).length;
        h *= Math.max(1, lines);
      } else if (style.rotation > 0 && style.rotation !== 255) {
        const t = cell.shown.text;
        const w = this.fontHandle(style.font, t).widthOf(t, style.font.size);
        const angle = ((style.rotation > 90 ? style.rotation - 90 : style.rotation) * Math.PI) / 180;
        h = Math.max(h, w * Math.sin(angle) + h * Math.cos(angle));
      }
      need.set(r, Math.max(need.get(r) ?? 0, h));
    }
    const standard = sheet.customRowHeight ? sheet.defaultRowHeight * this.rowFactor : this.printedRow;
    for (let r = 0; r <= lastRow; r++) {
      const stored = sheet.rowHeights.get(r);
      heights[r] = sheet.hiddenRows.has(r) ? 0 : stored !== undefined ? stored * this.rowFactor : Math.max(standard, need.get(r) ?? 0);
    }
    return heights;
  }

  // ---------------------------------------------------------------- how a cell looks, beyond its own style

  private tablePartsFor(sheet: Sheet, col: number, row: number): TablePart | null {
    for (const t of sheet.tables) {
      if (!t.look || !inRect(t.rect, col, row)) continue;
      const look = t.look;
      const out: TablePart = {};
      const apply = (p: TablePart | undefined): void => {
        if (!p) return;
        if (p.fill) out.fill = p.fill;
        if (p.color) out.color = p.color;
        if (p.bold !== undefined) out.bold = p.bold;
        if (p.italic !== undefined) out.italic = p.italic;
        if (p.border) out.border = { ...out.border, ...p.border };
      };
      apply(look.whole);
      const dataTop = t.rect.r0 + t.header;
      const dataBottom = t.rect.r1 - t.totals;
      const inData = row >= dataTop && row <= dataBottom;
      if (t.columnStripes && inData) apply((col - t.rect.c0) % 2 === 0 ? look.column1 : look.column2);
      if (t.rowStripes && inData) apply((row - dataTop) % 2 === 0 ? look.stripe1 : look.stripe2);
      if (t.firstColumn && col === t.rect.c0) apply(look.firstColumn);
      if (t.lastColumn && col === t.rect.c1) apply(look.lastColumn);
      if (t.header && row < dataTop) apply(look.header);
      if (t.totals && row > dataBottom) apply(look.totals);
      // Borders on the whole table belong to its outline, and inner ones to its inside.
      const b = out.border;
      if (b) {
        out.border = {
          left: col === t.rect.c0 ? b.left : b.vertical,
          right: col === t.rect.c1 ? b.right : b.vertical,
          top: row === t.rect.r0 ? b.top : row === dataTop || row === dataBottom + 1 ? (b.top ?? b.horizontal) : b.horizontal,
          bottom: row === t.rect.r1 ? b.bottom : row === dataTop - 1 || row === dataBottom ? (b.bottom ?? b.horizontal) : b.horizontal,
        };
        const whole = look.whole?.border;
        if (whole) {
          if (col === t.rect.c0 && whole.left && !out.border.left) out.border.left = whole.left;
          if (col === t.rect.c1 && whole.right && !out.border.right) out.border.right = whole.right;
          if (row === t.rect.r0 && whole.top && !out.border.top) out.border.top = whole.top;
          if (row === t.rect.r1 && whole.bottom && !out.border.bottom) out.border.bottom = whole.bottom;
        }
      }
      return out;
    }
    return null;
  }

  private cfCache = new Map<XmlNode, { numbers: number[]; counts: Map<string, number> }>();

  private rangeNumbers(sheet: Sheet, rule: CfRule, ranges: Rect[]): { numbers: number[]; counts: Map<string, number> } {
    let known = this.cfCache.get(rule.node);
    if (!known) {
      const numbers: number[] = [];
      const counts = new Map<string, number>();
      for (const r of ranges) {
        for (let row = r.r0; row <= Math.min(r.r1, sheet.rows - 1); row++) {
          for (let c = r.c0; c <= Math.min(r.c1, sheet.cols - 1); c++) {
            const v = sheet.cells.get(key(c, row))?.value;
            if (typeof v === 'number') numbers.push(v);
            if (v !== null && v !== undefined) counts.set(String(v).toLowerCase(), (counts.get(String(v).toLowerCase()) ?? 0) + 1);
          }
        }
      }
      known = { numbers, counts };
      this.cfCache.set(rule.node, known);
    }
    return known;
  }

  private cfvoValue(cfvo: XmlNode, numbers: number[], sheet: Sheet, block: CfBlock, col: number, row: number): number | null {
    const sorted = [...numbers].sort((a, b) => a - b);
    const low = sorted[0] ?? 0;
    const high = sorted[sorted.length - 1] ?? 0;
    const val = cfvo.attrs.val ?? '';
    switch (cfvo.attrs.type) {
      case 'min':
        return low;
      case 'max':
        return high;
      case 'num': {
        const n = Number(val);
        if (Number.isFinite(n) && val !== '') return n;
        return this.formulaNumber(val, sheet, block, col, row);
      }
      case 'percent':
        return low + ((high - low) * Number(val)) / 100;
      case 'percentile': {
        if (!sorted.length) return 0;
        const at = (Number(val) / 100) * (sorted.length - 1);
        const i = Math.floor(at);
        return sorted[i] + (sorted[Math.min(sorted.length - 1, i + 1)] - sorted[i]) * (at - i);
      }
      case 'formula':
        return this.formulaNumber(val, sheet, block, col, row);
      default:
        return null;
    }
  }

  private formulaNumber(formula: string, sheet: Sheet, block: CfBlock, col: number, row: number): number | null {
    try {
      const v = this.ruleFormula(formula, sheet, block, col, row);
      return typeof v === 'number' ? v : null;
    } catch {
      return null;
    }
  }

  private ruleFormula(formula: string, sheet: Sheet, block: CfBlock, col: number, row: number): FormulaScalar {
    const origin = block.ranges[0];
    return evaluateToScalar(shiftFormula(formula, col - origin.c0, row - origin.r0), (s, c, r) => this.cellValue(this.sheetNamed(s, sheet), c, r, 0), this.formulaOptions(sheet, col, row));
  }

  /** What conditional formats do to a cell. */
  private conditional(sheet: Sheet, col: number, row: number): { fill?: Rgb; font?: Dxf['font']; border?: Borders; numFmt?: string; bar?: { share: number; color: Rgb }; icon?: { set: string; level: number; count: number; only: boolean } } | null {
    if (!sheet.conditions.length) return null;
    const hits: Array<{ block: CfBlock; rule: CfRule }> = [];
    for (const block of sheet.conditions) if (block.ranges.some((r) => inRect(r, col, row))) for (const rule of block.rules) hits.push({ block, rule });
    if (!hits.length) return null;
    hits.sort((a, b) => a.rule.priority - b.rule.priority);
    const out: NonNullable<ReturnType<XlsxReader['conditional']>> = {};
    const raw = sheet.cells.get(key(col, row));
    const value = raw?.value ?? null;
    for (const { block, rule } of hits) {
      let matched = false;
      const node = rule.node;
      try {
        switch (rule.type) {
          case 'cellIs': {
            const results = rule.formulas.map((f) => this.ruleFormula(f, sheet, block, col, row));
            const [a, b] = results;
            if (value === null && rule.operator !== 'equal' && rule.operator !== 'notEqual') break;
            const cmp = (x: FormulaScalar, y: FormulaScalar): number => (typeof x === 'number' && typeof y === 'number' ? x - y : String(x ?? '').localeCompare(String(y ?? '')));
            switch (rule.operator) {
              case 'lessThan':
                matched = cmp(value, a) < 0;
                break;
              case 'lessThanOrEqual':
                matched = cmp(value, a) <= 0;
                break;
              case 'greaterThan':
                matched = cmp(value, a) > 0;
                break;
              case 'greaterThanOrEqual':
                matched = cmp(value, a) >= 0;
                break;
              case 'equal':
                matched = cmp(value, a) === 0;
                break;
              case 'notEqual':
                matched = cmp(value, a) !== 0;
                break;
              case 'between':
                matched = cmp(value, a) >= 0 && cmp(value, b) <= 0;
                break;
              case 'notBetween':
                matched = cmp(value, a) < 0 || cmp(value, b) > 0;
                break;
              default:
                break;
            }
            break;
          }
          case 'top10': {
            const { numbers } = this.rangeNumbers(sheet, rule, block.ranges);
            if (typeof value !== 'number' || !numbers.length) break;
            const rank = Number(node.attrs.rank ?? 10);
            const count = node.attrs.percent === '1' ? Math.max(1, Math.floor((numbers.length * rank) / 100)) : rank;
            const sorted = [...numbers].sort((p, q) => (node.attrs.bottom === '1' ? p - q : q - p));
            const line = sorted[Math.min(count, sorted.length) - 1];
            matched = node.attrs.bottom === '1' ? value <= line : value >= line;
            break;
          }
          case 'aboveAverage': {
            const { numbers } = this.rangeNumbers(sheet, rule, block.ranges);
            if (typeof value !== 'number' || !numbers.length) break;
            const mean = numbers.reduce((p, q) => p + q, 0) / numbers.length;
            const spread = node.attrs.stdDev ? Number(node.attrs.stdDev) * Math.sqrt(numbers.reduce((p, q) => p + (q - mean) ** 2, 0) / numbers.length) : 0;
            const above = node.attrs.aboveAverage !== '0';
            const equal = node.attrs.equalAverage === '1';
            matched = above ? (equal ? value >= mean + spread : value > mean + spread) : equal ? value <= mean - spread : value < mean - spread;
            break;
          }
          case 'duplicateValues':
          case 'uniqueValues': {
            if (value === null) break;
            const { counts } = this.rangeNumbers(sheet, rule, block.ranges);
            const many = (counts.get(String(value).toLowerCase()) ?? 0) > 1;
            matched = rule.type === 'duplicateValues' ? many : !many;
            break;
          }
          case 'colorScale': {
            const scale = xmlChild(node, 'colorScale');
            if (!scale || typeof value !== 'number' || out.fill) break;
            const { numbers } = this.rangeNumbers(sheet, rule, block.ranges);
            const points = xmlChildren(scale, 'cfvo').map((c) => this.cfvoValue(c, numbers, sheet, block, col, row));
            const colors = xmlChildren(scale, 'color').map((c) => this.colorOf(c)).filter((c): c is Rgb => !!c);
            if (points.some((p) => p === null) || colors.length !== points.length || points.length < 2) break;
            let color = colors[0];
            for (let i = 0; i + 1 < points.length; i++) {
              const [a, b] = [points[i]!, points[i + 1]!];
              if (value >= a) color = value >= b ? colors[i + 1] : mix(colors[i], colors[i + 1], (value - a) / (b - a || 1));
            }
            out.fill = color;
            break;
          }
          case 'dataBar': {
            const bar = xmlChild(node, 'dataBar');
            if (!bar || typeof value !== 'number' || out.bar) break;
            const { numbers } = this.rangeNumbers(sheet, rule, block.ranges);
            const [lo, hi] = xmlChildren(bar, 'cfvo').map((c) => this.cfvoValue(c, numbers, sheet, block, col, row));
            const color = this.colorOf(xmlChild(bar, 'color')) ?? [0.4, 0.6, 0.9];
            if (lo === null || hi === null || lo === undefined || hi === undefined) break;
            out.bar = { share: Math.max(0.1, Math.min(1, (value - lo) / (hi - lo || 1) * 0.9 + 0.1)), color };
            break;
          }
          case 'iconSet': {
            const set = xmlChild(node, 'iconSet');
            if (!set || typeof value !== 'number' || out.icon) break;
            const { numbers } = this.rangeNumbers(sheet, rule, block.ranges);
            const stops = xmlChildren(set, 'cfvo');
            const name = set.attrs.iconSet ?? '3TrafficLights1';
            let level = 0;
            stops.forEach((c, i) => {
              const v = this.cfvoValue(c, numbers, sheet, block, col, row);
              if (v !== null && (c.attrs.gte === '0' ? value > v : value >= v)) level = i;
            });
            if (set.attrs.reverse === '1') level = stops.length - 1 - level;
            out.icon = { set: name, level, count: stops.length, only: set.attrs.showValue === '0' };
            break;
          }
          default: {
            // The rest come with a formula saying when they apply.
            const f = rule.formulas[0];
            if (f) {
              const v = this.ruleFormula(f, sheet, block, col, row);
              matched = typeof v === 'string' ? v.length > 0 : !!v;
            }
            break;
          }
        }
      } catch {
        matched = false;
      }
      if (matched && rule.dxf) {
        const d = rule.dxf;
        if (d.fill && !out.fill) out.fill = d.fill;
        if (d.font) out.font = { ...d.font, ...out.font };
        if (d.border) out.border = { ...d.border, ...out.border };
        if (d.numFmt && !out.numFmt) out.numFmt = d.numFmt;
      }
      if (matched && rule.stop) break;
    }
    return out;
  }

  // ---------------------------------------------------------------- laying out a cell

  private layoutCell(cell: Cell, style: CellStyle, width: number, fontOverride?: Partial<FontStyle>): Array<Array<{ text: string; font: FontStyle; handle: FontHandle; width: number }>> {
    const base: FontStyle = { ...style.font, ...fontOverride };
    const runs: RichRun[] = cell.runs?.length ? cell.runs : [{ text: cell.shown.text }];
    type Seg = { text: string; font: FontStyle; handle: FontHandle; width: number };
    const lines: Seg[][] = [[]];
    let used = 0;
    const add = (text: string, font: FontStyle): void => {
      const handle = this.fontHandle(font, text);
      const size = font.script ? font.size * 0.66 : font.size;
      const w = handle.widthOf(text, size);
      const blank = !text.trim();
      if (style.wrap && !blank && used + w > width + 0.01 && lines[lines.length - 1].length) {
        const line = lines[lines.length - 1];
        while (line.length && !line[line.length - 1].text.trim()) used -= line.pop()!.width;
        lines.push([]);
        used = 0;
      }
      if (blank && style.wrap && !lines[lines.length - 1].length && lines.length > 1) return;
      if (style.wrap && !blank && w > width + 0.01 && text.length > 1) {
        // A word wider than the cell breaks where it must.
        let piece = '';
        for (const ch of text) {
          if (handle.widthOf(piece + ch, size) > width && piece) {
            lines[lines.length - 1].push({ text: piece, font, handle, width: handle.widthOf(piece, size) });
            lines.push([]);
            used = 0;
            piece = ch;
          } else piece += ch;
        }
        const w2 = handle.widthOf(piece, size);
        lines[lines.length - 1].push({ text: piece, font, handle, width: w2 });
        used = w2;
        return;
      }
      lines[lines.length - 1].push({ text, font, handle, width: w });
      used += w;
    };
    for (const run of runs) {
      const font: FontStyle = { ...base, ...run.font };
      const parts = run.text.split(/\r\n|\r|\n/);
      parts.forEach((part, i) => {
        if (i > 0) {
          if (style.wrap) {
            lines.push([]);
            used = 0;
          } else add(' ', font);
        }
        for (const token of part.match(/\s+|\S+/g) ?? []) add(token, font);
      });
    }
    return lines;
  }

  // ---------------------------------------------------------------- drawing a sheet

  /** Where the sheet's content ends: what has something to show, how far text runs on, and what is drawn on it. */
  private usedRange(sheet: Sheet, widths: (c: number) => number): Rect | null {
    let lastRow = -1;
    let lastCol = -1;
    for (const [place, cell] of sheet.cells) {
      const [c, r] = place.split(',').map(Number);
      const style = this.styles[cell.style] ?? this.styles[0];
      const shows = cell.shown.text !== '' || cell.shown.hashes || !!style.fill || !!(style.border.left || style.border.right || style.border.top || style.border.bottom);
      if (!shows) continue;
      lastRow = Math.max(lastRow, r);
      lastCol = Math.max(lastCol, c);
      if (typeof cell.value === 'string' && !style.wrap && cell.shown.text && (!style.hAlign || style.hAlign === 'left' || style.hAlign === 'general')) {
        // Text runs on over empty cells, and Excel prints as far as it goes.
        let need = this.fontHandle(style.font, cell.shown.text).widthOf(cell.shown.text, style.font.size) + 3;
        let k = c;
        while (need > widths(k) && k < c + 256) {
          need -= widths(k);
          k++;
          const next = sheet.cells.get(key(k, r));
          if (next && next.shown.text !== '') {
            k--;
            break;
          }
        }
        lastCol = Math.max(lastCol, k);
      }
    }
    for (const m of sheet.merges) {
      const anchor = sheet.cells.get(key(m.c0, m.r0));
      if (!anchor) continue;
      const style = this.styles[anchor.style] ?? this.styles[0];
      if (anchor.shown.text === '' && !style.fill && !style.border.left && !style.border.top) continue;
      lastRow = Math.max(lastRow, m.r1);
      lastCol = Math.max(lastCol, m.c1);
    }
    for (const t of sheet.tables) {
      lastRow = Math.max(lastRow, t.rect.r1);
      lastCol = Math.max(lastCol, t.rect.c1);
    }
    for (const anchor of sheet.drawing ? this.anchorsOf(sheet.drawing) : []) {
      const to = xmlChild(anchor, 'to');
      const from = to ?? xmlChild(anchor, 'from');
      if (from) {
        lastCol = Math.max(lastCol, Number(xmlText(xmlChild(from, 'col'))));
        lastRow = Math.max(lastRow, Number(xmlText(xmlChild(from, 'row'))));
      }
    }
    return lastRow < 0 ? null : { c0: 0, r0: 0, c1: lastCol, r1: lastRow };
  }

  private anchorsOf(part: Part): XmlNode[] {
    return xmlChildren(part.root).filter((n) => /^(twoCellAnchor|oneCellAnchor|absoluteAnchor)$/.test(localName(n.name)));
  }

  /** Print areas, each its own run of pages. These can be formulas that depend on the sheet. */
  private printAreasOf(sheet: Sheet): Rect[] | null {
    const source = this.printAreas.get(sheet.index);
    if (!source) return null;
    const pieces: string[] = [];
    let depth = 0;
    let quote = false;
    let current = '';
    for (const ch of source) {
      if (ch === "'") quote = !quote;
      if (!quote && ch === '(') depth++;
      if (!quote && ch === ')') depth--;
      if (!quote && !depth && ch === ',') {
        pieces.push(current);
        current = '';
      } else current += ch;
    }
    pieces.push(current);
    const out: Rect[] = [];
    for (const piece of pieces) {
      try {
        const v = evaluateFormula(piece, (s, c, r) => this.cellValue(this.sheetNamed(s, sheet), c, r, 0), this.formulaOptions(sheet));
        if (v instanceof FormulaRange) out.push({ c0: v.c0, r0: v.r0, c1: v.c1, r1: v.r1 });
      } catch {
        // A print area this cannot work out leaves the whole sheet to print.
      }
    }
    return out.length ? out : null;
  }

  private titlesOf(sheet: Sheet): { rows?: [number, number]; cols?: [number, number] } {
    const source = this.printTitles.get(sheet.index);
    if (!source) return {};
    const out: { rows?: [number, number]; cols?: [number, number] } = {};
    const rows = /\$(\d+):\$(\d+)/.exec(source);
    if (rows) out.rows = [Number(rows[1]) - 1, Number(rows[2]) - 1];
    const cols = /\$([A-Z]+):\$([A-Z]+)/.exec(source);
    if (cols) out.cols = [parseCellRef(`${cols[1]}1`)!.col, parseCellRef(`${cols[2]}1`)!.col];
    return out;
  }

  /** Draws one sheet, breaking pages down and then across as Excel does. */
  private drawSheet(sheet: Sheet, override: { size?: [number, number]; landscape?: boolean }): void {
    if (!sheet.cells.size && !sheet.drawing) return;
    const width = (c: number): number => this.columnWidth(sheet, c);
    const used = this.usedRange(sheet, width);
    const areas = this.printAreasOf(sheet) ?? (used ? [used] : []);
    for (const area of areas) this.drawArea(sheet, area, override);
  }

  private drawArea(sheet: Sheet, area: Rect, override: { size?: [number, number]; landscape?: boolean }): void {
    const landscape = override.landscape ?? sheet.setup.landscape;
    const base = override.size ?? sheet.setup.paper ?? [612, 792];
    const [pw, ph] = landscape ? [Math.max(base[0], base[1]), Math.min(base[0], base[1])] : [Math.min(base[0], base[1]), Math.max(base[0], base[1])];
    const m = sheet.setup.margins;
    const lastCol = area.c1;
    const lastRow = area.r1;
    const widths = (c: number): number => this.columnWidth(sheet, c);
    const titles = this.titlesOf(sheet);
    const heights = this.rowHeights(sheet, Math.max(lastRow, titles.rows?.[1] ?? 0), widths);
    const heightOf = (r: number): number => heights[r] ?? (sheet.hiddenRows.has(r) ? 0 : (sheet.rowHeights.get(r) ?? sheet.defaultRowHeight) * this.rowFactor);
    const columns = Array.from({ length: lastCol - area.c0 + 1 }, (_, i) => area.c0 + i);
    const rows = Array.from({ length: lastRow - area.r0 + 1 }, (_, i) => area.r0 + i);
    const totalW = columns.reduce((a, c) => a + widths(c), 0);
    const totalH = rows.reduce((a, r) => a + heightOf(r), 0);
    const roomW = pw - m.left - m.right;
    const roomH = ph - m.top - m.bottom;
    let scale = sheet.setup.scale;
    if (sheet.setup.fit) {
      const fits = [1];
      if (sheet.setup.fitToWidth > 0) fits.push((roomW * sheet.setup.fitToWidth) / Math.max(totalW, 1));
      if (sheet.setup.fitToHeight > 0) fits.push((roomH * sheet.setup.fitToHeight) / Math.max(totalH, 1));
      // Excel scales by whole percents, and no lower than ten.
      scale = Math.max(0.1, Math.floor(Math.min(...fits) * 100) / 100);
    }
    const usableW = roomW / scale;
    const usableH = roomH / scale;
    const titleRows = titles.rows ? Array.from({ length: titles.rows[1] - titles.rows[0] + 1 }, (_, i) => titles.rows![0] + i) : [];
    const titleCols = titles.cols ? Array.from({ length: titles.cols[1] - titles.cols[0] + 1 }, (_, i) => titles.cols![0] + i) : [];
    const titleH = titleRows.reduce((a, r) => a + heightOf(r), 0);
    const titleW = titleCols.reduce((a, c) => a + widths(c), 0);
    const breaks = (items: number[], size: (i: number) => number, room: number, forced: Set<number>, repeated: number, lastTitle: number): number[][] => {
      const groups: number[][] = [];
      let group: number[] = [];
      let usedSoFar = 0;
      for (const i of items) {
        const available = (first: number): number => (first > lastTitle ? room - repeated : room);
        const s = size(i);
        const force = !sheet.setup.fit && forced.has(i);
        if (group.length && (force || usedSoFar + s > available(group[0]) + 0.01)) {
          groups.push(group);
          group = [];
          usedSoFar = 0;
        }
        group.push(i);
        usedSoFar += s;
      }
      if (group.length) groups.push(group);
      return groups;
    };
    const colGroups = breaks(columns, widths, usableW, sheet.colBreaks, titleW, titles.cols?.[1] ?? Infinity);
    const rowGroups = breaks(rows, heightOf, usableH, sheet.rowBreaks, titleH, titles.rows?.[1] ?? Infinity);
    const mergedBy = new Map<string, Rect>();
    const covered = new Map<string, Rect>();
    for (const merge of sheet.merges) {
      mergedBy.set(key(merge.c0, merge.r0), merge);
      for (let r = merge.r0; r <= merge.r1; r++) for (let c = merge.c0; c <= merge.c1; c++) if (r !== merge.r0 || c !== merge.c0) covered.set(key(c, r), merge);
    }
    const pairs: Array<[number[], number[]]> = [];
    if (sheet.setup.overThenDown) for (const rs of rowGroups) for (const cs of colGroups) pairs.push([cs, rs]);
    else for (const cs of colGroups) for (const rs of rowGroups) pairs.push([cs, rs]);
    // Excel prints every page of the range, even a blank one. When cells lie far apart that can run to tens of
    // thousands of empty pages, and past a certain point those are left out.
    let printed = pairs;
    if (pairs.length > 500) {
      const inColumn = new Map<number, number>();
      const inRow = new Map<number, number>();
      colGroups.forEach((g, i) => g.forEach((c) => inColumn.set(c, i)));
      rowGroups.forEach((g, i) => g.forEach((r) => inRow.set(r, i)));
      const filled = new Set<string>();
      for (const [place, cell] of sheet.cells) {
        if (cell.shown.text === '' && !cell.stored) continue;
        const [c, r] = place.split(',').map(Number);
        if (inColumn.has(c) && inRow.has(r)) filled.add(`${inColumn.get(c)},${inRow.get(r)}`);
      }
      for (const anchor of sheet.drawing ? this.anchorsOf(sheet.drawing) : []) {
        const from = xmlChild(anchor, 'from');
        const c = Number(xmlText(xmlChild(from ?? anchor, 'col')));
        const r = Number(xmlText(xmlChild(from ?? anchor, 'row')));
        if (inColumn.has(c) && inRow.has(r)) filled.add(`${inColumn.get(c)},${inRow.get(r)}`);
      }
      const indexOf = new Map<number[], number>();
      colGroups.forEach((g, i) => indexOf.set(g, i));
      rowGroups.forEach((g, i) => indexOf.set(g, i));
      printed = pairs.filter(([cs, rs]) => filled.has(`${indexOf.get(cs)},${indexOf.get(rs)}`));
      this.notes.add(`Cells in ${sheet.name} lie so far apart that ${pairs.length - printed.length} blank pages between them were left out.`);
    }
    for (const [cs, rs] of printed) {
      const pageCols = titles.cols && cs[0] > titles.cols[1] ? [...titleCols, ...cs] : cs;
      const pageRows = titles.rows && rs[0] > titles.rows[1] ? [...titleRows, ...rs] : rs;
      this.drawPage(sheet, pageCols, pageRows, { pw, ph, scale, widths, heightOf, mergedBy, covered, usableW, usableH, firstCol: cs[0], firstRow: rs[0], hasTitleCols: pageCols !== cs, hasTitleRows: pageRows !== rs, titleW, titleH, area });
    }
  }

  private drawPage(sheet: Sheet, cols: number[], rows: number[], o: { pw: number; ph: number; scale: number; widths: (c: number) => number; heightOf: (r: number) => number; mergedBy: Map<string, Rect>; covered: Map<string, Rect>; usableW: number; usableH: number; firstCol: number; firstRow: number; hasTitleCols: boolean; hasTitleRows: boolean; titleW: number; titleH: number; area: Rect }): void {
    const tree = pagesOf(this.doc);
    const page = tree.addPage([o.pw, o.ph]);
    const m = sheet.setup.margins;
    const contentW = cols.reduce((a, c) => a + o.widths(c), 0);
    const contentH = rows.reduce((a, r) => a + o.heightOf(r), 0);
    const left = m.left + (sheet.setup.centerH ? (o.usableW - contentW) * o.scale * 0.5 : 0);
    const top = m.top + (sheet.setup.centerV ? (o.usableH - contentH) * o.scale * 0.5 : 0);
    const originY = o.ph - top;
    const xOf = new Map<number, number>();
    let cursorX = 0;
    for (const c of cols) {
      xOf.set(c, cursorX);
      cursorX += o.widths(c);
    }
    const yOf = new Map<number, number>();
    let cursorY = 0;
    for (const r of rows) {
      yOf.set(r, cursorY);
      cursorY += o.heightOf(r);
    }
    const inPage = (c: number, r: number): boolean => xOf.has(c) && yOf.has(r);
    const anyStyleOutsideCells = sheet.tables.length > 0 || sheet.conditions.length > 0;
    let fills = '';
    let text = '';
    const edges: Array<{ width: number; ops: string }> = [];
    let grid = '';
    const pushEdge = (e: BorderEdge | undefined, x0: number, y0: number, x1: number, y1: number): void => {
      if (!e) return;
      const color = e.color.map(fmt).join(' ');
      const dash = e.dash ? (/dot/i.test(e.dash) && !/dash/i.test(e.dash) ? '[0.75 0.75] 0 d ' : /dashDot/i.test(e.dash) ? '[3 1 1 1] 0 d ' : '[3 1.5] 0 d ') : '';
      if (e.double) {
        // Two thin lines, a little apart.
        const horizontal = y0 === y1;
        const [dx, dy] = horizontal ? [0, 0.75] : [0.75, 0];
        edges.push({ width: 1.25, ops: `q ${color} RG 0.35 w ${fmt(x0 - dx)} ${fmt(y0 - dy)} m ${fmt(x1 - dx)} ${fmt(y1 - dy)} l S ${fmt(x0 + dx)} ${fmt(y0 + dy)} m ${fmt(x1 + dx)} ${fmt(y1 + dy)} l S Q\n` });
        return;
      }
      edges.push({ width: e.width, ops: `q ${color} RG ${fmt(e.width)} w ${dash}${fmt(x0)} ${fmt(y0)} m ${fmt(x1)} ${fmt(y1)} l S Q\n` });
    };
    for (const r of rows) {
      const height = o.heightOf(r);
      if (!height) continue;
      const y = yOf.get(r)!;
      for (const c of cols) {
        const width = o.widths(c);
        if (!width) continue;
        const x = xOf.get(c)!;
        const place = key(c, r);
        const cell = sheet.cells.get(place);
        if (sheet.setup.gridLines) grid += `${fmt(x)} ${fmt(-y - height)} ${fmt(width)} ${fmt(height)} re\n`;
        if (!cell && !anyStyleOutsideCells) continue;
        const style = cell ? (this.styles[cell.style] ?? this.styles[0]) : this.styles[0];
        const cover = o.covered.get(place);
        const merge = o.mergedBy.get(place);
        const table = anyStyleOutsideCells ? this.tablePartsFor(sheet, c, r) : null;
        const cond = anyStyleOutsideCells ? this.conditional(sheet, c, r) : null;
        // Borders go on every cell of a merged range's edge, from that cell's own style.
        const border: Borders = { ...table?.border };
        const own = style.border;
        if (own.left) border.left = own.left;
        if (own.right) border.right = own.right;
        if (own.top) border.top = own.top;
        if (own.bottom) border.bottom = own.bottom;
        if (cond?.border) Object.assign(border, Object.fromEntries(Object.entries(cond.border).filter(([, v]) => v)));
        const span = merge ?? cover;
        const showL = !span || c === span.c0;
        const showR = !span || c === span.c1;
        const showT = !span || r === span.r0;
        const showB = !span || r === span.r1;
        if (showT) pushEdge(border.top, x, -y, x + width, -y);
        if (showB) pushEdge(border.bottom, x, -y - height, x + width, -y - height);
        if (showL) pushEdge(border.left, x, -y, x, -y - height);
        if (showR) pushEdge(border.right, x + width, -y, x + width, -y - height);
        if (own.diagonal && own.up) pushEdge(own.diagonal, x, -y - height, x + width, -y);
        if (own.diagonal && own.down) pushEdge(own.diagonal, x, -y, x + width, -y - height);
        if (cover) continue;
        let boxW = width;
        let boxH = height;
        if (merge) {
          boxW = cols.filter((k) => k >= merge.c0 && k <= merge.c1).reduce((a, k) => a + o.widths(k), 0);
          boxH = rows.filter((k) => k >= merge.r0 && k <= merge.r1).reduce((a, k) => a + o.heightOf(k), 0);
        }
        const fill = cond?.fill ?? style.fill ?? table?.fill;
        if (fill) fills += `q ${fill.map(fmt).join(' ')} rg ${fmt(x)} ${fmt(-y - boxH)} ${fmt(boxW)} ${fmt(boxH)} re f Q\n`;
        if (cond?.bar) {
          const [cr, cg, cb] = mix(cond.bar.color, [1, 1, 1], 0.25);
          fills += `q ${fmt(cr)} ${fmt(cg)} ${fmt(cb)} rg ${fmt(x + 1)} ${fmt(-y - boxH + 1)} ${fmt(Math.max(0, (boxW - 2) * cond.bar.share))} ${fmt(boxH - 2)} re f Q\n`;
        }
        let iconRoom = 0;
        if (cond?.icon) {
          const s = Math.min(boxH - 2, 10);
          iconRoom = s + 2;
          text += iconOps(cond.icon, x + 1.5, -y - boxH / 2, s);
        }
        if (!cell) continue;
        if (cond?.icon?.only) continue;
        const override: Partial<FontStyle> = {};
        if (table) {
          if (table.bold !== undefined && style.font.id === this.defaultFont.id) override.bold = table.bold;
          if (table.italic !== undefined && style.font.id === this.defaultFont.id) override.italic = table.italic;
          if (table.color && !style.font.colored) override.color = table.color;
        }
        if (cond?.font) {
          if (cond.font.bold !== undefined) override.bold = cond.font.bold;
          if (cond.font.italic !== undefined) override.italic = cond.font.italic;
          if (cond.font.underline !== undefined) override.underline = cond.font.underline;
          if (cond.font.strike !== undefined) override.strike = cond.font.strike;
          if (cond.font.color) override.color = cond.font.color;
        }
        let shown = cell.shown;
        if (cond?.numFmt && typeof cell.value === 'number') shown = formatCellValue(cell.value, cond.numFmt, this.date1904);
        if (shown.color && !cond?.font?.color) override.color = shown.color;
        const drawn: Cell = shown === cell.shown ? cell : { ...cell, shown, runs: undefined };
        const body = this.cellOps(sheet, drawn, style, override, { c, r, x: x + iconRoom, y, w: boxW - iconRoom, h: boxH, merged: !!merge, page, cols, xOf, widths: o.widths });
        text += body;
      }
      // Text that started left of this page and runs on into it.
      const firstOnPage = cols.find((c) => c >= o.firstCol);
      if (firstOnPage !== undefined && firstOnPage > 0) {
        for (let k = firstOnPage - 1; k >= 0; k--) {
          const before = sheet.cells.get(key(k, r));
          if (!before || before.shown.text === '') continue;
          const style = this.styles[before.style] ?? this.styles[0];
          if (typeof before.value === 'string' && !style.wrap && !o.mergedBy.has(key(k, r)) && (!style.hAlign || style.hAlign === 'left' || style.hAlign === 'general')) {
            let back = 0;
            for (let j = k; j < firstOnPage; j++) back += o.widths(j);
            const w = this.fontHandle(style.font, before.shown.text).widthOf(before.shown.text, style.font.size);
            if (w + 2 > back) text += this.cellOps(sheet, before, style, {}, { c: k, r, x: xOf.get(firstOnPage)! - back, y, w: o.widths(k), h: height, merged: false, page, cols, xOf, widths: o.widths, clipLeft: xOf.get(firstOnPage)! });
          }
          break;
        }
      }
    }
    const lines = grid ? `q 0.75 G 0.25 w\n${grid}S Q\n` : '';
    edges.sort((a, b) => a.width - b.width);
    let drawings = '';
    if (sheet.drawing) {
      const originCol = cols.find((c) => c >= o.firstCol) ?? o.firstCol;
      const originRow = rows.find((r) => r >= o.firstRow) ?? o.firstRow;
      const sheetX = (c: number): number => {
        let v = 0;
        for (let i = 0; i < c; i++) v += o.widths(i);
        return v;
      };
      const sheetY = (r: number): number => {
        let v = 0;
        for (let i = 0; i < r; i++) v += o.heightOf(i);
        return v;
      };
      const shiftX = sheetX(originCol) - (xOf.get(originCol) ?? 0);
      const shiftY = sheetY(originRow) - (yOf.get(originRow) ?? 0);
      drawings = this.drawDrawing(sheet, sheet.drawing, page.dict, { sheetX, sheetY, shiftX, shiftY, widths: o.widths, heightOf: o.heightOf });
      if (drawings) drawings = `q 0 ${fmt(-(rows.reduce((a, r) => a + o.heightOf(r), 0)))} ${fmt(cols.reduce((a, c) => a + o.widths(c), 0))} ${fmt(rows.reduce((a, r) => a + o.heightOf(r), 0))} re W n\n${drawings}Q\n`;
    }
    const content = `q ${fmt(o.scale)} 0 0 ${fmt(o.scale)} ${fmt(left)} ${fmt(originY)} cm\n${fills}${lines}${text}${edges.map((e) => e.ops).join('')}${drawings}Q\n`;
    tree.setContentBytes(page.dict, new TextEncoder().encode(content));
    for (const link of sheet.links) {
      for (let r = link.rect.r0; r <= link.rect.r1; r++) {
        for (let c = link.rect.c0; c <= link.rect.c1; c++) {
          if (!inPage(c, r)) continue;
          const x = left + xOf.get(c)! * o.scale;
          const y = originY - (yOf.get(r)! + o.heightOf(r)) * o.scale;
          const annot = new PdfDict({ Type: N('Annot'), Subtype: N('Link'), Rect: [x, y, x + o.widths(c) * o.scale, y + o.heightOf(r) * o.scale], Border: [0, 0, 0], A: new PdfDict({ S: N('URI'), URI: Str(link.uri) }) });
          const ref = this.doc.alloc(annot);
          const annots = this.doc.arrayOf(page.dict.get('Annots'));
          if (annots) annots.push(ref);
          else page.dict.set('Annots', [ref]);
        }
      }
    }
    this.pageJobs.push({ sheet, page: page.dict, width: o.pw, height: o.ph, number: 0, first: false });
  }

  private cellOps(sheet: Sheet, cell: Cell, style: CellStyle, override: Partial<FontStyle>, o: { c: number; r: number; x: number; y: number; w: number; h: number; merged: boolean; page: { dict: PdfDict }; cols: number[]; xOf: Map<number, number>; widths: (c: number) => number; clipLeft?: number }): string {
    if (!o.w || !o.h) return '';
    const f: FontStyle = { ...style.font, ...override };
    const page = o.page.dict;
    const isNumber = typeof cell.value === 'number';
    const padLeft = this.digit * 0.43;
    const pad = this.digit * 0.28;
    const available = o.w - 3.75;
    let shown = cell.shown;
    const handle = (t: string): FontHandle => this.fontHandle(f, t);
    // Numbers that do not fit give up digits if they can, and otherwise show as hashes.
    let hashes = !!shown.hashes;
    // Where only a stand-in font is here, what fits goes by the width the real one would have.
    const standIn = (t: string): number => {
      const font = handle(t);
      const known = font.embedded ? undefined : FONT_SHARES[f.family.toLowerCase()];
      return known ? known.digit / Math.max(font.widthOf('0', 1), 0.01) : 1;
    };
    if (isNumber && !hashes && !shown.left && !style.wrap) {
      const fits = (t: string): boolean => handle(t).widthOf(t, f.size) * standIn(t) <= available + 0.01;
      if (shown.general) {
        let found: string | null = null;
        for (let n = 11; n >= 1 && found === null; n--) {
          const t = generalNumber(cell.value as number, n);
          if (t && fits(t)) found = t;
        }
        if (found === null) hashes = true;
        else if (found !== shown.text) shown = { ...shown, text: found };
      } else if (!fits(shown.text.trimEnd()) && !style.shrink) hashes = true;
    } else if (isNumber && shown.left !== undefined && !hashes) {
      const whole = (shown.left ?? '') + (shown.right ?? '');
      if (handle(whole).widthOf(whole, f.size) * standIn(whole) > available + 0.01) hashes = true;
    }
    if (hashes) {
      const one = handle('#').widthOf('#', f.size);
      const count = Math.max(1, Math.floor(available / Math.max(one, 0.1)));
      shown = { text: '#'.repeat(count) };
    }
    if (!shown.text) return '';
    const alignDefault = isNumber ? 'right' : typeof cell.value === 'boolean' || cell.isError ? 'center' : 'left';
    const align = style.hAlign && style.hAlign !== 'general' ? style.hAlign : alignDefault;
    const indent = style.indent * this.digit * 1.34;
    const lineH = this.lineHeightOf(f);
    const vAlign = style.vAlign ?? 'bottom';
    const metrics = handle(shown.text).lineMetrics;
    const descent = metrics ? (metrics.descent / 1000) * f.size : f.size * 0.212;
    const color = f.color.map(fmt).join(' ');
    const showText = (t: string, font: FontHandle, x: number, baseline: number, size: number, col: string): string => {
      const res = addFontResource(this.doc, page, font);
      return `BT ${col} rg /${res} ${fmt(size)} Tf ${fmt(x)} ${fmt(baseline)} Td ${hexString(font.encodeString(t))} Tj ET\n`;
    };
    // A fill puts what is before it at the left of the cell and what is after at the right.
    if (shown.left !== undefined && !hashes) {
      const base = -o.y - o.h + descent + 0.16;
      let out = '';
      if (shown.left) out += showText(shown.left, handle(shown.left), o.x + padLeft, base, f.size, color);
      if (shown.right) {
        const w = handle(shown.right).widthOf(shown.right, f.size);
        out += showText(shown.right, handle(shown.right), o.x + o.w - pad - w, base, f.size, color);
      }
      return out;
    }
    // Turned text is set about the middle of its cell.
    if (style.rotation) {
      const t = shown.text;
      const font = handle(t);
      if (style.rotation === 255) {
        let out = '';
        let baseline = -o.y - f.size;
        for (const ch of t) {
          const w = font.widthOf(ch, f.size);
          out += showText(ch, font, o.x + (o.w - w) / 2, baseline, f.size, color);
          baseline -= lineH;
        }
        return out;
      }
      const degrees = style.rotation > 90 ? 90 - style.rotation : style.rotation;
      const a = (degrees * Math.PI) / 180;
      const w = font.widthOf(t, f.size);
      const [cs, sn] = [Math.cos(a), Math.sin(a)];
      const blockW = Math.abs(w * cs) + Math.abs(lineH * sn);
      const blockH = Math.abs(w * sn) + Math.abs(lineH * cs);
      const startX = (align === 'center' ? o.x + (o.w - blockW) / 2 : align === 'right' ? o.x + o.w - blockW - pad : o.x + padLeft) + (degrees > 0 ? lineH * sn : 0);
      const startY = vAlign === 'top' ? -o.y - blockH + (degrees > 0 ? descent : w * Math.abs(sn)) : vAlign === 'center' ? -o.y - (o.h + blockH) / 2 + (degrees > 0 ? descent : w * Math.abs(sn)) : -o.y - o.h + (degrees > 0 ? descent : w * Math.abs(sn));
      const res = addFontResource(this.doc, page, font);
      return `q ${fmt(o.x)} ${fmt(-o.y - o.h)} ${fmt(o.w)} ${fmt(o.h)} re W n BT ${color} rg /${res} ${fmt(f.size)} Tf ${fmt(cs)} ${fmt(sn)} ${fmt(-sn)} ${fmt(cs)} ${fmt(startX)} ${fmt(startY)} Tm ${hexString(font.encodeString(t))} Tj ET Q\n`;
    }
    let size = f.size;
    const drawnCell: Cell = shown === cell.shown ? cell : { ...cell, shown, runs: undefined };
    const room = Math.max(4, o.w - pad - padLeft - indent);
    const usedFont: Partial<FontStyle> = { ...override };
    if (style.shrink && !style.wrap) {
      const w = handle(shown.text).widthOf(shown.text, size);
      if (w > room) size = Math.max(1, (size * room) / w);
      usedFont.size = size;
    }
    const lines = this.layoutCell(drawnCell, style, room, usedFont);
    const widthOfLine = (line: typeof lines[number]): number => line.reduce((a, s) => a + s.width, 0);
    const heights = lines.map((line) => Math.max(...line.map((s) => this.lineHeightOf(s.font)), line.length ? 0 : lineH));
    const block = heights.reduce((a, b) => a + b, 0);
    // How far text can run on before something stops it, or it reaches the page's edge.
    let clipRight = o.x + o.w;
    let clipLeft = o.clipLeft ?? o.x;
    const single = lines.length === 1;
    const lineWidth = single ? widthOfLine(lines[0]) : 0;
    const textCell = typeof cell.value === 'string';
    if (!style.wrap && !o.merged && textCell) {
      if ((align === 'left' || align === 'center') && lineWidth + pad > o.w) {
        for (const k of o.cols) {
          if (k <= o.c) continue;
          const next = sheet.cells.get(key(k, o.r));
          if (next && next.shown.text !== '') break;
          clipRight = o.xOf.get(k)! + o.widths(k);
        }
      }
      if ((align === 'right' || align === 'center') && lineWidth + pad > o.w) {
        for (let i = o.cols.length - 1; i >= 0; i--) {
          const k = o.cols[i];
          if (k >= o.c) continue;
          const next = sheet.cells.get(key(k, o.r));
          if (next && next.shown.text !== '') break;
          clipLeft = o.xOf.get(k)!;
        }
      }
    }
    let top: number;
    if (vAlign === 'top') top = -o.y;
    else if (vAlign === 'center' || vAlign === 'justify' || vAlign === 'distributed') top = -o.y - (o.h - block) / 2;
    else top = -o.y - o.h + block;
    let out = '';
    let pen = top;
    lines.forEach((line, i) => {
      const hh = heights[i];
      const w = widthOfLine(line);
      const baseline = pen - hh + descent + 0.16;
      pen -= hh;
      let px: number;
      if (align === 'right') px = o.x + o.w - pad - w - indent;
      else if (align === 'center' || align === 'centerContinuous') px = o.x + (o.w - w) / 2;
      else px = o.x + padLeft + indent;
      if (line.length === 1 && align === 'fill' && w > 0) {
        // Fill repeats the text across the cell.
        const times = Math.max(1, Math.floor(room / w));
        for (let k = 0; k < times; k++) out += showText(line[0].text, line[0].handle, o.x + padLeft + k * w, baseline, line[0].font.size, line[0].font.color.map(fmt).join(' '));
        return;
      }
      for (const s of line) {
        const seg = s.font;
        const segSize = seg.script ? seg.size * 0.66 : seg.size;
        const rise = seg.script === 'superscript' ? seg.size * 0.33 : seg.script === 'subscript' ? -seg.size * 0.14 : 0;
        const col = seg.color.map(fmt).join(' ');
        if (s.text.trim()) out += showText(s.text, s.handle, px, baseline + rise, segSize, col);
        if ((seg.underline || seg.strike) && s.width > 0 && s.text.trim()) {
          const ly = baseline + (seg.underline ? -segSize * 0.12 : segSize * 0.3);
          out += `q ${col} RG ${fmt(Math.max(0.5, segSize * 0.05))} w ${fmt(px)} ${fmt(ly)} m ${fmt(px + s.width)} ${fmt(ly)} l S Q\n`;
        }
        px += s.width;
      }
    });
    if (!out) return '';
    const needsClip = o.clipLeft !== undefined || block > o.h + 0.5 || lineWidth + pad > o.w || style.wrap;
    return needsClip ? `q ${fmt(clipLeft)} ${fmt(-o.y - o.h)} ${fmt(Math.max(clipRight - clipLeft, 0.1))} ${fmt(o.h)} re W n\n${out}Q\n` : out;
  }

  // ---------------------------------------------------------------- what is drawn on a sheet

  private drawDrawing(sheet: Sheet, part: Part, page: PdfDict, o: { sheetX: (c: number) => number; sheetY: (r: number) => number; shiftX: number; shiftY: number; widths: (c: number) => number; heightOf: (r: number) => number }): string {
    let out = '';
    const ctx: DrawContext = { part, theme: this.drawingTheme, page, H: 0, group: { sx: 1, sy: 1, dx: -o.shiftX, dy: -o.shiftY }, defaultSize: 11 };
    const position = (mark: XmlNode | undefined): { x: number; y: number } | null => {
      if (!mark) return null;
      const [col, colOff, row, rowOff] = ['col', 'colOff', 'row', 'rowOff'].map((n) => Number(xmlText(xmlChild(mark, n))));
      const across = this.digit / (this.screenDigit * 0.75);
      return { x: o.sheetX(col) + Math.min((colOff / EMU) * across, o.widths(col)), y: o.sheetY(row) + Math.min((rowOff / EMU) * this.rowFactor, o.heightOf(row)) };
    };
    for (const anchor of this.anchorsOf(part)) {
      const kind = localName(anchor.name);
      let box: { x: number; y: number; w: number; h: number } | null = null;
      if (kind === 'twoCellAnchor') {
        const [a, b] = [position(xmlChild(anchor, 'from')), position(xmlChild(anchor, 'to'))];
        if (a && b) box = { x: a.x, y: a.y, w: Math.max(0, b.x - a.x), h: Math.max(0, b.y - a.y) };
      } else if (kind === 'oneCellAnchor') {
        const a = position(xmlChild(anchor, 'from'));
        const e = xmlChild(anchor, 'ext');
        if (a && e) box = { x: a.x, y: a.y, w: Number(e.attrs.cx) / EMU, h: Number(e.attrs.cy) / EMU };
      } else {
        const p = xmlChild(anchor, 'pos');
        const e = xmlChild(anchor, 'ext');
        if (p && e) box = { x: Number(p.attrs.x) / EMU, y: Number(p.attrs.y) / EMU, w: Number(e.attrs.cx) / EMU, h: Number(e.attrs.cy) / EMU };
      }
      if (!box || !box.w || !box.h) continue;
      out += this.drawAnchored(anchor, box, sheet, ctx);
    }
    return out;
  }

  private drawAnchored(anchor: XmlNode, box: { x: number; y: number; w: number; h: number }, sheet: Sheet, ctx: DrawContext): string {
    let out = '';
    for (const c of xmlChildren(anchor)) {
      const name = localName(c.name);
      if (name === 'pic') out += this.dr.drawPicture(withBox(c, 'spPr', box), ctx);
      else if (name === 'sp' || name === 'cxnSp') out += this.dr.drawShape(withBox(c, 'spPr', box), ctx);
      else if (name === 'grpSp') out += this.drawGroup(withBox(c, 'grpSpPr', box), ctx, 0);
      else if (name === 'graphicFrame') {
        const chart = xmlDescend(c, 'chart')[0];
        const part = chart ? this.pkg.byId(ctx.part, chart.attrs['r:id']) : null;
        if (part && isChartEx(part)) out += drawChartEx(this.dr, part, ctx, { x: ctx.group.dx + box.x, y: -(ctx.group.dy + box.y) - box.h, w: box.w, h: box.h }, { framed: true, grid: (ref) => this.cellGrid(ref, sheet) });
        else if (part) out += drawChart(this.dr, part, ctx, { x: ctx.group.dx + box.x, y: -(ctx.group.dy + box.y) - box.h, w: box.w, h: box.h }, { framed: true, cells: (ref) => this.cellsFor(ref, sheet) });
        else this.notes.add('Some objects drawn on sheets were left out.');
      } else if (name === 'AlternateContent') {
        const branch = alternateBranch(c);
        if (branch) out += this.drawAnchored(branch, box, sheet, ctx);
      }
    }
    return out;
  }

  private drawGroup(group: XmlNode, ctx: DrawContext, depth: number): string {
    if (depth > 32) return '';
    const props = xmlChild(group, 'grpSpPr');
    const x = props ? xmlChild(props, 'xfrm') : undefined;
    const off = x ? xmlChild(x, 'off') : undefined;
    const ext = x ? xmlChild(x, 'ext') : undefined;
    const chOff = x ? xmlChild(x, 'chOff') : undefined;
    const chExt = x ? xmlChild(x, 'chExt') : undefined;
    let inner = ctx.group;
    if (off && ext && chOff && chExt) {
      const sx = Number(ext.attrs.cx) / Math.max(Number(chExt.attrs.cx), 1);
      const sy = Number(ext.attrs.cy) / Math.max(Number(chExt.attrs.cy), 1);
      inner = { sx: ctx.group.sx * sx, sy: ctx.group.sy * sy, dx: ctx.group.dx + (ctx.group.sx * (Number(off.attrs.x) - Number(chOff.attrs.x) * sx)) / EMU, dy: ctx.group.dy + (ctx.group.sy * (Number(off.attrs.y) - Number(chOff.attrs.y) * sy)) / EMU };
    }
    const here: DrawContext = { ...ctx, group: inner };
    let out = '';
    for (const c of xmlChildren(group)) {
      const name = localName(c.name);
      if (name === 'sp' || name === 'cxnSp') out += this.dr.drawShape(c, here);
      else if (name === 'pic') out += this.dr.drawPicture(c, here);
      else if (name === 'grpSp') out += this.drawGroup(c, here, depth + 1);
    }
    return out;
  }

  /** The values a chart's reference points to, for charts saved without a copy of them. */
  /** The cells a reference covers, in rows. */
  private cellGrid(ref: string, sheet: Sheet): Array<Array<string | number | null>> {
    try {
      const v = evaluateFormula(ref, (s, c, r) => this.cellValue(this.sheetNamed(s, sheet), c, r, 0), this.formulaOptions(sheet));
      if (v instanceof FormulaRange) {
        const flat = v.values().map((x) => (typeof x === 'boolean' ? (x ? 1 : 0) : x));
        const width = Math.max(1, v.width);
        const rows: Array<Array<string | number | null>> = [];
        for (let i = 0; i < flat.length; i += width) rows.push(flat.slice(i, i + width));
        return rows;
      }
      if (v !== undefined && v !== null) return [[typeof v === 'boolean' ? (v ? 1 : 0) : (v as string | number)]];
    } catch {
      // A chart with nothing to read shows nothing.
    }
    return [];
  }

  private cellsFor(ref: string, sheet: Sheet): Array<string | number | null> {
    try {
      const v = evaluateFormula(ref, (s, c, r) => this.cellValue(this.sheetNamed(s, sheet), c, r, 0), this.formulaOptions(sheet));
      if (v instanceof FormulaRange) return v.values().map((x) => (typeof x === 'boolean' ? (x ? 1 : 0) : x));
    } catch {
      // A chart with nothing to read shows nothing.
    }
    return [];
  }

  /** A sheet that is only a chart gets a page of its own, as large as it fits. */
  private drawChartSheet(part: Part): void {
    const drawing = xmlChild(part.root, 'drawing');
    const target = drawing ? this.pkg.byId(part, drawing.attrs['r:id']) : null;
    if (!target) return;
    const margins = xmlChild(part.root, 'pageMargins');
    const inch = (v: string | undefined, d: number): number => (v !== undefined ? Number(v) * 72 : d);
    const [pw, ph] = [792, 612];
    const m = { l: inch(margins?.attrs.left, 50.4), r: inch(margins?.attrs.right, 50.4), t: inch(margins?.attrs.top, 54), b: inch(margins?.attrs.bottom, 54) };
    const tree = pagesOf(this.doc);
    const page = tree.addPage([pw, ph]);
    let out = '';
    const ctx: DrawContext = { part: target, theme: this.drawingTheme, page: page.dict, H: ph, group: { sx: 1, sy: 1, dx: 0, dy: 0 }, defaultSize: 11 };
    for (const chart of xmlDescend(target.root, 'chart')) {
      const chartPart = this.pkg.byId(target, chart.attrs['r:id']);
      const box: Box = { x: m.l, y: m.b, w: pw - m.l - m.r, h: ph - m.t - m.b };
      if (chartPart) out += drawChart(this.dr, chartPart, ctx, box, { framed: true, cells: (ref) => (this.sheets[0] ? this.cellsFor(ref, this.sheets[0]) : []) });
    }
    tree.setContentBytes(page.dict, new TextEncoder().encode(out));
  }

  // ---------------------------------------------------------------- headers and footers

  private headerText(code: string, page: number, total: number, sheet: Sheet): Array<{ where: 'L' | 'C' | 'R'; pieces: Array<{ text: string; family?: string; size?: number; bold: boolean; italic: boolean; color?: Rgb }> }> {
    const out: ReturnType<XlsxReader['headerText']> = [];
    let where: 'L' | 'C' | 'R' = 'C';
    let current: ReturnType<XlsxReader['headerText']>[number] = { where, pieces: [] };
    out.push(current);
    let bold = false;
    let italic = false;
    let family: string | undefined;
    let size: number | undefined;
    let color: Rgb | undefined;
    let buffer = '';
    const flush = (): void => {
      if (buffer) current.pieces.push({ text: buffer, family, size, bold, italic, color });
      buffer = '';
    };
    for (let i = 0; i < code.length; i++) {
      const ch = code[i];
      if (ch !== '&') {
        buffer += ch;
        continue;
      }
      const next = code[++i];
      if (next === undefined) break;
      if (next === 'L' || next === 'C' || next === 'R') {
        flush();
        where = next;
        current = out.find((s) => s.where === where) ?? { where, pieces: [] };
        if (!out.includes(current)) out.push(current);
      } else if (next === '&') buffer += '&';
      else if (next === 'P') buffer += String(page);
      else if (next === 'N') buffer += String(total);
      else if (next === 'A') buffer += sheet.name;
      else if (next === 'D') {
        const d = new Date();
        buffer += `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
      } else if (next === 'T') {
        const d = new Date();
        const h = d.getHours();
        buffer += `${h % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
      } else if (next === 'F' || next === 'Z') buffer += '';
      else if (next === 'G') this.notes.add('Pictures in sheet headers and footers were left out.');
      else if (next === 'B') {
        flush();
        bold = !bold;
      } else if (next === 'I') {
        flush();
        italic = !italic;
      } else if (next === '"') {
        flush();
        const end = code.indexOf('"', i + 1);
        const spec = code.slice(i + 1, end < 0 ? code.length : end);
        i = end < 0 ? code.length : end;
        const [name, style = ''] = spec.split(',');
        family = name === '-' ? undefined : name;
        bold = /bold/i.test(style);
        italic = /italic|oblique/i.test(style);
      } else if (next === 'K') {
        flush();
        const m = /^[0-9A-Fa-f]{6}/.exec(code.slice(i + 1));
        if (m) {
          color = hex(m[0]);
          i += 6;
        }
      } else if (/\d/.test(next)) {
        flush();
        let digits = next;
        while (/\d/.test(code[i + 1] ?? '')) digits += code[++i];
        size = Number(digits);
      }
    }
    flush();
    return out;
  }

  private drawHeaders(): void {
    const total = this.pageJobs.length;
    const seen = new Map<Sheet, number>();
    let running = 0;
    for (const job of this.pageJobs) {
      running++;
      const inSheet = (seen.get(job.sheet) ?? 0) + 1;
      seen.set(job.sheet, inSheet);
      const number = job.sheet.setup.firstPage !== undefined ? job.sheet.setup.firstPage + inSheet - 1 : running;
      const hf = job.sheet.headerFooter;
      if (!hf) continue;
      const pick = (kind: 'Header' | 'Footer'): string => {
        if (hf.attrs.differentFirst === '1' && inSheet === 1) return xmlText(xmlChild(hf, `first${kind}`));
        if (hf.attrs.differentOddEven === '1' && number % 2 === 0) return xmlText(xmlChild(hf, `even${kind}`));
        return xmlText(xmlChild(hf, `odd${kind}`));
      };
      const m = job.sheet.setup.margins;
      let content = '';
      const place = (code: string, baselineOf: (height: number, descent: number) => number): void => {
        if (!code) return;
        for (const section of this.headerText(code, number, total, job.sheet)) {
          // Headers can have line breaks in them, and those at the ends mean nothing.
          const fonts = section.pieces.map((raw) => ({ ...raw, text: raw.text.replace(/\s*[\r\n]+\s*/g, ' ') })).filter((raw) => raw.text.trim()).map((p) => {
            const f = { family: p.family ?? this.drawingTheme.minorFont, bold: p.bold, italic: p.italic };
            const handle = this.fontHandle(f, p.text);
            return { p, handle, size: p.size ?? 11, width: handle.widthOf(p.text, p.size ?? 11) };
          });
          if (!fonts.length) continue;
          const width = fonts.reduce((a, f) => a + f.width, 0);
          const tallest = Math.max(...fonts.map((f) => f.size));
          let x = section.where === 'L' ? m.left : section.where === 'R' ? job.width - m.right - width : (job.width - width) / 2;
          const y = baselineOf(tallest * 1.22, tallest * 0.25);
          for (const f of fonts) {
            const res = addFontResource(this.doc, job.page, f.handle);
            content += `BT ${(f.p.color ?? [0, 0, 0]).map(fmt).join(' ')} rg /${res} ${fmt(f.size)} Tf ${fmt(x)} ${fmt(y)} Td ${hexString(f.handle.encodeString(f.p.text))} Tj ET\n`;
            x += f.width;
          }
        }
      };
      place(pick('Header'), (h, d) => job.height - m.header - h + d);
      place(pick('Footer'), (_h, d) => m.footer + d);
      if (content) pagesOf(this.doc).addContent(job.page, new TextEncoder().encode(content));
    }
  }

  convert(o: { size?: [number, number]; landscape?: boolean } = {}): { doc: PdfDocument; notes: string[] } {
    const book = this.pkg.part('xl/workbook.xml');
    if (!book) throw new Error('Not an Excel workbook');
    this.doc = PdfDocument.create();
    this.dr = new DrawingReader(this.doc, this.pkg);
    this.readTheme();
    this.readStyles();
    this.readSharedStrings();
    const root = book.root;
    this.date1904 = ['1', 'true'].includes(xmlChild(root, 'workbookPr')?.attrs.date1904 ?? '');
    this.fullCalc = xmlChild(root, 'calcPr')?.attrs.fullCalcOnLoad === '1';
    const list = xmlChild(root, 'sheets');
    const entries = list ? xmlChildren(list, 'sheet') : [];
    const defined = xmlChild(root, 'definedNames');
    for (const d of defined ? xmlChildren(defined, 'definedName') : []) {
      const name = d.attrs.name ?? '';
      const text = xmlText(d);
      if (name === '_xlnm.Print_Area') this.printAreas.set(Number(d.attrs.localSheetId ?? 0), text);
      else if (name === '_xlnm.Print_Titles') this.printTitles.set(Number(d.attrs.localSheetId ?? 0), text);
      else if (!this.names.has(name.toLowerCase())) this.names.set(name.toLowerCase(), text);
    }
    const order: Array<{ sheet?: Sheet; chart?: Part }> = [];
    entries.forEach((s, index) => {
      const part = this.pkg.byId(book, s.attrs['r:id']);
      if (!part) return;
      const hidden = s.attrs.state === 'hidden' || s.attrs.state === 'veryHidden';
      const rel = book.rels.get(s.attrs['r:id']);
      if (rel?.type === 'chartsheet') {
        if (!hidden) order.push({ chart: part });
        return;
      }
      const sheet = this.readSheet(s.attrs.name ?? `Sheet ${index + 1}`, index, part);
      this.sheets.push(sheet);
      if (!hidden) order.push({ sheet });
    });
    this.finishCells();
    this.measureDefaultFont();
    for (const entry of order) {
      if (entry.sheet) this.drawSheet(entry.sheet, o);
      else if (entry.chart) this.drawChartSheet(entry.chart);
    }
    this.drawHeaders();
    if (!pagesOf(this.doc).count) pagesOf(this.doc).addPage();
    this.readProperties();
    return { doc: this.doc, notes: [...this.notes] };
  }

  private readProperties(): void {
    const core = this.pkg.part('docProps/core.xml');
    if (!core) return;
    const put = (name: string, tag: string): void => {
      const v = xmlText(xmlChild(core.root, tag)).trim();
      if (v) this.doc.info.set(name, Str(v));
    };
    put('Title', 'title');
    put('Author', 'creator');
    put('Subject', 'subject');
  }
}

/** Raised when formulas chain deeper than can be followed in one go. */
class DeepFormula extends Error {}

/** A small mark for a conditional format's icon set, drawn rather than taken from Excel's pictures. */
function iconOps(icon: { set: string; level: number; count: number }, x: number, cy: number, s: number): string {
  const r = s / 2;
  const cx = x + r;
  const share = icon.count > 1 ? icon.level / (icon.count - 1) : 1;
  const RED: Rgb = [0.85, 0.2, 0.2];
  const AMBER: Rgb = [0.95, 0.7, 0.15];
  const GREEN: Rgb = [0.2, 0.65, 0.3];
  const color = (share < 0.34 ? RED : share < 0.67 ? AMBER : GREEN).map(fmt).join(' ');
  const circle = (rad: number): string => {
    const k = rad * 0.5522847;
    return `${fmt(cx + rad)} ${fmt(cy)} m ${fmt(cx + rad)} ${fmt(cy + k)} ${fmt(cx + k)} ${fmt(cy + rad)} ${fmt(cx)} ${fmt(cy + rad)} c ${fmt(cx - k)} ${fmt(cy + rad)} ${fmt(cx - rad)} ${fmt(cy + k)} ${fmt(cx - rad)} ${fmt(cy)} c ${fmt(cx - rad)} ${fmt(cy - k)} ${fmt(cx - k)} ${fmt(cy - rad)} ${fmt(cx)} ${fmt(cy - rad)} c ${fmt(cx + k)} ${fmt(cy - rad)} ${fmt(cx + rad)} ${fmt(cy - k)} ${fmt(cx + rad)} ${fmt(cy)} c h`;
  };
  const poly = (pts: Array<[number, number]>): string => `${pts.map(([a, b], i) => `${fmt(cx + a * r)} ${fmt(cy + b * r)} ${i ? 'l' : 'm'}`).join(' ')} h`;
  if (/Arrows/.test(icon.set)) {
    const up = poly([[0, 1], [1, 0], [0.4, 0], [0.4, -1], [-0.4, -1], [-0.4, 0], [-1, 0]]);
    const down = poly([[0, -1], [1, 0], [0.4, 0], [0.4, 1], [-0.4, 1], [-0.4, 0], [-1, 0]]);
    const side = poly([[1, 0], [0, 1], [0, 0.4], [-1, 0.4], [-1, -0.4], [0, -0.4], [0, -1]]);
    const shape = share < 0.34 ? down : share < 0.67 ? side : up;
    return `q ${/Gray/.test(icon.set) ? '0.5 0.5 0.5' : color} rg ${shape} f Q\n`;
  }
  if (/Signs/.test(icon.set)) {
    if (share < 0.34) return `q ${color} rg ${poly([[0, 1], [1, 0], [0, -1], [-1, 0]])} f Q\n`;
    if (share < 0.67) return `q ${color} rg ${poly([[0, 1], [1, -0.9], [-1, -0.9]])} f Q\n`;
    return `q ${color} rg ${circle(r)} f Q\n`;
  }
  if (/Symbols/.test(icon.set)) {
    const mark = share < 0.34 ? `${fmt(cx - r * 0.5)} ${fmt(cy - r * 0.5)} m ${fmt(cx + r * 0.5)} ${fmt(cy + r * 0.5)} l ${fmt(cx - r * 0.5)} ${fmt(cy + r * 0.5)} m ${fmt(cx + r * 0.5)} ${fmt(cy - r * 0.5)} l` : share < 0.67 ? `${fmt(cx)} ${fmt(cy + r * 0.6)} m ${fmt(cx)} ${fmt(cy - r * 0.15)} l ${fmt(cx)} ${fmt(cy - r * 0.4)} m ${fmt(cx)} ${fmt(cy - r * 0.6)} l` : `${fmt(cx - r * 0.5)} ${fmt(cy)} m ${fmt(cx - r * 0.1)} ${fmt(cy - r * 0.45)} l ${fmt(cx + r * 0.55)} ${fmt(cy + r * 0.45)} l`;
    return `q ${color} rg ${circle(r)} f 1 1 1 RG ${fmt(r * 0.3)} w ${mark} S Q\n`;
  }
  if (/Flags/.test(icon.set)) return `q ${color} rg ${color.replace(/rg/, '')} RG 0.6 w ${fmt(cx - r * 0.7)} ${fmt(cy - r)} m ${fmt(cx - r * 0.7)} ${fmt(cy + r)} l S ${poly([[-0.7, 1], [0.9, 0.45], [-0.7, -0.1]])} f Q\n`;
  if (/Rating|Stars/.test(icon.set)) {
    let out = '';
    const bars = Math.max(1, icon.count - 1);
    for (let i = 0; i < bars; i++) {
      const h = ((i + 1) / bars) * s;
      const w = s / (bars * 1.4);
      const on = i < icon.level;
      out += `q ${on ? '0.2 0.4 0.75' : '0.8 0.8 0.8'} rg ${fmt(x + i * (s / bars))} ${fmt(cy - r)} ${fmt(w)} ${fmt(h)} re f Q\n`;
    }
    return out;
  }
  if (/Quarters/.test(icon.set)) return `q 0.25 0.25 0.25 RG 0.6 w ${circle(r)} S q ${fmt(0.2 + 0.7 * (1 - share))} g ${circle(r * 0.75)} f Q Q\n`;
  return `q ${color} rg ${circle(r)} f Q\n`;
}

export function readXlsx(bytes: Uint8Array, o: { size?: [number, number]; landscape?: boolean } = {}): { doc: PdfDocument; notes: string[] } {
  return new XlsxReader(bytes).convert(o);
}
