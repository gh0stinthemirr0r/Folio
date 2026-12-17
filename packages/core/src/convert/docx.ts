/**
 * Word to PDF, laid out the way Word lays out: styles and their inheritance, numbering, sections and columns,
 * tables with their styles, floating pictures and text boxes that text runs around, headers, footers, footnotes
 * and fields. Word has no fixed layout in its files, so this works it out, and the measures it goes by were
 * taken from what Word itself produces.
 */
import { unzipSync } from 'fflate';
import { PdfDocument } from '../document';
import { N, PdfDict, Str, formatNumber as fmt } from '../objects';
import { pagesOf } from '../pages';
import { XmlNode, localName, xmlChild, xmlChildren, xmlDescend, xmlText } from '../xml';
import { FontHandle, fontsOf } from '../fonts/embed';
import { addFontResource } from '../edit/stamping';
import { hexString } from '../annots/appearance';
import { writeBookmarks, BookmarkInput } from '../nav';
import { Box, DrawContext, DrawingReader, EMU, IDENTITY, OfficePackage, Part, Rgb, Theme, fromHsl, geometryOf, pt, readTheme, showOp, symbolBullet, toHsl, withBox } from './drawingml';
import { drawChart } from './chart';
import { drawChartEx, isChartEx } from './chartex';
import { layoutMath } from './math';

const tw = (v: string | undefined): number | undefined => (v === undefined || v === '' ? undefined : Number(v) / 20);

const isOn = (n: XmlNode | undefined): boolean | undefined => {
  if (!n) return undefined;
  const v = n.attrs['w:val'];
  return v === undefined || !(v === '0' || v === 'false' || v === 'off');
};

const clean = <T extends object>(o: T): T => {
  for (const k of Object.keys(o) as Array<keyof T>) if (o[k] === undefined) delete o[k];
  return o;
};

interface RunProps {
  style?: string;
  family?: string;
  eastAsia?: string;
  size?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: string;
  underlineColor?: Rgb;
  strike?: boolean;
  dstrike?: boolean;
  caps?: boolean;
  smallCaps?: boolean;
  color?: Rgb | 'auto';
  highlight?: Rgb;
  shade?: Rgb;
  script?: string;
  spacing?: number;
  scale?: number;
  position?: number;
  hidden?: boolean;
  kern?: number;
}

interface BorderLine {
  width: number;
  color: Rgb | 'auto';
  space: number;
  style: string;
}

interface TabStop {
  pos: number;
  align: string;
  leader?: string;
}

interface ParaProps {
  style?: string;
  align?: string;
  left?: number;
  right?: number;
  firstLine?: number;
  hanging?: number;
  before?: number;
  after?: number;
  beforeAuto?: boolean;
  afterAuto?: boolean;
  line?: number;
  lineRule?: string;
  keepNext?: boolean;
  keepLines?: boolean;
  pageBreakBefore?: boolean;
  widow?: boolean;
  numId?: number;
  ilvl?: number;
  borders?: Record<string, BorderLine>;
  shade?: Rgb;
  tabs?: TabStop[];
  contextual?: boolean;
  outline?: number;
}

interface CellProps {
  borders?: Record<string, BorderLine | null>;
  shade?: Rgb;
  vAlign?: string;
  margins?: { l?: number; r?: number; t?: number; b?: number };
  span?: number;
  vMerge?: string;
  noWrap?: boolean;
}

interface TableStylePart {
  run?: RunProps;
  para?: ParaProps;
  cell?: CellProps;
}

interface StyleDef {
  id: string;
  type: string;
  name: string;
  basedOn?: string;
  para?: ParaProps;
  run?: RunProps;
  table?: { borders?: Record<string, BorderLine | null>; margins?: CellProps['margins']; shade?: Rgb; rowBands: number; colBands: number; indent?: number };
  parts?: Map<string, TableStylePart>;
  whole?: TableStylePart;
}

interface Level {
  format: string;
  text: string;
  start: number;
  suffix: string;
  justify: string;
  para?: ParaProps;
  run?: RunProps;
  restart?: number;
  forceDecimal: boolean;
}

/** Something to place on the page, whose size is known and which can paint itself. */
interface Drawn {
  w: number;
  h: number;
  /** How far it goes below the line it sits on, for an equation. A picture sits right on it. */
  descent?: number;
  paint: (box: Box, ctx: DrawContext) => string;
}

interface Anchor {
  drawn: Drawn;
  behind: boolean;
  z: number;
  hFrom: string;
  hOffset?: number;
  hAlign?: string;
  hShare?: number;
  vShare?: number;
  vFrom: string;
  vOffset?: number;
  vAlign?: string;
  wrap: string;
  side: string;
  dist: { l: number; r: number; t: number; b: number };
  /** The outline text goes around, as shares of the object's size, with y running down. */
  outline?: Array<[number, number]>;
}

type Item =
  | { k: 'text'; text: string; run: RunProps; href?: string }
  | { k: 'tab'; run: RunProps }
  | { k: 'br'; run: RunProps }
  | { k: 'page' }
  | { k: 'column' }
  | { k: 'inline'; drawn: Drawn; run: RunProps }
  | { k: 'float'; anchor: Anchor }
  | { k: 'field'; name: string; run: RunProps }
  | { k: 'note'; id: string; kind: 'footnote' | 'endnote'; number: number; run: RunProps };

interface Para {
  kind: 'p';
  props: ParaProps;
  items: Item[];
  mark: RunProps;
  styleId?: string;
  label?: { text: string; run: RunProps; suffix: string; symbol?: { family: string; char: string } };
  heading?: number;
  sectionEnd?: XmlNode;
}

interface CellModel {
  blocks: Block[];
  props: CellProps;
  gridStart: number;
  gridSpan: number;
  shade?: Rgb;
  borders: Record<string, BorderLine | null>;
  margins: { l: number; r: number; t: number; b: number };
  vAlign: string;
  vMerge?: string;
  /** Laid out, once. */
  frame?: Frame;
  height?: number;
}

interface RowModel {
  cells: CellModel[];
  height?: number;
  exact: boolean;
  header: boolean;
  cantSplit: boolean;
  /** Worked out from what is in it, once. */
  laid?: number;
  /** The thickness of the line above it, which Word counts in the row's height. */
  ruleAbove?: number;
}

interface TableModel {
  kind: 't';
  rows: RowModel[];
  grid: number[];
  indent: number;
  align?: string;
  width?: { type: string; value: number };
  /** Set for a table that floats, with text going around it. */
  float?: Omit<Anchor, 'drawn'>;
}

type Block = Para | TableModel;

interface Section {
  blocks: Block[];
  w: number;
  h: number;
  top: number;
  bottom: number;
  left: number;
  right: number;
  header: number;
  footer: number;
  gutter: number;
  columns: Array<{ w: number; space: number }>;
  separator: boolean;
  type: string;
  titlePage: boolean;
  refs: { headers: Record<string, string>; footers: Record<string, string> };
  startNumber?: number;
  numberFormat?: string;
  pageBorders?: { offsetFromPage: boolean; edges: Record<string, BorderLine> };
}

interface Rec {
  top: number;
  bottom: number;
  ops: string;
  links: Array<{ box: Box; uri: string }>;
}

interface Exclusion {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  wrap: string;
  side: string;
  /** For text that follows an outline, in page coordinates. */
  outline?: Array<[number, number]>;
}

interface PageState {
  dict: PdfDict;
  section: Section;
  /** The margins on this page, which swap on even pages in a document that mirrors them. */
  left: number;
  right: number;
  number: number;
  index: number;
  under: Array<{ z: number; ops: string }>;
  over: Array<{ z: number; ops: string }>;
  back: string;
  body: string;
  chrome: string;
  exclusions: Exclusion[];
  notes: Array<{ frame: Frame; height: number }>;
  noteHeight: number;
  bookmarks: Array<{ level: number; title: string; y: number }>;
}

/** A column to lay text into: the page itself, or a table cell or a text box in space of its own. */
class Frame {
  records: Rec[] = [];
  /** Where text has reached. */
  y: number;
  /** Space the last paragraph asked for below it, which the next one's may absorb. */
  pendingAfter = 0;
  page?: PageState;
  /** What moves on to the next column or page, for the frames that have them. */
  flow?: BodyFlow;
  dry = false;

  constructor(
    public x0: number,
    public x1: number,
    public top: number,
    public bottom: number,
  ) {
    this.y = top;
  }

  get atTop(): boolean {
    return this.y >= this.top - 0.01;
  }

  room(): number {
    return this.y - this.limit();
  }

  limit(): number {
    return this.flow ? this.flow.columnBottom() : this.bottom;
  }

  emit(ops: string, top: number, bottom: number, links: Rec['links'] = []): void {
    if (!ops && !links.length) return;
    this.records.push({ top, bottom, ops, links });
  }
}

class BodyFlow {
  frame!: Frame;
  page!: PageState;
  section!: Section;
  column = 0;
  sectionTop = 0;
  /** Where each column reached, for what comes after them. */
  reached: number[] = [];
  /** A balanced section's columns stop short of the page's bottom. */
  balanced?: number;
  autoBreak = false;
  /** In a section whose columns are balanced, how much of it is still to come. */
  balancing = false;
  remaining = 0;

  /** The last column with real room in it on this page, which takes whatever the others leave. */
  lastUsable = 0;

  /** Sets how far down columns go on this page, so that what remains comes out even across the room there is. */
  rebalance(): void {
    this.balanced = undefined;
    const count = this.section.columns.length;
    this.lastUsable = count - 1;
    if (!this.balancing) return;
    const top = this.frame.y;
    const bottom = this.pageBottom();
    const here = this.column;
    // How much of each column is free at each height, since text going around something takes more lines.
    const step = 6;
    const rows = Math.max(0, Math.floor((top - bottom) / step));
    const free: number[][] = [];
    for (let i = 0; i < count; i++) {
      this.setColumn(i);
      const full = this.frame.x1 - this.frame.x0;
      const shares: number[] = [];
      for (let k = 0; k < rows; k++) {
        const span = this.word.freeSpan(this.frame, top - k * step, step);
        shares.push('moveTo' in span ? 0 : (span.x1 - span.x0) / full);
      }
      free.push(shares);
    }
    this.setColumn(here);
    const totals = free.map((shares) => shares.reduce((a, b) => a + b * step, 0));
    for (let i = count - 1; i >= 0; i--) {
      if (totals[i] > (top - bottom) * 0.2) {
        this.lastUsable = i;
        break;
      }
    }
    if (this.remaining >= totals.reduce((a, b) => a + b, 0)) return;
    let fill = 0;
    for (let k = 0; k < rows; k++) {
      for (const shares of free) fill += shares[k] * step;
      if (fill >= this.remaining) {
        this.balanced = top - (k + 1) * step - 8;
        return;
      }
    }
  }

  constructor(readonly word: WordReader) {}

  columnBottom(): number {
    const base = this.pageBottom();
    if (this.balanced !== undefined && this.column < this.lastUsable) return Math.max(base, this.balanced);
    return base;
  }

  pageBottom(): number {
    return this.bodyBottom + this.page.noteHeight;
  }

  bodyBottom = 0;
  bodyTop = 0;

  private columnSpan(i: number): [number, number] {
    const s = this.section;
    let x = this.page.left + s.gutter;
    for (let k = 0; k < i; k++) x += s.columns[k].w + s.columns[k].space;
    return [x, x + s.columns[i].w];
  }

  setColumn(i: number): void {
    this.column = i;
    const [x0, x1] = this.columnSpan(i);
    this.frame.x0 = x0;
    this.frame.x1 = x1;
  }

  /** Starts a section, on a new page or carrying on down the same one. */
  startSection(s: Section, continuous: boolean): void {
    this.section = s;
    this.balanced = undefined;
    this.reached = [];
    if (!this.frame) this.frame = new Frame(0, 0, 0, 0);
    this.frame.flow = this;
    if (continuous && this.page) {
      this.page.section = s;
      this.frame.y -= this.frame.pendingAfter;
      this.frame.pendingAfter = 0;
      this.sectionTop = this.frame.y;
      this.setColumn(0);
      this.frame.top = this.page ? this.sectionTop : this.frame.top;
      return;
    }
    this.newPage(false);
  }

  newPage(auto: boolean): void {
    this.page = this.word.startPage(this.section, this);
    this.autoBreak = auto;
    this.frame.page = this.page;
    this.sectionTop = this.bodyTop;
    this.frame.top = this.bodyTop;
    this.frame.pendingAfter = 0;
    this.frame.y = this.bodyTop;
    this.frame.bottom = this.bodyBottom;
    this.reached = [];
    this.setColumn(0);
    this.rebalance();
  }

  /** The next column if there is one, and otherwise the next page. */
  advance(auto = true): void {
    this.reached[this.column] = this.frame.y;
    if (this.column + 1 < this.section.columns.length && (!this.balancing || this.column < this.lastUsable)) {
      this.setColumn(this.column + 1);
      this.frame.pendingAfter = 0;
      this.frame.y = this.sectionTop;
      this.frame.top = this.sectionTop;
      this.autoBreak = auto;
      return;
    }
    this.newPage(auto);
  }
}

interface Token {
  k: 'word' | 'tab' | 'br' | 'page' | 'column' | 'obj' | 'note';
  text: string;
  run: RunProps;
  font?: FontHandle;
  size: number;
  width: number;
  space: boolean;
  /** Stuck to the token before it, with no place to break between. */
  glue: boolean;
  href?: string;
  drawn?: Drawn;
  note?: { id: string; kind: 'footnote' | 'endnote'; number: number };
  kern: boolean;
  rise: number;
}

interface Piece extends Token {
  x: number;
  leader?: string;
}

interface WLine {
  pieces: Piece[];
  width: number;
  ascent: number;
  descent: number;
  gap: number;
  height: number;
  first: boolean;
  last: boolean;
  /** The line ended where the writer ended it, so justifying leaves it alone. */
  hardEnd: boolean;
  end?: 'page' | 'column';
  left: number;
  right: number;
  notes: NonNullable<Token['note']>[];
}

/** Heights of a line and where its baseline falls, as shares of the size, for stand-ins for fonts that are not here. */
const FONT_LINES: Record<string, { ascent: number; descent: number; gap: number }> = {
  calibri: { ascent: 0.952, descent: 0.269, gap: 0 },
  'calibri light': { ascent: 0.952, descent: 0.269, gap: 0 },
  cambria: { ascent: 0.95, descent: 0.222, gap: 0 },
  arial: { ascent: 0.905, descent: 0.212, gap: 0.033 },
  'times new roman': { ascent: 0.891, descent: 0.216, gap: 0.042 },
  'courier new': { ascent: 0.833, descent: 0.3, gap: 0 },
};

const romanOf = (v: number): string => {
  const table: Array<[number, string]> = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
  let out = '';
  let left = v;
  for (const [value, text] of table) {
    while (left >= value) {
      out += text;
      left -= value;
    }
  }
  return out;
};

const letterOf = (v: number): string => {
  // Word repeats the letter past z: aa, bb, cc.
  if (v <= 0) return '';
  const count = Math.floor((v - 1) / 26) + 1;
  return String.fromCharCode(97 + ((v - 1) % 26)).repeat(count);
};

function numberIn(format: string, n: number): string {
  switch (format) {
    case 'lowerLetter':
      return letterOf(n);
    case 'upperLetter':
      return letterOf(n).toUpperCase();
    case 'lowerRoman':
      return romanOf(n);
    case 'upperRoman':
      return romanOf(n).toUpperCase();
    case 'decimalZero':
      return n < 10 ? `0${n}` : String(n);
    case 'ordinal': {
      const t = n % 100;
      return `${n}${t >= 11 && t <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
    }
    case 'none':
      return '';
    default:
      return String(n);
  }
}

const PRESET_HIGHLIGHT: Record<string, Rgb> = { yellow: [1, 1, 0], green: [0, 1, 0], cyan: [0, 1, 1], magenta: [1, 0, 1], blue: [0, 0, 1], red: [1, 0, 0], darkBlue: [0, 0, 0.55], darkCyan: [0, 0.55, 0.55], darkGreen: [0, 0.39, 0], darkMagenta: [0.55, 0, 0.55], darkRed: [0.55, 0, 0], darkYellow: [0.5, 0.5, 0], darkGray: [0.66, 0.66, 0.66], lightGray: [0.83, 0.83, 0.83], black: [0, 0, 0], white: [1, 1, 1] };

const hexRgb = (h: string | undefined): Rgb | undefined => {
  if (!h || !/^[0-9a-fA-F]{6}$/.test(h)) return undefined;
  const v = parseInt(h, 16);
  return [(v >> 16) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
};

export class WordReader {
  private readonly pkg: OfficePackage;
  private main!: Part;
  private dr!: DrawingReader;
  private doc!: PdfDocument;
  private theme!: Theme;
  private carrier!: PdfDict;
  private styles = new Map<string, StyleDef>();
  private defaultRun: RunProps = {};
  private defaultPara: ParaProps = {};
  private defaultParaStyle?: string;
  private abstractNums = new Map<string, Map<number, Level>>();
  private nums = new Map<number, { abstract: string; overrides: Map<number, { start?: number; level?: Level }> }>();
  private counters = new Map<string, number[]>();
  private started = new Set<string>();
  private defaultTab = 36;
  private evenOdd = false;
  private mirror = false;
  private seeds = new Map<number, Exclusion[]>();
  private reflow = false;
  private compat = 12;
  private splitBreakMark = false;
  /** Older documents add the space after one paragraph to the space before the next. */
  private addSpacing = false;
  private pages: PageState[] = [];
  private totalPages = 1;
  private usesTotal = false;
  private flow!: BodyFlow;
  private noteCount = 0;
  private endnotes: Array<{ id: string; number: number }> = [];
  private fields: Array<{ code: string; stage: 'code' | 'result'; name?: string; href?: string }> = [];
  private storyCache = new Map<string, Block[]>();
  private noteBlocks = new Map<string, { part: Part; node: XmlNode }>();
  private currentPart!: Part;

  constructor(bytes: Uint8Array) {
    this.pkg = new OfficePackage(unzipSync(bytes));
  }

  // ---------------------------------------------------------------- reading properties

  private colorOf(n: XmlNode | undefined, attr = 'w:val', prefix = 'w:theme'): Rgb | 'auto' | undefined {
    if (!n) return undefined;
    const themed = n.attrs[`${prefix}Color`];
    if (themed) {
      const names: Record<string, string> = { dark1: 'dk1', light1: 'lt1', dark2: 'dk2', light2: 'lt2', text1: 'dk1', background1: 'lt1', text2: 'dk2', background2: 'lt2', hyperlink: 'hlink', followedHyperlink: 'folHlink' };
      const base = this.theme.colors.get(names[themed] ?? themed);
      if (base) return this.adjustTheme(base, n.attrs[`${prefix}Tint`], n.attrs[`${prefix}Shade`]);
    }
    const v = n.attrs[attr];
    if (!v || v === 'auto') return 'auto';
    return hexRgb(v);
  }

  private adjustTheme(c: Rgb, tint?: string, shade?: string): Rgb {
    const [h, s, l] = toHsl(c);
    if (tint) {
      const t = parseInt(tint, 16) / 255;
      return fromHsl(h, s, l * t + (1 - t));
    }
    if (shade) return fromHsl(h, s, (l * parseInt(shade, 16)) / 255);
    return c;
  }

  private shadeOf(n: XmlNode | undefined): Rgb | undefined {
    if (!n) return undefined;
    const themed = n.attrs['w:themeFill'];
    let back: Rgb | undefined;
    if (themed) {
      const names: Record<string, string> = { dark1: 'dk1', light1: 'lt1', dark2: 'dk2', light2: 'lt2', text1: 'dk1', background1: 'lt1', text2: 'dk2', background2: 'lt2' };
      const base = this.theme.colors.get(names[themed] ?? themed);
      if (base) back = this.adjustTheme(base, n.attrs['w:themeFillTint'], n.attrs['w:themeFillShade']);
    }
    const v = n.attrs['w:val'];
    back = back ?? hexRgb(n.attrs['w:fill']);
    const front = hexRgb(n.attrs['w:color']);
    if (v === 'solid') return front ?? [0, 0, 0];
    const pct = v ? /^pct(\d+)$/.exec(v)?.[1] : undefined;
    if (pct) {
      const share = Number(pct) / 100;
      const [a, b]: [Rgb, Rgb] = [back ?? [1, 1, 1], front ?? [0, 0, 0]];
      return [a[0] + (b[0] - a[0]) * share, a[1] + (b[1] - a[1]) * share, a[2] + (b[2] - a[2]) * share];
    }
    return back;
  }

  private borderOf(n: XmlNode | undefined): BorderLine | null | undefined {
    if (!n) return undefined;
    const style = n.attrs['w:val'];
    if (!style || style === 'nil' || style === 'none') return null;
    const color = this.colorOf(n, 'w:color');
    return { width: Number(n.attrs['w:sz'] ?? 4) / 8, color: color ?? 'auto', space: Number(n.attrs['w:space'] ?? 0), style };
  }

  private readRun(rPr: XmlNode | undefined): RunProps {
    const out: RunProps = {};
    if (!rPr) return out;
    for (const c of xmlChildren(rPr)) {
      const a = c.attrs;
      switch (localName(c.name)) {
        case 'rStyle':
          out.style = a['w:val'];
          break;
        case 'rFonts': {
          const theme = a['w:asciiTheme'] ?? a['w:hAnsiTheme'];
          if (theme) out.family = /^major/.test(theme) ? this.theme.majorFont : this.theme.minorFont;
          else if (a['w:ascii'] || a['w:hAnsi']) out.family = a['w:ascii'] ?? a['w:hAnsi'];
          if (a['w:eastAsia']) out.eastAsia = a['w:eastAsia'];
          break;
        }
        case 'b':
          out.bold = isOn(c);
          break;
        case 'i':
          out.italic = isOn(c);
          break;
        case 'caps':
          out.caps = isOn(c);
          break;
        case 'smallCaps':
          out.smallCaps = isOn(c);
          break;
        case 'strike':
          out.strike = isOn(c);
          break;
        case 'dstrike':
          out.dstrike = isOn(c);
          break;
        case 'vanish':
          out.hidden = isOn(c);
          break;
        case 'color':
          out.color = this.colorOf(c);
          break;
        case 'sz':
          out.size = Number(a['w:val']) / 2;
          break;
        case 'u':
          out.underline = a['w:val'] && a['w:val'] !== 'none' ? a['w:val'] : 'none';
          {
            const color = this.colorOf(c, 'w:color');
            if (color && color !== 'auto') out.underlineColor = color;
          }
          break;
        case 'highlight':
          if (a['w:val'] === 'none') break;
          out.highlight = PRESET_HIGHLIGHT[a['w:val']];
          break;
        case 'shd':
          out.shade = this.shadeOf(c);
          break;
        case 'vertAlign':
          out.script = a['w:val'];
          break;
        case 'spacing':
          out.spacing = tw(a['w:val']);
          break;
        case 'w':
          out.scale = Number(a['w:val']) / 100;
          break;
        case 'position':
          out.position = Number(a['w:val']) / 2;
          break;
        case 'kern':
          out.kern = Number(a['w:val']) / 2;
          break;
        default:
          break;
      }
    }
    return clean(out);
  }

  private readPara(pPr: XmlNode | undefined): ParaProps {
    const out: ParaProps = {};
    if (!pPr) return out;
    for (const c of xmlChildren(pPr)) {
      const a = c.attrs;
      switch (localName(c.name)) {
        case 'pStyle':
          out.style = a['w:val'];
          break;
        case 'jc':
          out.align = a['w:val'];
          break;
        case 'ind':
          out.left = tw(a['w:left'] ?? a['w:start']);
          out.right = tw(a['w:right'] ?? a['w:end']);
          out.firstLine = tw(a['w:firstLine']);
          out.hanging = tw(a['w:hanging']);
          break;
        case 'spacing':
          out.before = tw(a['w:before']);
          out.after = tw(a['w:after']);
          out.beforeAuto = a['w:beforeAutospacing'] === '1' ? true : undefined;
          out.afterAuto = a['w:afterAutospacing'] === '1' ? true : undefined;
          if (a['w:line'] !== undefined) {
            out.line = Number(a['w:line']);
            out.lineRule = a['w:lineRule'] ?? 'auto';
          }
          break;
        case 'keepNext':
          out.keepNext = isOn(c);
          break;
        case 'keepLines':
          out.keepLines = isOn(c);
          break;
        case 'pageBreakBefore':
          out.pageBreakBefore = isOn(c);
          break;
        case 'widowControl':
          out.widow = isOn(c);
          break;
        case 'contextualSpacing':
          out.contextual = isOn(c);
          break;
        case 'outlineLvl':
          out.outline = Number(a['w:val']);
          break;
        case 'shd':
          out.shade = this.shadeOf(c);
          break;
        case 'numPr': {
          const id = xmlChild(c, 'numId')?.attrs['w:val'];
          const lvl = xmlChild(c, 'ilvl')?.attrs['w:val'];
          if (id !== undefined) out.numId = Number(id);
          if (lvl !== undefined) out.ilvl = Number(lvl);
          break;
        }
        case 'pBdr': {
          const borders: Record<string, BorderLine> = {};
          for (const side of xmlChildren(c)) {
            const b = this.borderOf(side);
            if (b) borders[localName(side.name)] = b;
          }
          out.borders = borders;
          break;
        }
        case 'tabs':
          out.tabs = xmlChildren(c, 'tab').map((t) => ({ pos: tw(t.attrs['w:pos']) ?? 0, align: t.attrs['w:val'] ?? 'left', leader: t.attrs['w:leader'] }));
          break;
        default:
          break;
      }
    }
    return clean(out);
  }

  private readCell(tcPr: XmlNode | undefined): CellProps {
    const out: CellProps = {};
    if (!tcPr) return out;
    for (const c of xmlChildren(tcPr)) {
      const a = c.attrs;
      switch (localName(c.name)) {
        case 'gridSpan':
          out.span = Number(a['w:val']);
          break;
        case 'vMerge':
          out.vMerge = a['w:val'] ?? 'continue';
          break;
        case 'vAlign':
          out.vAlign = a['w:val'];
          break;
        case 'shd':
          out.shade = this.shadeOf(c);
          break;
        case 'noWrap':
          out.noWrap = isOn(c);
          break;
        case 'tcBorders':
          out.borders = this.readBorders(c);
          break;
        case 'tcMar':
          out.margins = this.readMargins(c);
          break;
        default:
          break;
      }
    }
    return clean(out);
  }

  private readBorders(n: XmlNode): Record<string, BorderLine | null> {
    const out: Record<string, BorderLine | null> = {};
    for (const side of xmlChildren(n)) {
      const b = this.borderOf(side);
      const name = localName(side.name);
      if (b !== undefined) out[name === 'start' ? 'left' : name === 'end' ? 'right' : name] = b;
    }
    return out;
  }

  private readMargins(n: XmlNode): CellProps['margins'] {
    const value = (c: XmlNode | undefined): number | undefined => (c && (c.attrs['w:type'] ?? 'dxa') === 'dxa' ? tw(c.attrs['w:w']) : undefined);
    return clean({ l: value(xmlChild(n, 'left') ?? xmlChild(n, 'start')), r: value(xmlChild(n, 'right') ?? xmlChild(n, 'end')), t: value(xmlChild(n, 'top')), b: value(xmlChild(n, 'bottom')) });
  }

  private readStyles(): void {
    const part = this.pkg.related(this.main, 'styles');
    if (!part) return;
    const defaults = xmlChild(part.root, 'docDefaults');
    if (defaults) {
      this.defaultRun = this.readRun(xmlChild(xmlChild(defaults, 'rPrDefault') ?? defaults, 'rPr'));
      this.defaultPara = this.readPara(xmlChild(xmlChild(defaults, 'pPrDefault') ?? defaults, 'pPr'));
    }
    for (const s of xmlChildren(part.root, 'style')) {
      const id = s.attrs['w:styleId'];
      if (!id) continue;
      const type = s.attrs['w:type'] ?? 'paragraph';
      const def: StyleDef = { id, type, name: (xmlChild(s, 'name')?.attrs['w:val'] ?? '').toLowerCase(), basedOn: xmlChild(s, 'basedOn')?.attrs['w:val'], para: this.readPara(xmlChild(s, 'pPr')), run: this.readRun(xmlChild(s, 'rPr')) };
      if (type === 'paragraph' && s.attrs['w:default'] === '1') this.defaultParaStyle = id;
      if (type === 'table') {
        const tblPr = xmlChild(s, 'tblPr');
        const tcPr = xmlChild(s, 'tcPr');
        const borders = tblPr ? xmlChild(tblPr, 'tblBorders') : undefined;
        const margins = tblPr ? xmlChild(tblPr, 'tblCellMar') : undefined;
        def.table = {
          borders: borders ? this.readBorders(borders) : undefined,
          margins: margins ? this.readMargins(margins) : undefined,
          rowBands: Number(tblPr ? (xmlChild(tblPr, 'tblStyleRowBandSize')?.attrs['w:val'] ?? 1) : 1),
          colBands: Number(tblPr ? (xmlChild(tblPr, 'tblStyleColBandSize')?.attrs['w:val'] ?? 1) : 1),
          indent: tblPr ? tw(xmlChild(tblPr, 'tblInd')?.attrs['w:w']) : undefined,
        };
        def.whole = { cell: this.readCell(tcPr) };
        def.parts = new Map();
        for (const p of xmlChildren(s, 'tblStylePr')) {
          const tcp = xmlChild(p, 'tcPr');
          def.parts.set(p.attrs['w:type'], { run: this.readRun(xmlChild(p, 'rPr')), para: this.readPara(xmlChild(p, 'pPr')), cell: this.readCell(tcp) });
        }
      }
      this.styles.set(id, def);
    }
  }

  private styleChain(id: string | undefined): StyleDef[] {
    const out: StyleDef[] = [];
    const seen = new Set<string>();
    let at = id;
    while (at && !seen.has(at)) {
      seen.add(at);
      const s = this.styles.get(at);
      if (!s) break;
      out.unshift(s);
      at = s.basedOn;
    }
    return out;
  }

  private readNumbering(): void {
    const part = this.pkg.related(this.main, 'numbering');
    if (!part) return;
    const level = (l: XmlNode): Level => ({
      format: xmlChild(l, 'numFmt')?.attrs['w:val'] ?? 'decimal',
      text: xmlChild(l, 'lvlText')?.attrs['w:val'] ?? '',
      start: Number(xmlChild(l, 'start')?.attrs['w:val'] ?? 1),
      suffix: xmlChild(l, 'suff')?.attrs['w:val'] ?? 'tab',
      justify: xmlChild(l, 'lvlJc')?.attrs['w:val'] ?? 'left',
      para: this.readPara(xmlChild(l, 'pPr')),
      run: this.readRun(xmlChild(l, 'rPr')),
      restart: xmlChild(l, 'lvlRestart') ? Number(xmlChild(l, 'lvlRestart')!.attrs['w:val']) : undefined,
      forceDecimal: isOn(xmlChild(l, 'isLgl')) === true,
    });
    for (const a of xmlChildren(part.root, 'abstractNum')) {
      const levels = new Map<number, Level>();
      for (const l of xmlChildren(a, 'lvl')) levels.set(Number(l.attrs['w:ilvl'] ?? 0), level(l));
      this.abstractNums.set(a.attrs['w:abstractNumId'], levels);
    }
    for (const n of xmlChildren(part.root, 'num')) {
      const overrides = new Map<number, { start?: number; level?: Level }>();
      for (const o of xmlChildren(n, 'lvlOverride')) {
        const start = xmlChild(o, 'startOverride')?.attrs['w:val'];
        const l = xmlChild(o, 'lvl');
        overrides.set(Number(o.attrs['w:ilvl'] ?? 0), { start: start !== undefined ? Number(start) : undefined, level: l ? level(l) : undefined });
      }
      this.nums.set(Number(n.attrs['w:numId']), { abstract: xmlChild(n, 'abstractNumId')?.attrs['w:val'] ?? '', overrides });
    }
  }

  private levelOf(numId: number, ilvl: number): { level: Level; key: string; levels: Map<number, Level> } | null {
    const num = this.nums.get(numId);
    if (!num) return null;
    const levels = this.abstractNums.get(num.abstract);
    const level = num.overrides.get(ilvl)?.level ?? levels?.get(ilvl);
    if (!level || !levels) return null;
    return { level, key: num.abstract, levels };
  }

  /** The label a numbered paragraph shows, which also moves its list along. */
  private nextLabel(numId: number, ilvl: number, mark: RunProps): Para['label'] | undefined {
    const found = this.levelOf(numId, ilvl);
    if (!found) return undefined;
    const { level, key, levels } = found;
    const num = this.nums.get(numId)!;
    const counter = this.counters.get(key) ?? [];
    this.counters.set(key, counter);
    const startOf = (l: number): number => num.overrides.get(l)?.start ?? (l === ilvl ? level : (levels.get(l) ?? level)).start;
    const overrideKey = `${numId}:${ilvl}`;
    const override = num.overrides.get(ilvl)?.start;
    if (override !== undefined && !this.started.has(overrideKey)) {
      this.started.add(overrideKey);
      counter[ilvl] = override - 1;
    }
    counter[ilvl] = (counter[ilvl] ?? startOf(ilvl) - 1) + 1;
    for (let l = ilvl + 1; l < counter.length; l++) delete counter[l];
    for (let l = 0; l < ilvl; l++) if (counter[l] === undefined) counter[l] = startOf(l);
    const run: RunProps = { ...mark, ...level.run };
    delete run.underline;
    if (level.format === 'bullet') {
      const face = level.run?.family ?? '';
      const raw = level.text || '•';
      const symbolic = /wingdings|symbol|webdings/i.test(face);
      const point = raw.codePointAt(0) ?? 0x2022;
      return { text: symbolic ? symbolBullet(raw) : raw, run: symbolic ? { ...run, family: 'Arial' } : run, suffix: level.suffix, symbol: symbolic ? { family: face, char: String.fromCharCode(point >= 0xf000 ? point : 0xf000 + point) } : undefined };
    }
    const text = level.text.replace(/%(\d)/g, (_m, d: string) => {
      const l = Number(d) - 1;
      const lv = levels.get(l) ?? level;
      return numberIn(level.forceDecimal ? 'decimal' : lv.format, counter[l] ?? startOf(l));
    });
    return { text, run, suffix: level.suffix };
  }

  // ---------------------------------------------------------------- reading text

  private finalRun(direct: RunProps, paraStyle: string | undefined, tableRun?: RunProps): RunProps {
    let out: RunProps = { ...this.defaultRun };
    if (tableRun) out = { ...out, ...tableRun };
    for (const s of this.styleChain(paraStyle)) out = { ...out, ...s.run };
    if (direct.style) for (const s of this.styleChain(direct.style)) out = { ...out, ...s.run };
    return { ...out, ...direct };
  }

  private readBlocks(container: XmlNode, part: Part, table?: { run?: RunProps; para?: ParaProps }): Block[] {
    const out: Block[] = [];
    let held: Item[] = [];
    for (const c of xmlChildren(container)) {
      const name = localName(c.name);
      if (name === 'p') {
        const para = this.readParagraph(c, part, table);
        if (held.length) {
          para.items = [...held, ...para.items];
          held = [];
        }
        const pPr = xmlChild(c, 'pPr');
        const mark = pPr ? xmlChild(pPr, 'rPr') : undefined;
        if (mark && xmlChild(mark, 'specVanish') && isOn(xmlChild(mark, 'vanish'))) {
          held = para.items;
          continue;
        }
        out.push(para);
      } else if (name === 'tbl') out.push(this.readTable(c, part));
      else if (name === 'sdt') {
        const content = xmlChild(c, 'sdtContent');
        if (content) out.push(...this.readBlocks(content, part, table));
      } else if (name === 'customXml' || name === 'smartTag' || name === 'ins' || name === 'moveTo') out.push(...this.readBlocks(c, part, table));
      else if (name === 'altChunk') this.dr.notes.add('A document embedded in this one by reference was left out.');
    }
    return out;
  }

  private readParagraph(p: XmlNode, part: Part, table?: { run?: RunProps; para?: ParaProps }): Para {
    const pPr = xmlChild(p, 'pPr');
    const direct = this.readPara(pPr);
    const styleId = direct.style ?? this.defaultParaStyle;
    let props: ParaProps = { ...this.defaultPara };
    if (table?.para) props = { ...props, ...table.para };
    const chain = this.styleChain(styleId);
    let styleProps: ParaProps = {};
    for (const s of chain) styleProps = { ...styleProps, ...s.para };
    const numId = direct.numId ?? styleProps.numId;
    const ilvl = direct.ilvl ?? styleProps.ilvl ?? 0;
    const level = numId ? this.levelOf(numId, ilvl)?.level : undefined;
    // A list's indents come under what the paragraph says itself, and under its style when the style brought the list.
    if (level?.para && direct.numId !== undefined) props = { ...props, ...styleProps, ...level.para };
    else if (level?.para) props = { ...props, ...level.para, ...styleProps };
    else props = { ...props, ...styleProps };
    props = { ...props, ...direct };
    const markDirect = this.readRun(pPr ? xmlChild(pPr, 'rPr') : undefined);
    const mark = this.finalRun(markDirect, styleId, table?.run);
    const para: Para = { kind: 'p', props, items: [], mark, styleId };
    const named = chain.map((s) => /^heading (\d)$/.exec(s.name)).filter(Boolean).pop();
    if (named) para.heading = Number(named[1]);
    else if (props.outline !== undefined && props.outline < 9) para.heading = props.outline + 1;
    if (numId) para.label = this.nextLabel(numId, ilvl, mark);
    if (pPr) para.sectionEnd = xmlChild(pPr, 'sectPr');
    this.readInline(p, part, para, styleId, table?.run, undefined);
    return para;
  }

  private readInline(container: XmlNode, part: Part, para: Para, styleId: string | undefined, tableRun: RunProps | undefined, href: string | undefined): void {
    for (const c of xmlChildren(container)) {
      const name = localName(c.name);
      switch (name) {
        case 'r':
          this.readRunElement(c, part, para, styleId, tableRun, href);
          break;
        case 'hyperlink': {
          const rel = c.attrs['r:id'] ? part.rels.get(c.attrs['r:id']) : undefined;
          this.readInline(c, part, para, styleId, tableRun, rel?.external ? rel.target : href);
          break;
        }
        case 'fldSimple': {
          const code = c.attrs['w:instr'] ?? '';
          const f = /^\s*(PAGE|NUMPAGES|SECTIONPAGES)\b/i.exec(code);
          if (f) {
            const run = xmlChild(c, 'r');
            para.items.push({ k: 'field', name: f[1].toUpperCase(), run: this.finalRun(this.readRun(run ? xmlChild(run, 'rPr') : undefined), styleId, tableRun) });
            if (f[1].toUpperCase() !== 'PAGE') this.usesTotal = true;
          } else this.readInline(c, part, para, styleId, tableRun, href);
          break;
        }
        case 'sdt': {
          const content = xmlChild(c, 'sdtContent');
          if (content) this.readInline(content, part, para, styleId, tableRun, href);
          break;
        }
        case 'smartTag':
        case 'customXml':
        case 'ins':
        case 'moveTo':
        case 'dir':
        case 'bdo':
          this.readInline(c, part, para, styleId, tableRun, href);
          break;
        case 'oMath':
        case 'oMathPara':
          this.readEquation(c, para, styleId, tableRun);
          break;
        case 'AlternateContent':
          this.readAlternate(c, part, para, styleId, tableRun, href, (n) => this.readInline(n, part, para, styleId, tableRun, href));
          break;
        default:
          break;
      }
    }
  }

  /** How wide a display equation may run before it has to break. */
  private equationWidth: number | undefined;

  /** An equation is set when the paragraph is, as one object on its line. A display equation has that line to itself. */
  private readEquation(c: XmlNode, para: Para, styleId: string | undefined, tableRun: RunProps | undefined): void {
    const display = localName(c.name) === 'oMathPara';
    const run = this.finalRun({}, styleId, tableRun);
    const color: Rgb = run.color && run.color !== 'auto' ? run.color : [0, 0, 0];
    const picture = layoutMath(c, {
      doc: this.dr.doc,
      size: run.size ?? 11,
      color,
      runLook: (rPr) => {
        if (!rPr) return {};
        const look = this.finalRun(this.readRun(rPr), styleId, tableRun);
        return {
          size: look.size,
          color: look.color && look.color !== 'auto' ? look.color : undefined,
          family: look.family,
          bold: look.bold,
          italic: look.italic,
        };
      },
      notes: this.dr.notes,
    }, { display, width: display ? this.equationWidth : undefined });
    const drawn: Drawn = { w: picture.w, h: picture.asc, descent: picture.desc, paint: (box, ctx) => picture.paint(box.x, box.y, ctx.page) };
    if (display) {
      const props = xmlChild(c, 'oMathParaPr');
      const jc = props ? xmlChild(props, 'jc') : undefined;
      const value = jc?.attrs['m:val'] ?? jc?.attrs.val ?? 'centerGroup';
      const alone = !para.items.some((i) => i.k === 'text' || i.k === 'inline');
      if (alone) para.props = { ...para.props, align: value === 'left' ? 'left' : value === 'right' ? 'right' : 'center' };
      else para.items.push({ k: 'br', run });
      para.items.push({ k: 'inline', drawn, run });
      return;
    }
    para.items.push({ k: 'inline', drawn, run });
  }

  private readAlternate(c: XmlNode, _part: Part, _para: Para, _style: string | undefined, _table: RunProps | undefined, _href: string | undefined, walk: (n: XmlNode) => void): void {
    // Drawings Word understands come in the first choice, and pictures of older kinds in the fallback.
    const choice = xmlChildren(c, 'Choice').find((k) => /wps|wpg|wpc|wpi|a14|w14|w15|cx/.test(k.attrs.Requires ?? ''));
    const pick = choice ?? xmlChild(c, 'Fallback');
    if (pick) walk(pick);
  }

  private readRunElement(r: XmlNode, part: Part, para: Para, styleId: string | undefined, tableRun: RunProps | undefined, href: string | undefined): void {
    const run = this.finalRun(this.readRun(xmlChild(r, 'rPr')), styleId, tableRun);
    const top = (): Formula => this.fields[this.fields.length - 1];
    type Formula = { code: string; stage: 'code' | 'result'; name?: string; href?: string };
    const inCode = (): boolean => this.fields.some((f) => f.stage === 'code');
    const hidden = (): boolean => this.fields.some((f) => f.stage === 'result' && f.name);
    const link = (): string | undefined => {
      for (let i = this.fields.length - 1; i >= 0; i--) if (this.fields[i].href) return this.fields[i].href;
      return href;
    };
    const closeCode = (f: Formula): void => {
      const m = /^\s*(PAGE|NUMPAGES|SECTIONPAGES)\b/i.exec(f.code);
      if (m) {
        f.name = m[1].toUpperCase();
        if (f.name !== 'PAGE') this.usesTotal = true;
        para.items.push({ k: 'field', name: f.name, run });
      }
      const h = /^\s*HYPERLINK\s+"([^"]+)"/i.exec(f.code);
      if (h && /^(https?:|mailto:)/i.test(h[1])) f.href = h[1];
    };
    for (const c of xmlChildren(r)) {
      const name = localName(c.name);
      if (name === 'fldChar') {
        const type = c.attrs['w:fldCharType'];
        if (type === 'begin') this.fields.push({ code: '', stage: 'code' });
        else if (type === 'separate' && this.fields.length) {
          const f = top();
          if (f.stage === 'code') {
            f.stage = 'result';
            closeCode(f);
          }
        } else if (type === 'end' && this.fields.length) {
          const f = this.fields.pop()!;
          if (f.stage === 'code') closeCode(f);
        }
        continue;
      }
      if (name === 'instrText') {
        if (this.fields.length) top().code += xmlText(c);
        continue;
      }
      if (inCode() || hidden() || run.hidden) continue;
      switch (name) {
        case 't':
          para.items.push({ k: 'text', text: xmlText(c), run, href: link() });
          break;
        case 'tab':
        case 'ptab':
          para.items.push({ k: 'tab', run });
          break;
        case 'cr':
          para.items.push({ k: 'br', run });
          break;
        case 'br': {
          const type = c.attrs['w:type'];
          if (type === 'page') para.items.push({ k: 'page' });
          else if (type === 'column') para.items.push({ k: 'column' });
          else para.items.push({ k: 'br', run });
          break;
        }
        case 'noBreakHyphen':
          para.items.push({ k: 'text', text: '‑', run, href: link() });
          break;
        case 'sym': {
          const face = c.attrs['w:font'] ?? '';
          const point = parseInt(c.attrs['w:char'] ?? '0', 16);
          const char = String.fromCharCode(point >= 0xf000 ? point : 0xf000 + point);
          const real = face ? fontsOf(this.doc).forFamily(face, char, {}) : null;
          if (real?.embedded && real.canDisplay(char)) para.items.push({ k: 'text', text: char, run: { ...run, family: face } });
          else para.items.push({ k: 'text', text: symbolBullet(char), run: { ...run, family: 'Arial' } });
          break;
        }
        case 'drawing': {
          const item = this.readDrawing(c, part);
          if (item) para.items.push(item.k === 'inline' ? { ...item, run } : item);
          break;
        }
        case 'pict':
        case 'object': {
          const item = this.readVml(c, part);
          if (item) para.items.push(item.k === 'inline' ? { ...item, run } : item);
          break;
        }
        case 'footnoteReference':
        case 'endnoteReference': {
          const kind = name === 'footnoteReference' ? 'footnote' : 'endnote';
          const id = c.attrs['w:id'];
          const number = kind === 'footnote' ? ++this.noteCount : this.endnotes.length + 1;
          if (kind === 'endnote') this.endnotes.push({ id, number });
          para.items.push({ k: 'note', id, kind, number, run });
          break;
        }
        case 'footnoteRef':
        case 'endnoteRef':
          para.items.push({ k: 'text', text: String(this.currentNoteNumber), run });
          break;
        case 'AlternateContent':
          this.readAlternate(c, part, para, styleId, tableRun, href, (n) => {
            for (const k of xmlChildren(n)) this.readRunChild(k, part, para, run);
          });
          break;
        default:
          break;
      }
    }
  }

  private currentNoteNumber = 0;

  private readRunChild(c: XmlNode, part: Part, para: Para, run: RunProps): void {
    const name = localName(c.name);
    if (name === 'drawing') {
      const item = this.readDrawing(c, part);
      if (item) para.items.push(item.k === 'inline' ? { ...item, run } : item);
    } else if (name === 'pict' || name === 'object') {
      const item = this.readVml(c, part);
      if (item) para.items.push(item.k === 'inline' ? { ...item, run } : item);
    }
  }

  // ---------------------------------------------------------------- drawings

  private readDrawing(d: XmlNode, part: Part): (Omit<Extract<Item, { k: 'inline' }>, 'run'> & { run?: RunProps }) | Extract<Item, { k: 'float' }> | null {
    const inline = xmlChild(d, 'inline');
    const anchor = xmlChild(d, 'anchor');
    const holder = inline ?? anchor;
    if (!holder) return null;
    const ext = xmlChild(holder, 'extent');
    const w = pt(ext?.attrs.cx);
    const h = pt(ext?.attrs.cy);
    const data = xmlDescend(holder, 'graphicData')[0];
    if (!data) return null;
    const drawn = this.drawnFrom(data, w, h, part);
    if (!drawn) return null;
    if (inline) return { k: 'inline', drawn, run: undefined };
    const a = anchor!;
    // Newer files can give a position as a share of what it is measured from, with a stand-in for older readers.
    const position = (name: string): XmlNode | undefined => {
      const direct = xmlChild(a, name);
      if (direct) return direct;
      for (const alt of xmlChildren(a, 'AlternateContent')) {
        const inner = xmlChildren(alt, 'Choice').map((k) => xmlChild(k, name)).find((n) => n) ?? xmlChild(xmlChild(alt, 'Fallback') ?? alt, name);
        if (inner) return inner;
      }
      return undefined;
    };
    const posH = position('positionH');
    const posV = position('positionV');
    const share = (n: XmlNode | undefined, tag: string): number | undefined => {
      const c = n ? xmlChild(n, tag) : undefined;
      return c ? Number(xmlText(c)) / 100000 : undefined;
    };
    const wrapNode = xmlChildren(a).find((c) => /^wrap(None|Square|Tight|Through|TopAndBottom)$/.test(localName(c.name)));
    const wrap = wrapNode ? localName(wrapNode.name).replace('wrap', '').toLowerCase() : 'none';
    const polygon = wrapNode ? xmlChild(wrapNode, 'wrapPolygon') : undefined;
    const outline = polygon ? xmlChildren(polygon).map((c): [number, number] => [Number(c.attrs.x) / 21600, Number(c.attrs.y) / 21600]) : undefined;
    const simple = a.attrs.simplePos === '1' ? xmlChild(a, 'simplePos') : undefined;
    return {
      k: 'float',
      anchor: {
        drawn,
        behind: a.attrs.behindDoc === '1',
        z: Number(a.attrs.relativeHeight ?? 0),
        hFrom: simple ? 'page' : (posH?.attrs.relativeFrom ?? 'column'),
        hOffset: simple ? pt(simple.attrs.x) : posH && xmlChild(posH, 'posOffset') ? pt(xmlText(xmlChild(posH, 'posOffset'))) : undefined,
        hAlign: posH ? xmlText(xmlChild(posH, 'align')) || undefined : undefined,
        hShare: share(posH, 'pctPosHOffset'),
        vShare: share(posV, 'pctPosVOffset'),
        vFrom: simple ? 'page' : (posV?.attrs.relativeFrom ?? 'paragraph'),
        vOffset: simple ? pt(simple.attrs.y) : posV && xmlChild(posV, 'posOffset') ? pt(xmlText(xmlChild(posV, 'posOffset'))) : undefined,
        vAlign: posV ? xmlText(xmlChild(posV, 'align')) || undefined : undefined,
        wrap,
        side: wrapNode?.attrs.wrapText ?? 'bothSides',
        dist: { l: pt(a.attrs.distL), r: pt(a.attrs.distR), t: pt(a.attrs.distT), b: pt(a.attrs.distB) },
        outline,
      },
    };
  }

  /** What a drawing's graphic data holds, as something that can paint itself in a box. */
  private drawnFrom(data: XmlNode, w: number, h: number, part: Part): Drawn | null {
    const kids = xmlChildren(data);
    const first = kids[0];
    if (!first) return null;
    const name = localName(first.name);
    if (name === 'pic') return { w, h, paint: (box, ctx) => this.dr.drawPicture(withBox(first, 'spPr', { x: box.x, y: -box.y - box.h, w: box.w, h: box.h }), { ...ctx, part }) };
    if (name === 'wsp') return { w, h, paint: (box, ctx) => this.paintWordShape(first, box, { ...ctx, part }, part) };
    if (name === 'wgp' || name === 'wpc' || name === 'lockedCanvas') return { w, h, paint: (box, ctx) => this.paintWordGroup(first, box, { ...ctx, part }, part, 0) };
    if (name === 'chart') {
      const chart = this.pkg.byId(part, first.attrs['r:id']);
      if (chart && isChartEx(chart)) return { w, h, paint: (box, ctx) => drawChartEx(this.dr, chart, { ...ctx, part }, box) };
      return chart ? { w, h, paint: (box, ctx) => drawChart(this.dr, chart, { ...ctx, part }, box, {}) } : null;
    }
    if (name === 'relIds') {
      const model = this.pkg.byId(part, first.attrs['r:dm']);
      const ext = model ? xmlDescend(model.root, 'dataModelExt')[0] : undefined;
      const drawing = ext ? this.pkg.byId(part, ext.attrs.relId) : null;
      const tree = drawing ? xmlDescend(drawing.root, 'spTree')[0] : undefined;
      if (!drawing || !tree) {
        this.dr.notes.add('A SmartArt diagram with no saved drawing was left out.');
        return null;
      }
      return {
        w,
        h,
        paint: (box, ctx) => {
          let out = '';
          const here: DrawContext = { ...ctx, part: drawing, group: { sx: 1, sy: 1, dx: box.x, dy: -box.y - box.h } };
          for (const c of xmlChildren(tree)) if (localName(c.name) === 'sp') out += this.dr.drawShape(c, here);
          return out;
        },
      };
    }
    this.dr.notes.add('Some embedded objects were left out.');
    return null;
  }

  private paintWordShape(sp: XmlNode, box: Box, ctx: DrawContext, part: Part): string {
    let out = this.dr.drawShape(withBox(sp, 'spPr', { x: box.x, y: -box.y - box.h, w: box.w, h: box.h }), ctx);
    const content = xmlDescend(sp, 'txbxContent')[0];
    if (!content) return out;
    const bodyPr = xmlChild(sp, 'bodyPr');
    const ins = { l: pt(bodyPr?.attrs.lIns, 7.2), r: pt(bodyPr?.attrs.rIns, 7.2), t: pt(bodyPr?.attrs.tIns, 3.6), b: pt(bodyPr?.attrs.bIns, 3.6) };
    out += this.textBoxOps(content, part, box, ins, bodyPr?.attrs.anchor ?? 't', Number(xmlChild(xmlChild(sp, 'spPr') ?? sp, 'xfrm')?.attrs.rot ?? 0) / 60000, bodyPr?.attrs.vert ?? 'horz');
    return out;
  }

  private paintWordGroup(group: XmlNode, box: Box, ctx: DrawContext, part: Part, depth: number): string {
    if (depth > 24) return '';
    const props = xmlChild(group, 'grpSpPr');
    const x = props ? xmlChild(props, 'xfrm') : undefined;
    const chOff = x ? xmlChild(x, 'chOff') : undefined;
    const chExt = x ? xmlChild(x, 'chExt') : undefined;
    const ext = x ? xmlChild(x, 'ext') : undefined;
    const cw = pt((chExt ?? ext)?.attrs.cx) || box.w;
    const ch = pt((chExt ?? ext)?.attrs.cy) || box.h;
    const [ox, oy] = [pt(chOff?.attrs.x), pt(chOff?.attrs.y)];
    const sx = box.w / cw;
    const sy = box.h / ch;
    const map = (node: XmlNode): Box | null => {
      const holder = xmlChild(node, 'spPr') ?? xmlChild(node, 'grpSpPr');
      const g = geometryOf(holder ? xmlChild(holder, 'xfrm') : undefined, IDENTITY);
      if (!g) return null;
      return { x: box.x + (g.x - ox) * sx, y: box.y + box.h - (g.y - oy + g.h) * sy, w: g.w * sx, h: g.h * sy };
    };
    let out = '';
    for (const c of xmlChildren(group)) {
      const name = localName(c.name);
      const placed = /^(wsp|pic|grpSp|wgp|graphicFrame)$/.test(name) ? map(c) : null;
      if (name === 'wsp' && placed) out += this.paintWordShape(c, placed, ctx, part);
      else if (name === 'pic' && placed) out += this.dr.drawPicture(withBox(c, 'spPr', { x: placed.x, y: -placed.y - placed.h, w: placed.w, h: placed.h }), ctx);
      else if ((name === 'grpSp' || name === 'wgp') && placed) out += this.paintWordGroup(c, placed, ctx, part, depth + 1);
    }
    return out;
  }

  /** The text of a text box, laid out in a space of its own and placed in the box. */
  private textBoxOps(content: XmlNode, part: Part, box: Box, ins: { l: number; r: number; t: number; b: number }, anchor: string, turn: number, vert: string): string {
    const blocks = this.storyBlocks(content, part);
    const sideways = vert === 'vert' || vert === 'vert270' || vert === 'eaVert';
    const width = Math.max(4, (sideways ? box.h : box.w) - ins.l - ins.r);
    const frame = new Frame(0, width, 0, -Infinity);
    frame.page = this.flow?.page;
    this.layoutBlocks(blocks, frame);
    const used = -frame.y;
    const room = (sideways ? box.w : box.h) - ins.t - ins.b;
    const shift = anchor === 'ctr' ? Math.max(0, (room - used) / 2) : anchor === 'b' ? Math.max(0, room - used) : 0;
    let ops = '';
    for (const r of frame.records) ops += r.ops;
    if (!ops) return '';
    let matrix: string;
    if (vert === 'vert' || vert === 'eaVert') matrix = `0 -1 1 0 ${fmt(box.x + box.w - ins.t - shift)} ${fmt(box.y + box.h - ins.l)}`;
    else if (vert === 'vert270') matrix = `0 1 -1 0 ${fmt(box.x + ins.t + shift)} ${fmt(box.y + ins.l)}`;
    else matrix = `1 0 0 1 ${fmt(box.x + ins.l)} ${fmt(box.y + box.h - ins.t - shift)}`;
    let turned = '';
    if (turn) {
      const a = (-turn * Math.PI) / 180;
      const [c, s] = [Math.cos(a), Math.sin(a)];
      const [cx, cy] = [box.x + box.w / 2, box.y + box.h / 2];
      turned = `${fmt(c)} ${fmt(s)} ${fmt(-s)} ${fmt(c)} ${fmt(cx - c * cx + s * cy)} ${fmt(cy - s * cx - c * cy)} cm `;
    }
    return `q ${turned}${matrix} cm\n${ops}Q\n`;
  }

  /** Word's older drawing language, which watermarks are still written in. */
  private readVml(pict: XmlNode, part: Part): (Omit<Extract<Item, { k: 'inline' }>, 'run'> & { run?: RunProps }) | Extract<Item, { k: 'float' }> | null {
    const shape = xmlChildren(pict).find((c) => /^(shape|rect|roundrect|oval|line|group)$/.test(localName(c.name)));
    if (!shape) return null;
    const style = new Map<string, string>();
    for (const piece of (shape.attrs.style ?? '').split(';')) {
      const at = piece.indexOf(':');
      if (at > 0) style.set(piece.slice(0, at).trim().toLowerCase(), piece.slice(at + 1).trim());
    }
    const length = (v: string | undefined): number => {
      if (!v) return 0;
      const m = /^(-?[\d.]+)\s*(pt|in|cm|mm|px|emu)?/.exec(v);
      if (!m) return 0;
      const n = Number(m[1]);
      return m[2] === 'in' ? n * 72 : m[2] === 'cm' ? (n * 72) / 2.54 : m[2] === 'mm' ? (n * 72) / 25.4 : m[2] === 'px' ? n * 0.75 : m[2] === 'emu' ? n / EMU : n;
    };
    const w = length(style.get('width'));
    const h = length(style.get('height'));
    const rot = Number(style.get('rotation') ?? 0);
    const imageData = xmlChild(shape, 'imagedata');
    const path = xmlChild(shape, 'textpath');
    const box = xmlChild(shape, 'textbox');
    let paint: Drawn['paint'] | null = null;
    if (path?.attrs.string) {
      const text = path.attrs.string;
      const family = /font-family:"?([^";]+)"?/.exec(path.attrs.style ?? '')?.[1] ?? 'Calibri';
      const color = hexRgb((shape.attrs.fillcolor ?? '').replace(/^#/, '').split(' ')[0]) ?? (PRESET_HIGHLIGHT[shape.attrs.fillcolor ?? ''] ?? [0.75, 0.75, 0.75]);
      const opacity = xmlChild(shape, 'fill')?.attrs.opacity;
      const alpha = opacity ? (opacity.endsWith('f') ? parseInt(opacity, 10) / 65536 : Number(opacity)) : 1;
      paint = (b, ctx) => {
        const font = fontsOf(this.doc).forFamily(family, text, {});
        const res = addFontResource(this.doc, ctx.page, font);
        const size = Math.min((b.w / Math.max(font.widthOf(text, 1), 0.001)), b.h);
        const width = font.widthOf(text, size);
        const a = (-rot * Math.PI) / 180;
        const [c, s] = [Math.cos(a), Math.sin(a)];
        const [cx, cy] = [b.x + b.w / 2, b.y + b.h / 2];
        const [dx, dy] = [-width / 2, -size * 0.35];
        return `q ${this.dr.alphaOp(alpha, ctx.page)}BT ${color.map(fmt).join(' ')} rg /${res} ${fmt(size)} Tf ${fmt(c)} ${fmt(s)} ${fmt(-s)} ${fmt(c)} ${fmt(cx + c * dx - s * dy)} ${fmt(cy + s * dx + c * dy)} Tm ${hexString(font.encodeString(text))} Tj ET Q\n`;
      };
    } else if (imageData) {
      const id = imageData.attrs['r:id'];
      paint = (b, ctx) => {
        const blip: XmlNode = { name: 'a:blip', attrs: { 'r:embed': id }, children: [] };
        const pic: XmlNode = { name: 'pic:pic', attrs: {}, children: [{ name: 'pic:blipFill', attrs: {}, children: [blip, { name: 'a:stretch', attrs: {}, children: [{ name: 'a:fillRect', attrs: {}, children: [] }] }] }] };
        return this.dr.drawPicture(withBox(pic, 'spPr', { x: b.x, y: -b.y - b.h, w: b.w, h: b.h }), { ...ctx, part });
      };
    } else {
      const content = box ? xmlDescend(box, 'txbxContent')[0] : undefined;
      const stroked = shape.attrs.stroked !== 'f';
      const filled = shape.attrs.filled !== 'f';
      const fill = hexRgb((shape.attrs.fillcolor ?? '').replace(/^#/, '').split(' ')[0]);
      const line = hexRgb((shape.attrs.strokecolor ?? '').replace(/^#/, '').split(' ')[0]) ?? [0, 0, 0];
      const weight = length(shape.attrs.strokeweight) || 0.75;
      paint = (b, ctx) => {
        let out = '';
        const path2 = `${fmt(b.x)} ${fmt(b.y)} ${fmt(b.w)} ${fmt(b.h)} re`;
        if (filled && fill) out += `q ${fill.map(fmt).join(' ')} rg ${path2} f Q\n`;
        if (stroked) out += `q ${line.map(fmt).join(' ')} RG ${fmt(weight)} w ${path2} S Q\n`;
        if (content) out += this.textBoxOps(content, part, b, { l: 7.2, r: 7.2, t: 3.6, b: 3.6 }, 't', rot, 'horz');
        return out;
      };
    }
    if (!w || !h || !paint) return null;
    const drawn: Drawn = { w, h, paint };
    if (style.get('position') !== 'absolute') return { k: 'inline', drawn, run: undefined };
    const hAlign = style.get('mso-position-horizontal');
    const vAlign = style.get('mso-position-vertical');
    const relH = style.get('mso-position-horizontal-relative') ?? 'text';
    const relV = style.get('mso-position-vertical-relative') ?? 'text';
    const from = (r: string, vertical: boolean): string => (r === 'page' ? 'page' : r === 'margin' ? 'margin' : vertical ? 'paragraph' : 'column');
    const below = /z-index:\s*-/.test(shape.attrs.style ?? '');
    return {
      k: 'float',
      anchor: {
        drawn,
        behind: below || !!path,
        z: Number(style.get('z-index') ?? 0),
        hFrom: from(relH, false),
        hOffset: length(style.get('margin-left')),
        hAlign: hAlign && hAlign !== 'absolute' ? hAlign : undefined,
        vFrom: from(relV, true),
        vOffset: length(style.get('margin-top')),
        vAlign: vAlign && vAlign !== 'absolute' ? vAlign : undefined,
        wrap: 'none',
        side: 'bothSides',
        dist: { l: 0, r: 0, t: 0, b: 0 },
      },
    };
  }

  // ---------------------------------------------------------------- tables

  private readTable(tbl: XmlNode, part: Part): TableModel {
    const tblPr = xmlChild(tbl, 'tblPr');
    const styleId = tblPr ? xmlChild(tblPr, 'tblStyle')?.attrs['w:val'] : undefined;
    const chain = this.styleChain(styleId).filter((s) => s.type === 'table');
    const look = tblPr ? xmlChild(tblPr, 'tblLook') : undefined;
    const lookBits = look?.attrs['w:val'] ? parseInt(look.attrs['w:val'], 16) : 0x04a0;
    const flag = (name: string, bit: number): boolean => {
      const v = look?.attrs[`w:${name}`];
      return v !== undefined ? v === '1' || v === 'true' : !!(lookBits & bit);
    };
    const firstRow = flag('firstRow', 0x20);
    const lastRow = flag('lastRow', 0x40);
    const firstCol = flag('firstColumn', 0x80);
    const lastCol = flag('lastColumn', 0x100);
    const noH = flag('noHBand', 0x200);
    const noV = flag('noVBand', 0x400);
    let tableBorders: Record<string, BorderLine | null> = {};
    let tableMargins: CellProps['margins'] = {};
    let rowBands = 1;
    let colBands = 1;
    let indent = 0;
    for (const s of chain) {
      if (s.table?.borders) tableBorders = { ...tableBorders, ...s.table.borders };
      if (s.table?.margins) tableMargins = { ...tableMargins, ...s.table.margins };
      if (s.table) {
        rowBands = s.table.rowBands || 1;
        colBands = s.table.colBands || 1;
        if (s.table.indent !== undefined) indent = s.table.indent;
      }
    }
    if (tblPr) {
      const b = xmlChild(tblPr, 'tblBorders');
      if (b) tableBorders = { ...tableBorders, ...this.readBorders(b) };
      const m = xmlChild(tblPr, 'tblCellMar');
      if (m) tableMargins = { ...tableMargins, ...this.readMargins(m) };
      const ind = tw(xmlChild(tblPr, 'tblInd')?.attrs['w:w']);
      if (ind !== undefined) indent = ind;
    }
    const gridNode = xmlChild(tbl, 'tblGrid');
    const grid = (gridNode ? xmlChildren(gridNode, 'gridCol') : []).map((c) => tw(c.attrs['w:w']) ?? 0);
    const widthNode = tblPr ? xmlChild(tblPr, 'tblW') : undefined;
    const rowsXml = xmlChildren(tbl, 'tr').concat(xmlChildren(tbl, 'sdt').flatMap((s) => xmlChildren(xmlChild(s, 'sdtContent') ?? s, 'tr')));
    const rowCount = rowsXml.length;
    const headerRows = firstRow ? 1 : 0;
    const rows: RowModel[] = rowsXml.map((tr, ri) => {
      const trPr = xmlChild(tr, 'trPr');
      const heightNode = trPr ? xmlChild(trPr, 'trHeight') : undefined;
      const row: RowModel = { cells: [], height: tw(heightNode?.attrs['w:val']), exact: heightNode?.attrs['w:hRule'] === 'exact', header: !!(trPr && isOn(xmlChild(trPr, 'tblHeader'))), cantSplit: !!(trPr && isOn(xmlChild(trPr, 'cantSplit'))) };
      let gridAt = Number(trPr ? (xmlChild(trPr, 'gridBefore')?.attrs['w:val'] ?? 0) : 0);
      const cellsXml = xmlChildren(tr).flatMap((c) => (localName(c.name) === 'tc' ? [c] : localName(c.name) === 'sdt' ? xmlChildren(xmlChild(c, 'sdtContent') ?? c, 'tc') : []));
      cellsXml.forEach((tc, index) => {
        const own = this.readCell(xmlChild(tc, 'tcPr'));
        const span = own.span ?? 1;
        // Conditional parts of the table's style, weakest first.
        const parts: Array<TableStylePart & { region: 'table' | 'row' | 'column' | 'cell' }> = [];
        for (const s of chain) {
          if (s.whole) parts.push({ ...s.whole, region: 'table' });
          const add = (name: string): void => {
            const p = s.parts?.get(name);
            if (p) parts.push({ ...p, region: /Vert$|Col$/.test(name) ? 'column' : /Horz$|Row$/.test(name) ? 'row' : 'cell' });
          };
          const bodyRow = ri - headerRows;
          const atFirstCol = firstCol && gridAt === 0;
          const atLastCol = lastCol && index === cellsXml.length - 1;
          if (!noV && !atFirstCol && !atLastCol) add(Math.floor((gridAt - (firstCol ? 1 : 0)) / colBands) % 2 === 0 ? 'band1Vert' : 'band2Vert');
          if (!noH && !(firstRow && ri === 0) && !(lastRow && ri === rowCount - 1)) add(Math.floor(bodyRow / rowBands) % 2 === 0 ? 'band1Horz' : 'band2Horz');
          if (atFirstCol) add('firstCol');
          if (atLastCol) add('lastCol');
          if (firstRow && ri === 0) add('firstRow');
          if (lastRow && ri === rowCount - 1) add('lastRow');
          if (firstRow && ri === 0 && atFirstCol) add('nwCell');
          if (firstRow && ri === 0 && atLastCol) add('neCell');
          if (lastRow && ri === rowCount - 1 && atFirstCol) add('swCell');
          if (lastRow && ri === rowCount - 1 && atLastCol) add('seCell');
        }
        let run: RunProps = {};
        let para: ParaProps = {};
        let shade: Rgb | undefined;
        let vAlign = 'top';
        let borders: Record<string, BorderLine | null> = {};
        // A table's edges and insides, placed by where this cell sits.
        const outer = (side: string, inner: string, atEdge: boolean, from: Record<string, BorderLine | null>): BorderLine | null | undefined => (atEdge ? from[side] : from[inner]);
        const atLeft = gridAt === 0;
        const atRight = index === cellsXml.length - 1;
        const atTop = ri === 0;
        const atBottom = ri === rowCount - 1;
        const sides = (from: Record<string, BorderLine | null>, region: 'table' | 'row' | 'column' | 'cell' = 'table'): Record<string, BorderLine | null | undefined> => {
          const across = region === 'column' || region === 'cell';
          const down = region === 'row' || region === 'cell';
          return { left: outer('left', 'insideV', atLeft || across, from), right: outer('right', 'insideV', atRight || across, from), top: outer('top', 'insideH', atTop || down, from), bottom: outer('bottom', 'insideH', atBottom || down, from) };
        };
        borders = { ...borders, ...clean(sides(tableBorders)) } as Record<string, BorderLine | null>;
        let margins: CellProps['margins'] = { ...tableMargins };
        for (const p of parts) {
          if (p.run) run = { ...run, ...p.run };
          if (p.para) para = { ...para, ...p.para };
          const c = p.cell;
          if (!c) continue;
          if (c.shade) shade = c.shade;
          if (c.vAlign) vAlign = c.vAlign;
          if (c.margins) margins = { ...margins, ...c.margins };
          if (c.borders) borders = { ...borders, ...clean(sides(c.borders, p.region)) } as Record<string, BorderLine | null>;
        }
        if (own.shade) shade = own.shade;
        if (own.vAlign) vAlign = own.vAlign;
        if (own.margins) margins = { ...margins, ...own.margins };
        if (own.borders) borders = { ...borders, ...own.borders };
        const cell: CellModel = {
          blocks: this.readBlocks(tc, part, { run, para }),
          props: own,
          gridStart: gridAt,
          gridSpan: span,
          shade,
          borders,
          margins: { l: margins.l ?? 5.4, r: margins.r ?? 5.4, t: margins.t ?? 0, b: margins.b ?? 0 },
          vAlign,
          vMerge: own.vMerge,
        };
        row.cells.push(cell);
        gridAt += span;
      });
      return row;
    });
    const count = Math.max(grid.length, ...rows.map((r) => r.cells.reduce((a, c) => Math.max(a, c.gridStart + c.gridSpan), 0)));
    while (grid.length < count) grid.push(0);
    const floating = tblPr ? xmlChild(tblPr, 'tblpPr') : undefined;
    const fromFloat = (v: string | undefined): string => (v === 'page' ? 'page' : v === 'margin' ? 'margin' : v === 'text' ? 'column' : 'column');
    const float: TableModel['float'] = floating
      ? {
          behind: false,
          z: 0,
          hFrom: fromFloat(floating.attrs['w:horzAnchor']),
          hOffset: tw(floating.attrs['w:tblpX']),
          hAlign: floating.attrs['w:tblpXSpec'],
          vFrom: floating.attrs['w:vertAnchor'] === 'page' ? 'page' : floating.attrs['w:vertAnchor'] === 'margin' ? 'margin' : 'paragraph',
          vOffset: tw(floating.attrs['w:tblpY']),
          vAlign: floating.attrs['w:tblpYSpec'],
          wrap: 'square',
          side: 'bothSides',
          dist: { l: tw(floating.attrs['w:leftFromText']) ?? 0, r: tw(floating.attrs['w:rightFromText']) ?? 0, t: tw(floating.attrs['w:topFromText']) ?? 0, b: tw(floating.attrs['w:bottomFromText']) ?? 0 },
        }
      : undefined;
    return { kind: 't', rows, grid, indent, float, align: tblPr ? xmlChild(tblPr, 'jc')?.attrs['w:val'] : undefined, width: widthNode ? { type: widthNode.attrs['w:type'] ?? 'auto', value: Number(widthNode.attrs['w:w'] ?? 0) } : undefined };
  }

  // ---------------------------------------------------------------- tokens and lines

  private familyFor(run: RunProps, text: string): string {
    if (run.eastAsia && /[⺀-鿿가-힯豈-﫿＀-￯]/.test(text)) return run.eastAsia;
    return run.family ?? 'Times New Roman';
  }

  private makeToken(k: Token['k'], text: string, run: RunProps, o: Partial<Token> = {}): Token {
    const scriptScale = run.script === 'superscript' || run.script === 'subscript' ? 0.65 : 1;
    const baseSize = (run.size ?? 10) * scriptScale;
    const shown = run.caps ? text.toUpperCase() : text;
    const family = this.familyFor(run, shown);
    const font = fontsOf(this.doc).forFamily(family, shown || ' ', { bold: run.bold, italic: run.italic });
    const kern = run.kern !== undefined && (run.size ?? 10) >= run.kern;
    const kerned = kern && font.kerningOf ? (font.kerningOf(shown).reduce((a, b) => a + b, 0) * baseSize) / 1000 : 0;
    const scale = run.scale ?? 1;
    const width = (font.widthOf(shown, baseSize) + kerned) * scale + (run.spacing ?? 0) * [...shown].length;
    const rise = run.script === 'superscript' ? (run.size ?? 10) * 0.33 : run.script === 'subscript' ? -(run.size ?? 10) * 0.14 : (run.position ?? 0);
    return { k, text: shown, run, font, size: baseSize, width, space: false, glue: false, kern, rise, ...o };
  }

  private tokensOf(p: Para): Token[] {
    const out: Token[] = [];
    const words = /[    ]+|[⺀-鿿가-힯豈-﫿＀-￯]|[^    ⺀-鿿가-힯豈-﫿＀-￯-]+-*|-+/g;
    if (p.label?.text) {
      const l = p.label;
      let run = l.run;
      let text = l.text;
      if (l.symbol) {
        const real = fontsOf(this.doc).forFamily(l.symbol.family, l.symbol.char, {});
        if (real.embedded && real.canDisplay(l.symbol.char)) {
          text = l.symbol.char;
          run = { ...run, family: l.symbol.family, bold: false, italic: false };
        }
      }
      out.push(this.makeToken('word', text, run, { glue: false }));
      if (l.suffix === 'tab') out.push(this.makeToken('tab', '', l.run));
      else if (l.suffix === 'space') out.push(this.makeToken('word', ' ', l.run, { space: true }));
    }
    const addText = (text: string, run: RunProps, href?: string): void => {
      for (const part of text.match(words) ?? []) {
        const blank = !part.trim();
        if (run.smallCaps && !run.caps && !blank) {
          let first = true;
          for (const piece of part.match(/\p{Ll}+|\P{Ll}+/gu) ?? []) {
            const lower = /\p{Ll}/u.test(piece);
            out.push(this.makeToken('word', piece.toUpperCase(), lower ? { ...run, size: (run.size ?? 10) * 0.8 } : run, { href, glue: !first }));
            first = false;
          }
        } else out.push(this.makeToken('word', part, run, { href, space: blank }));
      }
    };
    for (const item of p.items) {
      switch (item.k) {
        case 'text':
          addText(item.text, item.run, item.href);
          break;
        case 'tab':
          out.push(this.makeToken('tab', '', item.run));
          break;
        case 'br':
          out.push(this.makeToken('br', '', item.run));
          break;
        case 'page':
          out.push(this.makeToken('page', '', p.mark));
          break;
        case 'column':
          out.push(this.makeToken('column', '', p.mark));
          break;
        case 'inline':
          out.push({ ...this.makeToken('obj', '', item.run), width: item.drawn.w, drawn: item.drawn });
          break;
        case 'field': {
          const page = this.flow?.page;
          const number = item.name === 'PAGE' ? (page?.number ?? 1) : this.totalPages;
          addText(this.pageLabel(number, page?.section), item.run);
          break;
        }
        case 'note':
          out.push(this.makeToken('note', String(item.number), item.run, { note: { id: item.id, kind: item.kind, number: item.number } }));
          break;
        default:
          break;
      }
    }
    return out;
  }

  private pageLabel(n: number, s: Section | undefined): string {
    return numberIn(s?.numberFormat ?? 'decimal', n);
  }

  private fontLine(t: { font?: FontHandle; run: RunProps }): { ascent: number; descent: number; gap: number } {
    const m = t.font?.lineMetrics;
    if (m) return { ascent: m.ascent / 1000, descent: m.descent / 1000, gap: m.gap / 1000 };
    return FONT_LINES[(t.run.family ?? '').toLowerCase()] ?? { ascent: 0.905, descent: 0.212, gap: 0.033 };
  }

  private tabStops(p: Para): TabStop[] {
    return [...(p.props.tabs ?? [])].filter((t) => t.align !== 'clear').sort((a, b) => a.pos - b.pos);
  }

  /** The next line of a paragraph, for a span of the column. Left and right are measured from the column's left edge. */
  private takeLine(tokens: Token[], start: { i: number }, p: Para, first: boolean, left: number, right: number): WLine {
    const stops = this.tabStops(p);
    const hanging = p.props.hanging;
    const indentLeft = p.props.left ?? 0;
    const line: WLine = { pieces: [], width: 0, ascent: 0, descent: 0, gap: 0, height: 0, first, last: false, hardEnd: false, left, right, notes: [] };
    let x = left;
    // After an aligned tab, what follows moves the tab along until it fills the gap.
    let pendingTab: { piece: Piece; stop: number; align: string; after: number; decimalAfter: number } | null = null;
    const widthFrom = (i: number): number => {
      let w = tokens[i].width;
      for (let k = i + 1; k < tokens.length && tokens[k].glue; k++) w += tokens[k].width;
      return w;
    };
    const add = (t: Token): void => {
      const piece: Piece = { ...t, x };
      line.pieces.push(piece);
      if (pendingTab) {
        pendingTab.after += t.width;
        const need = pendingTab.align === 'center' ? pendingTab.after / 2 : pendingTab.after;
        const tabStart = pendingTab.piece.x;
        const newWidth = Math.max(0, pendingTab.stop - tabStart - need);
        const delta = newWidth - pendingTab.piece.width;
        pendingTab.piece.width = newWidth;
        for (let k = line.pieces.indexOf(pendingTab.piece) + 1; k < line.pieces.length; k++) line.pieces[k].x += delta;
        x += delta;
        piece.x = x;
      }
      x += t.width;
      if (t.note) line.notes.push(t.note);
    };
    const hasContent = (): boolean => line.pieces.some((q) => q.k !== 'tab' && !q.space);
    while (start.i < tokens.length) {
      const t = tokens[start.i];
      if (t.k === 'br') {
        line.hardEnd = true;
        start.i++;
        break;
      }
      if (t.k === 'page' || t.k === 'column') {
        line.hardEnd = true;
        line.end = t.k;
        start.i++;
        break;
      }
      if (t.k === 'tab') {
        const custom = stops.find((s) => s.pos > x + 0.01);
        // A hanging indent is a tab stop of its own.
        const implicit = hanging && first && indentLeft > x + 0.01 ? indentLeft : undefined;
        let stop: number;
        let align = 'left';
        let leader: string | undefined;
        if (custom && (implicit === undefined || custom.pos <= implicit)) {
          stop = custom.pos;
          align = custom.align === 'start' ? 'left' : custom.align === 'end' ? 'right' : custom.align;
          leader = custom.leader;
        } else if (implicit !== undefined) stop = implicit;
        else stop = (Math.floor((x + 0.01) / this.defaultTab) + 1) * this.defaultTab;
        if (stop > right && align === 'left' && hasContent() && !custom) {
          // Past the margin the tab starts the next line.
          break;
        }
        const piece: Piece = { ...t, x, width: Math.max(0, stop - x), leader: leader && leader !== 'none' ? leader : undefined };
        line.pieces.push(piece);
        x = stop;
        start.i++;
        pendingTab = align === 'left' || align === 'bar' || align === 'num' ? null : { piece, stop, align, after: 0, decimalAfter: 0 };
        continue;
      }
      if (t.k === 'obj') {
        if (hasContent() && x + t.width > right + 0.01) break;
        add(t);
        start.i++;
        continue;
      }
      if (t.space) {
        add(t);
        start.i++;
        continue;
      }
      const w = widthFrom(start.i);
      if (x + w > right + 0.01 && hasContent() && !pendingTab) break;
      if (x + w > right + 0.01 && !hasContent() && !pendingTab && w > right - left + 0.01 && t.text.length > 1 && t.font) {
        // A word wider than the whole line breaks where it must.
        let piece = '';
        const size = t.size;
        const font = t.font;
        for (const ch of t.text) {
          if (x + font.widthOf(piece + ch, size) > right + 0.01 && piece) break;
          piece += ch;
        }
        add({ ...t, text: piece, width: font.widthOf(piece, size) });
        tokens[start.i] = { ...t, text: t.text.slice(piece.length), width: font.widthOf(t.text.slice(piece.length), size) };
        break;
      }
      add(t);
      start.i++;
      while (start.i < tokens.length && tokens[start.i].glue) add(tokens[start.i++]);
    }
    if (start.i >= tokens.length) line.last = true;
    // Spaces at the end of a line hang past it.
    let content = line.pieces.length;
    while (content > 0 && line.pieces[content - 1].space) content--;
    line.width = content ? line.pieces[content - 1].x + line.pieces[content - 1].width - left : 0;
    return line;
  }

  /** Sets a line's height from what is on it and the paragraph's line spacing. */
  private measureLine(line: WLine, p: Para): void {
    let ascent = 0;
    let descent = 0;
    let gap = 0;
    const sized = line.pieces.filter((q) => q.k !== 'tab' && q.k !== 'obj');
    const inks = sized.length ? sized : [{ ...this.makeToken('word', ' ', p.mark) }];
    for (const q of inks) {
      const full = q.run.script ? (q.run.size ?? 10) : q.size;
      const m = this.fontLine(q);
      ascent = Math.max(ascent, m.ascent * full);
      descent = Math.max(descent, m.descent * full);
      gap = Math.max(gap, m.gap * full);
    }
    for (const q of line.pieces) {
      if (q.k !== 'obj' || !q.drawn) continue;
      ascent = Math.max(ascent, q.drawn.h);
      descent = Math.max(descent, q.drawn.descent ?? 0);
    }
    const natural = ascent + descent + gap;
    const rule = p.props.lineRule ?? 'auto';
    const value = p.props.line ?? 240;
    if (rule === 'exact') line.height = value / 20;
    else if (rule === 'atLeast') line.height = Math.max(natural, value / 20);
    else line.height = natural * (value / 240);
    line.ascent = ascent;
    line.descent = descent;
    line.gap = gap;
  }

  /** The baseline's distance below a line's top. */
  private baselineOf(line: WLine, p: Para): number {
    const rule = p.props.lineRule ?? 'auto';
    if (rule === 'exact') return line.height * 0.805;
    // Extra height from "at least" goes above the text, and from a multiple goes below it.
    if (rule === 'atLeast') return line.height - line.descent;
    return line.ascent + line.gap - Math.max(0, line.ascent + line.gap + line.descent - line.height);
  }

  private indentsOf(p: Para): { first: number; rest: number; right: number } {
    const left = p.props.left ?? 0;
    const right = p.props.right ?? 0;
    const firstLine = p.props.hanging !== undefined ? -p.props.hanging : (p.props.firstLine ?? 0);
    return { first: left + firstLine, rest: left, right };
  }

  private lineColor(q: Piece, autoLight: boolean): Rgb {
    const c = q.run.color;
    if (c && c !== 'auto') return c;
    return autoLight ? [1, 1, 1] : [0, 0, 0];
  }

  private lineOps(line: WLine, p: Para, frame: Frame, baseline: number, links: Rec['links'], autoLight: boolean): string {
    const width = frame.x1 - frame.x0;
    const room = line.right - line.left;
    const align = p.props.align ?? 'left';
    const pieces = line.pieces;
    let shift = 0;
    if (align === 'center') shift = (room - line.width) / 2;
    else if (align === 'right' || align === 'end') shift = room - line.width;
    let stretch = 0;
    if ((align === 'both' || align === 'distribute' || align === 'thaiDistribute' || align === 'mediumKashida' || align === 'lowKashida' || align === 'highKashida') && !line.last && !line.hardEnd) {
      let content = pieces.length;
      while (content > 0 && pieces[content - 1].space) content--;
      // Only spaces after the last tab take up the slack.
      let lastTab = -1;
      for (let i = 0; i < content; i++) if (pieces[i].k === 'tab') lastTab = i;
      const spaces = pieces.slice(lastTab + 1, content).filter((q) => q.space).reduce((a, q) => a + [...q.text].length, 0);
      if (spaces) stretch = Math.max(0, room - line.width) / spaces;
    }
    void width;
    let out = '';
    let moved = 0;
    const X = frame.x0 + shift;
    let i = 0;
    while (i < pieces.length) {
      const q = pieces[i];
      if (q.k === 'tab') {
        if (q.leader && q.width > 0) out += this.leaderOps(q, X + q.x + moved, baseline);
        i++;
        continue;
      }
      if (q.k === 'obj' && q.drawn) {
        const box: Box = { x: X + q.x + moved, y: baseline, w: q.drawn.w, h: q.drawn.h };
        out += q.drawn.paint(box, this.contextFor());
        i++;
        continue;
      }
      // Neighbors alike go out together, so that a line of text reads as one string.
      let text = q.text;
      let w = q.width;
      let spaces = q.space ? [...q.text].length : 0;
      let j = i + 1;
      while (j < pieces.length && pieces[j].k === q.k && pieces[j].k === 'word' && pieces[j].run === q.run && pieces[j].font === q.font && pieces[j].size === q.size && pieces[j].href === q.href) {
        text += pieces[j].text;
        w += pieces[j].width;
        if (pieces[j].space) spaces += [...pieces[j].text].length;
        j++;
      }
      const x = X + q.x + moved;
      const extra = stretch * spaces;
      const r = q.run;
      if ((r.highlight || r.shade) && w > 0) {
        const fill = r.highlight ?? r.shade!;
        out += `q ${fill.map(fmt).join(' ')} rg ${fmt(x)} ${fmt(baseline - line.descent)} ${fmt(w + extra)} ${fmt(line.ascent + line.descent)} re f Q\n`;
      }
      if (text && q.font) {
        const color = this.lineColor(q, autoLight).map(fmt).join(' ');
        const res = addFontResource(this.doc, this.carrier, q.font);
        const spacing = r.spacing ?? 0;
        const wordGap = stretch;
        const gapOp = spacing ? `${fmt(spacing)} Tc ` : '';
        const scale = r.scale && r.scale !== 1 ? `${fmt(r.scale * 100)} Tz ` : '';
        const reset = `${spacing ? '0 Tc ' : ''}${scale ? '100 Tz ' : ''}`;
        if (text.trim()) {
          if (wordGap && spaces) {
            // Stretched spaces go in as moves, since word spacing does not reach two-byte fonts.
            let at = x;
            let wordsOut = '';
            for (const part of text.match(/ +|[^ ]+/g) ?? []) {
              const pw = q.font.widthOf(part, q.size) * (r.scale ?? 1) + spacing * [...part].length;
              if (part.trim()) wordsOut += `1 0 0 1 ${fmt(at)} ${fmt(baseline + q.rise)} Tm ${showOp(q.font, part, q.kern)}\n`;
              at += part.trim() ? pw + this.kernOf(q, part) : pw + wordGap * part.length;
            }
            out += `BT ${color} rg /${res} ${fmt(q.size)} Tf ${gapOp}${scale}${wordsOut}${reset}ET\n`;
          } else out += `BT ${color} rg /${res} ${fmt(q.size)} Tf ${gapOp}${scale}${fmt(x)} ${fmt(baseline + q.rise)} Td ${showOp(q.font, text, q.kern)} ${reset}ET\n`;
        }
        if (r.underline && r.underline !== 'none' && w > 0 && (text.trim() || (i > 0 && j < pieces.length))) {
          const color2 = (r.underlineColor ?? this.lineColor(q, autoLight)).map(fmt).join(' ');
          const thick = Math.max(0.4, (r.size ?? 10) * (r.underline === 'thick' ? 0.1 : 0.055));
          const ly = baseline + q.rise - (r.size ?? 10) * 0.11;
          const dash = /dot/i.test(r.underline) ? `[${fmt(thick)} ${fmt(thick * 1.5)}] 0 d ` : /dash/i.test(r.underline) ? `[${fmt(thick * 4)} ${fmt(thick * 2)}] 0 d ` : '';
          out += `q ${color2} RG ${fmt(thick)} w ${dash}${fmt(x)} ${fmt(ly)} m ${fmt(x + w + extra)} ${fmt(ly)} l S`;
          if (r.underline === 'double') out += ` ${fmt(x)} ${fmt(ly - thick * 2)} m ${fmt(x + w + extra)} ${fmt(ly - thick * 2)} l S`;
          out += ' Q\n';
        }
        if ((r.strike || r.dstrike) && w > 0 && text.trim()) {
          const ly = baseline + q.rise + q.size * 0.28;
          const c = this.lineColor(q, autoLight).map(fmt).join(' ');
          out += `q ${c} RG ${fmt(Math.max(0.4, q.size * 0.05))} w ${fmt(x)} ${fmt(ly)} m ${fmt(x + w + extra)} ${fmt(ly)} l S`;
          if (r.dstrike) out += ` ${fmt(x)} ${fmt(ly + q.size * 0.1)} m ${fmt(x + w + extra)} ${fmt(ly + q.size * 0.1)} l S`;
          out += ' Q\n';
        }
        if (q.href && text.trim()) links.push({ box: { x, y: baseline - q.size * 0.2, w: w + extra, h: q.size * 1.1 }, uri: q.href });
      }
      moved += extra;
      i = j;
    }
    return out;
  }

  private kernOf(q: Piece, part: string): number {
    return q.kern && q.font?.kerningOf ? (q.font.kerningOf(part).reduce((a, b) => a + b, 0) * q.size) / 1000 : 0;
  }

  private leaderOps(q: Piece, x: number, baseline: number): string {
    const mark = q.leader === 'hyphen' ? '-' : q.leader === 'underscore' || q.leader === 'heavy' ? '_' : q.leader === 'middleDot' ? '·' : '.';
    const size = q.size;
    const font = fontsOf(this.doc).forFamily(q.run.family ?? 'Arial', mark, { bold: q.run.bold });
    const each = font.widthOf(mark, size);
    if (each <= 0) return '';
    const res = addFontResource(this.doc, this.carrier, font);
    // Leaders sit on a grid across the page, so that lines of them align.
    const first = Math.ceil(x / each) * each;
    const count = Math.floor((x + q.width - first) / each);
    if (count <= 0) return '';
    return `BT 0 0 0 rg /${res} ${fmt(size)} Tf ${fmt(first)} ${fmt(baseline)} Td ${hexString(font.encodeString(mark.repeat(count)))} Tj ET\n`;
  }

  private contextFor(): DrawContext {
    return { part: this.currentPart, theme: this.theme, page: this.carrier, H: 0, group: IDENTITY, defaultSize: 11 };
  }

  // ---------------------------------------------------------------- laying out blocks

  private layoutBlocks(blocks: Block[], frame: Frame): void {
    blocks.forEach((b, i) => {
      if (b.kind === 'p') this.layoutParagraph(b, frame, blocks[i - 1], blocks[i + 1], blocks, i);
      else {
        frame.y -= frame.pendingAfter;
        frame.pendingAfter = 0;
        this.layoutTable(b, frame);
      }
    });
    if (!frame.flow) {
      frame.y -= frame.pendingAfter;
      frame.pendingAfter = 0;
    }
  }

  private spacingOf(p: Para, prev: Block | undefined, next: Block | undefined): { before: number; after: number } {
    const same = (o: Block | undefined): boolean => o?.kind === 'p' && o.styleId === p.styleId;
    let before = p.props.beforeAuto ? 14 : (p.props.before ?? 0);
    let after = p.props.afterAuto ? 14 : (p.props.after ?? 0);
    if (p.props.contextual && same(prev)) before = 0;
    if (p.props.contextual && same(next)) after = 0;
    return { before, after };
  }

  /** How tall a paragraph comes out in a width, with nothing around it. */
  private measureParagraph(p: Para, width: number, prev: Block | undefined, next: Block | undefined): { height: number; firstLines: number } {
    const tokens = this.tokensOf(p);
    const ind = this.indentsOf(p);
    const pos = { i: 0 };
    let height = 0;
    let firstLines = 0;
    let n = 0;
    do {
      const first = n === 0;
      const line = this.takeLine(tokens, pos, p, first, first ? ind.first : ind.rest, width - ind.right);
      this.measureLine(line, p);
      height += line.height;
      if (n < 2) firstLines += line.height;
      n++;
    } while (pos.i < tokens.length && n < 5000);
    const { before, after } = this.spacingOf(p, prev, next);
    return { height: height + before + after, firstLines: firstLines + before };
  }

  private blockHeight(b: Block, width: number, prev: Block | undefined, next: Block | undefined): number {
    if (b.kind === 'p') return this.measureParagraph(b, width, prev, next).height;
    this.prepareTable(b, width);
    return b.rows.reduce((a, r) => a + (r.laid ?? 0), 0);
  }

  private placeFloat(a: Anchor, frame: Frame, paragraphTop: number): void {
    const page = frame.page;
    if (!page) return;
    const s = page.section;
    const { w, h } = a.drawn;
    const pageW = s.w;
    const pageH = s.h;
    const evenSide = this.mirror && page.number % 2 === 0;
    const span = (from: string, horizontal: boolean): [number, number] => {
      if (horizontal) {
        switch (from) {
          case 'page':
            return [0, pageW];
          case 'margin':
            return [page.left + s.gutter, pageW - page.right];
          case 'leftMargin':
            return [0, page.left];
          case 'rightMargin':
            return [pageW - page.right, pageW];
          case 'insideMargin':
            return evenSide ? [pageW - page.right, pageW] : [0, page.left];
          case 'outsideMargin':
            return evenSide ? [0, page.left] : [pageW - page.right, pageW];
          default:
            return [frame.x0, frame.x1];
        }
      }
      // These run down from the top of the page, as y does not.
      switch (from) {
        case 'page':
          return [pageH, 0];
        case 'margin':
          return [pageH - s.top, s.bottom];
        case 'topMargin':
        case 'insideMargin':
          return [pageH, pageH - s.top];
        case 'bottomMargin':
        case 'outsideMargin':
          return [s.bottom, 0];
        default:
          return [paragraphTop, frame.limit()];
      }
    };
    const [hx0, hx1] = span(a.hFrom, true);
    let x = hx0 + (a.hShare !== undefined ? a.hShare * (hx1 - hx0) : (a.hOffset ?? 0));
    const toRight = a.hAlign === 'right' || (a.hAlign === 'outside' && !evenSide) || (a.hAlign === 'inside' && evenSide);
    const toLeft = a.hAlign === 'left' || (a.hAlign === 'inside' && !evenSide) || (a.hAlign === 'outside' && evenSide);
    if (a.hAlign === 'center') x = (hx0 + hx1 - w) / 2;
    else if (toRight) x = hx1 - w;
    else if (toLeft) x = hx0;
    const [vTop, vBottom] = span(a.vFrom, false);
    let top = vTop - (a.vShare !== undefined ? a.vShare * (vTop - vBottom) : (a.vOffset ?? 0));
    if (a.vAlign === 'center') top = (vTop + vBottom + h) / 2;
    else if (a.vAlign === 'bottom' || a.vAlign === 'outside') top = vBottom + h;
    else if (a.vAlign === 'top' || a.vAlign === 'inside') top = vTop;
    const box: Box = { x, y: top - h, w, h };
    const ops = a.drawn.paint(box, this.contextFor());
    (a.behind ? page.under : page.over).push({ z: a.z, ops });
    if (a.wrap !== 'none') {
      const rect: Exclusion = { x0: x - a.dist.l, x1: x + w + a.dist.r, y0: top - h - a.dist.b, y1: top + a.dist.t, wrap: a.wrap, side: a.side, outline: a.outline?.map(([u, v]) => [x + u * w, top - v * h]) };
      const known = page.exclusions.some((e) => Math.abs(e.x0 - rect.x0) < 0.5 && Math.abs(e.y0 - rect.y0) < 0.5 && Math.abs(e.x1 - rect.x1) < 0.5 && Math.abs(e.y1 - rect.y1) < 0.5);
      if (!known) {
        page.exclusions.push(rect);
        // Lines already on this page should have gone around it, so the page is laid out again knowing it is there.
        if (frame.flow && rect.y1 > frame.y && frame.y < frame.top && a.vFrom !== 'paragraph' && a.vFrom !== 'line') {
          const list = this.seeds.get(page.index) ?? [];
          list.push(rect);
          this.seeds.set(page.index, list);
          this.reflow = true;
        }
      }
    }
  }

  /** The span of a column free for a line at this height, or how far down to go to find one. */
  freeSpan(frame: Frame, y: number, h: number): { x0: number; x1: number } | { moveTo: number } {
    let x0 = frame.x0;
    let x1 = frame.x1;
    const page = frame.page;
    if (!page || !frame.flow || !page.exclusions.length) return { x0, x1 };
    // An outline covers only so much of its box at any height.
    const covered = (e: Exclusion): [number, number] | null => {
      if (!e.outline || e.outline.length < 3 || (e.wrap !== 'tight' && e.wrap !== 'through')) return [e.x0, e.x1];
      let low = Infinity;
      let high = -Infinity;
      const pts = e.outline;
      for (let i = 0; i < pts.length; i++) {
        const [ax, ay] = pts[i];
        const [bx, by] = pts[(i + 1) % pts.length];
        const top2 = Math.max(ay, by);
        const bottom2 = Math.min(ay, by);
        if (top2 < y - h || bottom2 > y) continue;
        // The part of this edge within the line's height.
        const clip = (v: number): number => (ay === by ? ax : ax + ((bx - ax) * (v - ay)) / (by - ay));
        const from = Math.min(y, top2);
        const to = Math.max(y - h, bottom2);
        for (const px of ay === by ? [ax, bx] : [clip(from), clip(to)]) {
          low = Math.min(low, px);
          high = Math.max(high, px);
        }
      }
      return low <= high ? [low, high] : null;
    };
    const hits = page.exclusions.filter((e) => e.y1 > y - h && e.y0 < y && e.x1 > x0 && e.x0 < x1);
    if (!hits.length) return { x0, x1 };
    for (const e of hits) if (e.wrap === 'topandbottom') return { moveTo: e.y0 };
    for (const e of hits) {
      const span = covered(e);
      if (!span) continue;
      const [ex0, ex1] = span;
      if (ex1 <= x0 || ex0 >= x1) continue;
      const leftRoom = ex0 - x0;
      const rightRoom = x1 - ex1;
      if (e.side === 'left' || (e.side !== 'right' && leftRoom >= rightRoom)) x1 = Math.min(x1, ex0);
      else x0 = Math.max(x0, ex1);
    }
    if (x1 - x0 < 45) return { moveTo: Math.min(...hits.map((e) => e.y0)) };
    return { x0, x1 };
  }

  private layoutParagraph(p: Para, frame: Frame, prev: Block | undefined, next: Block | undefined, blocks: Block[], index: number): void {
    const flow = frame.flow;
    const width = () => frame.x1 - frame.x0;
    if (flow && p.props.pageBreakBefore && !(frame.atTop && flow.page.index === this.pages.length - 1 && !flow.autoBreak && this.pages.length === 1 && flow.page.body === '')) {
      if (!frame.atTop || flow.autoBreak) flow.newPage(false);
      // A paragraph told to start a page keeps its space before, up to Word 2013's way of doing things.
      if (this.compat >= 15) flow.autoBreak = true;
    }
    // A heading stays with what follows it. A run of them goes together, along with the first lines after.
    if (flow && p.props.keepNext && !frame.atTop) {
      let need = 0;
      let k = index;
      while (k < blocks.length) {
        const b = blocks[k];
        const w = width();
        if (b.kind === 'p') {
          const m = this.measureParagraph(b, w, blocks[k - 1], blocks[k + 1]);
          if (b.props.keepNext) need += m.height;
          else {
            need += b.props.keepLines ? m.height : m.firstLines;
            break;
          }
        } else {
          this.prepareTable(b, w);
          need += b.rows[0]?.laid ?? 0;
          break;
        }
        k++;
      }
      if (need > frame.room() && need <= frame.top - frame.limit()) flow.advance();
    }
    const spacing = this.spacingOf(p, prev, next);
    let before = spacing.before;
    // At the top of a page that text ran onto, there is no space to leave.
    if (flow && frame.atTop && flow.autoBreak) before = 0;
    const borders = p.props.borders;
    const sameBox = (o: Block | undefined): boolean => o?.kind === 'p' && JSON.stringify(o.props.borders ?? null) === JSON.stringify(borders ?? null) && (o.props.left ?? 0) === (p.props.left ?? 0) && (o.props.right ?? 0) === (p.props.right ?? 0);
    const topBorder = borders?.top && !sameBox(prev) ? borders.top : undefined;
    const bottomBorder = borders?.bottom && !sameBox(next) ? borders.bottom : undefined;
    const between = borders?.between && sameBox(next) ? borders.between : undefined;
    const tokens = this.tokensOf(p);
    const ind = this.indentsOf(p);
    frame.y -= this.addSpacing ? before + frame.pendingAfter : Math.max(before, frame.pendingAfter);
    frame.pendingAfter = 0;
    const blockTop = frame.y;
    if (topBorder) frame.y -= topBorder.width + topBorder.space;
    // Floats belong to the page where their paragraph starts.
    if (flow && frame.y - 12 < frame.limit() && !frame.atTop) {
      flow.advance();
    }
    for (const item of p.items) if (item.k === 'float') this.placeFloat(item.anchor, frame, frame.y);
    const links: Rec['links'] = [];
    const autoLight = !!p.props.shade && 0.3 * p.props.shade[0] + 0.59 * p.props.shade[1] + 0.11 * p.props.shade[2] < 0.5;
    const pos = { i: 0 };
    let first = true;
    let placed = 0;
    let segmentTop = frame.y;
    const paintBack = (top: number, bottom: number, closed: boolean): void => {
      const lx = frame.x0 + Math.min(ind.rest, ind.first < ind.rest ? ind.first : ind.rest);
      const rx = frame.x1 - ind.right;
      let back = '';
      if (p.props.shade) back += `q ${p.props.shade.map(fmt).join(' ')} rg ${fmt(lx)} ${fmt(bottom)} ${fmt(rx - lx)} ${fmt(top - bottom)} re f Q\n`;
      const edge = (b: BorderLine | undefined, x0: number, y0: number, x1: number, y1: number): void => {
        if (!b) return;
        const c = b.color === 'auto' ? [0, 0, 0] : b.color;
        back += `q ${c.map(fmt).join(' ')} RG ${fmt(b.width)} w ${fmt(x0)} ${fmt(y0)} m ${fmt(x1)} ${fmt(y1)} l S Q\n`;
      };
      if (borders) {
        const out = (b: BorderLine | undefined): number => (b ? b.space + b.width / 2 : 0);
        edge(borders.left, lx - out(borders.left), top, lx - out(borders.left), bottom);
        edge(borders.right, rx + out(borders.right), top, rx + out(borders.right), bottom);
        if (topBorder && segmentTop <= blockTop) edge(topBorder, lx - out(borders.left), top - topBorder.width / 2, rx + out(borders.right), top - topBorder.width / 2);
        if (closed && bottomBorder) edge(bottomBorder, lx - out(borders.left), bottom - bottomBorder.space - bottomBorder.width / 2, rx + out(borders.right), bottom - bottomBorder.space - bottomBorder.width / 2);
        if (closed && between) edge(between, lx - out(borders.left), bottom - between.space, rx + out(borders.right), bottom - between.space);
      }
      if (!back) return;
      if (flow) flow.page.back += back;
      else frame.emit(back, top, bottom);
    };
    // Lines in a span without obstacles are worked out ahead, so that lines left alone at a page's end can be avoided.
    let planned: WLine[] | null = null;
    const planLines = (): WLine[] => {
      const out: WLine[] = [];
      const at = { i: 0 };
      const span = width();
      do {
        const f = out.length === 0;
        const l = this.takeLine(tokens, at, p, f, f ? ind.first : ind.rest, span - ind.right);
        this.measureLine(l, p);
        out.push(l);
        if (l.end) break;
      } while (at.i < tokens.length && out.length < 20000);
      return out;
    };
    const canPlan = !flow || !frame.page?.exclusions.length;
    const hasBreaks = tokens.some((t) => t.k === 'page' || t.k === 'column');
    if (canPlan && !hasBreaks) planned = planLines();
    if (flow && planned) {
      const total = planned.reduce((a, l) => a + l.height, 0);
      if (p.props.keepLines && total > frame.room() && !frame.atTop && total <= frame.top - frame.limit()) {
        flow.advance();
        segmentTop = frame.y;
      }
    }
    const widow = p.props.widow !== false;
    let planIndex = 0;
    do {
      const hSpan = (): { x0: number; x1: number } => {
        // Going around anything in the way, and on down if it leaves too little room.
        for (let guard = 0; guard < 40; guard++) {
          const est = (p.props.line && p.props.lineRule === 'exact' ? p.props.line / 20 : (p.mark.size ?? 10) * 1.2);
          const free = this.freeSpan(frame, frame.y, est);
          if ('moveTo' in free) {
            frame.y = free.moveTo;
            continue;
          }
          return free;
        }
        return { x0: frame.x0, x1: frame.x1 };
      };
      let line: WLine;
      if (planned) line = planned[planIndex];
      else {
        const span = hSpan();
        const f = first;
        const baseLeft = f ? ind.first : ind.rest;
        const left = Math.max(baseLeft, span.x0 - frame.x0);
        const right = Math.min(frame.x1 - frame.x0 - ind.right, span.x1 - frame.x0);
        line = this.takeLine(tokens, pos, p, f, left, right);
        this.measureLine(line, p);
      }
      // Footnotes on this line need room at the bottom of the page.
      let noteNeed = 0;
      if (flow) for (const n of line.notes) noteNeed += this.noteHeight(n, frame.x1 - frame.x0);
      const fits = (h: number): boolean => frame.y - h - noteNeed >= frame.limit() - 0.01;
      if (flow && !fits(line.height) && !frame.atTop) {
        // Keep two lines together at either side of a page break, where the paragraph has that many.
        if (planned && widow && planned.length > 1) {
          if (placed === 1 || (planned.length - planIndex === 1 && placed >= 2)) {
            // Undo is costly, so this is settled below, before the lines are placed.
          }
        }
        paintBack(segmentTop, frame.y, false);
        flow.advance();
        segmentTop = frame.y;
      } else if (flow && planned && widow && planned.length > 1) {
        // Look ahead: if only one line of this paragraph would fit here, or only one would be left over, move on sooner.
        const remaining = planned.length - planIndex;
        if (placed === 0 && remaining >= 2 && !frame.atTop && !fits(line.height + planned[planIndex + 1].height)) {
          paintBack(segmentTop, frame.y, false);
          flow.advance();
          segmentTop = frame.y;
        } else if (remaining === 2 && placed >= 1 && !fits(line.height + planned[planIndex + 1].height)) {
          // The last line would be alone over the page, so the one before it goes with it.
          paintBack(segmentTop, frame.y, false);
          flow.advance();
          segmentTop = frame.y;
        }
      }
      const top = frame.y;
      const baseline = top - this.baselineOf(line, p);
      const lineLinks: Rec['links'] = [];
      const ops = this.lineOps(line, p, frame, baseline, lineLinks, autoLight);
      frame.y = top - line.height;
      if (flow) {
        flow.remaining -= line.height;
        flow.page.body += ops;
        if (first && p.heading) flow.page.bookmarks.push({ level: p.heading, title: this.textOf(p), y: top });
        for (const n of line.notes) this.attachNote(n, frame, flow.page);
        for (const l of lineLinks) this.addLink(flow.page, l);
      } else frame.emit(ops, top, frame.y, lineLinks);
      placed++;
      first = false;
      planIndex++;
      if (line.end && flow) {
        // What follows a page break starts the next page, whether in this paragraph or the next.
        paintBack(segmentTop, frame.y, false);
        if (line.end === 'page') flow.newPage(false);
        else flow.advance(false);
        segmentTop = frame.y;
        if (pos.i >= tokens.length) {
          frame.pendingAfter = 0;
          // Older files carry the paragraph's mark over as a line of its own. Otherwise the next paragraph starts
          // the page as if the page had simply run out, so without its space before.
          if (this.splitBreakMark && line.end === 'page') {
            const mark = this.takeLine([], { i: 0 }, p, false, 0, frame.x1 - frame.x0);
            this.measureLine(mark, p);
            frame.y -= mark.height;
            frame.pendingAfter = spacing.after;
            flow.autoBreak = false;
          } else flow.autoBreak = true;
          return;
        }
      } else if (line.end && !flow && pos.i >= tokens.length) break;
    } while (planned ? planIndex < planned.length : pos.i < tokens.length);
    void links;
    paintBack(segmentTop, frame.y - (bottomBorder ? 0 : 0), true);
    if (bottomBorder) frame.y -= bottomBorder.width + bottomBorder.space;
    frame.pendingAfter = spacing.after;
    if (flow) flow.autoBreak = false;
  }

  private textOf(p: Para): string {
    return p.items.map((i) => (i.k === 'text' ? i.text : i.k === 'tab' ? ' ' : '')).join('').trim();
  }

  private addLink(page: PageState, l: { box: Box; uri: string }): void {
    if (!/^(https?:|mailto:)/i.test(l.uri)) return;
    const { box, uri } = l;
    const annot = new PdfDict({ Type: N('Annot'), Subtype: N('Link'), Rect: [box.x, box.y, box.x + box.w, box.y + box.h], Border: [0, 0, 0], A: new PdfDict({ S: N('URI'), URI: Str(uri) }) });
    const ref = this.doc.alloc(annot);
    const annots = this.doc.arrayOf(page.dict.get('Annots'));
    if (annots) annots.push(ref);
    else page.dict.set('Annots', [ref]);
  }

  // ---------------------------------------------------------------- notes

  private noteFrames = new Map<string, Frame>();

  private noteFrame(n: { id: string; kind: string; number: number }, width: number): Frame | null {
    const key = `${n.kind}:${n.id}`;
    let frame = this.noteFrames.get(key);
    if (frame) return frame;
    const source = this.noteBlocks.get(key);
    if (!source) return null;
    this.currentNoteNumber = n.number;
    const saved = this.currentPart;
    this.currentPart = source.part;
    const blocks = this.readBlocks(source.node, source.part);
    frame = new Frame(0, width, 0, -Infinity);
    this.layoutBlocks(blocks, frame);
    this.currentPart = saved;
    this.noteFrames.set(key, frame);
    return frame;
  }

  private noteHeight(n: { id: string; kind: string; number: number }, width: number): number {
    if (n.kind !== 'footnote') return 0;
    const f = this.noteFrame(n, width);
    return f ? -f.y : 0;
  }

  private attachNote(n: { id: string; kind: string; number: number }, frame: Frame, page: PageState): void {
    if (n.kind !== 'footnote') return;
    const f = this.noteFrame(n, frame.x1 - frame.x0);
    if (!f) return;
    const height = -f.y;
    if (!page.notes.length) page.noteHeight += 9;
    page.notes.push({ frame: f, height });
    page.noteHeight += height;
  }

  // ---------------------------------------------------------------- tables, laid out

  private tableWidths(t: TableModel, width: number): number[] {
    let grid = t.grid.slice();
    const total = grid.reduce((a, b) => a + b, 0);
    const declared = t.width?.type === 'pct' ? (t.width.value / 5000) * width : t.width?.type === 'dxa' ? t.width.value / 20 : 0;
    if (total <= 0) {
      const each = (declared || width) / Math.max(1, grid.length);
      grid = grid.map(() => each);
    } else if (t.width?.type === 'pct' && declared > 0) grid = grid.map((w) => (w * declared) / total);
    return grid;
  }

  /** Lays out what is in each cell, which only depends on column widths, and works out each row's height. */
  private prepareTable(t: TableModel, width: number): void {
    if (t.rows.every((r) => r.laid !== undefined)) return;
    const grid = this.tableWidths(t, width);
    for (const row of t.rows) {
      let tallest = 0;
      for (const cell of row.cells) {
        const w = grid.slice(cell.gridStart, cell.gridStart + cell.gridSpan).reduce((a, b) => a + b, 0);
        const inner = Math.max(4, w - cell.margins.l - cell.margins.r);
        if (cell.vMerge === 'continue') continue;
        const frame = new Frame(0, inner, 0, -Infinity);
        frame.page = this.flow?.page;
        this.layoutBlocks(cell.blocks, frame);
        cell.frame = frame;
        cell.height = -frame.y + cell.margins.t + cell.margins.b;
        if (!cell.vMerge) tallest = Math.max(tallest, cell.height);
      }
      row.laid = row.exact && row.height ? row.height : Math.max(tallest, row.height ?? 0);
    }
    // Lines between rows take up height of their own.
    const thickest = (row: RowModel | undefined, side: string): number => Math.max(0, ...(row?.cells ?? []).map((c) => c.borders[side]?.width ?? 0));
    t.rows.forEach((row, ri) => {
      const rule = Math.max(thickest(row, 'top'), thickest(t.rows[ri - 1], 'bottom'));
      row.ruleAbove = rule;
      if (!row.exact) row.laid = (row.laid ?? 0) + rule;
      if (ri === t.rows.length - 1) row.laid = (row.laid ?? 0) + thickest(row, 'bottom');
    });
    // A merged cell's content can need more than its rows provide.
    t.rows.forEach((row, ri) => {
      for (const cell of row.cells) {
        if (cell.vMerge !== 'restart' || cell.height === undefined) continue;
        let end = ri;
        while (end + 1 < t.rows.length && t.rows[end + 1].cells.some((c) => c.gridStart === cell.gridStart && c.vMerge === 'continue')) end++;
        const have = t.rows.slice(ri, end + 1).reduce((a, r) => a + (r.laid ?? 0), 0);
        if (cell.height > have) t.rows[end].laid = (t.rows[end].laid ?? 0) + cell.height - have;
      }
    });
  }

  private layoutTable(t: TableModel, frame: Frame): void {
    if (t.float && frame.page && !frame.dry) {
      // Laid out in a space of its own, then placed as anything else that floats.
      const width = frame.x1 - frame.x0;
      const inner = new Frame(0, width, 0, -Infinity);
      inner.page = frame.page;
      this.layoutPlainTable(t, inner);
      let ops = '';
      for (const r of inner.records) ops += r.ops;
      const w = this.tableWidths(t, width).reduce((a, b) => a + b, 0);
      const h = -inner.y;
      this.placeFloat({ ...t.float, drawn: { w, h, paint: (box) => `q 1 0 0 1 ${fmt(box.x)} ${fmt(box.y + box.h)} cm\n${ops}Q\n` } }, frame, frame.y);
      return;
    }
    this.layoutPlainTable(t, frame);
  }

  private layoutPlainTable(t: TableModel, frame: Frame): void {
    const available = frame.x1 - frame.x0;
    this.prepareTable(t, available);
    const grid = this.tableWidths(t, available);
    const total = grid.reduce((a, b) => a + b, 0);
    const firstMargin = t.rows[0]?.cells[0]?.margins.l ?? 5.4;
    // Before Word 2013, a table's text lined up with the margin, rather than its edge.
    let left = t.indent - (this.compat < 15 ? firstMargin : 0);
    if (t.align === 'center') left = (available - total) / 2;
    else if (t.align === 'right' || t.align === 'end') left = available - total;
    const xs: number[] = [0];
    for (const w of grid) xs.push(xs[xs.length - 1] + w);
    const flow = frame.flow;
    const headers = t.rows.filter((r, i) => r.header && t.rows.slice(0, i).every((q) => q.header));
    const seenEdges = new Set<string>();
    const paintRow = (row: RowModel, ri: number, top: number, height: number, from: Map<CellModel, number>, closeBottom: boolean): void => {
      const X = frame.x0 + left;
      let fills = '';
      let edges = '';
      let body = '';
      const links: Rec['links'] = [];
      for (const cell of row.cells) {
        const x0 = X + xs[cell.gridStart];
        const x1 = X + xs[cell.gridStart + cell.gridSpan];
        const bottom = top - height;
        if (cell.shade) fills += `q ${cell.shade.map(fmt).join(' ')} rg ${fmt(x0)} ${fmt(bottom)} ${fmt(x1 - x0)} ${fmt(height)} re f Q\n`;
        const edge = (b: BorderLine | null | undefined, ax: number, ay: number, bx: number, by: number): void => {
          if (!b) return;
          const c = b.color === 'auto' ? [0, 0, 0] : b.color;
          const dash = /dash/i.test(b.style) ? `[${fmt(b.width * 4)} ${fmt(b.width * 2)}] 0 d ` : /dot/i.test(b.style) ? `[${fmt(b.width)} ${fmt(b.width * 2)}] 0 d ` : '';
          // Neighbouring cells share an edge, which is one line and not two on top of each other.
          const key = `${frame.page?.index ?? 0}|${ax.toFixed(2)},${ay.toFixed(2)},${bx.toFixed(2)},${by.toFixed(2)}`;
          if (seenEdges.has(key)) return;
          seenEdges.add(key);
          // As Word draws them: a plain line as a thin filled strip.
          if (!dash && b.style !== 'double' && (ax === bx || ay === by)) {
            const half = b.width / 2;
            const [rx, ry, rw, rh] = ay === by ? [Math.min(ax, bx), ay - half, Math.abs(bx - ax), b.width] : [ax - half, Math.min(ay, by), b.width, Math.abs(by - ay)];
            edges += `q ${c.map(fmt).join(' ')} rg ${fmt(rx)} ${fmt(ry)} ${fmt(rw)} ${fmt(rh)} re f Q
`;
            return;
          }
          edges += `q ${c.map(fmt).join(' ')} RG ${fmt(b.width)} w ${dash}${fmt(ax)} ${fmt(ay)} m ${fmt(bx)} ${fmt(by)} l S Q\n`;
          if (b.style === 'double') edges += `q ${c.map(fmt).join(' ')} RG ${fmt(b.width)} w ${fmt(ax + (ax === bx ? b.width * 2 : 0))} ${fmt(ay - (ay === by ? b.width * 2 : 0))} m ${fmt(bx + (ax === bx ? b.width * 2 : 0))} ${fmt(by - (ay === by ? b.width * 2 : 0))} l S Q\n`;
        };
        const isContinued = cell.vMerge === 'continue';
        const mergesOn = !!cell.vMerge && t.rows[ri + 1]?.cells.some((c) => c.gridStart === cell.gridStart && c.vMerge === 'continue');
        if (!isContinued) edge(cell.borders.top, x0, top, x1, top);
        if (closeBottom && !mergesOn) edge(cell.borders.bottom, x0, bottom, x1, bottom);
        edge(cell.borders.left, x0, top, x0, bottom);
        edge(cell.borders.right, x1, top, x1, bottom);
        if (!cell.frame || isContinued) continue;
        const start = from.get(cell) ?? 0;
        const contentH = (cell.height ?? 0) - cell.margins.t - cell.margins.b;
        const room = height - cell.margins.t - cell.margins.b;
        let shift = 0;
        if (start === 0 && !cell.vMerge) {
          if (cell.vAlign === 'center') shift = Math.max(0, (room - contentH) / 2);
          else if (cell.vAlign === 'bottom') shift = Math.max(0, room - contentH);
        }
        const originX = x0 + cell.margins.l;
        const originY = top - (start === 0 ? (row.ruleAbove ?? 0) : 0) - cell.margins.t - shift + start;
        const limit = -start - room - 0.01;
        let ops = '';
        let used = start;
        for (const r of cell.frame.records) {
          if (r.top > -start + 0.01) continue;
          if (r.bottom < limit && row.laid! > height) break;
          ops += r.ops;
          used = -r.bottom;
          for (const l of r.links) links.push({ box: { ...l.box, x: l.box.x + originX, y: l.box.y + originY }, uri: l.uri });
        }
        from.set(cell, used);
        if (ops) body += `q 1 0 0 1 ${fmt(originX)} ${fmt(originY)} cm\n${ops}Q\n`;
      }
      const all = fills + body + edges;
      if (flow) {
        flow.page.body += all;
        for (const l of links) this.addLink(flow.page, l);
      } else frame.emit(all, top, top - height, links);
    };
    t.rows.forEach((row, ri) => {
      const height = row.laid ?? 0;
      if (!flow) {
        const top = frame.y;
        paintRow(row, ri, top, height, new Map(), true);
        frame.y = top - height;
        return;
      }
      const progress = new Map<CellModel, number>();
      let leftOver = height;
      for (let guard = 0; guard < 500; guard++) {
        if (leftOver <= frame.room() + 0.01) {
          const top = frame.y;
          paintRow(row, ri, top, leftOver, progress, true);
          frame.y = top - leftOver;
          flow.remaining -= leftOver;
          break;
        }
        // Not all of the row fits. Rows split between lines unless told not to, or unless nothing would fit here.
        const room = frame.room();
        const canSplit = !row.cantSplit && !row.exact && row.cells.some((c) => {
          const done = progress.get(c) ?? 0;
          return c.frame?.records.some((r) => r.top <= -done + 0.01 && -r.bottom - done + c.margins.t <= room);
        });
        if (!canSplit) {
          if (frame.atTop) {
            // Taller than any page, so it goes as far as it can and the rest is cut.
            const top = frame.y;
            paintRow(row, ri, top, Math.min(leftOver, room), progress, true);
            frame.y = top - Math.min(leftOver, room);
            break;
          }
          flow.advance();
          this.repeatHeaders(headers, ri, row, paintRow, frame, t);
          continue;
        }
        const top = frame.y;
        paintRow(row, ri, top, room, progress, true);
        frame.y = top - room;
        // What is left is the most any cell still has to show.
        leftOver = Math.max(...row.cells.map((c) => (c.height ?? 0) - (progress.get(c) ?? 0)), 1);
        flow.advance();
        this.repeatHeaders(headers, ri, row, paintRow, frame, t);
      }
    });
  }

  private repeatHeaders(headers: RowModel[], ri: number, row: RowModel, paint: (row: RowModel, ri: number, top: number, height: number, from: Map<CellModel, number>, closeBottom: boolean) => void, frame: Frame, t: TableModel): void {
    if (!headers.length || headers.includes(row)) return;
    for (const h of headers) {
      const top = frame.y;
      const height = h.laid ?? 0;
      paint(h, t.rows.indexOf(h), top, height, new Map(), true);
      frame.y = top - height;
    }
    void ri;
  }

  // ---------------------------------------------------------------- pages, headers and footers

  private readSection(sect: XmlNode | undefined, previous: Section | undefined): Omit<Section, 'blocks'> {
    const size = sect ? xmlChild(sect, 'pgSz') : undefined;
    const mar = sect ? xmlChild(sect, 'pgMar') : undefined;
    const w = tw(size?.attrs['w:w']) ?? previous?.w ?? 612;
    const h = tw(size?.attrs['w:h']) ?? previous?.h ?? 792;
    const m = (name: string, d: number): number => tw(mar?.attrs[`w:${name}`]) ?? d;
    const left = m('left', previous?.left ?? 72);
    const right = m('right', previous?.right ?? 72);
    const gutter = m('gutter', 0);
    const colsNode = sect ? xmlChild(sect, 'cols') : undefined;
    const usable = w - left - right - gutter;
    let columns: Section['columns'] = [{ w: usable, space: 0 }];
    if (colsNode) {
      const listed = xmlChildren(colsNode, 'col');
      const num = Number(colsNode.attrs['w:num'] ?? 1);
      if (listed.length && colsNode.attrs['w:equalWidth'] === '0') columns = listed.map((c) => ({ w: tw(c.attrs['w:w']) ?? 0, space: tw(c.attrs['w:space']) ?? 0 }));
      else if (num > 1) {
        const space = tw(colsNode.attrs['w:space']) ?? 36;
        const each = (usable - space * (num - 1)) / num;
        columns = Array.from({ length: num }, () => ({ w: each, space }));
      }
    }
    const refs = { headers: { ...previous?.refs.headers }, footers: { ...previous?.refs.footers } };
    for (const r of sect ? xmlChildren(sect, 'headerReference') : []) refs.headers[r.attrs['w:type'] ?? 'default'] = r.attrs['r:id'];
    for (const r of sect ? xmlChildren(sect, 'footerReference') : []) refs.footers[r.attrs['w:type'] ?? 'default'] = r.attrs['r:id'];
    const numbers = sect ? xmlChild(sect, 'pgNumType') : undefined;
    const bordersNode = sect ? xmlChild(sect, 'pgBorders') : undefined;
    let pageBorders: Section['pageBorders'];
    if (bordersNode) {
      const edges: Record<string, BorderLine> = {};
      for (const side of xmlChildren(bordersNode)) {
        const b = this.borderOf(side);
        if (b) edges[localName(side.name)] = b;
      }
      pageBorders = { offsetFromPage: bordersNode.attrs['w:offsetFrom'] === 'page', edges };
    }
    return {
      w,
      h,
      top: m('top', previous?.top ?? 72),
      bottom: m('bottom', previous?.bottom ?? 72),
      left,
      right,
      header: m('header', previous?.header ?? 36),
      footer: m('footer', previous?.footer ?? 36),
      gutter,
      columns,
      separator: colsNode?.attrs['w:sep'] === '1',
      type: (sect ? xmlChild(sect, 'type')?.attrs['w:val'] : undefined) ?? 'nextPage',
      titlePage: !!(sect && isOn(xmlChild(sect, 'titlePg'))),
      refs,
      startNumber: numbers?.attrs['w:start'] !== undefined ? Number(numbers.attrs['w:start']) : undefined,
      numberFormat: numbers?.attrs['w:fmt'] ?? previous?.numberFormat,
      pageBorders,
    };
  }

  private storyBlocks(node: XmlNode, part: Part): Block[] {
    const saved = this.fields;
    this.fields = [];
    const blocks = this.readBlocks(node, part);
    this.fields = saved;
    return blocks;
  }

  private headerFor(section: Section, kind: 'headers' | 'footers', page: { first: boolean; even: boolean }): Part | null {
    const refs = section.refs[kind];
    let id: string | undefined;
    if (page.first && section.titlePage) id = refs.first;
    else if (page.even && this.evenOdd) id = refs.even;
    else id = refs.default;
    return id ? this.pkg.byId(this.main, id) : null;
  }

  private sectionFirstPage = true;
  private pageCounter = 0;

  /** Starts a page, with its header and footer, which say how much room the body has. */
  startPage(section: Section, flow: BodyFlow): PageState {
    const tree = pagesOf(this.doc);
    const handle = tree.addPage([section.w, section.h]);
    if (this.sectionFirstPage && section.startNumber !== undefined) this.pageCounter = section.startNumber;
    else this.pageCounter++;
    const swap = this.mirror && this.pageCounter % 2 === 0;
    const seeded = this.seeds.get(this.pages.length);
    const page: PageState = { dict: handle.dict, section, left: swap ? section.right : section.left, right: swap ? section.left : section.right, number: this.pageCounter, index: this.pages.length, under: [], over: [], back: '', body: '', chrome: '', exclusions: seeded ? [...seeded] : [], notes: [], noteHeight: 0, bookmarks: [] };
    this.pages.push(page);
    flow.page = page;
    const first = this.sectionFirstPage;
    this.sectionFirstPage = false;
    const place = { first, even: page.number % 2 === 0 };
    const usedPart = this.currentPart;
    let top = section.h - section.top;
    let bottom = section.bottom;
    const story = (part: Part): Block[] => {
      const known = this.storyCache.get(part.path);
      if (known) return known;
      const blocks = this.storyBlocks(part.root, part);
      this.storyCache.set(part.path, blocks);
      return blocks;
    };
    const width = section.w - page.left - page.right - section.gutter;
    const header = this.headerFor(section, 'headers', place);
    if (header) {
      this.currentPart = header;
      const frame = new Frame(page.left + section.gutter, page.left + section.gutter + width, section.h - section.header, -Infinity);
      frame.page = page;
      this.layoutBlocks(story(header), frame);
      for (const r of frame.records) page.chrome += r.ops;
      // A tall header pushes the body down, unless the top margin was set exactly.
      if (section.top >= 0 && frame.y < top) top = frame.y;
    }
    const footer = this.headerFor(section, 'footers', place);
    if (footer) {
      this.currentPart = footer;
      const blocks = story(footer);
      const trial = new Frame(0, width, 0, -Infinity);
      const savedUnder = page.under.length;
      const savedOver = page.over.length;
      const savedExclusions = page.exclusions.length;
      trial.page = page;
      this.layoutBlocks(blocks, trial);
      page.under.length = savedUnder;
      page.over.length = savedOver;
      page.exclusions.length = savedExclusions;
      const height = -trial.y;
      const frame = new Frame(page.left + section.gutter, page.left + section.gutter + width, section.footer + height, -Infinity);
      frame.page = page;
      this.layoutBlocks(blocks, frame);
      for (const r of frame.records) page.chrome += r.ops;
      if (section.footer + height > bottom) bottom = section.footer + height;
    }
    this.currentPart = usedPart;
    flow.bodyTop = top;
    flow.bodyBottom = bottom;
    return page;
  }

  private finishPage(page: PageState): void {
    const s = page.section;
    let notes = '';
    if (page.notes.length) {
      const flowLeft = page.left + s.gutter;
      let y = s.bottom + page.noteHeight;
      const body = this.flow.bodyBottom;
      void body;
      notes += `q 0 0 0 RG 0.5 w ${fmt(flowLeft)} ${fmt(y - 4)} m ${fmt(flowLeft + 144)} ${fmt(y - 4)} l S Q\n`;
      y -= 9;
      for (const n of page.notes) {
        let ops = '';
        for (const r of n.frame.records) ops += r.ops;
        notes += `q 1 0 0 1 ${fmt(flowLeft)} ${fmt(y)} cm\n${ops}Q\n`;
        y -= n.height;
      }
    }
    let borders = '';
    if (s.pageBorders) {
      const { edges, offsetFromPage } = s.pageBorders;
      const inset = (b: BorderLine | undefined, m: number): number => (b ? (offsetFromPage ? b.space : m - b.space) : 0);
      const x0 = inset(edges.left, s.left);
      const x1 = s.w - inset(edges.right, s.right);
      const y1 = s.h - inset(edges.top, s.top);
      const y0 = inset(edges.bottom, s.bottom);
      const line = (b: BorderLine | undefined, ax: number, ay: number, bx: number, by: number): void => {
        if (!b) return;
        const c = b.color === 'auto' ? [0, 0, 0] : b.color;
        borders += `q ${c.map(fmt).join(' ')} RG ${fmt(b.width)} w ${fmt(ax)} ${fmt(ay)} m ${fmt(bx)} ${fmt(by)} l S Q\n`;
      };
      line(edges.top, x0, y1, x1, y1);
      line(edges.bottom, x0, y0, x1, y0);
      line(edges.left, x0, y0, x0, y1);
      line(edges.right, x1, y0, x1, y1);
    }
    const ordered = (list: Array<{ z: number; ops: string }>): string => [...list].sort((a, b) => a.z - b.z).map((x) => x.ops).join('');
    const content = `${ordered(page.under)}${page.chrome}${page.back}${page.body}${ordered(page.over)}${notes}${borders}`;
    pagesOf(this.doc).setContentBytes(page.dict, new TextEncoder().encode(content));
    // Each page keeps only what it names, so that a page taken out alone does not bring the whole document along.
    const shared = this.carrier.get('Resources') as PdfDict;
    const own = new PdfDict();
    for (const [category, value] of shared.map) {
      const dict = this.doc.dictOf(value);
      if (!dict) continue;
      const kept = new PdfDict();
      for (const [name, v] of dict.map) if (content.includes(`/${name} `)) kept.set(name, v);
      if (kept.size) own.set(category, kept);
    }
    page.dict.set('Resources', own);
  }

  // ---------------------------------------------------------------- the whole document

  private pass(body: XmlNode): void {
    this.doc = PdfDocument.create();
    this.dr = new DrawingReader(this.doc, this.pkg);
    this.carrier = new PdfDict({ Resources: new PdfDict() });
    this.pages = [];
    this.counters = new Map();
    this.started = new Set();
    this.noteCount = 0;
    this.endnotes = [];
    this.fields = [];
    this.storyCache = new Map();
    this.noteFrames = new Map();
    this.pageCounter = 0;
    this.sectionFirstPage = true;
    this.currentPart = this.main;
    this.flow = new BodyFlow(this);
    const flow = this.flow;
    const lastSection = this.readSection(xmlChild(body, 'sectPr'), undefined);
    this.equationWidth = lastSection.columns[0]?.w;
    const blocks = this.readBlocks(body, this.main);
    // Sections end with a paragraph that says so, and the last at the end of the body.
    const sections: Section[] = [];
    let current: Block[] = [];
    let previous: Section | undefined;
    for (const b of blocks) {
      current.push(b);
      if (b.kind === 'p' && b.sectionEnd) {
        const s: Section = { ...this.readSection(b.sectionEnd, previous), blocks: current };
        sections.push(s);
        previous = s;
        current = [];
      }
    }
    const last: Section = { ...this.readSection(xmlChild(body, 'sectPr'), previous), blocks: current };
    sections.push(last);
    sections.forEach((s, i) => {
      const continuous = i > 0 && s.type === 'continuous' && s.w === sections[i - 1].w && s.h === sections[i - 1].h;
      this.sectionFirstPage = !continuous;
      flow.startSection(s, continuous);
      if (!continuous && (s.type === 'evenPage' || s.type === 'oddPage')) {
        const wantEven = s.type === 'evenPage';
        if ((flow.page.number % 2 === 0) !== wantEven) flow.newPage(false);
      }
      // Columns before a continuous break are balanced.
      const nextContinuous = sections[i + 1]?.type === 'continuous';
      flow.balancing = s.columns.length > 1 && nextContinuous;
      if (flow.balancing) {
        flow.remaining = s.blocks.reduce((a, b, k) => a + this.blockHeight(b, s.columns[0].w, s.blocks[k - 1], s.blocks[k + 1]), 0);
        flow.rebalance();
      }
      const startY = flow.frame.y;
      this.layoutBlocks(s.blocks, flow.frame);
      if (s.columns.length > 1) {
        // What comes next starts below the longest column.
        flow.reached[flow.column] = flow.frame.y;
        const lowest = Math.min(...flow.reached.filter((v) => v !== undefined));
        flow.setColumn(0);
        flow.frame.y = Math.min(lowest, startY);
        flow.balanced = undefined;
        flow.balancing = false;
      }
      flow.frame.top = flow.frame.y;
    });
    this.layoutEndnotes(flow);
    for (const page of this.pages) this.finishPage(page);
  }

  private layoutEndnotes(flow: BodyFlow): void {
    if (!this.endnotes.length) return;
    flow.frame.y -= 12;
    for (const n of this.endnotes) {
      const source = this.noteBlocks.get(`endnote:${n.id}`);
      if (!source) continue;
      this.currentNoteNumber = n.number;
      this.currentPart = source.part;
      this.layoutBlocks(this.readBlocks(source.node, source.part), flow.frame);
    }
    this.currentPart = this.main;
  }

  convert(o: { size?: [number, number] } = {}): { doc: PdfDocument; notes: string[] } {
    void o;
    const type = Object.keys(this.pkg.zip).find((k) => /^word\/document\.xml$/.test(k));
    const main = type ? this.pkg.part(type) : null;
    if (!main) throw new Error('Not a Word document');
    this.main = main;
    const body = xmlChild(main.root, 'body');
    if (!body) throw new Error('Word document has no body');
    const settings = this.pkg.related(main, 'settings');
    if (settings) {
      this.defaultTab = tw(xmlChild(settings.root, 'defaultTabStop')?.attrs['w:val']) ?? 36;
      this.evenOdd = !!isOn(xmlChild(settings.root, 'evenAndOddHeaders'));
      this.mirror = !!isOn(xmlChild(settings.root, 'mirrorMargins'));
      const compat = xmlChild(settings.root, 'compat');
      this.addSpacing = !!(compat && xmlChild(compat, 'doNotUseHTMLParagraphAutoSpacing'));
      this.splitBreakMark = !!(compat && xmlChild(compat, 'splitPgBreakAndParaMark'));
      const mode = compat ? xmlChildren(compat, 'compatSetting').find((c) => c.attrs['w:name'] === 'compatibilityMode') : undefined;
      this.compat = mode ? Number(mode.attrs['w:val']) : 12;
    }
    this.theme = readTheme(this.pkg.related(main, 'theme'));
    this.dr = new DrawingReader(PdfDocument.create(), this.pkg);
    this.doc = this.dr.doc;
    this.readStyles();
    this.readNumbering();
    for (const [kind, type2, tag] of [['footnote', 'footnotes', 'footnote'], ['endnote', 'endnotes', 'endnote']] as const) {
      const part = this.pkg.related(main, type2);
      if (!part) continue;
      for (const n of xmlChildren(part.root, tag)) if (!n.attrs['w:type'] || n.attrs['w:type'] === 'normal') this.noteBlocks.set(`${kind}:${n.attrs['w:id']}`, { part, node: n });
    }
    // The count of pages is only known at the end, and floats found late move what came before them,
    // so some documents are laid out again knowing those things.
    for (let round = 0; round < 4; round++) {
      this.reflow = false;
      this.pass(body);
      const counted = this.usesTotal && this.pages.length !== this.totalPages;
      if (counted) this.totalPages = this.pages.length;
      if (!counted && !this.reflow) break;
    }
    const marks: BookmarkInput[] = [];
    const stack: Array<{ level: number; item: BookmarkInput }> = [];
    for (const page of this.pages) {
      for (const b of page.bookmarks) {
        if (!b.title) continue;
        const item: BookmarkInput = { title: b.title, pageIndex: page.index, top: b.y, children: [], open: true };
        while (stack.length && stack[stack.length - 1].level >= b.level) stack.pop();
        if (stack.length) stack[stack.length - 1].item.children!.push(item);
        else marks.push(item);
        stack.push({ level: b.level, item });
      }
    }
    if (marks.length) writeBookmarks(this.doc, marks);
    const core = this.pkg.part('docProps/core.xml');
    if (core) {
      const put = (key: string, tag: string): void => {
        const v = xmlText(xmlChild(core.root, tag)).trim();
        if (v) this.doc.info.set(key, Str(v));
      };
      put('Title', 'title');
      put('Author', 'creator');
      put('Subject', 'subject');
    }
    return { doc: this.doc, notes: [...this.dr.notes] };
  }
}

export function readDocx(bytes: Uint8Array): { doc: PdfDocument; notes: string[] } {
  return new WordReader(bytes).convert();
}
