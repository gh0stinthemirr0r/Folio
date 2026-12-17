// A PostScript interpreter that writes PDF. The language is all here, as a PostScript Language Level 3 device has it, and drawing
// goes through a canvas that keeps it as paths, text and pictures. No file on the machine can be reached from a program: what it
// opens by name exists only for as long as it runs.
import { PdfDocument } from '../../document';
import { N, PdfDict, PdfObject, PdfRef, PdfStream, PdfString, Str, latin1Bytes, formatNumber as fmt } from '../../objects';
import { deflate, newStream, setStreamData } from '../../filters';
import { pagesOf } from '../../pages';
import { glyphNameForSymbolCode, glyphNameToUnicode, standardTable, symbolTable, unicodeToGlyphName, winAnsiTable, zapfTable } from '../../fonts/encodings';
import { CMap, loadPredefinedCMap } from '../../fonts/cmap';
import { writeOutline, OutlineItemSpec } from '../../assemble';
import { pdfDate } from '../../nav';
import { Canvas, ClipNode, Resources } from './canvas';
import { Ascii85File, AsciiHexFile, BytesFile, DctFile, EexecFile, EncodeParams, FlateFile, LzwFile, PassParams, PassThroughFile, PredictorFile, ProcFile, PsFile, ReusableFile, RunLengthFile, SinkFile, SubFile, encodingSink, joinBytes } from './files';
import { AnyOut, CffOut, FontHost, GlyphSource, NamedCidOut, OutGlyph, ResidentOut, TrueTypeOut, Type1Out, Type3Out, matrixOf } from './fonts';
import { UndefinedImmediate, scan } from './scanner';
import { BinarySequence, writeSequence } from './binary';
import { flatten, pointInside, strokeOutline } from './strokes';
import { Access, MARK, Mat, PsArray, PsDict, PsError, PsExecFile, PsExit, PsFontId, PsGStateValue, PsName, PsOperator, PsQuit, PsReal, PsSave, PsStop, PsString, PsValue, Seg, Store, apply, arrayOf, invert, keyOf, latin1, literal, mul, nameFromKey, numberIn, real, stringOf } from './values';

export interface PostScriptOptions {
  defaultPageSize?: [number, number];
  /** Stops runaway programs. */
  maxOperations?: number;
  /** PostScript to run first, such as a Distiller settings file. */
  settings?: Uint8Array;
  /** Adds what was running to the log when an error ends the job. */
  trace?: boolean;
}

export interface PostScriptResult {
  doc: PdfDocument;
  pages: number;
  warnings: string[];
  /** What the program printed, as a Distiller log would hold it. */
  log: string;
  /** The error that ended the job, if one did. */
  error?: string;
  /** What setdistillerparams was given. */
  distillerParams: Record<string, string | number | boolean>;
}

interface ColorSpace {
  family: string;
  n: number;
  value: PsValue;
  initial: number[];
  base?: ColorSpace;
  /** In PDF terms, once it has been needed. */
  pdf?: PdfObject;
  id: number;
  rgb(comps: number[]): [number, number, number];
}

interface GState {
  ctm: Mat;
  clip: ClipNode | null;
  clipSaves: ClipNode[][];
  path: Seg[];
  pathShared: boolean;
  /** On the device. */
  cur: [number, number] | null;
  start: [number, number] | null;
  space: ColorSpace;
  color: number[];
  pattern: PsDict | null;
  lineWidth: number;
  cap: number;
  join: number;
  miter: number;
  dash: number[];
  dashPhase: number;
  flat: number;
  strokeAdjust: boolean;
  smoothness: number;
  font: PsDict | null;
  overprint: boolean;
  overprintMode: number;
  fillAlpha: number;
  strokeAlpha: number;
  blend: string;
  transfer: PsValue;
  colorTransfer: PsValue[];
  screen: PsValue[];
  halftone: PsValue;
  blackGen: PsValue;
  ucr: PsValue;
  rendering: PsValue;
  isSave?: boolean;
}

/** What a font is on its way to the PDF. */
interface FontUse {
  kind: 'simple' | 'type3' | 'composite';
  /** What each code shows, for the simple kinds. */
  glyph?(code: number): OutGlyph;
  /** The outline of what a code shows. */
  outline?(code: number): { ops: import('../../fonts/programs').OutlineOp[]; scale: number } | null;
  out?: AnyOut;
  base: Mat;
  cache: Array<OutGlyph | undefined>;
  /** For a composite font: its codes in a string. */
  decode?(bytes: Uint8Array, at: number): CompositeChar;
  type3?: Type3Out;
}

interface CidUse {
  glyph(cid: number): OutGlyph;
  matrix(cid: number): Mat;
  base(cid: number): Mat;
  outline(cid: number): { ops: import('../../fonts/programs').OutlineOp[]; scale: number } | null;
  /** What each CID stands for, where the codes showing it say. */
  unicode: Map<number, string>;
}

interface CompositeChar {
  length: number;
  use: FontUse;
  /** The font that draws it, within the composite one. */
  font: PsDict;
  glyph: OutGlyph;
  code: number;
  matrix: Mat;
  /** What the PDF font it goes through does to a glyph by itself. */
  base: Mat;
  outline?: () => { ops: import('../../fonts/programs').OutlineOp[]; scale: number } | null;
}

const enum FrameKind {
  Proc,
  File,
  For,
  Repeat,
  Loop,
  ForallArray,
  ForallDict,
  ForallString,
  Stopped,
  EexecEnd,
}

/** One thing in progress on the execution stack. */
class Frame {
  i = 0;
  end = 0;
  a = 0;
  b = 0;
  c = 0;
  whole = false;
  array: PsArray | null = null;
  proc: PsValue = null;
  file: PsFile | null = null;
  list: Array<[unknown, PsValue]> | null = null;
  bytes: Uint8Array | null = null;
  constructor(readonly k: FrameKind) {}
  /** What it is, as a program asking about the stack sees it. */
  get value(): PsValue {
    return this.k === FrameKind.Proc ? this.array : this.k === FrameKind.File || this.k === FrameKind.EexecEnd ? this.file : this.proc;
  }
}

const DEFAULT_DPI = 720;
const MAX_EXEC = 1 << 20;
const MAX_STRING = 1 << 28;
const MAX_ARRAY = 1 << 26;
const MAX_STACK = 1 << 22;
const MAX_OUTPUT = 1.8e9;

const RESIDENT_FONTS = [
  'AvantGarde-Book', 'AvantGarde-BookOblique', 'AvantGarde-Demi', 'AvantGarde-DemiOblique',
  'Bookman-Demi', 'Bookman-DemiItalic', 'Bookman-Light', 'Bookman-LightItalic',
  'Courier', 'Courier-Bold', 'Courier-BoldOblique', 'Courier-Oblique',
  'Helvetica', 'Helvetica-Bold', 'Helvetica-BoldOblique', 'Helvetica-Oblique',
  'Helvetica-Narrow', 'Helvetica-Narrow-Bold', 'Helvetica-Narrow-BoldOblique', 'Helvetica-Narrow-Oblique',
  'NewCenturySchlbk-Bold', 'NewCenturySchlbk-BoldItalic', 'NewCenturySchlbk-Italic', 'NewCenturySchlbk-Roman',
  'Palatino-Bold', 'Palatino-BoldItalic', 'Palatino-Italic', 'Palatino-Roman',
  'Symbol',
  'Times-Bold', 'Times-BoldItalic', 'Times-Italic', 'Times-Roman',
  'ZapfChancery-MediumItalic', 'ZapfDingbats',
];

const ERROR_NAMES = ['configurationerror', 'dictfull', 'dictstackoverflow', 'dictstackunderflow', 'execstackoverflow', 'handleerror', 'interrupt', 'invalidaccess', 'invalidexit', 'invalidfileaccess', 'invalidfont', 'invalidrestore', 'ioerror', 'limitcheck', 'nocurrentpoint', 'rangecheck', 'stackoverflow', 'stackunderflow', 'syntaxerror', 'timeout', 'typecheck', 'undefined', 'undefinedfilename', 'undefinedresource', 'undefinedresult', 'unmatchedmark', 'unregistered', 'VMerror'];

/** The calculator operators of a PDF Type 4 function. */
const CALCULATOR = new Set('abs add atan ceiling cos cvi cvr div exp floor idiv ln log mod mul neg round sin sqrt sub truncate and bitshift eq false ge gt le lt ne not or true xor if ifelse copy dup exch index pop roll'.split(' '));

export function runPostScript(source: Uint8Array, o: PostScriptOptions = {}): PostScriptResult {
  return new PsInterpreter(source, o).run();
}

class PsInterpreter implements FontHost {
  private readonly doc = PdfDocument.create();
  private readonly warnings: string[] = [];
  private readonly warned = new Set<string>();
  private log: string[] = [];
  private logSize = 0;
  private jobError: string | undefined;

  // The stacks.
  private s: PsValue[] = new Array(1024);
  private sp = 0;
  private readonly system = new PsDict(512);
  private readonly global = new PsDict(64);
  private readonly user = new PsDict(256);
  private dicts: PsDict[] = [this.system, this.global, this.user];
  private readonly errordict = new PsDict(64);
  private readonly dollarError = new PsDict(16);
  private readonly fontDirectory = new PsDict(64);
  private readonly resources = new Map<string, PsDict>();
  /** The execution stack. */
  private readonly es: Frame[] = [];
  private loopBase = 0;
  private readonly names = new Map<string, PsName>();

  // Memory, for save and restore.
  private saveDepth = 0;
  private saveId = 0;
  private lastSaveId = 0;
  private globalMode = false;
  private journal: Array<{ dict?: PsDict; map?: Map<unknown, PsValue>; store?: Store; items?: PsValue[]; prevSnap?: number; id: number }> = [];
  private saves: PsSave[] = [];

  // Graphics.
  private gs: GState;
  private gstack: GState[] = [];
  private canvas!: Canvas;
  private pageRes!: Resources;
  private pageSize: [number, number];
  private defaultMatrix: Mat = [10, 0, 0, 10, 0, 0];
  private dpi = DEFAULT_DPI;
  private readonly pageDevice = new PsDict(32);
  private showCount = 0;
  private pageCount = 0;
  private readonly eps: boolean;
  private readonly bbox: [number, number, number, number] | null;
  private nextSpaceId = 1;
  private readonly patternSpaces = new Map<ColorSpace, ColorSpace>();
  /** A program may make the same color space over and over, and it goes in the file once. */
  private readonly spacesByContent = new Map<string, ColorSpace>();
  private readonly deviceGray: ColorSpace;
  private readonly deviceRgb: ColorSpace;
  private readonly deviceCmyk: ColorSpace;
  private readonly patternRefs = new WeakMap<PsDict, { ref: PdfRef; uncolored: boolean }>();
  private readonly images = new Map<string, PdfRef>();
  private readonly transferMemo = new WeakMap<PsArray, Map<number, number>>();
  private readonly procFunctions = new Map<string, PdfRef>();
  /** How much text on the page goes each way round, for turning pages to suit it. */
  private textTurns = [0, 0, 0, 0];
  private readonly pageTurns: number[][] = [];
  private pagesEnded = 0;
  private pathCollect: Seg[] | null = null;
  private glyphState: { wx: number; wy: number; started: boolean } | null = null;
  private glyphDepth = 0;
  /** How printobject and writeobject write: 1 and 3 with the high byte first, 2 and 4 with the low. */
  private objectFormat = 2;
  private captureBase: Mat | null = null;
  private glyphUsedPattern = false;
  private tolerance = 1;

  // Fonts.
  private readonly uses = new WeakMap<PsDict, FontUse>();
  private readonly cidUses = new WeakMap<PsDict, CidUse>();
  private readonly type1s = new Map<unknown, Type1Out>();
  private readonly residents = new Map<string, ResidentOut>();
  private readonly trueTypes = new Map<unknown, TrueTypeOut>();
  private readonly cffs = new Map<unknown, CffOut>();
  private readonly namedCids = new Map<string, NamedCidOut>();
  private readonly allOut: AnyOut[] = [];
  private readonly cmaps = new WeakMap<PsDict, CMap>();

  // Limits.
  private ops = 0;
  private readonly maxOps: number;

  // What Distiller adds.
  private readonly distiller = new PsDict(64);
  private readonly docInfo = new Map<string, PsValue>();
  private readonly dscInfo = new Map<string, PsValue>();
  private readonly outlines: Array<{ title: string; count: number; page?: number; view?: PsValue; action?: PdfDict; dest?: string }> = [];
  private readonly articles = new Map<string, { info: PdfDict; beads: Array<{ page: number; rect: number[] }> }>();
  private readonly formStack: Array<{ key: string; box: number[]; canvas: Canvas; gs: GState; gstackAt: number; base: Mat | null }> = [];
  private nextImageName: string | null = null;
  private readonly dests = new Map<string, { page: number; view: PsValue | null }>();
  private readonly annots = new Map<number, PdfDict[]>();
  private readonly pagePuts = new Map<number, Array<[string, PdfObject]>>();
  private readonly namedObjects = new Map<string, { ref: PdfRef; value: PdfDict | PdfObject[] | PdfStream; chunks?: Uint8Array[]; isForm?: boolean }>();
  private catalogPuts: Array<[string, PdfObject]> = [];
  private openAction: { page: number; view: PsValue | null } | null = null;

  private readonly main: BytesFile;

  constructor(source: Uint8Array, private readonly o: PostScriptOptions) {
    const prepared = prepareSource(source);
    this.main = new BytesFile(prepared);
    this.pageSize = o.defaultPageSize ?? [612, 792];
    this.maxOps = o.maxOperations ?? 2_000_000_000;
    const head = headText(prepared);
    this.eps = /^%!PS-Adobe-[\d.]+\s+EPSF/.test(head);
    this.bbox = this.eps ? findBoundingBox(prepared) : null;
    if (this.bbox) {
      const [x0, y0, x1, y1] = this.bbox;
      this.pageSize = [Math.max(1, x1 - x0), Math.max(1, y1 - y0)];
      this.defaultMatrix = [10, 0, 0, 10, -x0 * 10, -y0 * 10];
    }
    this.deviceGray = this.deviceSpace('DeviceGray', 1, [0]);
    this.deviceRgb = this.deviceSpace('DeviceRGB', 3, [0, 0, 0]);
    this.deviceCmyk = this.deviceSpace('DeviceCMYK', 4, [0, 0, 0, 1]);
    this.gs = this.initialState();
    this.newCanvas();
    this.defineSystem();
    this.defineResources();
    this.readDocumentComments(head);
    this.pageDevice.set('PageSize', arrayOf([...this.pageSize]));
    this.pageDevice.set('HWResolution', arrayOf([DEFAULT_DPI, DEFAULT_DPI]));
    this.pageDevice.set('ImagingBBox', null);
    this.pageDevice.set('Margins', arrayOf([0, 0]));
    this.pageDevice.set('PageOffset', arrayOf([0, 0]));
    this.pageDevice.set('NumCopies', null);
    this.pageDevice.set('Orientation', 0);
    this.pageDevice.set('OutputDevice', literal('pdfwrite'));
    this.pageDevice.set('OutputType', null);
    this.pageDevice.set('Policies', new PsDict(8));
    this.pageDevice.set('MediaColor', null);
    this.pageDevice.set('MediaWeight', null);
    this.pageDevice.set('MediaType', null);
    this.pageDevice.set('InsertSheet', false);
    this.pageDevice.set('Duplex', false);
    this.pageDevice.set('Tumble', false);
    this.pageDevice.set('ManualFeed', false);
    this.pageDevice.set('BeginPage', this.operatorProc('{pop}'));
    this.pageDevice.set('EndPage', this.operatorProc('{exch pop 2 ne}'));
    this.pageDevice.set('Install', this.operatorProc('{}'));
    this.gs.ctm = [...this.defaultMatrix];
  }

  private operatorProc(text: string): PsValue {
    const v = scan(new BytesFile(latin1(text)), this.scanContext);
    return v as PsValue;
  }

  private deviceSpace(family: string, n: number, initial: number[]): ColorSpace {
    const toRgb: Record<string, (c: number[]) => [number, number, number]> = {
      DeviceGray: (c) => [c[0], c[0], c[0]],
      DeviceRGB: (c) => [c[0], c[1], c[2]],
      DeviceCMYK: (c) => [1 - Math.min(1, c[0] + c[3]), 1 - Math.min(1, c[1] + c[3]), 1 - Math.min(1, c[2] + c[3])],
    };
    return { family, n, value: literal(family), initial, id: this.nextSpaceId++, rgb: toRgb[family] };
  }

  private initialState(): GState {
    return {
      ctm: [...this.defaultMatrix],
      clip: null,
      clipSaves: [],
      path: [],
      pathShared: false,
      cur: null,
      start: null,
      space: this.deviceGray,
      color: [0],
      pattern: null,
      lineWidth: 1,
      cap: 0,
      join: 0,
      miter: 10,
      dash: [],
      dashPhase: 0,
      flat: 1,
      strokeAdjust: false,
      smoothness: 0.002,
      font: null,
      overprint: false,
      overprintMode: 0,
      fillAlpha: 1,
      strokeAlpha: 1,
      blend: 'Normal',
      transfer: null,
      colorTransfer: [],
      screen: [],
      halftone: null,
      blackGen: null,
      ucr: null,
      rendering: null,
    };
  }

  warn(message: string): void {
    if (!this.warned.has(message)) {
      this.warned.add(message);
      this.warnings.push(message);
    }
  }

  private print(text: string): void {
    if (this.logSize < 1 << 20) {
      this.log.push(text);
      this.logSize += text.length;
    }
  }

  private readonly scanContext = {
    lookup: (name: string): PsValue | undefined => this.lookup(name),
    execName: (text: string): PsName => {
      let n = this.names.get(text);
      if (!n) {
        n = new PsName(text, true);
        this.names.set(text, n);
      }
      return n;
    },
  };

  run(): PostScriptResult {
    if (this.o.settings) this.runJob(new BytesFile(prepareSource(this.o.settings)));
    this.runJob(this.main);
    if (this.canvas.marked) this.deliverPage();
    if (!this.pageCount) pagesOf(this.doc).addPage(this.pageSize);
    this.finishDocument();
    const params: Record<string, string | number | boolean> = {};
    for (const [k, v] of this.distiller.map) {
      if (typeof k !== 'string') continue;
      if (typeof v === 'number' || typeof v === 'boolean') params[k] = v;
      else if (v instanceof PsReal) params[k] = v.value;
      else if (v instanceof PsName) params[k] = v.name;
      else if (v instanceof PsString) params[k] = v.text;
    }
    return { doc: this.doc, pages: this.pageCount || 1, warnings: this.warnings, log: this.log.join(''), error: this.jobError, distillerParams: params };
  }

  private runJob(f: PsFile): void {
    try {
      this.es.length = 0;
      this.pushFile(f);
      this.runLoop(0);
    } catch (e) {
      if (e instanceof PsStop) this.reportError();
      else if (e instanceof PsExit) {
        // An exit with no loop around it ends the job as an error.
        this.jobError = 'invalidexit';
        this.warn('The program stopped with an error: invalidexit');
      } else if (!(e instanceof PsQuit)) {
        if (e instanceof RangeError && /call stack/i.test(e.message)) {
          this.jobError = 'execstackoverflow';
          this.warn('The program stopped with an error: execstackoverflow');
        } else throw e;
      }
    }
    this.es.length = 0;
  }

  private reportError(): void {
    const err = this.dollarError;
    const name = err.get('errorname');
    const command = err.get('command');
    const text = name instanceof PsName ? name.name : 'error';
    this.jobError = text;
    this.warn(`The program stopped with an error: ${text}${command !== undefined && command !== null ? `, at ${describe(command)}` : ''}`);
    const stack = err.get('ostack');
    this.print(`%%[ Error: ${text}; OffendingCommand: ${describe(command ?? null)} ]%%\n${stack instanceof PsArray ? `Stack:\n${stack.items().slice(-16).reverse().map(deepText).join('\n').slice(0, 2000)}\n` : ''}`);
    if (this.o.trace) {
      const running = err.get('estack');
      if (running instanceof PsArray) this.print(`Running:\n${running.items().slice(-12).reverse().map((v) => deepText(v).slice(0, 600)).join('\n')}\n`);
    }
    // A program's own way of reporting is run, as a device would.
    const handler = this.errordict.get('handleerror');
    if (handler !== undefined && !(handler instanceof PsOperator)) {
      try {
        this.exec(handler);
      } catch (e) {
        if (!(e instanceof PsStop) && !(e instanceof PsExit) && !(e instanceof PsQuit)) throw e;
      }
    }
    err.set('newerror', false);
  }

  // ---------------------------------------------------------------- running

  private lookup(name: string): PsValue | undefined {
    for (let i = this.dicts.length - 1; i >= 0; i--) {
      const v = this.dicts[i].map.get(name);
      if (v !== undefined) return v;
    }
    return undefined;
  }

  /** Runs something to its end, for the operators that have to have the answer before they go on. */
  private exec(v: PsValue): void {
    const base = this.es.length;
    this.execOne(v);
    if (this.es.length > base) this.runLoop(base);
  }

  /** Does one thing: an operator runs now, and a procedure or a file goes on the execution stack to be run by the loop. */
  private execOne(v: PsValue): void {
    if (++this.ops > this.maxOps) throw new Error('The PostScript program ran too long');
    if (v instanceof PsName) {
      if (!v.exec) {
        this.push(v);
        return;
      }
      const found = this.lookup(v.name);
      if (found === undefined) {
        this.raise('undefined', literal(v.name));
        return;
      }
      if (found instanceof PsOperator) this.callOp(found);
      else if (found instanceof PsArray) {
        if (found.exec) this.pushProc(found);
        else this.push(found);
      } else if (found instanceof PsName && !found.exec) this.push(found);
      else if (found instanceof PsString && !found.exec) this.push(found);
      else this.execOne(found);
      return;
    }
    if (v instanceof PsOperator) {
      this.callOp(v);
      return;
    }
    if (v instanceof PsArray && v.exec) {
      this.pushProc(v);
      return;
    }
    if (v instanceof PsExecFile) {
      this.pushFile(v.file);
      return;
    }
    if (v instanceof PsString && v.exec) {
      this.pushFile(new BytesFile(v.bytes));
      return;
    }
    this.push(v);
  }

  private callOp(op: PsOperator): void {
    const base = this.sp;
    try {
      op.fn();
    } catch (e) {
      if (e instanceof PsError) {
        this.sp = base;
        this.raise(e.errorName, op);
      } else throw e;
    }
  }

  private pushFrame(f: Frame): void {
    if (this.es.length >= MAX_EXEC) throw new PsError('execstackoverflow');
    this.es.push(f);
  }

  private pushProc(p: PsArray): void {
    if (p.length === 0) return;
    const f = new Frame(FrameKind.Proc);
    f.array = p;
    f.i = p.start;
    f.end = p.start + p.length;
    this.pushFrame(f);
  }

  private pushFile(file: PsFile): void {
    const f = new Frame(FrameKind.File);
    f.file = file;
    this.pushFrame(f);
  }

  private currentFile(): PsFile | null {
    for (let i = this.es.length - 1; i >= 0; i--) {
      const f = this.es[i];
      if (f.k === FrameKind.File) return f.file;
    }
    return null;
  }

  /** Runs what is on the execution stack above the given height, until none of it is left. */
  private runLoop(base: number): void {
    const outer = this.loopBase;
    this.loopBase = base;
    let pending: PsError | null = null;
    try {
      for (;;) {
        try {
          if (pending) {
            const error: PsError = pending;
            pending = null;
            // Out of room, while running something rather than in an operator. The handler needs some room of its own to run in.
            if (error.errorName === 'stackoverflow') this.sp = Math.max(0, this.sp - 64);
            if (error.errorName === 'execstackoverflow') this.es.length = Math.min(this.es.length, MAX_EXEC - 64);
            this.raise(error.errorName, null);
          }
          this.dispatch(base);
          return;
        } catch (e) {
          if (e instanceof PsStop) {
            if (!this.unwindToStopped()) throw e;
          } else if (e instanceof PsExit) {
            if (!this.unwindToLoop()) throw e;
          } else if (e instanceof PsError) {
            pending = e;
          } else if (e instanceof RangeError && /call stack/i.test(e.message)) {
            // Too deep for this process, which to a program is the same as too deep for the device.
            this.dollarError.set('newerror', true);
            this.dollarError.set('errorname', literal('execstackoverflow'));
            this.dollarError.set('command', null);
            if (!this.unwindToStopped()) throw new PsStop();
          } else throw e;
        }
      }
    } finally {
      this.loopBase = outer;
    }
  }

  /** The stack back down to the nearest stopped, if one is within reach of this loop. */
  private unwindToStopped(): boolean {
    const es = this.es;
    for (let i = es.length - 1; i >= this.loopBase; i--) {
      if (es[i].k === FrameKind.EexecEnd) this.popEexec(es[i]);
      if (es[i].k === FrameKind.Stopped) {
        es.length = i;
        this.push(true);
        return true;
      }
    }
    es.length = this.loopBase;
    return false;
  }

  /** The stack back down to the nearest loop. A stopped is as far as it can look. */
  private unwindToLoop(): boolean {
    const es = this.es;
    for (let i = es.length - 1; i >= this.loopBase; i--) {
      const k = es[i].k;
      if (k === FrameKind.For || k === FrameKind.Repeat || k === FrameKind.Loop || k === FrameKind.ForallArray || k === FrameKind.ForallDict || k === FrameKind.ForallString) {
        es.length = i;
        return true;
      }
      if (k === FrameKind.Stopped) {
        this.dollarError.set('newerror', true);
        this.dollarError.set('errorname', literal('invalidexit'));
        this.dollarError.set('command', this.system.get('exit') as PsValue);
        es.length = i;
        this.push(true);
        return true;
      }
    }
    es.length = this.loopBase;
    return false;
  }

  private popEexec(f: Frame): void {
    if (this.dicts[this.dicts.length - 1] === this.system && this.dicts.length > 3) this.dicts.pop();
    if (f.file?.source) f.file.source.child = null;
  }

  private dispatch(base: number): void {
    const es = this.es;
    while (es.length > base) {
      const f = es[es.length - 1];
      switch (f.k) {
        case FrameKind.Proc: {
          const store = f.array!.store;
          const end = f.end;
          let i = f.i;
          for (;;) {
            const item = store[i++];
            if (typeof item === 'number') {
              this.s[this.sp++] = item;
              if (this.sp >= this.s.length) this.growStack();
              if (i >= end) {
                es.pop();
                break;
              }
              continue;
            }
            if (item instanceof PsArray && item.exec) {
              this.push(item);
              if (i >= end) {
                es.pop();
                break;
              }
              continue;
            }
            // The frame leaves before its last item runs, which is why a procedure ending in a call to itself can go on for ever.
            if (i >= end) es.pop();
            else f.i = i;
            this.execOne(item);
            if (es[es.length - 1] !== f) break;
          }
          break;
        }
        case FrameKind.File: {
          const file = f.file!;
          if (file.closed) {
            es.pop();
            break;
          }
          let t: PsValue | undefined;
          try {
            t = scan(file, this.scanContext);
          } catch (e) {
            if (e instanceof UndefinedImmediate) {
              this.raise('undefined', literal(e.text));
              break;
            }
            if (e instanceof PsError) {
              this.raise(e.errorName, null);
              break;
            }
            throw e;
          }
          if (t === undefined) {
            es.pop();
            break;
          }
          // A procedure in braces waits on the stack. A binary sequence, read in its place, runs at once.
          if (t instanceof PsArray && t.exec && !(t instanceof BinarySequence)) this.push(t);
          else this.execOne(t);
          break;
        }
        case FrameKind.For: {
          const v = f.a;
          if (f.b >= 0 ? v <= f.c : v >= f.c) {
            // In reals each step adds on to the last in 32 bits, and a program can see where that ends up.
            f.a = f.whole ? v + f.b : Math.fround(v + f.b);
            this.push(f.whole ? v : real(v));
            this.execOne(f.proc);
          } else es.pop();
          break;
        }
        case FrameKind.Repeat: {
          if (f.a > 0) {
            f.a--;
            this.execOne(f.proc);
          } else es.pop();
          break;
        }
        case FrameKind.Loop:
          this.execOne(f.proc);
          break;
        case FrameKind.ForallArray: {
          if (f.i < f.end) {
            this.push(f.array!.store[f.i++]);
            this.execOne(f.proc);
          } else es.pop();
          break;
        }
        case FrameKind.ForallDict: {
          const list = f.list!;
          if (f.i < list.length) {
            const [k, val] = list[f.i++];
            this.push(nameFromKey(k));
            this.push(val);
            this.execOne(f.proc);
          } else es.pop();
          break;
        }
        case FrameKind.ForallString: {
          if (f.i < f.end) {
            this.push(f.bytes![f.i++]);
            this.execOne(f.proc);
          } else es.pop();
          break;
        }
        case FrameKind.Stopped:
          es.pop();
          this.push(false);
          break;
        case FrameKind.EexecEnd:
          es.pop();
          this.popEexec(f);
          break;
      }
    }
  }

  private growStack(): void {
    if (this.s.length >= MAX_STACK) throw new PsError('stackoverflow');
    this.s.length = this.s.length * 2;
  }

  /** What happens at an error: its entry in errordict runs, with what was at fault on the stack. */
  private raise(name: string, command: PsValue): void {
    this.push(command);
    const handler = this.errordict.get(name);
    if (handler === undefined) throw new PsStop();
    this.exec(handler);
  }

  private push(v: PsValue): void {
    this.s[this.sp++] = v;
    if (this.sp >= this.s.length) this.growStack();
  }

  private pop(): PsValue {
    if (this.sp <= 0) throw new PsError('stackunderflow');
    return this.s[--this.sp];
  }

  private num(): number {
    if (this.sp <= 0) throw new PsError('stackunderflow');
    const v = this.s[--this.sp];
    if (typeof v === 'number') return v;
    if (v instanceof PsReal) return v.value;
    throw new PsError('typecheck');
  }

  private int(): number {
    if (this.sp <= 0) throw new PsError('stackunderflow');
    const v = this.s[--this.sp];
    if (typeof v !== 'number' || !Number.isInteger(v)) throw new PsError('typecheck');
    return v;
  }

  private pushReal(v: number): void {
    this.push(real(v));
  }

  private bool(): boolean {
    const v = this.pop();
    if (typeof v !== 'boolean') throw new PsError('typecheck');
    return v;
  }

  private array(): PsArray {
    const v = this.pop();
    if (!(v instanceof PsArray)) throw new PsError('typecheck');
    return v;
  }

  private dict(): PsDict {
    const v = this.pop();
    if (!(v instanceof PsDict)) throw new PsError('typecheck');
    return v;
  }

  private string(): PsString {
    const v = this.pop();
    if (!(v instanceof PsString)) throw new PsError('typecheck');
    return v;
  }

  private file(): PsFile {
    const v = this.pop();
    if (v instanceof PsExecFile) return v.file;
    if (!(v instanceof PsFile)) throw new PsError('typecheck');
    return v;
  }


  private matrixArg(v: PsValue): Mat {
    if (!(v instanceof PsArray) || v.length !== 6) throw new PsError('typecheck');
    const out = new Array(6) as Mat;
    for (let i = 0; i < 6; i++) {
      const x = numberIn(v.store[v.start + i]);
      if (x === undefined) throw new PsError('typecheck');
      out[i] = x;
    }
    return out;
  }

  private isMatrix(v: PsValue): boolean {
    return v instanceof PsArray && v.length === 6 && !v.exec;
  }

  // ---------------------------------------------------------------- memory

  private newDict(capacity = 0): PsDict {
    const d = new PsDict(capacity);
    d.level = this.saveDepth;
    d.global = this.globalMode;
    return d;
  }

  private newArray(items: PsValue[], exec = false): PsArray {
    const store = items as Store;
    store.level = this.saveDepth;
    store.global = this.globalMode;
    return new PsArray(store, 0, items.length, exec);
  }

  private dictPut(d: PsDict, key: unknown, v: PsValue): void {
    if (d.access !== Access.Unlimited) throw new PsError('invalidaccess');
    if (!d.global && d.level < this.saveDepth && d.snap !== this.saveId) {
      this.journal.push({ dict: d, map: new Map(d.map), prevSnap: d.snap, id: this.saveId });
      d.snap = this.saveId;
    }
    d.map.set(key, v);
  }

  private arrayPut(a: PsArray, index: number, v: PsValue): void {
    if (a.access !== Access.Unlimited) throw new PsError('invalidaccess');
    const store = a.store;
    if (!store.global && (store.level ?? 0) < this.saveDepth && store.snap !== this.saveId) {
      this.journal.push({ store, items: store.slice(), prevSnap: store.snap, id: this.saveId });
      store.snap = this.saveId;
    }
    store[a.start + index] = v;
  }

  private doSave(): PsSave {
    const save = new PsSave(++this.lastSaveId, this.journal.length, this.gstack.length, this.globalMode);
    this.saves.push(save);
    this.saveDepth++;
    this.saveId = save.id;
    this.gstack.push({ ...this.gs, isSave: true, pathShared: true });
    this.gs.pathShared = true;
    return save;
  }

  private doRestore(save: PsSave): void {
    const at = this.saves.indexOf(save);
    if (at < 0 || !save.valid) throw new PsError('invalidrestore');
    for (let i = this.saves.length - 1; i >= at; i--) this.saves[i].valid = false;
    this.saves.length = at;
    this.saveDepth = at;
    this.saveId = at ? this.saves[at - 1].id : 0;
    while (this.journal.length > save.journalAt) {
      const j = this.journal.pop()!;
      if (j.dict) {
        j.dict.map = j.map!;
        j.dict.snap = j.prevSnap;
      } else if (j.store) {
        j.store.length = j.items!.length;
        for (let i = 0; i < j.items!.length; i++) j.store[i] = j.items![i];
        j.store.snap = j.prevSnap;
      }
    }
    const entry = this.gstack[save.gstackAt];
    this.gstack.length = save.gstackAt;
    if (entry) {
      this.gs = { ...entry, isSave: false, pathShared: true };
    }
    this.globalMode = save.wasGlobal;
  }

  // ---------------------------------------------------------------- page output

  private newCanvas(): void {
    this.pageRes = new Resources();
    this.canvas = new Canvas(this.doc, 72 / this.dpi, this.pageRes);
  }

  private guardOutput(): void {
    if (this.canvas.bytes > MAX_OUTPUT) throw new Error('The PostScript program drew too much');
  }

  private deliverPage(copy = false): void {
    const number = ++this.pagesEnded;
    const first = numberIn(this.distiller.get('StartPage')) ?? 1;
    const last = numberIn(this.distiller.get('EndPage')) ?? -1;
    if (number < first || (last >= 1 && number > last)) {
      if (!copy) this.newCanvas();
      this.textTurns = [0, 0, 0, 0];
      return;
    }
    this.pageTurns.push(this.textTurns);
    this.textTurns = [0, 0, 0, 0];
    const tree = pagesOf(this.doc);
    const [w, h] = this.pageSize;
    const page = tree.addPage([w, h]);
    page.dict.set('Resources', this.pageRes.toDict());
    const content = copy ? this.canvas.snapshot() : this.canvas.finish();
    tree.setContentBytes(page.dict, latin1Bytes(content));
    this.pageCount++;
    if (!copy) this.newCanvas();
  }

  private showPage(): void {
    if (this.endOfPage(0)) this.deliverPage();
    else this.newCanvas();
    this.showCount++;
    this.initGraphics();
    this.beginningOfPage();
  }

  /** What a program takes to be its starting matrix: the page's, or inside something being captured, that thing's own. */
  private get baseMatrix(): Mat {
    return this.captureBase ?? this.defaultMatrix;
  }

  private initGraphics(): void {
    const g = this.gs;
    g.ctm = [...this.baseMatrix];
    g.clip = null;
    g.path = [];
    g.pathShared = false;
    g.cur = null;
    g.start = null;
    g.space = this.deviceGray;
    g.color = [0];
    g.pattern = null;
    g.lineWidth = 1;
    g.cap = 0;
    g.join = 0;
    g.miter = 10;
    g.dash = [];
    g.dashPhase = 0;
    g.strokeAdjust = false;
    g.overprint = false;
    g.overprintMode = 0;
    g.fillAlpha = 1;
    g.strokeAlpha = 1;
    g.blend = 'Normal';
  }

  /** The page that is there ends, as the procedure in EndPage says, for the reason given. Whether it goes out is up to that procedure. */
  private endOfPage(reason: number): boolean {
    const base = this.sp;
    this.push(this.showCount);
    this.push(reason);
    const end = this.pageDevice.get('EndPage');
    if (end !== undefined) this.exec(end);
    const deliver = this.sp > base ? this.pop() : false;
    this.sp = Math.min(this.sp, base);
    return deliver === true;
  }

  private beginningOfPage(): void {
    const begin = this.pageDevice.get('BeginPage');
    if (begin !== undefined) {
      this.push(this.showCount);
      this.exec(begin);
    }
  }

  /** Everything about the page that follows from the settings: its size, the way round, and the matrix a program starts with. */
  private applyGeometry(): void {
    const size = this.pageDevice.get('PageSize');
    const resolution = this.pageDevice.get('HWResolution');
    const dpi = resolution instanceof PsArray ? Number(resolution.store[resolution.start]) : this.dpi;
    if (dpi > 0) this.dpi = dpi;
    const s = this.dpi / 72;
    if (this.bbox) {
      this.defaultMatrix = [s, 0, 0, s, -this.bbox[0] * s, -this.bbox[1] * s];
      return;
    }
    const w = size instanceof PsArray ? Number(size.store[size.start]) : this.pageSize[0];
    const h = size instanceof PsArray ? Number(size.store[size.start + 1]) : this.pageSize[1];
    if (!(w > 0 && h > 0)) throw new PsError('configurationerror');
    const turn = Number(this.pageDevice.get('Orientation') ?? 0) & 3;
    // A page turned a quarter is a page of the other shape, with the marks going up it.
    this.pageSize = turn & 1 ? [h, w] : [w, h];
    const [W, H] = this.pageSize;
    this.defaultMatrix = turn === 1 ? [0, s, -s, 0, W * s, 0] : turn === 2 ? [-s, 0, 0, -s, W * s, H * s] : turn === 3 ? [0, -s, s, 0, 0, H * s] : [s, 0, 0, s, 0, 0];
  }

  private setPageDevice(d: PsDict): void {
    if (this.endOfPage(2)) this.deliverPage();
    for (const [k, v] of d.map) if (typeof k === 'string') this.pageDevice.set(k, v);
    this.applyGeometry();
    this.newCanvas();
    this.initGraphics();
    const install = this.pageDevice.get('Install');
    if (install !== undefined) {
      this.exec(install);
      this.defaultMatrix = [...this.gs.ctm];
    }
    this.showCount = 0;
    this.beginningOfPage();
  }

  // ---------------------------------------------------------------- paths

  private segs(): Seg[] {
    if (this.gs.pathShared) {
      this.gs.path = this.gs.path.slice();
      this.gs.pathShared = false;
    }
    return this.gs.path;
  }

  private moveTo(x: number, y: number): void {
    const p = this.segs();
    const last = p[p.length - 1];
    if (last && last.op === 'm') p[p.length - 1] = { op: 'm', pts: [x, y] };
    else p.push({ op: 'm', pts: [x, y] });
    this.gs.cur = [x, y];
    this.gs.start = [x, y];
  }

  private lineTo(x: number, y: number): void {
    this.segs().push({ op: 'l', pts: [x, y] });
    this.gs.cur = [x, y];
  }

  private curveTo(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.segs().push({ op: 'c', pts: [a, b, c, d, e, f] });
    this.gs.cur = [e, f];
  }

  /** Puts the current point where a path comes to its end. */
  private placeAtEnd(path: Seg[]): void {
    let start: number[] | null = null;
    let at: number[] | null = null;
    for (const s of path) {
      if (s.op === 'm') {
        start = s.pts;
        at = s.pts;
      } else if (s.op === 'h') at = start;
      else at = s.op === 'c' ? s.pts.slice(4) : s.pts;
    }
    this.gs.cur = at ? [at[0], at[1]] : null;
    this.gs.start = start ? [start[0], start[1]] : null;
  }

  private newPath(): void {
    this.gs.path = [];
    this.gs.pathShared = false;
    this.gs.cur = null;
    this.gs.start = null;
  }

  private userPoint(): [number, number] {
    if (!this.gs.cur) throw new PsError('nocurrentpoint');
    return apply(invert(this.gs.ctm), this.gs.cur[0], this.gs.cur[1]);
  }

  private addRect(x: number, y: number, w: number, h: number): void {
    const m = this.gs.ctm;
    const a = apply(m, x, y);
    const b = apply(m, x + w, y);
    const c = apply(m, x + w, y + h);
    const d = apply(m, x, y + h);
    const p = this.segs();
    p.push({ op: 'm', pts: a }, { op: 'l', pts: b }, { op: 'l', pts: c }, { op: 'l', pts: d }, { op: 'h', pts: [] });
    this.gs.cur = a;
    this.gs.start = a;
  }

  private arc(cx: number, cy: number, r: number, a0: number, a1: number, clockwise: boolean): void {
    const rad = Math.PI / 180;
    if (clockwise) while (a1 > a0) a1 -= 360;
    else while (a1 < a0) a1 += 360;
    const m = this.gs.ctm;
    const first = apply(m, cx + r * Math.cos(a0 * rad), cy + r * Math.sin(a0 * rad));
    if (this.gs.cur) this.lineTo(first[0], first[1]);
    else this.moveTo(first[0], first[1]);
    const steps = Math.max(1, Math.ceil(Math.abs(a1 - a0) / 90 - 1e-9));
    const delta = ((a1 - a0) / steps) * rad;
    const k = (4 / 3) * Math.tan(delta / 4);
    let a = a0 * rad;
    for (let i = 0; i < steps; i++) {
      const b = a + delta;
      const p1 = apply(m, cx + r * (Math.cos(a) - k * Math.sin(a)), cy + r * (Math.sin(a) + k * Math.cos(a)));
      const p2 = apply(m, cx + r * (Math.cos(b) + k * Math.sin(b)), cy + r * (Math.sin(b) - k * Math.cos(b)));
      const p3 = apply(m, cx + r * Math.cos(b), cy + r * Math.sin(b));
      this.curveTo(p1[0], p1[1], p2[0], p2[1], p3[0], p3[1]);
      a = b;
    }
  }

  /** The arc that rounds the corner at (x1, y1). Gives where it starts and ends. */
  private arct(x1: number, y1: number, x2: number, y2: number, r: number): number[] {
    const [x0, y0] = this.userPoint();
    const ax = x0 - x1;
    const ay = y0 - y1;
    const bx = x2 - x1;
    const by = y2 - y1;
    const la = Math.hypot(ax, ay);
    const lb = Math.hypot(bx, by);
    if (!la || !lb || !r) {
      const p = apply(this.gs.ctm, x1, y1);
      this.lineTo(p[0], p[1]);
      return [x1, y1, x1, y1];
    }
    const cos = (ax * bx + ay * by) / (la * lb);
    const angle = Math.acos(Math.max(-1, Math.min(1, cos)));
    if (Math.abs(Math.sin(angle)) < 1e-9) {
      const p = apply(this.gs.ctm, x1, y1);
      this.lineTo(p[0], p[1]);
      return [x1, y1, x1, y1];
    }
    const t = r / Math.tan(angle / 2);
    const xt1 = x1 + (ax / la) * t;
    const yt1 = y1 + (ay / la) * t;
    const xt2 = x1 + (bx / lb) * t;
    const yt2 = y1 + (by / lb) * t;
    const cross = ax * by - ay * bx;
    const sign = cross > 0 ? 1 : -1;
    const nx = (-ay / la) * sign;
    const ny = (ax / la) * sign;
    const cx = xt1 + nx * r;
    const cy = yt1 + ny * r;
    const a0 = (Math.atan2(yt1 - cy, xt1 - cx) * 180) / Math.PI;
    const a1 = (Math.atan2(yt2 - cy, xt2 - cx) * 180) / Math.PI;
    const start = apply(this.gs.ctm, xt1, yt1);
    this.lineTo(start[0], start[1]);
    this.gs.cur = start;
    // The arc starts where the line just ended, so the line arc adds to its start has no length.
    this.arc(cx, cy, r, a0, a1, cross > 0);
    return [xt1, yt1, xt2, yt2];
  }

  // ---------------------------------------------------------------- color

  private colorKey(stroke: boolean): string {
    const g = this.gs;
    const sp = g.space;
    const c = sp.family.startsWith('Device') && sp.family !== 'DeviceN' ? this.afterTransfer(g.color, sp.family) : g.color;
    const letter = (a: string, b: string): string => (stroke ? b : a);
    switch (sp.family) {
      case 'DeviceGray':
        return `${fmt(c[0])} ${letter('g', 'G')}`;
      case 'DeviceRGB':
        return `${fmt(c[0])} ${fmt(c[1])} ${fmt(c[2])} ${letter('rg', 'RG')}`;
      case 'DeviceCMYK':
        return `${fmt(c[0])} ${fmt(c[1])} ${fmt(c[2])} ${fmt(c[3])} ${letter('k', 'K')}`;
      case 'Pattern': {
        const made = g.pattern ? this.patternRefs.get(g.pattern) : undefined;
        if (!made) return `0 ${letter('g', 'G')}`;
        const name = `P${made.ref.num}`;
        this.canvas.res.patterns.set(name, made.ref);
        if (made.uncolored && sp.base) {
          const cs = this.spaceResource(this.patternSpaceOf(sp.base));
          return `/${cs} ${letter('cs', 'CS')} ${c.map(fmt).join(' ')} /${name} ${letter('scn', 'SCN')}`;
        }
        return `/Pattern ${letter('cs', 'CS')} /${name} ${letter('scn', 'SCN')}`;
      }
      case 'CIEBasedA':
      case 'CIEBasedABC':
      case 'CIEBasedDEF':
      case 'CIEBasedDEFG': {
        const rgb = sp.rgb(c);
        return `${fmt(rgb[0])} ${fmt(rgb[1])} ${fmt(rgb[2])} ${letter('rg', 'RG')}`;
      }
      default: {
        const cs = this.spaceResource(sp);
        return `/${cs} ${letter('cs', 'CS')} ${c.map(fmt).join(' ')} ${letter('scn', 'SCN')}`;
      }
    }
  }

  private patternSpaceOf(base: ColorSpace): ColorSpace {
    let made = this.patternSpaces.get(base);
    if (!made) {
      made = { family: 'PatternBase', n: base.n, value: null, initial: [], id: this.nextSpaceId++, pdf: [N('Pattern'), this.pdfSpace(base)], rgb: base.rgb };
      this.patternSpaces.set(base, made);
    }
    return made;
  }

  private spaceResource(sp: ColorSpace): string {
    const name = `CS${sp.id}`;
    if (!this.canvas.res.spaces.has(name)) this.canvas.res.spaces.set(name, this.pdfSpace(sp));
    return name;
  }

  /** A color space as a PDF holds it. */
  private pdfSpace(sp: ColorSpace): PdfObject {
    if (sp.pdf !== undefined) return sp.pdf;
    let out: PdfObject;
    switch (sp.family) {
      case 'DeviceGray':
      case 'DeviceRGB':
      case 'DeviceCMYK':
        out = N(sp.family);
        break;
      case 'CIEBasedA':
        out = N('DeviceGray');
        break;
      case 'CIEBasedABC':
      case 'CIEBasedDEF':
        out = N('DeviceRGB');
        break;
      case 'CIEBasedDEFG':
        out = N('DeviceCMYK');
        break;
      case 'ICCBased': {
        const d = (sp.value as PsArray).store[(sp.value as PsArray).start + 1];
        let stream: PdfStream | null = null;
        if (d instanceof PsDict) {
          const data = this.allData(d.get('DataSource'));
          if (data.length) stream = newStream(data, new PdfDict({ N: sp.n }));
        }
        out = stream ? [N('ICCBased'), this.doc.alloc(stream)] : N(sp.n === 1 ? 'DeviceGray' : sp.n === 4 ? 'DeviceCMYK' : 'DeviceRGB');
        break;
      }
      case 'Indexed': {
        const a = sp.value as PsArray;
        const hival = Number(a.store[a.start + 2]);
        const lookup = a.store[a.start + 3];
        let table: Uint8Array;
        if (lookup instanceof PsString) table = lookup.bytes;
        else {
          const n = sp.base!.n;
          table = new Uint8Array((hival + 1) * n);
          for (let i = 0; i <= hival; i++) {
            const c = this.runNumeric(lookup, [i], n);
            for (let k = 0; k < n; k++) table[i * n + k] = Math.round(Math.max(0, Math.min(1, c[k] ?? 0)) * 255);
          }
        }
        out = [N('Indexed'), this.pdfSpace(sp.base!), hival, PdfString.hexOf(table)];
        break;
      }
      case 'Separation':
      case 'DeviceN': {
        const a = sp.value as PsArray;
        const names = a.store[a.start + 1];
        const pdfNames = sp.family === 'Separation' ? N((names as PsName).name) : (names as PsArray).items().map((x) => N((x as PsName).name));
        const alternate = sp.base!;
        out = [N(sp.family), pdfNames, this.pdfSpace(alternate), this.tintFunction(a.store[a.start + 3], sp.n, alternate)];
        break;
      }
      default:
        out = sp.pdf ?? N('DeviceGray');
    }
    sp.pdf = out;
    return out;
  }

  /** A tint program as a PDF function: as itself where it is plain arithmetic, and as a table otherwise. */
  private tintFunction(proc: PsValue, inputs: number, alternate: ColorSpace): PdfObject {
    const domain = new Array(inputs).fill([0, 1]).flat();
    const range = new Array(alternate.n).fill([0, 1]).flat();
    if (alternate.family !== 'CIEBasedABC' && alternate.family !== 'CIEBasedA') {
      const text = proc instanceof PsArray ? calculatorText(proc) : null;
      if (text) return this.doc.alloc(newStream(latin1Bytes(text), new PdfDict({ FunctionType: 4, Domain: domain, Range: range })));
    }
    const size = inputs === 1 ? 256 : inputs === 2 ? 33 : inputs === 3 ? 17 : inputs === 4 ? 9 : 3;
    const count = size ** Math.min(inputs, 8);
    const n = alternate.n;
    const samples = new Uint8Array(count * n);
    for (let i = 0; i < count; i++) {
      const input: number[] = [];
      let rest = i;
      for (let k = 0; k < inputs; k++) {
        input.push((rest % size) / (size - 1));
        rest = Math.floor(rest / size);
      }
      const c = this.runNumeric(proc, input, n);
      for (let k = 0; k < n; k++) samples[i * n + k] = Math.round(Math.max(0, Math.min(1, c[k] ?? 0)) * 255);
    }
    return this.doc.alloc(new PdfStream(new PdfDict({ FunctionType: 0, Domain: domain, Range: range, Size: new Array(inputs).fill(size), BitsPerSample: 8, Filter: N('FlateDecode') }), deflate(samples)));
  }

  /** Runs a procedure from numbers to numbers, leaving the rest of the stack as it was. */
  private runNumeric(proc: PsValue, input: number[], outputs: number): number[] {
    const base = this.sp;
    for (const v of input) this.pushReal(v);
    this.exec(proc);
    const out: number[] = [];
    const from = Math.max(base, this.sp - outputs);
    for (let i = from; i < this.sp; i++) out.push(Number(this.s[i]));
    this.sp = base;
    return out;
  }

  private parseSpace(v: PsValue): ColorSpace {
    if (!(v instanceof PsArray) || v.length < 2) return this.makeSpace(v);
    const key = contentKey(v, 0, { left: 1 << 16 });
    if (key === null) return this.makeSpace(v);
    let known = this.spacesByContent.get(key);
    if (!known) {
      known = this.makeSpace(v);
      this.spacesByContent.set(key, known);
    }
    return known;
  }

  private makeSpace(v: PsValue): ColorSpace {
    const first = v instanceof PsArray ? v.store[v.start] : v;
    const name = first instanceof PsName ? first.name : '';
    const item = (i: number): PsValue => (v as PsArray).store[(v as PsArray).start + i];
    switch (name) {
      case 'DeviceGray':
      case 'G':
        return this.deviceGray;
      case 'DeviceRGB':
      case 'RGB':
        return this.deviceRgb;
      case 'DeviceCMYK':
      case 'CMYK':
        return this.deviceCmyk;
      case 'CalGray':
      case 'CIEBasedA':
        return this.cieSpace('CIEBasedA', 1, v);
      case 'CalRGB':
      case 'CIEBasedABC':
      case 'Lab':
        return this.cieSpace('CIEBasedABC', 3, v);
      case 'CIEBasedDEF':
        return this.cieSpace('CIEBasedDEF', 3, v);
      case 'CIEBasedDEFG':
        return this.cieSpace('CIEBasedDEFG', 4, v);
      case 'ICCBased': {
        const d = item(1);
        const n = d instanceof PsDict ? Number(d.get('N') ?? 3) : 3;
        const stand = n === 1 ? this.deviceGray : n === 4 ? this.deviceCmyk : this.deviceRgb;
        return { family: 'ICCBased', n, value: v, initial: stand.initial, id: this.nextSpaceId++, rgb: stand.rgb };
      }
      case 'Indexed': {
        const base = this.parseSpace(item(1));
        const lookup = item(3);
        const n = base.n;
        const hival = Number(item(2));
        return {
          family: 'Indexed',
          n: 1,
          value: v,
          initial: [0],
          base,
          id: this.nextSpaceId++,
          rgb: (c) => {
            const i = Math.max(0, Math.min(hival, Math.round(c[0])));
            if (lookup instanceof PsString) {
              const comps: number[] = [];
              for (let k = 0; k < n; k++) comps.push((lookup.bytes[i * n + k] ?? 0) / 255);
              return base.rgb(comps);
            }
            return base.rgb(this.runNumeric(lookup, [i], n));
          },
        };
      }
      case 'Separation':
      case 'DeviceN': {
        const base = this.parseSpace(item(2));
        const tint = item(3);
        const names = item(1);
        const n = name === 'DeviceN' && names instanceof PsArray ? names.length : 1;
        return { family: name, n, value: v, initial: new Array(n).fill(1), base, id: this.nextSpaceId++, rgb: (c) => base.rgb(this.runNumeric(tint, c, base.n)) };
      }
      case 'Pattern': {
        const base = v instanceof PsArray && v.length > 1 ? this.parseSpace(item(1)) : undefined;
        return { family: 'Pattern', n: base ? base.n : 0, value: v, initial: [], base, id: this.nextSpaceId++, rgb: () => [0, 0, 0] };
      }
      default: {
        // A name can stand for a defined color space.
        const res = this.resources.get('ColorSpace');
        const known = first instanceof PsName ? res?.get(first.name) : undefined;
        if (known !== undefined && known !== v) return this.parseSpace(known);
        throw new PsError('undefined');
      }
    }
  }

  /** Device-independent color, worked out to what it looks like here. */
  private cieSpace(family: string, n: number, v: PsValue): ColorSpace {
    const d = v instanceof PsArray && v.length > 1 ? v.store[v.start + 1] : null;
    const table = d instanceof PsDict ? d : null;
    const stand = n === 1 ? this.deviceGray : n === 4 ? this.deviceCmyk : this.deviceRgb;
    const initial = (): number[] => {
      const range = family === 'CIEBasedA' ? 'RangeA' : family === 'CIEBasedABC' ? 'RangeABC' : family === 'CIEBasedDEF' ? 'RangeDEF' : 'RangeDEFG';
      const r = table?.get(range);
      const nums = r instanceof PsArray ? r.numbers() : [];
      return new Array(n).fill(0).map((_, i) => Math.max(0, nums[i * 2] ?? 0));
    };
    if (!table) return { family, n, value: v, initial: initial(), id: this.nextSpaceId++, rgb: stand.rgb };
    const nums = (key: string): number[] | null => {
      const x = table.get(key);
      return x instanceof PsArray ? x.numbers() : null;
    };
    const procs = (key: string): PsValue[] | null => {
      const x = table.get(key);
      return x instanceof PsArray && !x.exec ? x.items() : null;
    };
    const white = nums('WhitePoint') ?? [0.9505, 1, 1.089];
    const rangeOf = (key: string, count: number): number[] => nums(key) ?? new Array(count * 2).fill(0).map((_, i) => i % 2);
    const clampTo = (x: number, r: number[], i: number): number => Math.max(r[i * 2] ?? 0, Math.min(r[i * 2 + 1] ?? 1, x));
    const decodeEach = (values: number[], list: PsValue[] | null): number[] => values.map((x, i) => (list?.[i] !== undefined ? this.runNumeric(list[i], [x], 1)[0] ?? x : x));
    const rangeAbc = rangeOf('RangeABC', 3);
    const rangeLmn = rangeOf('RangeLMN', 3);
    const decodeAbc = procs('DecodeABC');
    const matrixAbc = nums('MatrixABC') ?? [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const decodeLmn = procs('DecodeLMN');
    const matrixLmn = nums('MatrixLMN') ?? [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const toScreen = (lmn: number[]): [number, number, number] => {
      const m = matrixLmn;
      const decoded = decodeEach(lmn.map((x, i) => clampTo(x, rangeLmn, i)), decodeLmn);
      const X = m[0] * decoded[0] + m[3] * decoded[1] + m[6] * decoded[2];
      const Y = m[1] * decoded[0] + m[4] * decoded[1] + m[7] * decoded[2];
      const Z = m[2] * decoded[0] + m[5] * decoded[1] + m[8] * decoded[2];
      // To sRGB, adapted by scaling from the space's white to that of the screen.
      const x = (X / (white[0] || 1)) * 0.9505;
      const y = Y / (white[1] || 1);
      const z = (Z / (white[2] || 1)) * 1.089;
      const linear = [3.2406 * x - 1.5372 * y - 0.4986 * z, -0.9689 * x + 1.8758 * y + 0.0415 * z, 0.0557 * x - 0.204 * y + 1.057 * z];
      const gamma = (u: number): number => {
        const t = Math.max(0, Math.min(1, u));
        return t <= 0.0031308 ? 12.92 * t : 1.055 * t ** (1 / 2.4) - 0.055;
      };
      return [gamma(linear[0]), gamma(linear[1]), gamma(linear[2])];
    };
    const fromAbc = (abc: number[]): [number, number, number] => {
      const decoded = decodeEach(abc.map((x, i) => clampTo(x, rangeAbc, i)), decodeAbc);
      const m = matrixAbc;
      return toScreen([m[0] * decoded[0] + m[3] * decoded[1] + m[6] * decoded[2], m[1] * decoded[0] + m[4] * decoded[1] + m[7] * decoded[2], m[2] * decoded[0] + m[5] * decoded[1] + m[8] * decoded[2]]);
    };
    let rgb: (c: number[]) => [number, number, number];
    if (family === 'CIEBasedA') {
      const rangeA = rangeOf('RangeA', 1);
      const decodeA = table.get('DecodeA');
      const matrixA = nums('MatrixA') ?? [1, 1, 1];
      rgb = (c) => {
        const x = clampTo(c[0], rangeA, 0);
        const a = decodeA !== undefined ? this.runNumeric(decodeA, [x], 1)[0] ?? x : x;
        return toScreen([a * matrixA[0], a * matrixA[1], a * matrixA[2]]);
      };
    } else if (family === 'CIEBasedABC') {
      rgb = fromAbc;
    } else {
      // A table in front, from three or four values to those of the rest of the way.
      const names = family === 'CIEBasedDEF' ? ['RangeDEF', 'DecodeDEF', 'RangeHIJ'] : ['RangeDEFG', 'DecodeDEFG', 'RangeHIJK'];
      const rangeIn = rangeOf(names[0], n);
      const decodeIn = procs(names[1]);
      const rangeOut = nums(names[2]);
      const tableValue = table.get('Table');
      if (!(tableValue instanceof PsArray) || tableValue.length < n + 1) return { family, n, value: v, initial: initial(), id: this.nextSpaceId++, rgb: stand.rgb };
      const sizes = tableValue.items().slice(0, n).map(Number);
      const holder = tableValue.store[tableValue.start + n];
      const entry = (ix: number[]): number[] => {
        // The last two of the sizes are in the string, and the others say which string.
        let strings: PsValue = holder;
        for (let i = 0; i < n - 2; i++) strings = strings instanceof PsArray ? strings.store[strings.start + ix[i]] : null;
        if (!(strings instanceof PsString)) return [0, 0, 0];
        const at = 3 * (ix[n - 2] * sizes[n - 1] + ix[n - 1]);
        return [strings.bytes[at] ?? 0, strings.bytes[at + 1] ?? 0, strings.bytes[at + 2] ?? 0];
      };
      rgb = (c) => {
        const decoded = decodeEach(c.map((x, i) => clampTo(x, rangeIn, i)), decodeIn);
        // Each input to a place in the table, between two of its entries.
        const lows: number[] = [];
        const parts: number[] = [];
        decoded.forEach((x, i) => {
          const lo = rangeOut ? rangeOut[i * 2] : 0;
          const hi = rangeOut ? rangeOut[i * 2 + 1] : sizes[i] - 1;
          const place = Math.max(0, Math.min(sizes[i] - 1, hi === lo ? 0 : ((x - lo) / (hi - lo)) * (sizes[i] - 1)));
          const low = Math.min(Math.floor(place), Math.max(0, sizes[i] - 2));
          lows.push(low);
          parts.push(place - low);
        });
        const sum = [0, 0, 0];
        for (let corner = 0; corner < 1 << n; corner++) {
          let weight = 1;
          const ix: number[] = [];
          for (let i = 0; i < n; i++) {
            const up = (corner >> i) & 1;
            weight *= up ? parts[i] : 1 - parts[i];
            ix.push(Math.min(sizes[i] - 1, lows[i] + up));
          }
          if (weight === 0) continue;
          const e = entry(ix);
          for (let k = 0; k < 3; k++) sum[k] += weight * e[k];
        }
        const abc = sum.map((x, i) => rangeAbc[i * 2] + (x / 255) * (rangeAbc[i * 2 + 1] - rangeAbc[i * 2]));
        return fromAbc(abc);
      };
    }
    const seen = new Map<string, [number, number, number]>();
    const remembered = (c: number[]): [number, number, number] => {
      const key = c.join();
      let got = seen.get(key);
      if (!got) {
        got = rgb(c);
        if (seen.size < 65536) seen.set(key, got);
      }
      return got;
    };
    return { family, n, value: v, initial: initial(), id: this.nextSpaceId++, rgb: remembered };
  }

  private currentRgb(): [number, number, number] {
    const g = this.gs;
    if (g.space.family === 'Pattern') return [0, 0, 0];
    return g.space.rgb(g.color);
  }

  // ---------------------------------------------------------------- painting

  /** What every mark needs set first, apart from its color. */
  private beforeMark(): void {
    const g = this.gs;
    const canvas = this.canvas;
    canvas.syncClip(g.clip);
    const transfer = this.preserved('TransferFunctionInfo', g.transfer);
    const black = this.preserved('UCRandBGInfo', g.blackGen);
    const under = this.preserved('UCRandBGInfo', g.ucr);
    const overprint = g.overprint && this.distiller.get('PreserveOverprintSettings') !== false;
    const plain = !overprint && g.overprintMode === 0 && !g.strokeAdjust && g.fillAlpha === 1 && g.strokeAlpha === 1 && g.blend === 'Normal' && !transfer && !black && !under;
    const key = plain ? '' : `${overprint ? 1 : 0}|${g.overprintMode}|${g.strokeAdjust ? 1 : 0}|${g.fillAlpha}|${g.strokeAlpha}|${g.blend}|${transfer ? deepText(transfer) : ''}|${black ? deepText(black) : ''}|${under ? deepText(under) : ''}`;
    canvas.setState(key, () => {
      const d = new PdfDict({ Type: N('ExtGState'), OP: overprint, op: overprint, OPM: g.overprintMode, SA: g.strokeAdjust, CA: g.strokeAlpha, ca: g.fillAlpha, BM: N(g.blend) });
      if (transfer) d.set('TR', this.functionOfProc(transfer, 0, 1));
      if (black) d.set('BG', this.functionOfProc(black, 0, 1));
      if (under) d.set('UCR', this.functionOfProc(under, -1, 1));
      return d;
    });
    this.guardOutput();
  }

  /** A setting the job asks to keep in the file as it is, if it does anything. */
  private preserved(setting: string, proc: PsValue): PsArray | null {
    const mode = this.distiller.get(setting);
    return mode instanceof PsName && mode.name === 'Preserve' && proc instanceof PsArray && proc.length > 0 ? proc : null;
  }

  /** A procedure from a number to a number, as a table. */
  private functionOfProc(proc: PsArray, lo: number, hi: number): PdfRef {
    const key = `${lo}/${deepText(proc)}`;
    let ref = this.procFunctions.get(key);
    if (!ref) {
      const samples = new Uint8Array(256);
      for (let i = 0; i < 256; i++) {
        const v = this.runNumeric(proc, [i / 255], 1)[0] ?? 0;
        samples[i] = Math.round(((Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo)) * 255);
      }
      ref = this.doc.alloc(new PdfStream(new PdfDict({ FunctionType: 0, Domain: [0, 1], Range: [lo, hi], Size: [256], BitsPerSample: 8, Filter: N('FlateDecode') }), deflate(samples)));
      this.procFunctions.set(key, ref);
    }
    return ref;
  }

  private fill(evenOdd: boolean): void {
    if (this.pathCollect) {
      this.pathCollect.push(...this.gs.path);
      this.newPath();
      return;
    }
    const path = this.gs.path;
    if (path.length) {
      this.beforeMark();
      this.canvas.setFill(this.colorKey(false));
      this.canvas.paint(`${this.canvas.pathOps(path)}\n${evenOdd ? 'f*' : 'f'}`);
    }
    this.newPath();
  }

  private stroke(): void {
    if (this.pathCollect) {
      const outline = strokeOutline(this.gs.path, this.gs.ctm, { width: this.gs.lineWidth, cap: this.gs.cap, join: this.gs.join, miter: this.gs.miter, dash: this.gs.dash, phase: this.gs.dashPhase }, this.tolerance);
      this.pathCollect.push(...outline);
      this.newPath();
      return;
    }
    const path = this.gs.path;
    if (path.length) this.paintStroke(path, this.gs.ctm);
    this.newPath();
  }

  private paintStroke(path: Seg[], ctm: Mat): void {
    const g = this.gs;
    const canvas = this.canvas;
    this.beforeMark();
    canvas.setStroke(this.colorKey(true));
    const k = canvas.k;
    const [a, b, c, d] = ctm;
    const sx = Math.hypot(a, b);
    const sy = Math.hypot(c, d);
    const uniform = Math.abs(sx - sy) <= 1e-6 * Math.max(sx, sy) && Math.abs(a * c + b * d) <= 1e-6 * Math.max(sx * sy, 1e-12);
    const dashText = (scale: number): string => (g.dash.length && g.dash.some((v) => v > 0) ? `[${g.dash.map((v) => fmt(v * scale)).join(' ')}] ${fmt(g.dashPhase * scale)}` : '[] 0');
    if (uniform) {
      canvas.setLine(g.lineWidth * sx * k, g.cap, g.join, Math.max(1, g.miter), dashText(sx * k));
      canvas.paint(`${canvas.pathOps(path)}\nS`);
      return;
    }
    // A pen that the drawing's matrix bends: the path goes back to where it was drawn, and the pen goes through the matrix.
    const m: Mat = [a * k, b * k, c * k, d * k, ctm[4] * k, ctm[5] * k];
    let inverse: Mat;
    try {
      inverse = invert(ctm);
    } catch {
      canvas.setLine(g.lineWidth * Math.max(sx, sy) * k, g.cap, g.join, Math.max(1, g.miter), dashText(Math.max(sx, sy) * k));
      canvas.paint(`${canvas.pathOps(path)}\nS`);
      return;
    }
    canvas.paint(`q ${m.map(fmt).join(' ')} cm ${fmt(g.lineWidth)} w ${g.cap} J ${g.join} j ${fmt(Math.max(1, g.miter))} M ${dashText(1)} d\n${canvas.pathOpsThrough(path, inverse)}\nS Q`);
  }

  private clip(evenOdd: boolean): void {
    const path = this.gs.path;
    let box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const s of path) {
      for (let i = 0; i + 1 < s.pts.length; i += 2) {
        box = [Math.min(box[0], s.pts[i]), Math.min(box[1], s.pts[i + 1]), Math.max(box[2], s.pts[i]), Math.max(box[3], s.pts[i + 1])];
      }
    }
    if (!path.length) {
      // Clipped to nothing.
      box = [0, 0, 0, 0];
    }
    const parent = this.gs.clip;
    const ops = path.length ? `${this.canvas.pathOps(path)}\n${evenOdd ? 'W*' : 'W'} n` : `0 0 0 0 re\nW n`;
    this.gs.clip = { parent, ops, depth: (parent?.depth ?? 0) + 1, box, segs: path.slice() };
  }

  private clipPathSegments(): Seg[] {
    const clip = this.gs.clip;
    if (!clip) {
      const m = this.defaultMatrix;
      const [w, h] = this.pageSize;
      const x0 = this.bbox?.[0] ?? 0;
      const y0 = this.bbox?.[1] ?? 0;
      const a = apply(m, x0, y0);
      const b = apply(m, x0 + w, y0 + h);
      return [{ op: 'm', pts: a }, { op: 'l', pts: [b[0], a[1]] }, { op: 'l', pts: b }, { op: 'l', pts: [a[0], b[1]] }, { op: 'h', pts: [] }];
    }
    if (!clip.parent) return clip.segs;
    // What several clips come to is drawn right, and asked after only by its extent.
    let [x0, y0, x1, y1] = clip.box;
    for (let n: ClipNode | null = clip.parent; n; n = n.parent) {
      x0 = Math.max(x0, n.box[0]);
      y0 = Math.max(y0, n.box[1]);
      x1 = Math.min(x1, n.box[2]);
      y1 = Math.min(y1, n.box[3]);
    }
    if (x1 < x0 || y1 < y0) x1 = x0 = y1 = y0 = 0;
    return [{ op: 'm', pts: [x0, y0] }, { op: 'l', pts: [x1, y0] }, { op: 'l', pts: [x1, y1] }, { op: 'l', pts: [x0, y1] }, { op: 'h', pts: [] }];
  }

  private cmString(m: Mat): string {
    const k = this.canvas.k;
    return `${fmt(m[0] * k)} ${fmt(m[1] * k)} ${fmt(m[2] * k)} ${fmt(m[3] * k)} ${fmt(m[4] * k)} ${fmt(m[5] * k)}`;
  }

  // ---------------------------------------------------------------- images

  /** All a data source has, for things that are not sized by what they draw. */
  private allData(src: PsValue | undefined): Uint8Array {
    if (src instanceof PsString) return src.bytes;
    if (src instanceof PsFile) {
      if (src instanceof ReusableFile) src.reset();
      return src.readAll();
    }
    if (src instanceof PsArray && src.exec) {
      const parts: Uint8Array[] = [];
      for (;;) {
        const r = this.callForString(src);
        if (!r.length) break;
        parts.push(r.slice());
      }
      return joinBytes(parts);
    }
    return new Uint8Array(0);
  }

  private callWithString(proc: PsArray, data: Uint8Array): void {
    this.push(new PsString(data.slice()));
    this.exec(proc);
  }

  private callForString(proc: PsValue): Uint8Array {
    const base = this.sp;
    this.exec(proc);
    if (this.sp <= base) return new Uint8Array(0);
    const r = this.s[--this.sp];
    this.sp = base;
    if (!(r instanceof PsString)) throw new PsError('typecheck');
    return r.bytes;
  }

  private sourceData(src: PsValue | undefined, need: number): Uint8Array {
    if (src instanceof PsString) {
      if (src.bytes.length >= need) return src.bytes.subarray(0, need);
      if (!src.bytes.length) return new Uint8Array(need);
      // A string is used over and over, until the picture has what it needs.
      const out = new Uint8Array(need);
      for (let i = 0; i < need; i += src.bytes.length) out.set(src.bytes.subarray(0, Math.min(src.bytes.length, need - i)), i);
      return out;
    }
    if (src instanceof PsFile) return src.read(need);
    if (src instanceof PsArray && src.exec) {
      const parts: Uint8Array[] = [];
      let got = 0;
      while (got < need) {
        const r = this.callForString(src);
        if (!r.length) break;
        const part = r.length > need - got ? r.slice(0, need - got) : r.slice();
        parts.push(part);
        got += part.length;
      }
      return joinBytes(parts, got);
    }
    throw new PsError('typecheck');
  }

  /** Separate sources take turns, since they may be reading the same file. */
  private planes(sources: PsValue[], rowBytes: number, h: number): Uint8Array[] {
    const need = rowBytes * h;
    const parts: Uint8Array[][] = sources.map(() => []);
    const got = sources.map(() => 0);
    for (let guard = 0; guard < need + 1; guard++) {
      let progressed = false;
      sources.forEach((src, i) => {
        if (got[i] >= need) return;
        let part: Uint8Array;
        if (src instanceof PsFile || src instanceof PsString) part = src instanceof PsString ? src.bytes.subarray(0, Math.min(src.bytes.length, need - got[i])) : src.read(Math.min(rowBytes, need - got[i]));
        else {
          const r = this.callForString(src);
          part = r.slice(0, Math.min(r.length, need - got[i]));
        }
        if (part.length) {
          parts[i].push(part);
          got[i] += part.length;
          progressed = true;
        }
      });
      if (!progressed || got.every((g) => g >= need)) break;
    }
    return parts.map((p, i) => {
      const out = new Uint8Array(need);
      if (p.length) out.set(joinBytes(p, got[i]).subarray(0, need));
      return out;
    });
  }

  private addImage(dict: PdfDict, data: Uint8Array, keyExtra: string): PdfRef {
    let h = 2166136261;
    let h2 = 5381;
    for (let i = 0; i < data.length; i++) {
      h = Math.imul(h ^ data[i], 16777619);
      h2 = (Math.imul(h2, 33) + data[i]) | 0;
    }
    const key = `${data.length}/${h}/${h2}/${keyExtra}`;
    const known = this.images.get(key);
    if (known) return known;
    const ref = this.doc.alloc(new PdfStream(dict, data));
    dict.set('Length', data.length);
    this.images.set(key, ref);
    if (this.nextImageName) {
      this.namedObjects.set(this.nextImageName, { ref, value: this.doc.resolve(ref) as PdfStream });
      this.nextImageName = null;
    }
    return ref;
  }

  /** rows is how many there are in the file, which may be fewer than the program's picture had. */
  private placeImage(ref: PdfRef, w: number, rows: number, matrix: Mat, mask: boolean): void {
    if (this.pathCollect) return;
    const place = mul(mul([w, 0, 0, -rows, 0, rows], invert(matrix)), this.gs.ctm);
    this.beforeMark();
    if (mask) this.canvas.setFill(this.colorKey(false));
    const name = `Im${ref.num}`;
    this.canvas.res.xobjects.set(name, ref);
    this.canvas.paint(`q ${this.cmString(place)} cm /${name} Do Q`);
  }

  /** A small stencil in a glyph goes right in the glyph. */
  private inlineMask(w: number, h: number, matrix: Mat, bits: Uint8Array, paintOnes: boolean): void {
    if (this.pathCollect) return;
    const place = mul(mul([w, 0, 0, -h, 0, h], invert(matrix)), this.gs.ctm);
    const hex: string[] = [];
    for (const b of bits) hex.push(b.toString(16).padStart(2, '0'));
    this.beforeMark();
    if (!this.canvas.colorless) this.canvas.setFill(this.colorKey(false));
    this.canvas.paint(`q ${this.cmString(place)} cm\nBI /W ${w} /H ${h} /BPC 1 /IM true /D [${paintOnes ? '1 0' : '0 1'}] /F /AHx ID ${hex.join('')}> EI Q`);
  }

  private drawStencil(w: number, h: number, matrix: Mat, src: PsValue | undefined, paintOnes: boolean, interpolate: boolean): void {
    if (w <= 0 || h <= 0) {
      this.sourceData(src, 0);
      return;
    }
    if (src instanceof PassThroughFile) {
      const raw = src.raw();
      const dict = new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: w, Height: h, ImageMask: true, BitsPerComponent: 1, Filter: N(src.filterName), DecodeParms: passParams(src.params) });
      if (paintOnes) dict.set('Decode', [1, 0]);
      this.placeImage(this.addImage(dict, raw, `m${w}x${h}${paintOnes}`), w, h, matrix, true);
      return;
    }
    const rowBytes = Math.ceil(w / 8);
    const need = rowBytes * h;
    const got = this.sourceData(src, need);
    const rows = got.length >= need ? h : Math.floor(got.length / rowBytes);
    if (!rows) return;
    const data = got.length > rows * rowBytes ? got.subarray(0, rows * rowBytes) : got;
    if (this.glyphDepth > 0 && need <= 4096) {
      this.inlineMask(w, rows, matrix, data, paintOnes);
      return;
    }
    const dict = new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: w, Height: rows, ImageMask: true, BitsPerComponent: 1, Filter: N('FlateDecode'), Interpolate: interpolate });
    if (paintOnes) dict.set('Decode', [1, 0]);
    this.placeImage(this.addImage(dict, deflate(data), `m${w}x${rows}${paintOnes}${interpolate}`), w, rows, matrix, true);
  }

  /** A picture's dictionary in the PDF, given what it was asked to read. Returns the stream data. */
  private sampledImage(w: number, h: number, bits: number, space: ColorSpace, src: PsValue | undefined, multi: PsValue[] | null, decode: number[] | null, interpolate: boolean, extra?: PdfDict): { ref: PdfRef | null; rows: number } {
    const n = space.n;
    const pdfCs = this.pdfSpace(space);
    const dict = extra ?? new PdfDict();
    dict.set('Type', N('XObject'));
    dict.set('Subtype', N('Image'));
    dict.set('Width', w);
    dict.set('Height', h);
    dict.set('ColorSpace', pdfCs);
    dict.set('BitsPerComponent', bits);
    if (interpolate) dict.set('Interpolate', true);
    if (decode) dict.set('Decode', decode);
    const mask = extra?.get('Mask');
    const key = `${w}x${h}x${bits}/${space.id}/${decode?.join()}/${mask instanceof PdfRef ? mask.num : Array.isArray(mask) ? mask.join() : ''}/${interpolate}/${this.transferKey()}`;
    const worked = space.family.startsWith('CIEBased');
    const transfer = this.transferForPicture(space);
    if (src instanceof DctFile && !worked && !transfer) {
      dict.set('BitsPerComponent', 8);
      dict.set('Filter', N('DCTDecode'));
      return { ref: this.addImage(dict, src.raw(), key), rows: h };
    }
    if (src instanceof PassThroughFile && (src.filterName !== 'CCITTFaxDecode' || (!worked && !transfer))) {
      dict.set('Filter', N(src.filterName));
      dict.set('DecodeParms', passParams(src.params));
      return { ref: this.addImage(dict, src.raw(), key), rows: h };
    }
    const rowBytes = Math.ceil((w * n * bits) / 8);
    const need = rowBytes * h;
    let data: Uint8Array;
    let rows = h;
    if (multi) {
      const planeRow = Math.ceil((w * bits) / 8);
      const planes = this.planes(multi, planeRow, h);
      if (bits === 8) {
        data = new Uint8Array(w * h * n);
        for (let i = 0; i < w * h; i++) for (let c = 0; c < n; c++) data[i * n + c] = planes[c][i];
      } else {
        // Samples of any other size come together a bit at a time.
        data = new Uint8Array(need);
        for (let y = 0; y < h; y++) {
          let bit = y * rowBytes * 8;
          for (let x = 0; x < w; x++) {
            for (let c = 0; c < n; c++) {
              const from = y * planeRow * 8 + x * bits;
              for (let b = 0; b < bits; b++, bit++) {
                const v = (planes[c][(from + b) >> 3] >> (7 - ((from + b) & 7))) & 1;
                if (v) data[bit >> 3] |= 0x80 >> (bit & 7);
              }
            }
          }
        }
      }
    } else {
      const got = this.sourceData(src, need);
      data = got.length >= need ? got.subarray(0, need) : got;
      // Data that runs out ends the picture there, and what was to come stays unpainted.
      if (got.length < need) {
        rows = rowBytes ? Math.floor(got.length / rowBytes) : 0;
        if (!rows) return { ref: null, rows: 0 };
        data = got.subarray(0, rows * rowBytes);
        dict.set('Height', rows);
      }
    }
    if (worked) {
      data = this.picturedInRgb(data, w, rows, bits, space, decode);
      dict.set('ColorSpace', N('DeviceRGB'));
      dict.set('BitsPerComponent', 8);
      dict.delete('Decode');
    } else if (bits === 12) {
      // A PDF has no samples of this size. Eight of the twelve bits are all a screen or a press can use.
      const eight = new Uint8Array(w * n * rows);
      for (let y = 0, to = 0; y < rows; y++) {
        for (let i = 0; i < w * n; i++) {
          const from = y * rowBytes * 8 + i * 12;
          eight[to++] = from % 8 === 0 ? data[from >> 3] : ((data[from >> 3] & 15) << 4) | (data[(from >> 3) + 1] >> 4);
        }
      }
      data = eight;
      dict.set('BitsPerComponent', 8);
    }
    if (transfer) data = applyTable(data, transfer);
    dict.set('Filter', N('FlateDecode'));
    return { ref: this.addImage(dict, deflate(data), `${key}/${rows}`), rows };
  }

  /** Samples of a device-independent space, as they look here. */
  private picturedInRgb(data: Uint8Array, w: number, h: number, bits: number, space: ColorSpace, decode: number[] | null): Uint8Array {
    const n = space.n;
    const rowBytes = Math.ceil((w * n * bits) / 8);
    const max = 2 ** bits - 1;
    const out = new Uint8Array(w * h * 3);
    const range = decode ?? new Array(n * 2).fill(0).map((_, i) => i % 2);
    const c: number[] = new Array(n);
    const seen = new Map<number, [number, number, number]>();
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let packed = 0;
        for (let i = 0; i < n; i++) {
          const bit = y * rowBytes * 8 + (x * n + i) * bits;
          let v = 0;
          if (bits === 8) v = data[bit >> 3];
          else if (bits === 16) v = (data[bit >> 3] << 8) | data[(bit >> 3) + 1];
          else if (bits === 12) v = bit % 8 === 0 ? (data[bit >> 3] << 4) | (data[(bit >> 3) + 1] >> 4) : ((data[bit >> 3] & 15) << 8) | data[(bit >> 3) + 1];
          else v = (data[bit >> 3] >> (8 - bits - (bit & 7))) & max;
          c[i] = range[i * 2] + (v / max) * (range[i * 2 + 1] - range[i * 2]);
          packed = packed * 4099 + v;
        }
        let rgb = seen.get(packed);
        if (!rgb) {
          rgb = space.rgb(c);
          if (seen.size < 1 << 20) seen.set(packed, rgb);
        }
        const at = (y * w + x) * 3;
        out[at] = Math.round(rgb[0] * 255);
        out[at + 1] = Math.round(rgb[1] * 255);
        out[at + 2] = Math.round(rgb[2] * 255);
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- transfer functions

  /**
   * Whether transfer functions go into the colors, which is what happens unless the settings say Remove or Preserve. A PDF viewer
   * seldom honors a transfer function kept beside the colors, so applying it is what shows the page as the program meant.
   */
  private transfersIntoColors(): boolean {
    const v = this.distiller.get('TransferFunctionInfo');
    return !(v instanceof PsName && (v.name === 'Remove' || v.name === 'Preserve'));
  }

  private transferOf(index: number): PsValue | null {
    const g = this.gs;
    const proc = g.colorTransfer[index] ?? g.transfer;
    if (!(proc instanceof PsArray) || proc.length === 0 || !this.transfersIntoColors()) return null;
    return proc;
  }

  private transferred(proc: PsValue, v: number): number {
    let memo = this.transferMemo.get(proc as PsArray);
    if (!memo) {
      memo = new Map();
      this.transferMemo.set(proc as PsArray, memo);
    }
    let r = memo.get(v);
    if (r === undefined) {
      r = Math.max(0, Math.min(1, this.runNumeric(proc, [v], 1)[0] ?? v));
      memo.set(v, r);
    }
    return r;
  }

  /** A color of the device, after the transfer functions in force. Inks are taken as the light they leave. */
  private afterTransfer(c: number[], family: string): number[] {
    if (!this.gs.transfer && !this.gs.colorTransfer.length) return c;
    if (family === 'DeviceGray') {
      const p = this.transferOf(3);
      return p ? [this.transferred(p, c[0])] : c;
    }
    if (family === 'DeviceRGB') {
      return c.map((v, i) => {
        const p = this.transferOf(i);
        return p ? this.transferred(p, v) : v;
      });
    }
    return c.map((v, i) => {
      const p = this.transferOf(i);
      return p ? 1 - this.transferred(p, 1 - v) : v;
    });
  }

  private transferKey(): string {
    const g = this.gs;
    if (!g.transfer && !g.colorTransfer.length) return '';
    return [g.transfer, ...g.colorTransfer].map((p) => (p instanceof PsArray ? deepText(p) : '')).join('|');
  }

  /** The table for the samples of a picture in a space of the device, if the transfer functions change anything. */
  private transferForPicture(space: ColorSpace): Uint8Array | null {
    if (space.family !== 'DeviceGray' && space.family !== 'DeviceRGB') return null;
    const p = this.transferOf(space.family === 'DeviceGray' ? 3 : 0);
    if (!p) return null;
    const table = new Uint8Array(256);
    let same = true;
    for (let i = 0; i < 256; i++) {
      table[i] = Math.round(this.transferred(p, i / 255) * 255);
      if (table[i] !== i) same = false;
    }
    return same ? null : table;
  }

  private opImageDict(d: PsDict, mask: boolean): void {
    const type = Number(d.get('ImageType') ?? 1);
    if (type === 3 || (type !== 1 && type !== 4)) {
      if (type === 3) return this.opMaskedImage(d);
      throw new PsError('rangecheck');
    }
    const w = this.dictInt(d, 'Width');
    const h = this.dictInt(d, 'Height');
    const bits = mask ? 1 : Number(d.get('BitsPerComponent') ?? 8);
    const m = matrixOf(d.get('ImageMatrix')) ?? ([w, 0, 0, -h, 0, h] as Mat);
    const decodeValue = d.get('Decode');
    const decode = decodeValue instanceof PsArray ? decodeValue.numbers() : null;
    const interpolate = d.get('Interpolate') === true;
    if (w < 0 || h < 0 || w * h > 2 ** 34) throw new PsError('limitcheck');
    if (mask) {
      this.drawStencil(w, h, m, d.get('DataSource'), !!decode && decode[0] === 1, interpolate);
      return;
    }
    const space = this.gs.space;
    if (space.family === 'Pattern') throw new PsError('undefined');
    const multi = d.get('MultipleDataSources') === true;
    const source = d.get('DataSource');
    const extra = new PdfDict();
    if (type === 4) {
      const color = d.get('MaskColor');
      if (color instanceof PsArray) {
        const nums = color.numbers();
        // One number for each component means just that value.
        const n = space.n;
        extra.set('Mask', nums.length === n ? nums.flatMap((v) => [v, v]) : nums);
      }
    }
    const made = this.sampledImage(w, h, bits, space, multi ? null : source, multi && source instanceof PsArray ? source.items() : null, nonDefaultDecode(decode, space, bits), interpolate, extra);
    if (made.ref) this.placeImage(made.ref, w, made.rows, m, false);
  }

  private opMaskedImage(d: PsDict): void {
    const data = d.get('DataDict');
    const mask = d.get('MaskDict');
    if (!(data instanceof PsDict) || !(mask instanceof PsDict)) throw new PsError('typecheck');
    const inter = Number(d.get('InterleaveType') ?? 1);
    const w = this.dictInt(data, 'Width');
    const h = this.dictInt(data, 'Height');
    const bits = Number(data.get('BitsPerComponent') ?? 8);
    const mw = this.dictInt(mask, 'Width');
    const mh = this.dictInt(mask, 'Height');
    const m = matrixOf(data.get('ImageMatrix')) ?? ([w, 0, 0, -h, 0, h] as Mat);
    const space = this.gs.space;
    const n = space.n;
    const decodeValue = data.get('Decode');
    const decode = decodeValue instanceof PsArray ? decodeValue.numbers() : null;
    const maskDecode = mask.get('Decode');
    const paintOnes = maskDecode instanceof PsArray && Number(maskDecode.store[maskDecode.start]) === 1;
    let maskBits: Uint8Array;
    let picture: Uint8Array;
    const rowBytes = Math.ceil((w * n * bits) / 8);
    const maskRow = Math.ceil(mw / 8);
    if (inter === 3) {
      // Separate sources: the picture's data first, if they are the same file, by their order in the file.
      const pic = data.get('DataSource');
      const sten = mask.get('DataSource');
      maskBits = padded(this.sourceData(sten, maskRow * mh), maskRow * mh);
      picture = padded(this.sourceData(pic, rowBytes * h), rowBytes * h);
    } else {
      const src = data.get('DataSource');
      if (inter === 2) {
        const perRowMask = Math.max(1, Math.floor(mh / h));
        const all = padded(this.sourceData(src, (maskRow * perRowMask + rowBytes) * h), (maskRow * perRowMask + rowBytes) * h);
        maskBits = new Uint8Array(maskRow * mh);
        picture = new Uint8Array(rowBytes * h);
        for (let y = 0; y < h; y++) {
          const at = y * (maskRow * perRowMask + rowBytes);
          maskBits.set(all.subarray(at, at + maskRow * perRowMask), y * maskRow * perRowMask);
          picture.set(all.subarray(at + maskRow * perRowMask, at + maskRow * perRowMask + rowBytes), y * rowBytes);
        }
      } else {
        // One sample of mask ahead of each pixel, as many bits as a component.
        const pixelBits = bits * (n + 1);
        const total = Math.ceil((w * pixelBits) / 8) * h;
        const all = padded(this.sourceData(src, total), total);
        maskBits = new Uint8Array(Math.ceil(w / 8) * h);
        picture = new Uint8Array(rowBytes * h);
        const lineBytes = Math.ceil((w * pixelBits) / 8);
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const from = y * lineBytes * 8 + x * pixelBits;
            if ((all[from >> 3] >> (7 - (from & 7))) & 1) maskBits[y * Math.ceil(w / 8) + (x >> 3)] |= 0x80 >> (x & 7);
            let to = y * rowBytes * 8 + x * n * bits;
            for (let b = bits; b < pixelBits; b++, to++) {
              const f = from + b;
              if ((all[f >> 3] >> (7 - (f & 7))) & 1) picture[to >> 3] |= 0x80 >> (to & 7);
            }
          }
        }
      }
    }
    // In a PDF a stencil's 1 means masked out, unless it says otherwise.
    const stencil = new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: inter === 1 ? w : mw, Height: inter === 1 ? h : mh, ImageMask: true, BitsPerComponent: 1, Filter: N('FlateDecode') });
    if (paintOnes) stencil.set('Decode', [1, 0]);
    const stencilRef = this.addImage(stencil, deflate(maskBits), `s${mw}x${mh}${paintOnes}`);
    const extra = new PdfDict({ Mask: stencilRef });
    const made = this.sampledImage(w, h, bits, space, new BytesFile(picture), null, nonDefaultDecode(decode, space, bits), data.get('Interpolate') === true, extra);
    if (made.ref) this.placeImage(made.ref, w, made.rows, m, false);
  }

  private dictInt(d: PsDict, key: string): number {
    const v = numberIn(d.get(key));
    if (v === undefined) throw new PsError('typecheck');
    return Math.trunc(v);
  }

  // ---------------------------------------------------------------- filters

  private opFilter(): void {
    const nameValue = this.pop();
    if (!(nameValue instanceof PsName)) throw new PsError('typecheck');
    const name = nameValue.name;
    const encoding = /Encode$/.test(name);
    if (encoding) {
      // RunLengthEncode takes the size of a record just before its name, and the others a dictionary, if anything.
      const p: EncodeParams = {};
      if (name === 'RunLengthEncode') p.recordSize = this.int();
      if (this.s[this.sp - 1] instanceof PsDict) {
        const d = this.pop() as PsDict;
        p.columns = numberIn(d.get('Columns'));
        p.rows = numberIn(d.get('Rows'));
        p.colors = numberIn(d.get('Colors'));
        const q = numberIn(d.get('QFactor'));
        if (q !== undefined && q > 0) p.quality = Math.max(1, Math.min(100, Math.round(75 / q)));
      }
      const target = this.pop();
      if (target instanceof PsString) {
        let at = 0;
        this.push(encodingSink(name, (b) => {
          target.bytes.set(b.subarray(0, Math.max(0, target.bytes.length - at)), at);
          at += b.length;
        }, p));
      } else if (target instanceof PsFile) this.push(encodingSink(name, target, p));
      else if (target instanceof PsArray && target.exec) {
        // A procedure is given what is written, and then an empty string to say that is all.
        this.push(encodingSink(name, (b) => {
          this.callWithString(target, b);
          this.callWithString(target, new Uint8Array(0));
        }, p));
      }
      else throw new PsError('typecheck');
      return;
    }
    let params: PsDict | null = null;
    let subCount = 0;
    let subMark: Uint8Array = new Uint8Array(0);
    if (name === 'SubFileDecode') {
      if (this.s[this.sp - 1] instanceof PsDict) {
        params = this.pop() as PsDict;
        subCount = Number(params.get('EODCount') ?? 0);
        const m = params.get('EODString');
        if (m instanceof PsString) subMark = m.bytes;
      } else {
        subMark = this.string().bytes;
        subCount = this.int();
        if (this.s[this.sp - 1] instanceof PsDict) params = this.pop() as PsDict;
      }
    } else if (this.s[this.sp - 1] instanceof PsDict) params = this.pop() as PsDict;
    const src = this.sourceFile(this.pop());
    this.push(this.makeFilter(name, src, params, subCount, subMark));
  }

  private sourceFile(v: PsValue): PsFile {
    if (v instanceof PsExecFile) return v.file;
    if (v instanceof PsFile) return v;
    if (v instanceof PsString) return new BytesFile(v.bytes);
    if (v instanceof PsArray && v.exec) return new ProcFile(() => this.callForString(v));
    throw new PsError('typecheck');
  }

  private makeFilter(name: string, src: PsFile, params: PsDict | null, subCount = 0, subMark: Uint8Array = new Uint8Array(0)): PsFile {
    const predictorOver = (f: PsFile): PsFile => {
      const predictor = Number(params?.get('Predictor') ?? 1);
      if (predictor <= 1) return f;
      return new PredictorFile(f, predictor, Number(params?.get('Colors') ?? 1), Number(params?.get('BitsPerComponent') ?? 8), Number(params?.get('Columns') ?? 1));
    };
    switch (name) {
      case 'ASCII85Decode':
        return new Ascii85File(src);
      case 'ASCIIHexDecode':
        return new AsciiHexFile(src);
      case 'RunLengthDecode':
        return new RunLengthFile(src);
      case 'LZWDecode':
        return predictorOver(new LzwFile(src, Number(params?.get('EarlyChange') ?? 1)));
      case 'FlateDecode':
        return predictorOver(new FlateFile(src));
      case 'SubFileDecode':
        return new SubFile(src, subCount, subMark);
      case 'DCTDecode':
        return new DctFile(src);
      case 'CCITTFaxDecode':
      case 'JBIG2Decode':
      case 'JPXDecode': {
        const p: PassParams = {};
        if (params) {
          for (const [k, v] of params.map) {
            if (typeof k !== 'string') continue;
            if (typeof v === 'boolean') p[k] = v;
            else if (numberIn(v) !== undefined) p[k] = numberIn(v)!;
          }
        }
        return new PassThroughFile(src, name, p);
      }
      case 'ReusableStreamDecode': {
        let f: PsFile = src;
        const chain = params?.get('Filter');
        const parms = params?.get('DecodeParms');
        const list = chain instanceof PsArray ? chain.items() : chain instanceof PsName ? [chain] : [];
        list.forEach((step, i) => {
          if (!(step instanceof PsName)) return;
          const one = parms instanceof PsArray ? parms.store[parms.start + i] : parms;
          f = this.makeFilter(step.name, f, one instanceof PsDict ? one : null);
        });
        return new ReusableFile(f.readAll());
      }
      case 'NullDecode':
        return src;
      default:
        throw new PsError('undefined');
    }
  }

  // ---------------------------------------------------------------- fonts

  private fontMatrixOf(font: PsDict): Mat {
    return matrixOf(font.get('FontMatrix')) ?? [0.001, 0, 0, 0.001, 0, 0];
  }

  private useOf(font: PsDict): FontUse {
    const root = font.fontRoot ?? font;
    let use = this.uses.get(root);
    if (!use) {
      use = this.makeUse(root);
      this.uses.set(root, use);
    }
    return use;
  }

  private makeUse(root: PsDict): FontUse {
    const type = root.get('FontType');
    if (type === 0) return this.compositeUse(root);
    const encoding = root.get('Encoding');
    const nameOf = (code: number): string => {
      const v = encoding instanceof PsArray ? encoding.store[encoding.start + code] : undefined;
      return v instanceof PsName ? v.name : '.notdef';
    };
    if (type === 3) {
      const res = new Resources();
      const out = new Type3Out(this.doc, root, res, this);
      this.allOut.push(out);
      return {
        kind: 'type3',
        out,
        type3: out,
        base: out.base,
        cache: [],
        glyph: (code) => out.glyph(code, encoding instanceof PsArray ? nameOf(code) : undefined),
      };
    }
    if (root.has('FolioResident')) {
      const fontName = (root.get('FolioResident') as PsName).name;
      let out = this.residents.get(fontName);
      if (!out) {
        out = new ResidentOut(this.doc, fontName, this);
        this.residents.set(fontName, out);
        this.allOut.push(out);
      }
      const made = out;
      return {
        kind: 'simple',
        out,
        base: out.base,
        cache: [],
        glyph: (code) => made.glyph(nameOf(code), code),
        outline: (code) => {
          const ops = made.outline(nameOf(code));
          return ops ? { ops, scale: 1 } : null;
        },
      };
    }
    if (type === 42 || type === 11) return this.trueTypeUse(root, nameOf);
    if (type === 2 && root.has('FolioCff')) {
      const key = root.get('FolioCff') as PsString;
      let out = this.cffs.get(key);
      if (!out) {
        const name = (root.get('FontName') as PsName | undefined)?.name ?? 'Font';
        out = new CffOut(this.doc, name, key.bytes);
        this.cffs.set(key, out);
        this.allOut.push(out);
      }
      const made = out;
      return {
        kind: 'simple',
        out,
        base: out.base,
        cache: [],
        glyph: (code) => made.glyph(nameOf(code), code),
        outline: (code) => {
          const ops = made.outline(nameOf(code));
          return ops ? { ops, scale: 1 } : null;
        },
      };
    }
    if (type === 1 || type === 4 || type === 2) {
      const chars = root.get('CharStrings');
      const priv = root.get('Private');
      if (!(chars instanceof PsDict) || !(priv instanceof PsDict)) throw new PsError('invalidfont');
      let out = this.type1s.get(chars);
      if (!out) {
        const lenIV = Number(priv.get('lenIV') ?? 4);
        const source: GlyphSource = {
          lenIV,
          charString: (name) => {
            const v = chars.map.get(name);
            return v instanceof PsString ? v.bytes : undefined;
          },
          names: () => [...chars.map.keys()].filter((k): k is string => typeof k === 'string'),
        };
        out = new Type1Out(this.doc, root, priv, source, this);
        this.type1s.set(chars, out);
        this.allOut.push(out);
      }
      const made = out;
      return {
        kind: 'simple',
        out,
        base: out.base,
        cache: [],
        glyph: (code) => made.glyph(nameOf(code), code),
        outline: (code) => {
          const ops = made.outline(nameOf(code));
          return ops ? { ops, scale: 1 } : null;
        },
      };
    }
    throw new PsError('invalidfont');
  }

  private sfntBytes(v: PsValue | undefined): Uint8Array {
    if (!(v instanceof PsArray)) throw new PsError('invalidfont');
    const parts: Uint8Array[] = [];
    for (const item of v.items()) {
      if (!(item instanceof PsString)) continue;
      // A string of odd length has a byte on the end to make it even, which is not part of the font.
      parts.push(item.bytes.length % 2 ? item.bytes.subarray(0, item.bytes.length - 1) : item.bytes);
    }
    return joinBytes(parts);
  }

  private trueTypeUse(root: PsDict, nameOf: (code: number) => string): FontUse {
    const sfnts = root.get('sfnts');
    if (!(sfnts instanceof PsArray)) throw new PsError('invalidfont');
    const key = sfnts.store;
    let out = this.trueTypes.get(key);
    if (!out) {
      const name = (root.get('FontName') as PsName | undefined)?.name ?? 'Font';
      out = new TrueTypeOut(this.doc, name, this.sfntBytes(sfnts));
      this.trueTypes.set(key, out);
      this.allOut.push(out);
    }
    const made = out;
    const chars = root.get('CharStrings');
    const gidOf = (code: number): number => {
      const name = nameOf(code);
      const v = chars instanceof PsDict ? chars.map.get(name) ?? chars.map.get('.notdef') : undefined;
      return typeof v === 'number' ? v : 0;
    };
    return {
      kind: 'simple',
      out,
      base: out.base,
      cache: [],
      glyph: (code) => {
        const name = nameOf(code);
        return { ...made.glyph(gidOf(code), glyphNameToUnicode(name)), name };
      },
      outline: (code) => ({ ops: made.outline(gidOf(code)), scale: 0.001 }),
    };
  }

  /** A CID font's glyphs: each comes as a charstring, with the font dictionary that tells how to read it in front. */
  private cidFontUse(font: PsDict, unicodeOf: (cid: number) => string | undefined): { glyph(cid: number): OutGlyph; matrix(cid: number): Mat; base(cid: number): Mat; outline(cid: number): { ops: import('../../fonts/programs').OutlineOp[]; scale: number } | null } {
    const type = font.get('FontType');
    const cidType = font.get('CIDFontType');
    if (type === 42 || type === 11 || cidType === 2) {
      const sfnts = font.get('sfnts');
      if (!(sfnts instanceof PsArray)) throw new PsError('invalidfont');
      let out = this.trueTypes.get(sfnts.store);
      if (!out) {
        const name = (font.get('CIDFontName') as PsName | undefined)?.name ?? (font.get('FontName') as PsName | undefined)?.name ?? 'Font';
        out = new TrueTypeOut(this.doc, name, this.sfntBytes(sfnts), this.cidMapBytes(font));
        this.trueTypes.set(sfnts.store, out);
        this.allOut.push(out);
      }
      const made = out;
      return {
        glyph: (cid) => made.glyph(cid, unicodeOf(cid)),
        matrix: () => [1, 0, 0, 1, 0, 0],
        base: () => made.base,
        outline: (cid) => ({ ops: made.outline(cid), scale: 0.001 }),
      };
    }
    const fdArray = font.get('FDArray');
    if (!(fdArray instanceof PsArray)) throw new PsError('invalidfont');
    const data = font.get('FolioCidData');
    const directory = font.get('GlyphDirectory');
    const fdBytes = Number(font.get('FDBytes') ?? 0);
    const gdBytes = Number(font.get('GDBytes') ?? 0);
    const mapOffset = Number(font.get('CIDMapOffset') ?? 0);
    const cidCount = Number(font.get('CIDCount') ?? 0);
    const be = (b: Uint8Array, at: number, n: number): number => {
      let v = 0;
      for (let i = 0; i < n; i++) v = v * 256 + (b[at + i] ?? 0);
      return v;
    };
    const lookup = (cid: number): { fd: number; cs: Uint8Array } | null => {
      if (data instanceof PsString) {
        if (cid >= cidCount) return null;
        const b = data.bytes;
        const at = mapOffset + cid * (fdBytes + gdBytes);
        const fd = be(b, at, fdBytes);
        const offset = be(b, at + fdBytes, gdBytes);
        const next = be(b, at + fdBytes + gdBytes + fdBytes, gdBytes);
        if (next <= offset) return null;
        return { fd, cs: b.subarray(offset, next) };
      }
      const entry = directory instanceof PsDict ? directory.map.get(cid) : directory instanceof PsArray ? directory.store[directory.start + cid] : undefined;
      if (entry instanceof PsString) return { fd: be(entry.bytes, 0, fdBytes), cs: entry.bytes.subarray(fdBytes) };
      return null;
    };
    const outs = new Map<number, Type1Out>();
    const fdFont = (fd: number): { out: Type1Out; dict: PsDict } => {
      const dict = fdArray.store[fdArray.start + fd];
      if (!(dict instanceof PsDict)) throw new PsError('invalidfont');
      let out = outs.get(fd);
      if (!out) {
        const priv = dict.get('Private');
        if (!(priv instanceof PsDict)) throw new PsError('invalidfont');
        const lenIV = Number(priv.get('lenIV') ?? 4);
        // Its Subrs come from the same data, by offsets the dictionary gives.
        const subrCount = Number(priv.get('SubrCount') ?? 0);
        if (subrCount && data instanceof PsString && !priv.has('Subrs')) {
          const sdBytes = Number(priv.get('SDBytes') ?? 0);
          const subrAt = Number(priv.get('SubrMapOffset') ?? 0);
          const subrs: PsValue[] = [];
          for (let i = 0; i < subrCount; i++) {
            const a = be(data.bytes, subrAt + i * sdBytes, sdBytes);
            const b = be(data.bytes, subrAt + (i + 1) * sdBytes, sdBytes);
            subrs.push(new PsString(data.bytes.subarray(a, b)));
          }
          priv.set('Subrs', arrayOf(subrs));
        }
        const source: GlyphSource = {
          lenIV,
          charString: (name) => {
            if (name === '.notdef') return lookup(0)?.cs ?? new Uint8Array(0);
            const m = /^c(\d+)$/.exec(name);
            return m ? lookup(Number(m[1]))?.cs : undefined;
          },
          names: () => {
            const all: string[] = [];
            for (let c = 0; c < Math.min(cidCount || 65536, 65536); c++) {
              const found = lookup(c);
              if (found && found.fd === fd) all.push(c === 0 ? '.notdef' : `c${c}`);
            }
            return all;
          },
        };
        const name = (font.get('CIDFontName') as PsName | undefined)?.name ?? 'Font';
        const wrapped = new PsDict();
        wrapped.set('FontName', literal(fdArray.length > 1 ? `${name}-${fd}` : name));
        wrapped.set('FontMatrix', dict.get('FontMatrix') ?? arrayOf([0.001, 0, 0, 0.001, 0, 0]));
        wrapped.set('FontBBox', font.get('FontBBox') ?? arrayOf([0, 0, 1000, 1000]));
        out = new Type1Out(this.doc, wrapped, priv, source, this, (n) => {
          const m = /^c(\d+)$/.exec(n);
          return m ? unicodeOf(Number(m[1])) : undefined;
        });
        outs.set(fd, out);
        this.allOut.push(out);
      }
      return { out, dict };
    };
    return {
      glyph: (cid) => {
        const found = lookup(cid) ?? lookup(0);
        const fd = found?.fd ?? 0;
        const { out } = fdFont(fd);
        return out.glyph(cid === 0 || !found ? '.notdef' : `c${cid}`, cid & 255);
      },
      matrix: (cid) => {
        const found = lookup(cid) ?? lookup(0);
        return matrixOf(fdFont(found?.fd ?? 0).dict.get('FontMatrix')) ?? [0.001, 0, 0, 0.001, 0, 0];
      },
      base: (cid) => {
        const found = lookup(cid) ?? lookup(0);
        return fdFont(found?.fd ?? 0).out.base;
      },
      outline: (cid) => {
        const found = lookup(cid);
        if (!found) return null;
        const ops = fdFont(found.fd).out.outline(cid === 0 ? '.notdef' : `c${cid}`);
        return ops ? { ops, scale: 1 } : null;
      },
    };
  }

  private cidMapBytes(font: PsDict): Uint8Array | null {
    const map = font.get('CIDMap');
    const count = Number(font.get('CIDCount') ?? 65536);
    if (map instanceof PsString) return map.bytes;
    if (map instanceof PsArray) return joinBytes(map.items().filter((x): x is PsString => x instanceof PsString).map((x) => x.bytes));
    if (typeof map === 'number' && map !== 0) {
      const out = new Uint8Array(count * 2);
      for (let c = 0; c < count; c++) {
        const g = c + map;
        out[c * 2] = g >> 8;
        out[c * 2 + 1] = g & 255;
      }
      return out;
    }
    if (map instanceof PsDict) {
      const out = new Uint8Array(count * 2);
      for (const [k, v] of map.map) {
        if (typeof k === 'number' && typeof v === 'number') {
          out[k * 2] = v >> 8;
          out[k * 2 + 1] = v & 255;
        }
      }
      return out;
    }
    return null;
  }

  private compositeUse(root: PsDict): FontUse {
    const fmap = Number(root.get('FMapType') ?? 9);
    const base: Mat = [1, 0, 0, 1, 0, 0];
    const vector = root.get('FDepVector');
    if (fmap === 9) {
      const cmapValue = root.get('CMap');
      const cmapName = cmapValue instanceof PsDict ? (cmapValue.get('CMapName') as PsName | undefined)?.name : cmapValue instanceof PsName ? cmapValue.name : undefined;
      const named = root.get('FolioNamedCid');
      if (named instanceof PsName) {
        const cmap = this.cmapFor(cmapValue, cmapName);
        const [registry, ordering, supplement] = rosOfCMap(cmapName ?? '');
        let out = this.namedCids.get(`${named.name}/${cmapName}`);
        if (!out) {
          out = new NamedCidOut(this.doc, named.name, cmapName ?? 'Identity-H', registry, ordering, supplement);
          this.namedCids.set(`${named.name}/${cmapName}`, out);
          this.allOut.push(out);
        }
        const made = out;
        this.warn(`Font ${named.name} is not in the program, and a reader of the PDF will have to find something for it`);
        return {
          kind: 'composite',
          out,
          base,
          cache: [],
          decode: (bytes, at) => {
            const { code, len } = cmap.readCode(bytes, at);
            let hex = '';
            for (let i = 0; i < len; i++) hex += (bytes[at + i] ?? 0).toString(16).padStart(2, '0');
            return { length: len, use: null as unknown as FontUse, font: root, glyph: { font: made.res, ref: made.ref, hex, wx: 1000, wy: 0, advance: 1, code }, code, matrix: [0.001, 0, 0, 0.001, 0, 0], base: made.base };
          },
        };
      }
      const cmap = this.cmapFor(cmapValue, cmapName);
      const unicodeOfCode = /UCS2|UTF16/.test(cmapName ?? '') ? (code: number): string | undefined => String.fromCodePoint(code) : (): undefined => undefined;
      const first = vector instanceof PsArray ? vector.store[vector.start] : null;
      if (!(first instanceof PsDict)) throw new PsError('invalidfont');
      const cid = this.cidUseOf(first);
      const cidFontMatrix = this.fontMatrixOf(first);
      const vertical = cmap.wmode === 1;
      return {
        kind: 'composite',
        base,
        cache: [],
        decode: (bytes, at) => {
          const { code, len } = cmap.readCode(bytes, at);
          const c = cmap.toCid(code);
          const u = unicodeOfCode(code);
          if (u && !cid.unicode.has(c)) cid.unicode.set(c, u);
          let glyph = cid.glyph(c);
          const inner = cid.matrix(c);
          if (vertical) {
            // Writing down the page, each glyph hangs from a point above its middle, and the pen goes straight down by a whole em.
            const unit = 0.001 / (inner[0] || 0.001);
            glyph = { ...glyph, wx: 0, wy: -1000 * unit, vx: glyph.wx / 2, vy: 880 * unit };
          }
          return { length: len, use: null as unknown as FontUse, font: first, glyph, code: c, matrix: mul(inner, cidFontMatrix), base: cid.base(c), outline: () => cid.outline(c) };
        },
      };
    }
    // The composite fonts of Level 2: a byte or two say which font, and the rest the character in it.
    const encodingValue = root.get('Encoding');
    const encoding = encodingValue instanceof PsArray ? encodingValue.numbers() : [];
    if (!(vector instanceof PsArray)) throw new PsError('invalidfont');
    return {
      kind: 'composite',
      base,
      cache: [],
      decode: (bytes, at) => {
        let fontIndex = 0;
        let code = 0;
        let length = 2;
        switch (fmap) {
          case 2:
            fontIndex = bytes[at];
            code = bytes[at + 1] ?? 0;
            break;
          case 4:
            fontIndex = bytes[at] >> 7;
            code = bytes[at] & 127;
            length = 1;
            break;
          case 5:
            fontIndex = ((bytes[at] << 1) | ((bytes[at + 1] ?? 0) >> 7)) & 511;
            code = (bytes[at + 1] ?? 0) & 127;
            break;
          case 8:
            fontIndex = bytes[at] >> 4;
            code = bytes[at] & 15;
            length = 1;
            break;
          default:
            throw new PsError('invalidfont');
        }
        const sub = vector.store[vector.start + (encoding[fontIndex] ?? 0)];
        if (!(sub instanceof PsDict)) throw new PsError('invalidfont');
        const use = this.useOf(sub);
        return { length, use, font: sub, glyph: use.glyph!(code), code, matrix: this.fontMatrixOf(sub), base: use.base };
      },
    };
  }

  private cidUseOf(font: PsDict): CidUse {
    const root = font.fontRoot ?? font;
    let use = this.cidUses.get(root);
    if (!use) {
      const unicode = new Map<number, string>();
      use = { ...this.cidFontUse(root, (c) => unicode.get(c)), unicode };
      this.cidUses.set(root, use);
    }
    return use;
  }

  private cmapFor(value: PsValue | undefined, name: string | undefined): CMap {
    if (value instanceof PsDict) {
      const known = this.cmaps.get(value);
      if (known) return known;
    }
    if (name === 'Identity-H') return CMap.identity(false);
    if (name === 'Identity-V') return CMap.identity(true);
    const predefined = name ? loadPredefinedCMap(name) : null;
    if (predefined) return predefined;
    this.warn(`CMap ${name} is not available here, so codes are taken as they are`);
    return CMap.identity(false);
  }

  captureType3(font: PsDict, code: number, res: Resources): { content: string; wx: number; wy: number; direct: boolean } {
    if (this.glyphDepth > 8) throw new PsError('invalidfont');
    const outerTaint = this.glyphUsedPattern;
    this.glyphUsedPattern = false;
    const outerBase = this.captureBase;
    this.captureBase = [1, 0, 0, 1, 0, 0];
    const savedGs = this.gs;
    const savedCanvas = this.canvas;
    const savedGlyph = this.glyphState;
    const savedCollect = this.pathCollect;
    const canvas = new Canvas(this.doc, 1, res);
    this.pathCollect = null;
    this.canvas = canvas;
    this.gs = { ...savedGs, ctm: [1, 0, 0, 1, 0, 0], clip: null, path: [], pathShared: false, cur: null, start: null, lineWidth: 1, dash: [], dashPhase: 0, fillAlpha: 1, strokeAlpha: 1, blend: 'Normal', overprint: false, overprintMode: 0, strokeAdjust: false };
    this.glyphState = { wx: 0, wy: 0, started: false };
    this.glyphDepth++;
    const gstackAt = this.gstack.length;
    const base = this.sp;
    let state = this.glyphState;
    try {
      this.buildGlyph(font, code);
      state = this.glyphState!;
    } finally {
      this.sp = base;
      this.gstack.length = gstackAt;
      this.glyphDepth--;
      this.gs = savedGs;
      this.canvas = savedCanvas;
      this.glyphState = savedGlyph;
      this.pathCollect = savedCollect;
      this.captureBase = outerBase;
    }
    let content = canvas.finish();
    if (!state.started) content = `0 0 d0\n${content}`;
    const direct = this.glyphUsedPattern;
    this.glyphUsedPattern = outerTaint;
    return { content, wx: state.wx, wy: state.wy, direct };
  }

  /** Where a pattern falls has to do with the page, and a font's glyph is drawn once for all its uses, so one that uses a pattern is drawn each time it is shown. */
  private drawGlyphInPlace(font: PsDict, code: number, m: Mat, x: number, y: number): void {
    const savedGs = this.gs;
    const savedGlyph = this.glyphState;
    const ctm = savedGs.ctm;
    this.gs = { ...savedGs, ctm: mul(m, [ctm[0], ctm[1], ctm[2], ctm[3], x, y]), path: [], pathShared: false, cur: null, start: null };
    this.glyphState = { wx: 0, wy: 0, started: true };
    this.glyphDepth++;
    const base = this.sp;
    const at = this.gstack.length;
    try {
      this.buildGlyph(font, code);
    } finally {
      this.sp = base;
      this.gstack.length = at;
      this.glyphDepth--;
      this.gs = savedGs;
      this.glyphState = savedGlyph;
    }
  }

  private buildGlyph(font: PsDict, code: number): void {
    const encoding = font.get('Encoding');
    const name = encoding instanceof PsArray ? encoding.store[encoding.start + code] : null;
    const buildGlyph = font.get('BuildGlyph');
    const buildChar = font.get('BuildChar');
    this.push(font);
    if (buildGlyph !== undefined && name instanceof PsName) {
      this.push(name);
      this.exec(buildGlyph);
    } else if (buildChar !== undefined) {
      this.push(code);
      this.exec(buildChar);
    } else throw new PsError('invalidfont');
  }

  /** Characters of a string, one at a time, each as what draws it and how far it goes. */
  private *characters(font: PsDict, bytes: Uint8Array): Generator<{ code: number; length: number; glyph: OutGlyph; matrix: Mat; base: Mat; outline?: () => { ops: import('../../fonts/programs').OutlineOp[]; scale: number } | null; type3?: PsDict }> {
    const use = this.useOf(font);
    const cur = this.fontMatrixOf(font);
    if (use.kind === 'composite') {
      for (let at = 0; at < bytes.length; ) {
        const c = use.decode!(bytes, at);
        at += Math.max(1, c.length);
        const matrix = mul(c.matrix, cur);
        const outline = c.outline ?? (c.use?.outline ? () => c.use.outline!(c.code) : undefined);
        yield { code: c.code, length: c.length, glyph: c.glyph, matrix, base: c.base, outline, type3: c.font.get('FontType') === 3 ? c.font : undefined };
      }
      return;
    }
    for (let i = 0; i < bytes.length; i++) {
      const code = bytes[i];
      let g = use.cache[code];
      if (!g) {
        g = use.glyph!(code);
        use.cache[code] = g;
      }
      yield { code, length: 1, glyph: g, matrix: cur, base: use.base, outline: use.outline ? () => use.outline!(code) : undefined, type3: use.kind === 'type3' ? font : undefined };
    }
  }

  private paintType(font: PsDict): number {
    return Number(font.get('PaintType') ?? 0);
  }

  /** The heart of show and its relations: draws each character and moves on, by its width and what the caller adds. */
  private showString(bytes: Uint8Array, extra: ((i: number, code: number) => [number, number]) | null, after?: (i: number, code: number, last: boolean) => void): void {
    const g = this.gs;
    const font = g.font;
    if (!font) throw new PsError('invalidfont');
    if (!g.cur) throw new PsError('nocurrentpoint');
    const canvas = this.canvas;
    const painting = !this.pathCollect;
    if (painting) {
      this.beforeMark();
      canvas.setFill(this.colorKey(false));
      if (this.paintType(font) === 2) {
        const width = Number(font.get('StrokeWidth') ?? 0);
        const m = mul(this.fontMatrixOf(font), g.ctm);
        canvas.setStroke(this.colorKey(true));
        canvas.setLine(width * Math.hypot(m[0], m[1]) * canvas.k, 0, 0, 10, '[] 0');
        canvas.emit('1 Tr');
      }
    }
    const list = [...this.characters(font, bytes)];
    const ctm = g.ctm;
    if (painting && list.length) {
      const m = mul(list[0].matrix, ctm);
      this.textTurns[((Math.round(Math.atan2(m[1], m[0]) / (Math.PI / 2)) % 4) + 4) % 4] += list.length;
    }
    let [x, y] = g.cur;
    const k = canvas.k;
    list.forEach((c, i) => {
      if (c.glyph.direct) {
        if (painting) {
          canvas.endText();
          this.drawGlyphInPlace(c.type3 ?? font, c.code, c.matrix, x, y);
        }
      } else if (painting) {
        canvas.res.fonts.set(c.glyph.font, c.glyph.ref);
        canvas.beginText();
        // From the glyph to the page, with what the PDF font itself does taken back off.
        const toDevice = mul(mul(invert(c.base), c.matrix), [ctm[0], ctm[1], ctm[2], ctm[3], 0, 0]);
        const [px, py] = this.hangingPoint(c.glyph, c.matrix, x, y);
        canvas.glyph(c.glyph.font, c.glyph.hex, [toDevice[0] * k, toDevice[1] * k, toDevice[2] * k, toDevice[3] * k, px * k, py * k], c.glyph.advance);
      } else if (this.pathCollect) {
        const outline = c.outline?.();
        const [px, py] = this.hangingPoint(c.glyph, c.matrix, x, y);
        if (outline) this.appendOutline(outline.ops, outline.scale, c.matrix, px, py, this.pathCollect);
      }
      const m = c.matrix;
      let ux = c.glyph.wx * m[0] + c.glyph.wy * m[2];
      let uy = c.glyph.wx * m[1] + c.glyph.wy * m[3];
      if (extra) {
        const [ex, ey] = extra(i, c.code);
        ux += ex;
        uy += ey;
      }
      x += ctm[0] * ux + ctm[2] * uy;
      y += ctm[1] * ux + ctm[3] * uy;
      if (after) {
        canvas.endText();
        g.cur = [x, y];
        after(i, c.code, i === list.length - 1);
        x = this.gs.cur?.[0] ?? x;
        y = this.gs.cur?.[1] ?? y;
      }
    });
    if (painting) {
      canvas.endText();
      if (this.paintType(font) === 2) canvas.emit('0 Tr');
    }
    this.moveTo(x, y);
    this.guardOutput();
  }

  /** Where a glyph goes for the pen at (x, y), on the device. It is only somewhere else when writing down the page. */
  private hangingPoint(g: OutGlyph, m: Mat, x: number, y: number): [number, number] {
    if (g.vx === undefined) return [x, y];
    const ctm = this.gs.ctm;
    const vy = g.vy ?? 0;
    const ux = g.vx * m[0] + vy * m[2];
    const uy = g.vx * m[1] + vy * m[3];
    return [x - (ctm[0] * ux + ctm[2] * uy), y - (ctm[1] * ux + ctm[3] * uy)];
  }

  private appendOutline(ops: import('../../fonts/programs').OutlineOp[], scale: number, m: Mat, x: number, y: number, target: Seg[]): void {
    const ctm = this.gs.ctm;
    const place: Mat = mul(m, [ctm[0], ctm[1], ctm[2], ctm[3], x, y]);
    for (const op of ops) {
      if (op[0] === 'h') target.push({ op: 'h', pts: [] });
      else if (op[0] === 'c') {
        const a = apply(place, op[1] * scale, op[2] * scale);
        const b = apply(place, op[3] * scale, op[4] * scale);
        const c = apply(place, op[5] * scale, op[6] * scale);
        target.push({ op: 'c', pts: [...a, ...b, ...c] });
      } else target.push({ op: op[0], pts: apply(place, op[1] * scale, op[2] * scale) });
    }
  }

  private stringWidth(bytes: Uint8Array): [number, number] {
    const font = this.gs.font;
    if (!font) throw new PsError('invalidfont');
    let wx = 0;
    let wy = 0;
    for (const c of this.characters(font, bytes)) {
      const m = c.matrix;
      wx += c.glyph.wx * m[0] + c.glyph.wy * m[2];
      wy += c.glyph.wx * m[1] + c.glyph.wy * m[3];
    }
    return [wx, wy];
  }

  private charPath(bytes: Uint8Array): void {
    const g = this.gs;
    const font = g.font;
    if (!font) throw new PsError('invalidfont');
    if (!g.cur) throw new PsError('nocurrentpoint');
    const target: Seg[] = [];
    const saved = this.pathCollect;
    this.pathCollect = target;
    const ctm = g.ctm;
    let [x, y] = g.cur;
    try {
      for (const c of this.characters(font, bytes)) {
        if (c.outline) {
          const o = c.outline();
          const [px, py] = this.hangingPoint(c.glyph, c.matrix, x, y);
          if (o) this.appendOutline(o.ops, o.scale, c.matrix, px, py, target);
        } else if (c.type3) {
          this.type3Path(c.type3, c.code, c.matrix, x, y, target);
        }
        const m = c.matrix;
        const ux = c.glyph.wx * m[0] + c.glyph.wy * m[2];
        const uy = c.glyph.wx * m[1] + c.glyph.wy * m[3];
        x += ctm[0] * ux + ctm[2] * uy;
        y += ctm[1] * ux + ctm[3] * uy;
      }
    } finally {
      this.pathCollect = saved;
    }
    const p = this.segs();
    p.push(...target);
    this.moveTo(x, y);
  }

  /** What a font built by a program draws, as a path: everything it paints goes to the path instead. */
  private type3Path(font: PsDict, code: number, m: Mat, x: number, y: number, target: Seg[]): void {
    const savedGs = this.gs;
    const savedCanvas = this.canvas;
    const savedGlyph = this.glyphState;
    const ctm = savedGs.ctm;
    this.canvas = new Canvas(this.doc, 1, new Resources());
    this.gs = { ...savedGs, ctm: mul(m, [ctm[0], ctm[1], ctm[2], ctm[3], x, y]), clip: null, path: [], pathShared: false, cur: null, start: null };
    this.glyphState = { wx: 0, wy: 0, started: true };
    this.pathCollect = target;
    const base = this.sp;
    const at = this.gstack.length;
    try {
      this.buildGlyph(font, code);
    } finally {
      this.sp = base;
      this.gstack.length = at;
      this.gs = savedGs;
      this.canvas = savedCanvas;
      this.glyphState = savedGlyph;
    }
  }

  // ---------------------------------------------------------------- patterns and shadings

  private makePattern(d: PsDict, m: Mat): PsDict {
    const type = Number(d.get('PatternType') ?? 1);
    const copy = this.newDict(d.map.size + 1);
    for (const [k, v] of d.map) copy.map.set(k, v);
    copy.map.set('Implementation', null);
    const k = this.canvas.k;
    const toDevice = mul(m, this.gs.ctm);
    const matrix: number[] = [toDevice[0] * k, toDevice[1] * k, toDevice[2] * k, toDevice[3] * k, toDevice[4] * k, toDevice[5] * k];
    if (type === 2) {
      const shading = d.get('Shading');
      if (!(shading instanceof PsDict)) throw new PsError('typecheck');
      const pattern = new PdfDict({ Type: N('Pattern'), PatternType: 2, Shading: this.makeShading(shading), Matrix: matrix });
      const ref = this.doc.alloc(pattern);
      this.patternRefs.set(copy, { ref, uncolored: false });
      copy.access = Access.ReadOnly;
      return copy;
    }
    if (type !== 1) throw new PsError('rangecheck');
    const paint = d.get('PaintProc');
    if (paint === undefined) throw new PsError('typecheck');
    const paintType = Number(d.get('PaintType') ?? 1);
    const res = new Resources();
    const canvas = new Canvas(this.doc, 1, res, paintType === 2);
    const savedGs = this.gs;
    const savedCanvas = this.canvas;
    const savedGlyph = this.glyphState;
    const savedCollect = this.pathCollect;
    this.canvas = canvas;
    this.pathCollect = null;
    this.glyphState = null;
    this.gs = { ...this.initialState(), ctm: [1, 0, 0, 1, 0, 0], font: savedGs.font };
    const base = this.sp;
    const at = this.gstack.length;
    const outerBase = this.captureBase;
    this.captureBase = [1, 0, 0, 1, 0, 0];
    try {
      this.push(copy);
      this.exec(paint);
    } finally {
      this.sp = base;
      this.gstack.length = at;
      this.gs = savedGs;
      this.canvas = savedCanvas;
      this.glyphState = savedGlyph;
      this.pathCollect = savedCollect;
      this.captureBase = outerBase;
    }
    const bbox = d.get('BBox');
    const content = canvas.finish();
    const stream = newStream(latin1Bytes(content), new PdfDict({
      Type: N('Pattern'),
      PatternType: 1,
      PaintType: paintType,
      TilingType: Number(d.get('TilingType') ?? 1),
      BBox: bbox instanceof PsArray ? bbox.numbers() : [0, 0, 1, 1],
      XStep: Number(d.get('XStep') ?? 1) || 1,
      YStep: Number(d.get('YStep') ?? 1) || 1,
      Resources: res.toDict(),
      Matrix: matrix,
    }));
    this.patternRefs.set(copy, { ref: this.doc.alloc(stream), uncolored: paintType === 2 });
    copy.access = Access.ReadOnly;
    return copy;
  }

  private functionOf(v: PsValue | undefined): PdfObject {
    if (v instanceof PsArray && !v.exec) return v.items().map((x) => this.functionOf(x));
    if (!(v instanceof PsDict)) throw new PsError('typecheck');
    const type = Number(v.get('FunctionType'));
    const entries: Record<string, PdfObject> = { FunctionType: type };
    const nums = (key: string): void => {
      const x = v.get(key);
      if (x instanceof PsArray) entries[key] = x.numbers();
      else if (numberIn(x) !== undefined) entries[key] = numberIn(x)!;
    };
    for (const key of ['Domain', 'Range', 'Size', 'BitsPerSample', 'Order', 'Encode', 'Decode', 'C0', 'C1', 'N', 'Bounds']) nums(key);
    if (type === 3) {
      const list = v.get('Functions');
      if (list instanceof PsArray) entries.Functions = list.items().map((x) => this.functionOf(x));
      return this.doc.alloc(new PdfDict(entries as never));
    }
    if (type === 0) {
      let data = this.allData(v.get('DataSource'));
      // Samples that run short read as zeros, where a PDF would just be wrong.
      const size = v.get('Size');
      const range = v.get('Range');
      if (size instanceof PsArray && range instanceof PsArray) {
        const bits = Number(v.get('BitsPerSample') ?? 8);
        const need = Math.ceil((size.numbers().reduce((a, b) => a * b, 1) * (range.length / 2) * bits) / 8);
        if (data.length < need && need < 1 << 28) data = padded(data, need);
      }
      return this.doc.alloc(newStream(data, new PdfDict(entries as never)));
    }
    if (type === 4) {
      const proc = v.get('DataSource') ?? v.get('Function');
      const text = proc instanceof PsArray ? calculatorText(proc) : proc instanceof PsString ? proc.text : null;
      return this.doc.alloc(newStream(latin1Bytes(text ?? '{}'), new PdfDict(entries as never)));
    }
    return this.doc.alloc(new PdfDict(entries as never));
  }

  private makeShading(d: PsDict): PdfRef {
    const type = Number(d.get('ShadingType'));
    const entries: Record<string, PdfObject> = { ShadingType: type };
    const space = this.parseSpace(d.get('ColorSpace') ?? literal('DeviceGray'));
    entries.ColorSpace = this.pdfSpace(space);
    const nums = (key: string): void => {
      const x = d.get(key);
      if (x instanceof PsArray) entries[key] = x.numbers();
      else if (numberIn(x) !== undefined) entries[key] = numberIn(x)!;
    };
    for (const key of ['Coords', 'Domain', 'Matrix', 'Background', 'BBox', 'BitsPerCoordinate', 'BitsPerComponent', 'BitsPerFlag', 'Decode', 'VerticesPerRow']) nums(key);
    for (const key of ['AntiAlias']) if (typeof d.get(key) === 'boolean') entries[key] = d.get(key) as boolean;
    const extend = d.get('Extend');
    if (extend instanceof PsArray) entries.Extend = extend.items().map((x) => x === true);
    const fn = d.get('Function');
    if (fn !== undefined) entries.Function = this.functionOf(fn);
    if (type >= 4) {
      const src = d.get('DataSource');
      if (src instanceof PsArray && !src.exec) {
        const data = encodeMesh(type, src.numbers(), fn !== undefined ? 1 : space.n, Number(d.get('VerticesPerRow') ?? 0));
        Object.assign(entries, data.entries);
        return this.doc.alloc(newStream(data.bytes, new PdfDict(entries as never)));
      }
      return this.doc.alloc(newStream(this.allData(src), new PdfDict(entries as never)));
    }
    return this.doc.alloc(new PdfDict(entries as never));
  }

  // ---------------------------------------------------------------- pdfmark

  private pdfValue(v: PsValue): PdfObject {
    if (typeof v === 'number' || typeof v === 'boolean') return v;
    if (v instanceof PsReal) return v.value;
    if (v === null) return null as unknown as PdfObject;
    if (v instanceof PsName) return N(v.name);
    if (v instanceof PsString) return textOrBytes(v.bytes);
    if (v instanceof PsArray) {
      if (v.exec && v.length === 1 && v.store[v.start] instanceof PsName) return this.namedObject((v.store[v.start] as PsName).name);
      return v.items().map((x) => this.pdfValue(x));
    }
    if (v instanceof PsDict) {
      const out = new PdfDict();
      for (const [k, x] of v.map) if (typeof k === 'string') out.set(k, this.pdfValue(x));
      return out;
    }
    return null as unknown as PdfObject;
  }

  private namedObject(name: string): PdfObject {
    if (/^Page\d+$/.test(name)) return this.pageRefLater(Number(name.slice(4)) - 1);
    if (name === 'ThisPage') return this.pageRefLater(this.pageCount);
    if (name === 'PrevPage') return this.pageRefLater(this.pageCount - 1);
    if (name === 'NextPage') return this.pageRefLater(this.pageCount + 1);
    const known = this.namedObjects.get(name);
    if (known) return known.ref;
    const dict = new PdfDict();
    const ref = this.doc.alloc(dict);
    this.namedObjects.set(name, { ref, value: dict });
    return ref;
  }

  private pageRefLater(index: number): PdfObject {
    return new PdfDict({ FolioPageIndex: index });
  }

  /** Where a view says to look, in the page's terms. */
  private viewArray(view: PsValue | null): PdfObject[] {
    if (!(view instanceof PsArray)) return [N('Fit')];
    const items = view.items();
    const kind = items[0] instanceof PsName ? items[0].name : 'Fit';
    const k = 72 / this.dpi;
    const m = this.defaultMatrix;
    const X = (x: PsValue): PdfObject => (numberIn(x) !== undefined ? apply(m, numberIn(x)!, 0)[0] * k : null as unknown as PdfObject);
    const Y = (y: PsValue): PdfObject => (numberIn(y) !== undefined ? apply(m, 0, numberIn(y)!)[1] * k : null as unknown as PdfObject);
    switch (kind) {
      case 'XYZ':
        return [N('XYZ'), X(items[1]), Y(items[2]), numberIn(items[3]) ?? (null as unknown as PdfObject)];
      case 'FitH':
      case 'FitBH':
        return [N(kind), Y(items[1])];
      case 'FitV':
      case 'FitBV':
        return [N(kind), X(items[1])];
      case 'FitR':
        return [N('FitR'), X(items[1]), Y(items[2]), X(items[3]), Y(items[4])];
      default:
        return [N(kind)];
    }
  }

  private opPdfmark(): void {
    const type = this.pop();
    if (!(type instanceof PsName)) throw new PsError('typecheck');
    let at = this.sp - 1;
    while (at >= 0 && this.s[at] !== MARK) at--;
    if (at < 0) throw new PsError('unmatchedmark');
    const items = this.s.slice(at + 1, this.sp);
    this.sp = at;
    const entries = new Map<string, PsValue>();
    for (let i = 0; i + 1 < items.length; i += 2) {
      const k = items[i];
      if (k instanceof PsName) entries.set(k.name, items[i + 1]);
    }
    switch (type.name) {
      case 'DOCINFO':
        for (const [k, v] of entries) this.docInfo.set(k, v);
        break;
      case 'DOCVIEW':
        this.pdfmarkDocView(entries);
        break;
      case 'OUT': {
        const title = entries.get('Title');
        const action = this.actionOfMark(entries.get('Action'), entries) ?? undefined;
        const view = entries.get('View');
        this.outlines.push({
          title: title instanceof PsString ? pdfText(title.bytes) : '',
          count: Number(entries.get('Count') ?? 0),
          page: action ? undefined : this.pageOfMark(entries.get('Page')),
          view: view instanceof PsArray ? this.frozenView(view) : undefined,
          action,
          dest: action ? undefined : nameText(entries.get('Dest')),
        });
        break;
      }
      case 'DEST': {
        const name = nameText(entries.get('Dest'));
        if (name) {
          const view = entries.get('View') ?? null;
          this.dests.set(name, { page: this.pageOfMark(entries.get('Page')) ?? this.pageCount, view: view instanceof PsArray ? this.frozenView(view) : null });
        }
        break;
      }
      case 'ANN':
      case 'LNK':
        this.pdfmarkAnnotation(entries, type.name === 'LNK');
        break;
      case 'PAGE':
      case 'PAGES':
        this.pdfmarkPage(entries, type.name === 'PAGES');
        break;
      case 'PUT':
      case '.PUTDICT': {
        const target = items[0];
        const value = items[1];
        this.pdfmarkPut(target, value);
        break;
      }
      case 'OBJ': {
        const name = entries.get('_objdef');
        if (name instanceof PsArray && name.length === 1 && name.store[name.start] instanceof PsName) {
          const kind = entries.get('type');
          const key = (name.store[name.start] as PsName).name;
          if (kind instanceof PsName && kind.name === 'stream') {
            const stream = new PdfStream(new PdfDict(), new Uint8Array(0));
            this.namedObjects.set(key, { ref: this.doc.alloc(stream), value: stream });
          } else if (kind instanceof PsName && kind.name === 'array') {
            const array: PdfObject[] = [];
            this.namedObjects.set(key, { ref: this.doc.alloc(array), value: array });
          } else this.namedObject(key);
        }
        break;
      }
      case 'APPEND': {
        const named = this.namedTarget(items[0]);
        if (named && Array.isArray(named.value)) named.value.push(this.pdfValue(items[1]));
        break;
      }
      case 'PUTINTERVAL': {
        const named = this.namedTarget(items[0]);
        const at = numberIn(items[1]);
        if (named && Array.isArray(named.value) && at !== undefined && items[2] instanceof PsArray) {
          items[2].items().forEach((x, i) => {
            (named.value as PdfObject[])[at + i] = this.pdfValue(x);
          });
        }
        break;
      }
      case 'CLOSE': {
        const named = this.namedTarget(items[0]);
        if (named) this.closeNamedStream(named);
        break;
      }
      case 'ARTICLE':
        this.pdfmarkArticle(entries);
        break;
      case 'BP':
        this.beginNamedForm(entries);
        break;
      case 'EP':
        this.endNamedForm();
        break;
      case 'SP': {
        const named = this.namedTarget(items[0]);
        if (named && named.isForm && !this.pathCollect) {
          this.beforeMark();
          const name = `Fm${named.ref.num}`;
          this.canvas.res.xobjects.set(name, named.ref);
          this.canvas.paint(`q ${this.cmString(this.gs.ctm)} cm /${name} Do Q`);
        }
        break;
      }
      case 'NI': {
        const name = entries.get('_objdef');
        if (name instanceof PsArray && name.store[name.start] instanceof PsName) this.nextImageName = (name.store[name.start] as PsName).name;
        break;
      }
      case 'SetTransparency':
        for (const [k, v] of entries) {
          if (k === 'ca' && numberIn(v) !== undefined) this.gs.fillAlpha = numberIn(v)!;
          if (k === 'CA' && numberIn(v) !== undefined) this.gs.strokeAlpha = numberIn(v)!;
          if (k === 'BM' && v instanceof PsName) this.gs.blend = v.name;
        }
        break;
      case 'MP':
      case 'BMC':
        this.canvas.syncClip(this.gs.clip);
        this.canvas.paint(`/${pdfNameText(nameText(items[0]) ?? 'Span')} ${type.name}`);
        break;
      case 'DP':
      case 'BDC': {
        this.canvas.syncClip(this.gs.clip);
        // What goes with the tag is held among the page's properties, or is one that has been named.
        const value = items[1];
        let props = value instanceof PsName ? value.name : '';
        if (!props) {
          const made = this.pdfValue(value as PsValue);
          const ref = made instanceof PdfRef ? made : this.doc.alloc(made);
          props = `MC${ref.num}`;
          this.canvas.res.properties.set(props, ref);
        }
        this.canvas.paint(`/${pdfNameText(nameText(items[0]) ?? 'Span')} /${props} ${type.name}`);
        break;
      }
      case 'EMC':
        this.canvas.paint('EMC');
        break;
      default:
        this.warn(`pdfmark /${type.name} is not carried over`);
    }
  }

  private frozenView(view: PsArray): PsArray {
    // Coordinates are taken as they are when the mark is made, since the matrix may have moved by the time it is used.
    return arrayOf(this.viewArray(view).map((x) => (x instanceof Object && 'name' in x ? literal((x as unknown as { name: string }).name) : (x as unknown as number | null)))) as PsArray;
  }

  private pdfmarkDocView(entries: Map<string, PsValue>): void {
    for (const [k, v] of entries) {
      if (k === 'PageMode' || k === 'PageLayout') this.catalogPuts.push([k, this.pdfValue(v)]);
      else if (k === 'ViewerPreferences' && v instanceof PsDict) this.catalogPuts.push([k, this.pdfValue(v)]);
    }
    if (entries.has('Page')) {
      const view = entries.get('View');
      const page = this.pageOfMark(entries.get('Page'));
      if (page !== undefined) this.openAction = { page, view: view instanceof PsArray ? this.frozenView(view) : null };
    }
  }

  private pdfmarkAnnotation(entries: Map<string, PsValue>, link: boolean): void {
    const dict = new PdfDict({ Type: N('Annot') });
    const k = this.canvas.k;
    const m = this.gs.ctm;
    const pageIndex = this.pageOfMark(entries.get('SrcPg')) ?? this.pageCount;
    for (const [key, v] of entries) {
      switch (key) {
        case 'Rect': {
          if (v instanceof PsArray && v.length === 4) {
            const r = v.numbers();
            const a = apply(m, r[0], r[1]);
            const b = apply(m, r[2], r[3]);
            dict.set('Rect', [a[0] * k, a[1] * k, b[0] * k, b[1] * k]);
          }
          break;
        }
        case 'SrcPg':
        case 'Page':
        case 'View':
        case 'Dest':
          break;
        case 'Color':
          dict.set('C', this.pdfValue(v));
          break;
        case 'Action': {
          const action = this.actionOfMark(v, entries);
          if (action) dict.set('A', action);
          break;
        }
        case 'File':
          break;
        case 'Title':
          dict.set('T', this.pdfValue(v));
          break;
        default:
          dict.set(key, this.pdfValue(v));
      }
    }
    // A plain /ANN with no kind given is a note.
    if (link) dict.set('Subtype', N('Link'));
    else if (!dict.has('Subtype')) dict.set('Subtype', N('Text'));
    if (!dict.has('F')) dict.set('F', 4);
    const destName = nameText(entries.get('Dest'));
    const view = entries.get('View');
    if (dict.has('A')) {
      // An action says where to go by itself.
    } else if (destName) dict.set('Dest', Str(destName));
    else {
      const target = this.pageOfMark(entries.get('Page'));
      if (target !== undefined) {
        const frozen = view instanceof PsArray ? this.frozenView(view) : null;
        dict.set('FolioDest', new PdfDict({ Page: target, View: frozen ? (this.pdfValue(frozen) as PdfObject) : ([N('XYZ'), null, null, null] as unknown as PdfObject) }));
      }
    }
    const list = this.annots.get(pageIndex) ?? [];
    list.push(dict);
    this.annots.set(pageIndex, list);
  }

  /** A page as a mark names it: by number from one, or by where it is from this one. Zero is none. */
  private pageOfMark(v: PsValue | undefined): number | undefined {
    const n = numberIn(v);
    if (n !== undefined) return n > 0 ? n - 1 : undefined;
    if (v instanceof PsName) {
      if (v.name === 'Next') return this.pageCount + 1;
      if (v.name === 'Prev') return Math.max(0, this.pageCount - 1);
      if (v.name === 'First') return 0;
    }
    return undefined;
  }

  /** An action as a mark gives it: a dictionary, or a name with what it needs among the other entries. */
  private actionOfMark(v: PsValue | undefined, entries: Map<string, PsValue>): PdfDict | null {
    if (v instanceof PsDict) return this.actionDict(v);
    if (!(v instanceof PsName)) return null;
    const page = numberIn(entries.get('Page'));
    const view = entries.get('View');
    switch (v.name) {
      case 'GoTo':
        return null;
      case 'GoToR':
        return new PdfDict({ Type: N('Action'), S: N('GoToR'), F: this.pdfValue(entries.get('File') ?? null) as never, D: entries.has('Dest') ? (this.pdfValue(entries.get('Dest') as PsValue) as never) : ([(page ?? 1) - 1, ...this.viewArray(view instanceof PsArray ? view : null)] as never) });
      case 'Launch':
        return new PdfDict({ Type: N('Action'), S: N('Launch'), F: this.pdfValue(entries.get('File') ?? null) as never });
      case 'Article':
        return new PdfDict({ Type: N('Action'), S: N('Thread'), D: this.pdfValue(entries.get('Dest') ?? null) as never });
      default:
        return new PdfDict({ Type: N('Action'), S: N('Named'), N: N(v.name) });
    }
  }

  private namedTarget(v: PsValue | undefined): { ref: PdfRef; value: PdfDict | PdfObject[] | PdfStream; chunks?: Uint8Array[]; isForm?: boolean } | null {
    if (!(v instanceof PsArray) || v.length !== 1 || !(v.store[v.start] instanceof PsName)) return null;
    return this.namedObjects.get((v.store[v.start] as PsName).name) ?? null;
  }

  private closeNamedStream(named: { value: PdfDict | PdfObject[] | PdfStream; chunks?: Uint8Array[] }): void {
    if (named.value instanceof PdfStream && named.chunks?.length) {
      setStreamData(named.value, joinBytes(named.chunks));
      named.chunks = undefined;
    }
  }

  /** Text that flows from box to box across pages. Each mark is one more box of the article with its title. */
  private pdfmarkArticle(entries: Map<string, PsValue>): void {
    const title = entries.get('Title');
    const key = title instanceof PsString ? title.text : '';
    let article = this.articles.get(key);
    if (!article) {
      article = { info: new PdfDict(), beads: [] };
      this.articles.set(key, article);
      for (const k of ['Title', 'Author', 'Subject', 'Keywords']) {
        const value = entries.get(k);
        if (value !== undefined) article.info.set(k, this.pdfValue(value));
      }
    }
    const rect = entries.get('Rect');
    if (!(rect instanceof PsArray) || rect.length !== 4) return;
    const r = rect.numbers();
    const k = this.canvas.k;
    const a = apply(this.gs.ctm, r[0], r[1]);
    const b = apply(this.gs.ctm, r[2], r[3]);
    const page = numberIn(entries.get('Page'));
    article.beads.push({ page: page !== undefined ? page - 1 : this.pageCount, rect: [a[0] * k, a[1] * k, b[0] * k, b[1] * k] });
  }

  /** A form the program draws between two marks, to be placed by name. */
  private beginNamedForm(entries: Map<string, PsValue>): void {
    const name = entries.get('_objdef');
    const key = name instanceof PsArray && name.store[name.start] instanceof PsName ? (name.store[name.start] as PsName).name : `form${this.namedObjects.size}`;
    const box = entries.get('BBox');
    this.formStack.push({ key, box: box instanceof PsArray ? box.numbers() : [0, 0, 0, 0], canvas: this.canvas, gs: this.gs, gstackAt: this.gstack.length, base: this.captureBase });
    this.captureBase = [1, 0, 0, 1, 0, 0];
    this.canvas = new Canvas(this.doc, 1, new Resources());
    this.gs = { ...this.gs, ctm: [1, 0, 0, 1, 0, 0], clip: null, path: [], pathShared: false, cur: null, start: null };
  }

  private endNamedForm(): void {
    const form = this.formStack.pop();
    if (!form) return;
    const content = this.canvas.finish();
    const stream = newStream(latin1Bytes(content), new PdfDict({ Type: N('XObject'), Subtype: N('Form'), BBox: form.box, Resources: this.canvas.res.toDict() }));
    const known = this.namedObjects.get(form.key);
    const ref = known ? known.ref : this.doc.alloc(stream);
    if (known) this.doc.put(known.ref, stream);
    this.namedObjects.set(form.key, { ref, value: stream, isForm: true });
    this.canvas = form.canvas;
    this.gstack.length = form.gstackAt;
    this.gs = form.gs;
    this.captureBase = form.base;
  }

  private actionDict(v: PsDict): PdfDict {
    const out = new PdfDict();
    for (const [k, x] of v.map) {
      if (typeof k !== 'string') continue;
      out.set(k === 'Subtype' ? 'S' : k, this.pdfValue(x));
    }
    return out;
  }

  private pdfmarkPage(entries: Map<string, PsValue>, all: boolean): void {
    for (const [k, v] of entries) {
      if (k === 'CropBox' || k === 'TrimBox' || k === 'BleedBox' || k === 'ArtBox' || k === 'MediaBox' || k === 'Rotate') {
        const key = all ? -1 : this.pageCount;
        const list = this.pagePuts.get(key) ?? [];
        list.push([k, this.pdfValue(v)]);
        this.pagePuts.set(key, list);
      }
    }
  }

  private pdfmarkPut(target: PsValue, value: PsValue): void {
    if (!(target instanceof PsArray) || target.length !== 1 || !(target.store[target.start] instanceof PsName)) return;
    const name = (target.store[target.start] as PsName).name;
    if (!(value instanceof PsDict) && name !== 'Catalog') {
      const named = this.namedObjects.get(name);
      if (!named) return;
      if (named.value instanceof PdfStream) {
        const data = value instanceof PsString ? value.bytes : value instanceof PsFile ? value.readAll() : null;
        if (data) (named.chunks ??= []).push(data);
      }
      return;
    }
    const dict = value as PsDict;
    if (name === 'Catalog') {
      for (const [k, x] of dict.map) if (typeof k === 'string') this.catalogPuts.push([k, this.pdfValue(x)]);
    } else if (name === 'ThisPage' || name === 'PrevPage' || /^Page\d+$/.test(name)) {
      const index = name === 'ThisPage' ? this.pageCount : name === 'PrevPage' ? this.pageCount - 1 : Number(name.slice(4)) - 1;
      const list = this.pagePuts.get(index) ?? [];
      for (const [k, x] of dict.map) if (typeof k === 'string') list.push([k, this.pdfValue(x)]);
      this.pagePuts.set(index, list);
    } else if (name === 'DocInfo') {
      for (const [k, x] of dict.map) if (typeof k === 'string') this.docInfo.set(k, x);
    } else {
      const obj = this.namedObjects.get(name);
      if (obj) {
        const holder = obj.value instanceof PdfStream ? obj.value.dict : obj.value;
        if (holder instanceof PdfDict) for (const [k, x] of dict.map) if (typeof k === 'string') holder.set(k, this.pdfValue(x));
      }
    }
  }

  private readDocumentComments(head: string): void {
    const take = (key: string, tag: string): void => {
      const m = new RegExp(`^%%${tag}:\\s*(.+?)\\s*$`, 'm').exec(head);
      if (m && m[1] !== '(atend)') this.dscInfo.set(key, stringOf(m[1].replace(/^\((.*)\)$/, '$1')));
    };
    take('Title', 'Title');
    take('Creator', 'Creator');
    take('Author', 'For');
  }

  /** Pages whose text mostly runs some other way than across are turned, if the settings ask for that: page by page, or all by what most of them do. */
  private turnPages(pages: Array<{ dict: PdfDict }>): void {
    const mode = this.distiller.get('AutoRotatePages');
    if (!(mode instanceof PsName) || (mode.name !== 'PageByPage' && mode.name !== 'All')) return;
    const turnOf = (counts: number[]): number => counts.reduce((best, n, i) => (n > counts[best] ? i : best), 0);
    const total = [0, 0, 0, 0];
    for (const c of this.pageTurns) c.forEach((n, i) => (total[i] += n));
    const all = turnOf(total);
    pages.forEach((p, i) => {
      if (p.dict.has('Rotate')) return;
      const turn = mode.name === 'All' ? all : turnOf(this.pageTurns[i] ?? [1, 0, 0, 0]);
      if (turn) p.dict.set('Rotate', turn * 90);
    });
  }

  fontPolicy(name: string): { embed: boolean; subset: boolean; maxSubsetPercent: number } {
    const listOf = (key: string): Set<string> => {
      const v = this.distiller.get(key);
      const out = new Set<string>();
      if (v instanceof PsArray) for (const item of v.items()) if (item instanceof PsName) out.add(item.name);
      return out;
    };
    const plain = name.replace(/^[A-Z]{6}\+/, '');
    const embed = listOf('AlwaysEmbed').has(plain) || (this.distiller.get('EmbedAllFonts') !== false && !listOf('NeverEmbed').has(plain));
    return { embed, subset: this.distiller.get('SubsetFonts') !== false, maxSubsetPercent: numberIn(this.distiller.get('MaxSubsetPct')) ?? 100 };
  }

  missingFont(name: string, standIn: string): void {
    const policy = this.distiller.get('CannotEmbedFontPolicy');
    const kind = policy instanceof PsName ? policy.name : 'Warning';
    if (kind === 'Error') throw new PsError('invalidfont');
    if (kind !== 'OK') this.warn(`Font ${name} is not in the program or on this system, so ${standIn} stands in for it, and its widths are not the same`);
  }

  private finishDocument(): void {
    const doc = this.doc;
    for (const out of this.allOut) {
      if ('finish' in out) out.finish();
    }
    const tree = pagesOf(doc);
    const pageList = tree.list();
    const refOf = (index: number): PdfRef | null => pageList[index]?.ref ?? null;
    const resolvePages = (o: PdfObject): PdfObject => {
      if (o instanceof PdfDict) {
        if (o.has('FolioPageIndex')) return refOf(Number(o.get('FolioPageIndex'))) ?? (null as unknown as PdfObject);
        for (const [k, v] of o.map) o.set(k, resolvePages(v));
      } else if (Array.isArray(o)) o.forEach((x, i) => (o[i] = resolvePages(x)));
      return o;
    };
    const viewOf = (view: PsValue | null | undefined): PdfObject[] => (view instanceof PsArray ? (this.pdfValue(view) as PdfObject[]) : ([N('XYZ'), null, null, null] as unknown as PdfObject[]));
    const destOf = (page: number | undefined, view: PsValue | null | undefined): PdfObject[] | null => {
      const ref = page !== undefined ? refOf(page) : null;
      return ref ? [ref, ...viewOf(view)] : null;
    };
    // Named destinations.
    if (this.dests.size) {
      const names = doc.dictOf(doc.catalog.get('Dests')) ?? new PdfDict();
      for (const [name, d] of this.dests) {
        const dest = destOf(d.page, d.view);
        if (dest) names.set(name, dest);
      }
      doc.catalog.set('Dests', doc.alloc(names));
    }
    // Annotations.
    for (const [index, list] of this.annots) {
      const ref = refOf(index);
      if (!ref) continue;
      const page = pageList[index].dict;
      const refs: PdfObject[] = [];
      for (const a of list) {
        const d = a.get('FolioDest');
        if (d instanceof PdfDict) {
          a.delete('FolioDest');
          const target = refOf(Number(d.get('Page')));
          if (target) a.set('Dest', [target, ...((d.get('View') as PdfObject[]) ?? [N('Fit')])]);
        }
        const action = a.get('A');
        if (action instanceof PdfDict) resolvePages(action);
        refs.push(doc.alloc(a));
      }
      page.set('Annots', refs);
    }
    // Pages.
    for (const [index, puts] of this.pagePuts) {
      const targets = index < 0 ? pageList : pageList[index] ? [pageList[index]] : [];
      for (const p of targets) for (const [k, v] of puts) p.dict.set(k, resolvePages(v));
    }
    // Bookmarks: each says how many come under it.
    if (this.outlines.length) {
      let at = 0;
      const read = (count: number): OutlineItemSpec[] => {
        const list: OutlineItemSpec[] = [];
        for (let i = 0; i < count && at < this.outlines.length; i++) {
          const o = this.outlines[at++];
          const spec: OutlineItemSpec = { title: o.title };
          const dest = destOf(o.page, o.view);
          if (dest) spec.dest = dest as never;
          else if (o.dest) spec.dest = Str(o.dest) as never;
          if (o.action) spec.action = resolvePages(o.action) as PdfDict;
          if (o.count) {
            spec.children = read(Math.abs(o.count));
            spec.open = o.count > 0;
          }
          list.push(spec);
        }
        return list;
      };
      const all: OutlineItemSpec[] = [];
      while (at < this.outlines.length) all.push(...read(1));
      writeOutline(doc, all);
    }
    this.turnPages(pageList);
    const binding = this.distiller.get('Binding');
    if (binding instanceof PsName && binding.name === 'Right' && !doc.catalog.has('ViewerPreferences')) doc.catalog.set('ViewerPreferences', new PdfDict({ Direction: N('R2L') }));
    for (const [k, v] of this.catalogPuts) doc.catalog.set(k, resolvePages(v));
    if (this.openAction) {
      const dest = destOf(this.openAction.page, this.openAction.view);
      if (dest) doc.catalog.set('OpenAction', dest);
    }
    for (const named of this.namedObjects.values()) {
      this.closeNamedStream(named);
      if (named.value instanceof PdfDict) resolvePages(named.value);
      else if (Array.isArray(named.value)) {
        for (let i = 0; i < named.value.length; i++) if (named.value[i] === undefined) named.value[i] = null as unknown as PdfObject;
        resolvePages(named.value);
      }
    }
    if (this.articles.size) {
      const threads: PdfObject[] = [];
      for (const article of this.articles.values()) {
        const beads = article.beads.filter((b) => refOf(b.page));
        if (!beads.length) continue;
        const thread = new PdfDict({ Type: N('Thread'), I: article.info });
        const threadRef = doc.alloc(thread);
        const dicts = beads.map((b) => new PdfDict({ Type: N('Bead'), T: threadRef, P: refOf(b.page) as PdfObject, R: b.rect }));
        const refs = dicts.map((d) => doc.alloc(d));
        dicts.forEach((d, i) => {
          d.set('N', refs[(i + 1) % refs.length]);
          d.set('V', refs[(i - 1 + refs.length) % refs.length]);
        });
        thread.set('F', refs[0]);
        beads.forEach((b, i) => {
          const page = pageList[b.page].dict;
          const list = doc.resolve(page.get('B'));
          if (Array.isArray(list)) list.push(refs[i]);
          else page.set('B', [refs[i]]);
        });
        threads.push(threadRef);
      }
      if (threads.length) doc.catalog.set('Threads', threads);
    }
    const info = doc.info;
    if (this.distiller.get('ParseDSCCommentsForDocInfo') !== false && this.distiller.get('ParseDSCComments') !== false) {
      for (const [k, v] of this.dscInfo) if (!this.docInfo.has(k) && v instanceof PsString) info.set(k, textOrBytes(v.bytes));
    }
    for (const [k, v] of this.docInfo) {
      if (v instanceof PsString) info.set(k, textOrBytes(v.bytes));
      else if (v instanceof PsName) info.set(k, N(v.name));
    }
    info.set('Producer', Str('Folio Distiller'));
    const now = pdfDate();
    if (!info.has('CreationDate')) info.set('CreationDate', Str(now));
    if (!info.has('ModDate')) info.set('ModDate', Str(now));
  }

  // ---------------------------------------------------------------- operators

  private defineSystem(): void {
    const sys = this.system;
    const def = (name: string, fn: () => void): void => sys.set(name, new PsOperator(name, fn));
    sys.set('true', true);
    sys.set('false', false);
    sys.set('null', null);
    sys.set('systemdict', sys);
    sys.set('userdict', this.user);
    sys.set('globaldict', this.global);
    sys.set('errordict', this.errordict);
    sys.set('$error', this.dollarError);
    const statusdict = new PsDict(32);
    sys.set('statusdict', statusdict);
    sys.set('FontDirectory', this.fontDirectory);
    sys.set('GlobalFontDirectory', this.fontDirectory);
    sys.set('SharedFontDirectory', this.fontDirectory);
    sys.set('shareddict', this.global);
    sys.set('StandardEncoding', arrayOf(namesOfTable(standardTable())));
    sys.set('ISOLatin1Encoding', arrayOf(isoLatin1Names()));
    this.global.global = true;
    this.fontDirectory.global = true;
    this.defineErrors();
    this.defineStackAndMath(def);
    this.defineControl(def);
    this.defineComposites(def);
    this.defineFiles(def);
    this.defineGraphics(def);
    this.definePaths(def);
    this.defineColor(def);
    this.defineText(def);
    this.defineDevice(def);
    this.defineCompatibility(def, statusdict);
    this.defineFonts();
    sys.access = Access.ReadOnly;
  }

  private defineErrors(): void {
    const make = (name: string): PsOperator => new PsOperator(name, () => {
      const command = this.pop();
      const err = this.dollarError;
      err.set('newerror', true);
      err.set('errorname', literal(name));
      err.set('command', command);
      if (err.get('recordstacks') !== false) {
        err.set('ostack', arrayOf(this.s.slice(0, this.sp)));
        err.set('estack', arrayOf(this.es.map((f) => f.value)));
        err.set('dstack', arrayOf(this.dicts.slice()));
      }
      throw new PsStop();
    });
    for (const name of ERROR_NAMES) {
      if (name !== 'handleerror') this.errordict.set(name, make(name));
    }
    this.errordict.set('handleerror', new PsOperator('handleerror', () => {}));
    this.dollarError.set('newerror', false);
    this.dollarError.set('errorname', null);
    this.dollarError.set('command', null);
    this.dollarError.set('errorinfo', null);
    this.dollarError.set('ostack', null);
    this.dollarError.set('estack', null);
    this.dollarError.set('dstack', null);
    this.dollarError.set('binary', false);
    this.dollarError.set('recordstacks', true);
  }

  private defineStackAndMath(def: (name: string, fn: () => void) => void): void {
    def('pop', () => {
      if (this.sp <= 0) throw new PsError('stackunderflow');
      this.sp--;
    });
    def('exch', () => {
      if (this.sp < 2) throw new PsError('stackunderflow');
      const t = this.s;
      const a = t[this.sp - 1];
      t[this.sp - 1] = t[this.sp - 2];
      t[this.sp - 2] = a;
    });
    def('dup', () => {
      if (this.sp < 1) throw new PsError('stackunderflow');
      this.push(this.s[this.sp - 1]);
    });
    def('clear', () => {
      this.sp = 0;
    });
    def('count', () => this.push(this.sp));
    def('mark', () => this.push(MARK));
    def('[', () => this.push(MARK));
    def('<<', () => this.push(MARK));
    def('copy', () => {
      const top = this.pop();
      if (typeof top === 'number' && Number.isInteger(top)) {
        const n = top;
        if (n < 0 || n > this.sp) throw new PsError(n < 0 ? 'rangecheck' : 'stackunderflow');
        while (this.sp + n >= this.s.length) this.growStack();
        for (let i = 0; i < n; i++) this.s[this.sp + i] = this.s[this.sp - n + i];
        this.sp += n;
      } else if (top instanceof PsArray) {
        const src = this.array();
        if (src.length > top.length) throw new PsError('rangecheck');
        for (let i = 0; i < src.length; i++) this.arrayPut(top, i, src.store[src.start + i]);
        this.push(top.view(0, src.length));
      } else if (top instanceof PsDict) {
        const src = this.dict();
        for (const [k, v] of src.map) this.dictPut(top, k, v);
        this.push(top);
      } else if (top instanceof PsString) {
        const src = this.string();
        if (src.bytes.length > top.bytes.length) throw new PsError('rangecheck');
        top.bytes.set(src.bytes);
        this.push(new PsString(top.bytes.subarray(0, src.bytes.length)));
      } else if (top instanceof PsGStateValue) {
        const src = this.pop();
        if (!(src instanceof PsGStateValue)) throw new PsError('typecheck');
        top.state = src.state;
        this.push(top);
      } else throw new PsError('typecheck');
    });
    def('index', () => {
      const n = this.int();
      if (n < 0 || n >= this.sp) throw new PsError(n < 0 ? 'rangecheck' : 'stackunderflow');
      this.push(this.s[this.sp - 1 - n]);
    });
    def('roll', () => {
      const j = this.int();
      const n = this.int();
      if (n < 0) throw new PsError('rangecheck');
      if (n > this.sp) throw new PsError('stackunderflow');
      if (n === 0) return;
      const k = ((j % n) + n) % n;
      if (k === 0) return;
      const t = this.s;
      const start = this.sp - n;
      const part = t.slice(start, this.sp);
      for (let i = 0; i < n; i++) t[start + ((i + k) % n)] = part[i];
    });
    const markAt = (): number => {
      for (let i = this.sp - 1; i >= 0; i--) if (this.s[i] === MARK) return i;
      throw new PsError('unmatchedmark');
    };
    def('cleartomark', () => {
      this.sp = markAt();
    });
    def('counttomark', () => this.push(this.sp - 1 - markAt()));
    def(']', () => {
      const at = markAt();
      const items = this.s.slice(at + 1, this.sp);
      this.sp = at;
      this.push(this.newArray(items));
    });
    def('>>', () => {
      const at = markAt();
      if ((this.sp - at - 1) % 2) throw new PsError('rangecheck');
      const d = this.newDict((this.sp - at - 1) / 2);
      for (let i = at + 1; i < this.sp; i += 2) d.map.set(keyOf(this.s[i]), this.s[i + 1]);
      this.sp = at;
      this.push(d);
    });
    // Integers stay integers while they fit. Reals are of 32 bits, as the language has them.
    const bad = (): never => {
      throw new PsError('typecheck');
    };
    const inRange = (v: number): boolean => v >= -2147483648 && v <= 2147483647;
    const checked = (v: number): number | PsReal => {
      if (!Number.isFinite(v)) throw new PsError('undefinedresult');
      return real(v);
    };
    /** add, sub and mul: an integer if both were and it fits, otherwise a real. */
    const arithmetic = (name: string, f: (a: number, b: number) => number): void => def(name, () => {
      if (this.sp < 2) throw new PsError('stackunderflow');
      const b = this.s[--this.sp];
      const a = this.s[--this.sp];
      const x = typeof a === 'number' ? a : a instanceof PsReal ? a.value : bad();
      const y = typeof b === 'number' ? b : b instanceof PsReal ? b.value : bad();
      const r = f(x, y);
      if (typeof a === 'number' && typeof b === 'number' && Number.isInteger(x) && Number.isInteger(y) && inRange(r)) this.s[this.sp++] = r;
      else this.s[this.sp++] = checked(r);
    });
    arithmetic('add', (a, b) => a + b);
    arithmetic('sub', (a, b) => a - b);
    arithmetic('mul', (a, b) => a * b);
    /** Those whose answer is always a real. */
    const realOf1 = (name: string, f: (a: number) => number): void => def(name, () => this.push(checked(f(this.num()))));
    const realOf2 = (name: string, f: (a: number, b: number) => number): void => def(name, () => {
      const b = this.num();
      const a = this.num();
      this.push(checked(f(a, b)));
    });
    realOf2('div', (a, b) => {
      if (b === 0) throw new PsError('undefinedresult');
      return a / b;
    });
    realOf2('exp', (a, b) => {
      const v = a ** b;
      if (Number.isNaN(v)) throw new PsError('undefinedresult');
      return v;
    });
    realOf2('atan', (a, b) => {
      if (a === 0 && b === 0) throw new PsError('undefinedresult');
      const v = (Math.atan2(a, b) * 180) / Math.PI;
      return v < 0 ? v + 360 : v;
    });
    realOf1('sqrt', (a) => {
      if (a < 0) throw new PsError('rangecheck');
      return Math.sqrt(a);
    });
    const degrees = (f: (r: number) => number) => (a: number): number => {
      // Whole quarters come out exact, as programs that compare them expect.
      const q = ((a % 360) + 360) % 360;
      if (q === 0) return f === Math.sin ? 0 : 1;
      if (q === 90) return f === Math.sin ? 1 : 0;
      if (q === 180) return f === Math.sin ? 0 : -1;
      if (q === 270) return f === Math.sin ? -1 : 0;
      return f((a * Math.PI) / 180);
    };
    realOf1('sin', degrees(Math.sin));
    realOf1('cos', degrees(Math.cos));
    realOf1('ln', (a) => {
      if (a <= 0) throw new PsError('rangecheck');
      return Math.log(a);
    });
    realOf1('log', (a) => {
      if (a <= 0) throw new PsError('rangecheck');
      return Math.log10(a);
    });
    /** Integers only. */
    const integerOf2 = (name: string, f: (a: number, b: number) => number): void => def(name, () => {
      const b = this.int();
      const a = this.int();
      this.push(f(a, b));
    });
    integerOf2('idiv', (a, b) => {
      if (b === 0) throw new PsError('undefinedresult');
      return Math.trunc(a / b) | 0;
    });
    integerOf2('mod', (a, b) => {
      if (b === 0) throw new PsError('undefinedresult');
      return a % b;
    });
    integerOf2('bitshift', (a, b) => (b >= 32 || b <= -32 ? 0 : b >= 0 ? a << b : a >>> -b) | 0);
    /** Those that keep the kind they were given. */
    const sameKind = (name: string, f: (a: number) => number): void => def(name, () => {
      if (this.sp < 1) throw new PsError('stackunderflow');
      const a = this.s[--this.sp];
      if (typeof a === 'number' && Number.isInteger(a)) {
        const r = f(a);
        this.push(inRange(r) ? r : real(r));
      } else {
        const x = typeof a === 'number' ? a : a instanceof PsReal ? a.value : bad();
        this.push(real(f(x)));
      }
    });
    sameKind('neg', (a) => (a === 0 ? 0 : -a));
    sameKind('abs', Math.abs);
    sameKind('round', (a) => Math.floor(a + 0.5));
    sameKind('floor', Math.floor);
    sameKind('ceiling', Math.ceil);
    sameKind('truncate', Math.trunc);
    let seed = 1;
    def('rand', () => {
      seed = (seed * 16807) % 2147483647;
      this.push(seed);
    });
    def('srand', () => {
      seed = this.int() || 1;
    });
    def('rrand', () => this.push(seed));
    const eq = (a: PsValue, b: PsValue): boolean => {
      if (a === b) return true;
      const x = numberIn(a);
      if (x !== undefined) return x === numberIn(b);
      if ((a instanceof PsName || a instanceof PsString) && (b instanceof PsName || b instanceof PsString)) {
        return (a instanceof PsName ? a.name : a.text) === (b instanceof PsName ? b.name : b.text);
      }
      if (a instanceof PsArray && b instanceof PsArray) return a.store === b.store && a.start === b.start && a.length === b.length;
      if (a instanceof PsExecFile || b instanceof PsExecFile) return (a instanceof PsExecFile ? a.file : a) === (b instanceof PsExecFile ? b.file : b);
      return false;
    };
    def('eq', () => {
      const b = this.pop();
      const a = this.pop();
      this.push(eq(a, b));
    });
    def('ne', () => {
      const b = this.pop();
      const a = this.pop();
      this.push(!eq(a, b));
    });
    const cmp = (name: string, f: (x: number) => boolean): void => def(name, () => {
      const b = this.pop();
      const a = this.pop();
      const x = numberIn(a);
      const y = numberIn(b);
      if (x !== undefined && y !== undefined) this.push(f(x - y));
      else if (a instanceof PsString && b instanceof PsString) {
        const x = a.text;
        const y = b.text;
        this.push(f(x < y ? -1 : x > y ? 1 : 0));
      } else throw new PsError('typecheck');
    });
    cmp('gt', (x) => x > 0);
    cmp('ge', (x) => x >= 0);
    cmp('lt', (x) => x < 0);
    cmp('le', (x) => x <= 0);
    const logic = (name: string, b: (x: boolean, y: boolean) => boolean, n: (x: number, y: number) => number): void => def(name, () => {
      const y = this.pop();
      const x = this.pop();
      if (typeof x === 'boolean' && typeof y === 'boolean') this.push(b(x, y));
      else if (typeof x === 'number' && typeof y === 'number' && Number.isInteger(x) && Number.isInteger(y)) this.push(n(x, y));
      else throw new PsError('typecheck');
    });
    logic('and', (x, y) => x && y, (x, y) => x & y);
    logic('or', (x, y) => x || y, (x, y) => x | y);
    logic('xor', (x, y) => x !== y, (x, y) => x ^ y);
    def('not', () => {
      const v = this.pop();
      if (typeof v === 'boolean') this.push(!v);
      else if (typeof v === 'number' && Number.isInteger(v)) this.push(~v);
      else throw new PsError('typecheck');
    });
  }

  private defineControl(def: (name: string, fn: () => void) => void): void {
    def('exec', () => {
      if (this.sp <= 0) throw new PsError('stackunderflow');
      this.execOne(this.s[--this.sp]);
    });
    def('if', () => {
      const p = this.pop();
      if (!(p instanceof PsArray)) throw new PsError('typecheck');
      if (this.bool()) this.execOne(p);
    });
    def('ifelse', () => {
      const q = this.pop();
      const p = this.pop();
      if (!(p instanceof PsArray) || !(q instanceof PsArray)) throw new PsError('typecheck');
      this.execOne(this.bool() ? p : q);
    });
    def('for', () => {
      const p = this.pop();
      const limit = this.num();
      const stepValue = this.pop();
      const startValue = this.pop();
      const step = numberIn(stepValue);
      const start = numberIn(startValue);
      if (step === undefined || start === undefined) throw new PsError('typecheck');
      const f = new Frame(FrameKind.For);
      f.whole = typeof stepValue === 'number' && typeof startValue === 'number' && Number.isInteger(step) && Number.isInteger(start);
      f.a = start;
      f.b = step;
      f.c = limit;
      f.proc = p;
      this.pushFrame(f);
    });
    def('repeat', () => {
      const p = this.pop();
      const n = this.int();
      if (n < 0) throw new PsError('rangecheck');
      const f = new Frame(FrameKind.Repeat);
      f.a = n;
      f.proc = p;
      this.pushFrame(f);
    });
    def('loop', () => {
      const f = new Frame(FrameKind.Loop);
      f.proc = this.pop();
      this.pushFrame(f);
    });
    def('exit', () => {
      if (!this.unwindToLoop()) throw new PsExit();
    });
    def('stop', () => {
      if (!this.unwindToStopped()) throw new PsStop();
    });
    def('stopped', () => {
      const p = this.pop();
      this.pushFrame(new Frame(FrameKind.Stopped));
      this.execOne(p);
    });
    def('quit', () => {
      throw new PsQuit();
    });
    def('start', () => {});
    def('countexecstack', () => this.push(this.es.length + 1));
    def('execstack', () => {
      const a = this.array();
      if (a.length < this.es.length) throw new PsError('rangecheck');
      this.es.forEach((f, i) => this.arrayPut(a, i, f.value));
      this.push(a.view(0, this.es.length));
    });
    def('forall', () => {
      const p = this.pop();
      const v = this.pop();
      if (v instanceof PsArray) {
        const f = new Frame(FrameKind.ForallArray);
        f.array = v;
        f.i = v.start;
        f.end = v.start + v.length;
        f.proc = p;
        this.pushFrame(f);
      } else if (v instanceof PsDict) {
        const f = new Frame(FrameKind.ForallDict);
        f.list = [...v.map];
        f.proc = p;
        this.pushFrame(f);
      } else if (v instanceof PsString) {
        const f = new Frame(FrameKind.ForallString);
        f.bytes = v.bytes;
        f.end = v.bytes.length;
        f.proc = p;
        this.pushFrame(f);
      } else throw new PsError('typecheck');
    });
    def('type', () => {
      const v = this.pop();
      let t = 'nulltype';
      if (typeof v === 'number') t = Number.isInteger(v) ? 'integertype' : 'realtype';
      else if (v instanceof PsReal) t = 'realtype';
      else if (typeof v === 'boolean') t = 'booleantype';
      else if (v instanceof PsName) t = 'nametype';
      else if (v instanceof PsString) t = 'stringtype';
      else if (v instanceof PsArray) t = v.exec ? 'arraytype' : 'arraytype';
      else if (v instanceof PsDict) t = 'dicttype';
      else if (v instanceof PsOperator) t = 'operatortype';
      else if (v instanceof PsFile || v instanceof PsExecFile) t = 'filetype';
      else if (v === MARK) t = 'marktype';
      else if (v instanceof PsSave) t = 'savetype';
      else if (v instanceof PsFontId) t = 'fonttype';
      else if (v instanceof PsGStateValue) t = 'gstatetype';
      this.push(this.scanContext.execName(t));
    });
    const parsed = (v: PsString): number => {
      const t = scan(new BytesFile(v.bytes), this.scanContext);
      const n = numberIn(t);
      if (n === undefined) throw new PsError('typecheck');
      return n;
    };
    def('cvi', () => {
      const v = this.pop();
      const n = v instanceof PsString ? parsed(v) : numberIn(v);
      if (n === undefined) throw new PsError('typecheck');
      if (n < -2147483649 || n > 2147483648) throw new PsError('rangecheck');
      this.push(Math.trunc(n) || 0);
    });
    def('cvr', () => {
      const v = this.pop();
      const n = v instanceof PsString ? parsed(v) : numberIn(v);
      if (n === undefined) throw new PsError('typecheck');
      this.pushReal(n);
    });
    def('cvn', () => {
      const v = this.string();
      this.push(v.exec ? this.scanContext.execName(v.text) : literal(v.text));
    });
    def('cvs', () => {
      const buf = this.string();
      const v = this.pop();
      const b = latin1(cvsText(v));
      if (b.length > buf.bytes.length) throw new PsError('rangecheck');
      buf.bytes.set(b);
      this.push(new PsString(buf.bytes.subarray(0, b.length)));
    });
    def('cvrs', () => {
      const buf = this.string();
      const radix = this.int();
      const v = this.num();
      if (radix < 2 || radix > 36) throw new PsError('rangecheck');
      const text = radix === 10 ? cvsText(v) : (Math.trunc(v) >>> 0).toString(radix).toUpperCase();
      const b = latin1(text);
      if (b.length > buf.bytes.length) throw new PsError('rangecheck');
      buf.bytes.set(b);
      this.push(new PsString(buf.bytes.subarray(0, b.length)));
    });
    def('cvx', () => {
      const v = this.pop();
      if (v instanceof PsName) this.push(this.scanContext.execName(v.name));
      else if (v instanceof PsArray) this.push(new PsArray(v.store, v.start, v.length, true, v.access));
      else if (v instanceof PsString) this.push(new PsString(v.bytes, true, v.access));
      else if (v instanceof PsFile) this.push(new PsExecFile(v));
      else this.push(v);
    });
    def('cvlit', () => {
      const v = this.pop();
      if (v instanceof PsName) this.push(literal(v.name));
      else if (v instanceof PsArray) this.push(new PsArray(v.store, v.start, v.length, false, v.access));
      else if (v instanceof PsString) this.push(new PsString(v.bytes, false, v.access));
      else if (v instanceof PsExecFile) this.push(v.file);
      else this.push(v);
    });
    def('xcheck', () => {
      const v = this.pop();
      this.push(((v instanceof PsName || v instanceof PsArray || v instanceof PsString) && v.exec) || v instanceof PsOperator || v instanceof PsExecFile);
    });
    const access = (name: string, level: Access): void => def(name, () => {
      const v = this.pop();
      if (v instanceof PsArray) this.push(new PsArray(v.store, v.start, v.length, v.exec, Math.max(v.access, level)));
      else if (v instanceof PsString) this.push(new PsString(v.bytes, v.exec, Math.max(v.access, level)));
      else if (v instanceof PsDict) {
        v.access = Math.max(v.access, level);
        this.push(v);
      } else if (v instanceof PsFile || v instanceof PsExecFile) this.push(v);
      else throw new PsError('typecheck');
    });
    access('readonly', Access.ReadOnly);
    access('executeonly', Access.ExecuteOnly);
    access('noaccess', Access.None);
    def('rcheck', () => {
      const v = this.pop();
      if (v instanceof PsArray || v instanceof PsString || v instanceof PsDict) this.push(v.access < Access.ExecuteOnly);
      else if (v instanceof PsFile || v instanceof PsExecFile) this.push(true);
      else throw new PsError('typecheck');
    });
    def('wcheck', () => {
      const v = this.pop();
      if (v instanceof PsArray || v instanceof PsString || v instanceof PsDict) this.push(v.access === Access.Unlimited);
      else if (v instanceof PsFile || v instanceof PsExecFile) this.push((v instanceof PsExecFile ? v.file : v).writable);
      else throw new PsError('typecheck');
    });
    const bindProc = (p: PsArray, seen: Set<Store>): void => {
      if (seen.has(p.store)) return;
      seen.add(p.store);
      for (let i = p.start; i < p.start + p.length; i++) {
        const item = p.store[i];
        if (item instanceof PsName && item.exec) {
          const v = this.lookup(item.name);
          if (v instanceof PsOperator) p.store[i] = v;
        } else if (item instanceof PsArray && item.exec && item.access === Access.Unlimited) {
          // A procedure inside one being bound ends up read-only, which is what keeps a later bind from going into it again.
          bindProc(item, seen);
          p.store[i] = new PsArray(item.store, item.start, item.length, true, Access.ReadOnly);
        }
      }
    };
    def('bind', () => {
      const v = this.pop();
      if (!(v instanceof PsArray)) throw new PsError('typecheck');
      if (v.access === Access.Unlimited) bindProc(v, new Set());
      this.push(v);
    });
    def('save', () => this.push(this.doSave()));
    def('restore', () => {
      const v = this.pop();
      if (!(v instanceof PsSave)) throw new PsError('typecheck');
      this.doRestore(v);
    });
    def('setglobal', () => {
      this.globalMode = this.bool();
    });
    def('currentglobal', () => this.push(this.globalMode));
    def('gcheck', () => {
      const v = this.pop();
      if (v instanceof PsDict) this.push(v.global);
      else if (v instanceof PsArray) this.push(!!v.store.global);
      else if (v instanceof PsFile || v instanceof PsString || v instanceof PsExecFile) this.push(false);
      else this.push(true);
    });
    def('scheck', () => {
      this.pop();
      this.push(false);
    });
    def('setshared', () => {
      this.globalMode = this.bool();
    });
    def('currentshared', () => this.push(this.globalMode));
    def('vmstatus', () => {
      this.push(this.saveDepth);
      this.push(0);
      this.push(1 << 30);
    });
    def('vmreclaim', () => void this.int());
    def('setvmthreshold', () => void this.int());
    def('languagelevel', () => this.push(3));
    def('version', () => this.push(stringOf('3010')));
    def('product', () => this.push(stringOf('Folio Distiller')));
    def('revision', () => this.push(1));
    def('serialnumber', () => this.push(0));
    def('usertime', () => this.push(Math.floor(this.ops / 1000)));
    def('realtime', () => this.push(Date.now() % 2147483647));
    def('setpacking', () => void this.bool());
    def('currentpacking', () => this.push(false));
    def('packedarray', () => {
      const n = this.int();
      if (n < 0 || n > this.sp) throw new PsError('rangecheck');
      const items = this.s.slice(this.sp - n, this.sp);
      this.sp -= n;
      const a = this.newArray(items);
      a.access = Access.ReadOnly;
      this.push(a);
    });
    def('setobjectformat', () => {
      const n = this.int();
      if (n < 0 || n > 4) throw new PsError('rangecheck');
      this.objectFormat = n;
    });
    def('currentobjectformat', () => this.push(this.objectFormat));
    const params = (setter: string, getter: string, values: Record<string, PsValue>): void => {
      const held = new PsDict(16);
      for (const [k, v] of Object.entries(values)) held.set(k, v);
      def(setter, () => {
        for (const [k, v] of this.dict().map) held.map.set(k, v);
      });
      def(getter, () => {
        const d = this.newDict(held.map.size);
        for (const [k, v] of held.map) d.map.set(k, v);
        this.push(d);
      });
    };
    params('setuserparams', 'currentuserparams', { MaxFontItem: 12500, MinFontCompress: 4000, MaxUPathItem: 5000, MaxFormItem: 100000, MaxPatternItem: 200000, MaxScreenItem: 200000, MaxOpStack: 500, MaxDictStack: 20, MaxExecStack: 250, MaxLocalVM: 2147483647, VMReclaim: 0, VMThreshold: 2147483647, JobName: stringOf(''), AccurateScreens: false, HalftoneMode: 0, IdiomRecognition: false });
    params('setsystemparams', 'currentsystemparams', { MaxFontCache: 2147483647, CurFontCache: 0, MaxOutlineCache: 2147483647, CurOutlineCache: 0, MaxUPathCache: 2147483647, CurUPathCache: 0, MaxFormCache: 2147483647, CurFormCache: 0, MaxPatternCache: 2147483647, CurPatternCache: 0, MaxScreenStorage: 2147483647, CurScreenStorage: 0, MaxDisplayList: 2147483647, CurDisplayList: 0, MaxSourceList: 2147483647, CurSourceList: 0, BuildTime: 0, ByteOrder: false, RealFormat: stringOf('IEEE'), SystemParamsPassword: stringOf(''), StartJobPassword: stringOf('') });
    def('setdevparams', () => {
      this.dict();
      this.pop();
    });
    def('currentdevparams', () => {
      this.pop();
      this.push(this.newDict());
    });
    def('cachestatus', () => {
      for (let i = 0; i < 7; i++) this.push(0);
    });
    def('setcachelimit', () => void this.int());
    def('setcacheparams', () => {
      for (let i = this.sp - 1; i >= 0; i--) {
        if (this.s[i] === MARK) {
          this.sp = i;
          return;
        }
      }
    });
    def('currentcacheparams', () => {
      this.push(MARK);
      this.push(0);
      this.push(0);
    });
    def('ucachestatus', () => {
      this.push(MARK);
      for (let i = 0; i < 5; i++) this.push(0);
    });
    def('setucacheparams', () => {
      for (let i = this.sp - 1; i >= 0; i--) {
        if (this.s[i] === MARK) {
          this.sp = i;
          return;
        }
      }
    });
    def('prompt', () => {});
    def('echo', () => void this.bool());
    def('executive', () => {});
    def('startjob', () => {
      this.pop();
      this.bool();
      this.push(true);
    });
    def('defineuserobject', () => {
      const v = this.pop();
      const index = this.int();
      const table = this.user.get('UserObjects');
      let a = table instanceof PsArray ? table : null;
      if (!a || a.length <= index) {
        const items: PsValue[] = a ? a.items() : [];
        while (items.length <= index) items.push(null);
        a = this.newArray(items);
        this.dictPut(this.user, 'UserObjects', a);
      }
      this.arrayPut(a, index, v);
    });
    def('execuserobject', () => {
      const index = this.int();
      const table = this.user.get('UserObjects');
      if (!(table instanceof PsArray) || index >= table.length) throw new PsError('rangecheck');
      this.exec(table.store[table.start + index]);
    });
    def('undefineuserobject', () => {
      const index = this.int();
      const table = this.user.get('UserObjects');
      if (table instanceof PsArray && index < table.length) this.arrayPut(table, index, null);
    });
  }

  private defineComposites(def: (name: string, fn: () => void) => void): void {
    def('length', () => {
      const v = this.pop();
      if (v instanceof PsArray) this.push(v.length);
      else if (v instanceof PsString) this.push(v.bytes.length);
      else if (v instanceof PsDict) this.push(v.map.size);
      else if (v instanceof PsName) this.push(v.name.length);
      else throw new PsError('typecheck');
    });
    def('maxlength', () => {
      const v = this.dict();
      this.push(Math.max(v.capacity, v.map.size));
    });
    def('get', () => {
      const k = this.pop();
      const v = this.pop();
      if (v instanceof PsArray) {
        if (typeof k !== 'number' || !Number.isInteger(k)) throw new PsError('typecheck');
        if (k < 0 || k >= v.length) throw new PsError('rangecheck');
        const got = v.store[v.start + k];
        this.push(got === undefined ? null : got);
      } else if (v instanceof PsString) {
        if (typeof k !== 'number' || !Number.isInteger(k)) throw new PsError('typecheck');
        if (k < 0 || k >= v.bytes.length) throw new PsError('rangecheck');
        this.push(v.bytes[k]);
      } else if (v instanceof PsDict) {
        const got = v.map.get(keyOf(k));
        if (got === undefined) throw new PsError('undefined');
        this.push(got);
      } else throw new PsError('typecheck');
    });
    def('put', () => {
      const val = this.pop();
      const k = this.pop();
      const v = this.pop();
      if (v instanceof PsArray) {
        if (typeof k !== 'number' || !Number.isInteger(k)) throw new PsError('typecheck');
        if (k < 0 || k >= v.length) throw new PsError('rangecheck');
        this.arrayPut(v, k, val);
      } else if (v instanceof PsString) {
        if (v.access !== Access.Unlimited) throw new PsError('invalidaccess');
        if (typeof k !== 'number' || typeof val !== 'number' || !Number.isInteger(k) || !Number.isInteger(val)) throw new PsError('typecheck');
        if (k < 0 || k >= v.bytes.length) throw new PsError('rangecheck');
        if (val < 0 || val > 255) throw new PsError('rangecheck');
        v.bytes[k] = val;
      } else if (v instanceof PsDict) this.dictPut(v, keyOf(k), val);
      else throw new PsError('typecheck');
    });
    def('getinterval', () => {
      const n = this.int();
      const i = this.int();
      const v = this.pop();
      if (v instanceof PsArray) {
        if (i < 0 || n < 0 || i + n > v.length) throw new PsError('rangecheck');
        this.push(v.view(i, n));
      } else if (v instanceof PsString) {
        if (i < 0 || n < 0 || i + n > v.bytes.length) throw new PsError('rangecheck');
        this.push(new PsString(v.bytes.subarray(i, i + n), v.exec, v.access));
      } else throw new PsError('typecheck');
    });
    def('putinterval', () => {
      const src = this.pop();
      const i = this.int();
      const v = this.pop();
      if (v instanceof PsArray && src instanceof PsArray) {
        if (i < 0 || i + src.length > v.length) throw new PsError('rangecheck');
        for (let k = 0; k < src.length; k++) this.arrayPut(v, i + k, src.store[src.start + k]);
      } else if (v instanceof PsString && src instanceof PsString) {
        if (v.access !== Access.Unlimited) throw new PsError('invalidaccess');
        if (i < 0 || i + src.bytes.length > v.bytes.length) throw new PsError('rangecheck');
        v.bytes.set(src.bytes, i);
      } else throw new PsError('typecheck');
    });
    def('string', () => {
      const n = this.int();
      if (n < 0) throw new PsError('rangecheck');
      if (n > MAX_STRING) throw new PsError('limitcheck');
      this.push(new PsString(new Uint8Array(n)));
    });
    def('array', () => {
      const n = this.int();
      if (n < 0) throw new PsError('rangecheck');
      if (n > MAX_ARRAY) throw new PsError('limitcheck');
      this.push(this.newArray(new Array(n).fill(null)));
    });
    def('aload', () => {
      const a = this.array();
      while (this.sp + a.length + 1 >= this.s.length) this.growStack();
      for (let i = 0; i < a.length; i++) this.s[this.sp++] = a.store[a.start + i];
      this.s[this.sp++] = a;
    });
    def('astore', () => {
      const a = this.array();
      if (a.length > this.sp) throw new PsError('stackunderflow');
      for (let i = 0; i < a.length; i++) this.arrayPut(a, i, this.s[this.sp - a.length + i]);
      this.sp -= a.length;
      this.push(a);
    });
    def('dict', () => {
      const n = this.int();
      if (n < 0) throw new PsError('rangecheck');
      this.push(this.newDict(n));
    });
    def('begin', () => {
      if (this.dicts.length >= 4096) throw new PsError('dictstackoverflow');
      this.dicts.push(this.dict());
    });
    def('end', () => {
      if (this.dicts.length <= 3) throw new PsError('dictstackunderflow');
      this.dicts.pop();
    });
    def('def', () => {
      const v = this.pop();
      const k = this.pop();
      this.dictPut(this.dicts[this.dicts.length - 1], keyOf(k), v);
    });
    def('load', () => {
      const k = this.pop();
      const key = keyOf(k);
      for (let i = this.dicts.length - 1; i >= 0; i--) {
        const v = this.dicts[i].map.get(key);
        if (v !== undefined) {
          this.push(v);
          return;
        }
      }
      throw new PsError('undefined');
    });
    def('where', () => {
      const key = keyOf(this.pop());
      for (let i = this.dicts.length - 1; i >= 0; i--) {
        if (this.dicts[i].map.has(key)) {
          this.push(this.dicts[i]);
          this.push(true);
          return;
        }
      }
      this.push(false);
    });
    def('known', () => {
      const key = keyOf(this.pop());
      this.push(this.dict().map.has(key));
    });
    def('undef', () => {
      const key = keyOf(this.pop());
      const d = this.dict();
      if (d.access !== Access.Unlimited) throw new PsError('invalidaccess');
      if (!d.global && d.level < this.saveDepth && d.snap !== this.saveId) {
        this.journal.push({ dict: d, map: new Map(d.map), prevSnap: d.snap, id: this.saveId });
        d.snap = this.saveId;
      }
      d.map.delete(key);
    });
    def('store', () => {
      const v = this.pop();
      const key = keyOf(this.pop());
      for (let i = this.dicts.length - 1; i >= 0; i--) {
        if (this.dicts[i].map.has(key)) {
          this.dictPut(this.dicts[i], key, v);
          return;
        }
      }
      this.dictPut(this.dicts[this.dicts.length - 1], key, v);
    });
    def('currentdict', () => this.push(this.dicts[this.dicts.length - 1]));
    def('countdictstack', () => this.push(this.dicts.length));
    def('dictstack', () => {
      const a = this.array();
      if (a.length < this.dicts.length) throw new PsError('rangecheck');
      this.dicts.forEach((d, i) => this.arrayPut(a, i, d));
      this.push(a.view(0, this.dicts.length));
    });
    def('cleardictstack', () => {
      this.dicts.length = 3;
    });
    def('search', () => {
      const seek = this.string();
      const v = this.string();
      const at = indexOfBytes(v.bytes, seek.bytes);
      if (at < 0) {
        this.push(v);
        this.push(false);
      } else {
        this.push(new PsString(v.bytes.subarray(at + seek.bytes.length)));
        this.push(new PsString(v.bytes.subarray(at, at + seek.bytes.length)));
        this.push(new PsString(v.bytes.subarray(0, at)));
        this.push(true);
      }
    });
    def('anchorsearch', () => {
      const seek = this.string();
      const v = this.string();
      let same = seek.bytes.length <= v.bytes.length;
      for (let i = 0; same && i < seek.bytes.length; i++) same = v.bytes[i] === seek.bytes[i];
      if (same) {
        this.push(new PsString(v.bytes.subarray(seek.bytes.length)));
        this.push(new PsString(v.bytes.subarray(0, seek.bytes.length)));
        this.push(true);
      } else {
        this.push(v);
        this.push(false);
      }
    });
    def('token', () => {
      const v = this.pop();
      if (v instanceof PsString) {
        const f = new BytesFile(v.bytes);
        const t = scan(f, this.scanContext);
        if (t === undefined) {
          this.push(false);
          return;
        }
        this.push(new PsString(v.bytes.subarray(f.pos)));
        this.push(t);
        this.push(true);
      } else if (v instanceof PsFile || v instanceof PsExecFile) {
        const t = scan(v instanceof PsExecFile ? v.file : v, this.scanContext);
        if (t === undefined) this.push(false);
        else {
          this.push(t);
          this.push(true);
        }
      } else throw new PsError('typecheck');
    });
  }

  private readonly memoryFiles = new Map<string, Uint8Array>();
  private readonly stdout = new SinkFile();

  private defineFiles(def: (name: string, fn: () => void) => void): void {
    this.stdout.write = (b: Uint8Array) => {
      this.print(String.fromCharCode(...b.subarray(0, 4096)));
    };
    def('currentfile', () => {
      this.push(this.currentFile() ?? new BytesFile(new Uint8Array(0)));
    });
    def('file', () => {
      const mode = this.string().text;
      const name = this.string().text;
      if (name === '%stdin') {
        this.push(this.main);
        return;
      }
      if (name === '%stdout' || name === '%stderr') {
        this.push(this.stdout);
        return;
      }
      if (name === '%lineedit' || name === '%statementedit') throw new PsError('undefinedfilename');
      if (/^r/.test(mode)) {
        const known = this.memoryFiles.get(name);
        if (!known) throw new PsError(name.includes('%') ? 'invalidfileaccess' : 'undefinedfilename');
        this.push(new BytesFile(known));
        return;
      }
      if (/^[wa]/.test(mode)) {
        const prior = mode.startsWith('a') ? this.memoryFiles.get(name) : undefined;
        const sink = new SinkFile((data) => this.memoryFiles.set(name, prior ? joinBytes([prior, data]) : data));
        this.push(sink);
        return;
      }
      throw new PsError('invalidfileaccess');
    });
    def('deletefile', () => {
      const name = this.string().text;
      if (!this.memoryFiles.delete(name)) throw new PsError('undefinedfilename');
    });
    def('renamefile', () => {
      const to = this.string().text;
      const from = this.string().text;
      const data = this.memoryFiles.get(from);
      if (!data) throw new PsError('undefinedfilename');
      this.memoryFiles.delete(from);
      this.memoryFiles.set(to, data);
    });
    def('filenameforall', () => {
      this.string();
      this.pop();
      this.string();
    });
    def('status', () => {
      const v = this.pop();
      if (v instanceof PsFile || v instanceof PsExecFile) {
        this.push(!(v instanceof PsExecFile ? v.file : v).closed);
        return;
      }
      if (!(v instanceof PsString)) throw new PsError('typecheck');
      const known = this.memoryFiles.get(v.text);
      if (!known) {
        this.push(false);
        return;
      }
      this.push(1);
      this.push(known.length);
      this.push(0);
      this.push(0);
      this.push(true);
    });
    def('run', () => {
      const name = this.string().text;
      const known = this.memoryFiles.get(name);
      if (!known) throw new PsError('undefinedfilename');
      this.pushFile(new BytesFile(known));
    });
    def('RunFile', () => {
      this.string();
      throw new PsError('invalidfileaccess');
    });
    def('filter', () => this.opFilter());
    def('eexec', () => {
      const src = this.sourceFile(this.pop());
      const f = new EexecFile(src);
      this.dicts.push(this.system);
      const end = new Frame(FrameKind.EexecEnd);
      end.file = f;
      this.pushFrame(end);
      this.pushFile(f);
    });
    def('closefile', () => {
      const f = this.file();
      // A filter that has been read from goes on to its end, so that what comes after it is next in what it was reading.
      if (f.source && f.touched && f.delimited && !(f instanceof SubFile)) {
        try {
          while (f.readByte() >= 0) f.pos = f.end;
        } catch (e) {
          if (!(e instanceof PsError)) throw e;
        }
      }
      if (f.source?.child === f) f.source.child = null;
      f.close();
    });
    def('resetfile', () => {
      const f = this.file();
      if (f instanceof BytesFile) f.reset();
    });
    def('flush', () => {});
    def('flushfile', () => {
      const f = this.file();
      if (f.writable) return;
      // Reading to the end, which is how a program skips the rest of a file.
      while (f.readByte() >= 0) f.pos = f.end;
    });
    def('read', () => {
      const f = this.file();
      const c = f.readByte();
      if (c < 0) this.push(false);
      else {
        this.push(c);
        this.push(true);
      }
    });
    def('write', () => {
      const v = this.int();
      this.file().write(Uint8Array.of(v & 255));
    });
    def('readhexstring', () => {
      const buf = this.string();
      const f = this.file();
      let n = 0;
      let high = -1;
      while (n < buf.bytes.length) {
        const c = f.readByte();
        if (c < 0) break;
        const v = c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1;
        if (v < 0) continue;
        if (high < 0) high = v;
        else {
          buf.bytes[n++] = high * 16 + v;
          high = -1;
        }
      }
      this.push(new PsString(buf.bytes.subarray(0, n)));
      this.push(n === buf.bytes.length);
    });
    def('writehexstring', () => {
      const v = this.string();
      const f = this.file();
      const hex: string[] = [];
      for (const b of v.bytes) hex.push(b.toString(16).padStart(2, '0'));
      f.write(latin1(hex.join('')));
    });
    def('readstring', () => {
      const buf = this.string();
      const f = this.file();
      if (!buf.bytes.length) throw new PsError('rangecheck');
      const part = f.read(buf.bytes.length);
      buf.bytes.set(part);
      this.push(new PsString(buf.bytes.subarray(0, part.length)));
      this.push(part.length === buf.bytes.length);
    });
    def('writestring', () => {
      const v = this.string();
      this.file().write(v.bytes);
    });
    def('readline', () => {
      const buf = this.string();
      const f = this.file();
      let n = 0;
      for (;;) {
        const c = f.readByte();
        if (c < 0) {
          this.push(new PsString(buf.bytes.subarray(0, n)));
          this.push(false);
          return;
        }
        if (c === 10) break;
        if (c === 13) {
          if (f.peekByte() === 10) f.readByte();
          break;
        }
        if (n >= buf.bytes.length) throw new PsError('rangecheck');
        buf.bytes[n++] = c;
      }
      this.push(new PsString(buf.bytes.subarray(0, n)));
      this.push(true);
    });
    def('bytesavailable', () => {
      const f = this.file();
      this.push(f.seekable ? f.end - f.pos : -1);
    });
    def('fileposition', () => {
      const f = this.file();
      this.push(f.pos);
    });
    def('setfileposition', () => {
      const at = this.int();
      const f = this.file();
      if (!f.seekable) throw new PsError('ioerror');
      if (at < 0 || at > f.end) throw new PsError('ioerror');
      f.pos = at;
    });
    def('print', () => this.print(this.string().text));
    def('=', () => this.print(`${cvsText(this.pop())}\n`));
    def('==', () => this.print(`${deepText(this.pop())}\n`));
    def('stack', () => {
      for (let i = this.sp - 1; i >= 0; i--) this.print(`${cvsText(this.s[i])}\n`);
    });
    def('pstack', () => {
      for (let i = this.sp - 1; i >= 0; i--) this.print(`${deepText(this.s[i])}\n`);
    });
    def('printobject', () => {
      const tag = this.int();
      this.print(new PsString(writeSequence(this.pop(), tag, this.objectFormat)).text);
    });
    def('writeobject', () => {
      const tag = this.int();
      const obj = this.pop();
      this.file().write(writeSequence(obj, tag, this.objectFormat));
    });
  }

  private defineGraphics(def: (name: string, fn: () => void) => void): void {
    def('gsave', () => {
      this.gstack.push({ ...this.gs, isSave: false, pathShared: true });
      this.gs.pathShared = true;
      if (this.gstack.length > 100000) throw new PsError('limitcheck');
    });
    def('grestore', () => {
      const top = this.gstack[this.gstack.length - 1];
      if (!top) return;
      if (top.isSave) this.gs = { ...top, isSave: false, pathShared: true };
      else {
        this.gstack.pop();
        this.gs = top;
      }
    });
    def('grestoreall', () => {
      while (this.gstack.length) {
        const top = this.gstack[this.gstack.length - 1];
        if (top.isSave) {
          this.gs = { ...top, isSave: false, pathShared: true };
          return;
        }
        this.gstack.pop();
        this.gs = top;
      }
    });
    def('initgraphics', () => this.initGraphics());
    def('gstate', () => this.push(new PsGStateValue({ ...this.gs, path: this.gs.path.slice(), pathShared: false })));
    def('currentgstate', () => {
      const v = this.pop();
      if (!(v instanceof PsGStateValue)) throw new PsError('typecheck');
      v.state = { ...this.gs, path: this.gs.path.slice(), pathShared: false };
      this.push(v);
    });
    def('setgstate', () => {
      const v = this.pop();
      if (!(v instanceof PsGStateValue)) throw new PsError('typecheck');
      this.gs = { ...(v.state as GState), isSave: false, pathShared: true };
    });
    def('clipsave', () => {
      this.gs.clipSaves = [...this.gs.clipSaves, this.gs.clip ? [this.gs.clip] : []];
    });
    def('cliprestore', () => {
      const list = this.gs.clipSaves;
      if (!list.length) return;
      const top = list[list.length - 1];
      this.gs.clip = top[0] ?? null;
      this.gs.clipSaves = list.slice(0, -1);
    });
    def('setlinewidth', () => {
      this.gs.lineWidth = Math.abs(this.num());
    });
    def('currentlinewidth', () => this.pushReal(this.gs.lineWidth));
    def('setlinecap', () => {
      const v = this.int();
      if (v < 0 || v > 2) throw new PsError('rangecheck');
      this.gs.cap = v;
    });
    def('currentlinecap', () => this.push(this.gs.cap));
    def('setlinejoin', () => {
      const v = this.int();
      if (v < 0 || v > 2) throw new PsError('rangecheck');
      this.gs.join = v;
    });
    def('currentlinejoin', () => this.push(this.gs.join));
    def('setmiterlimit', () => {
      const v = this.num();
      if (v < 1) throw new PsError('rangecheck');
      this.gs.miter = v;
    });
    def('currentmiterlimit', () => this.pushReal(this.gs.miter));
    def('setdash', () => {
      const phase = this.num();
      const a = this.array();
      const items = a.numbers();
      if (items.some((v) => v < 0 || Number.isNaN(v))) throw new PsError('rangecheck');
      if (items.length && items.every((v) => v === 0)) throw new PsError('rangecheck');
      this.gs.dash = items;
      this.gs.dashPhase = phase;
    });
    def('currentdash', () => {
      this.push(this.newArray(this.gs.dash.map(real)));
      this.pushReal(this.gs.dashPhase);
    });
    def('setflat', () => {
      this.gs.flat = Math.max(0.2, Math.min(100, this.num()));
    });
    def('currentflat', () => this.pushReal(this.gs.flat));
    def('setsmoothness', () => {
      this.gs.smoothness = this.num();
    });
    def('currentsmoothness', () => this.pushReal(this.gs.smoothness));
    def('setstrokeadjust', () => {
      this.gs.strokeAdjust = this.bool();
    });
    def('currentstrokeadjust', () => this.push(this.gs.strokeAdjust));
    def('setoverprint', () => {
      this.gs.overprint = this.bool();
    });
    def('currentoverprint', () => this.push(this.gs.overprint));
    def('setoverprintmode', () => {
      const v = this.int();
      if (v !== 0 && v !== 1) throw new PsError('rangecheck');
      this.gs.overprintMode = v;
    });
    def('currentoverprintmode', () => this.push(this.gs.overprintMode));
    const kept = (setter: string, getter: string, read: () => PsValue, write: (v: PsValue) => void): void => {
      def(setter, () => write(this.pop()));
      def(getter, () => this.push(read()));
    };
    kept('settransfer', 'currenttransfer', () => this.gs.transfer ?? this.newArray([], true), (v) => {
      this.gs.transfer = v;
      this.gs.colorTransfer = [];
    });
    kept('setblackgeneration', 'currentblackgeneration', () => this.gs.blackGen ?? this.newArray([], true), (v) => {
      this.gs.blackGen = v;
    });
    kept('setundercolorremoval', 'currentundercolorremoval', () => this.gs.ucr ?? this.newArray([], true), (v) => {
      this.gs.ucr = v;
    });
    kept('setcolorrendering', 'currentcolorrendering', () => this.gs.rendering ?? this.newDict(), (v) => {
      this.gs.rendering = v;
    });
    kept('sethalftone', 'currenthalftone', () => this.gs.halftone ?? this.newDict(), (v) => {
      this.gs.halftone = v;
    });
    def('setcolortransfer', () => {
      const items: PsValue[] = [];
      for (let i = 0; i < 4; i++) items.unshift(this.pop());
      this.gs.colorTransfer = items;
      this.gs.transfer = items[3];
    });
    def('currentcolortransfer', () => {
      for (let i = 0; i < 4; i++) this.push(this.gs.colorTransfer[i] ?? this.newArray([], true));
    });
    def('setscreen', () => {
      const proc = this.pop();
      const angle = this.num();
      const freq = this.num();
      this.gs.screen = [freq, angle, proc];
    });
    def('currentscreen', () => {
      this.push(this.gs.screen[0] ?? 60);
      this.push(this.gs.screen[1] ?? 45);
      this.push(this.gs.screen[2] ?? this.newArray([], true));
    });
    def('setcolorscreen', () => {
      if (this.sp < 12) throw new PsError('stackunderflow');
      const proc = this.s[this.sp - 1];
      const angle = this.s[this.sp - 2];
      const freq = this.s[this.sp - 3];
      this.sp -= 12;
      this.gs.screen = [freq, angle, proc];
    });
    def('currentcolorscreen', () => {
      for (let i = 0; i < 4; i++) {
        this.push(this.gs.screen[0] ?? 60);
        this.push(this.gs.screen[1] ?? 45);
        this.push(this.gs.screen[2] ?? this.newArray([], true));
      }
    });
    def('setaccuratescreens', () => void this.bool());
    def('currentaccuratescreens', () => this.push(false));
    def('matrix', () => this.push(this.newArray([1, 0, 0, 1, 0, 0].map(real))));
    const fillMatrix = (a: PsArray, m: Mat): void => {
      if (a.length !== 6) throw new PsError('rangecheck');
      for (let i = 0; i < 6; i++) this.arrayPut(a, i, real(m[i]));
    };
    def('identmatrix', () => {
      const a = this.array();
      fillMatrix(a, [1, 0, 0, 1, 0, 0]);
      this.push(a);
    });
    def('currentmatrix', () => {
      const a = this.array();
      fillMatrix(a, this.gs.ctm);
      this.push(a);
    });
    def('setmatrix', () => {
      this.gs.ctm = this.matrixArg(this.pop());
    });
    def('defaultmatrix', () => {
      const a = this.array();
      fillMatrix(a, this.baseMatrix);
      this.push(a);
    });
    def('initmatrix', () => {
      this.gs.ctm = [...this.baseMatrix];
    });
    const transformOp = (name: string, m: () => Mat): void => def(name, () => {
      const top = this.s[this.sp - 1];
      if (this.isMatrix(top)) {
        const a = this.array();
        fillMatrix(a, m());
        this.push(a);
      } else this.gs.ctm = mul(m(), this.gs.ctm);
    });
    transformOp('translate', () => {
      const y = this.num();
      const x = this.num();
      return [1, 0, 0, 1, x, y];
    });
    transformOp('scale', () => {
      const y = this.num();
      const x = this.num();
      return [x, 0, 0, y, 0, 0];
    });
    transformOp('rotate', () => {
      const a = this.num();
      const q = ((a % 360) + 360) % 360;
      const exact: Record<number, [number, number]> = { 0: [1, 0], 90: [0, 1], 180: [-1, 0], 270: [0, -1] };
      const [c, s] = exact[q] ?? [Math.cos((a * Math.PI) / 180), Math.sin((a * Math.PI) / 180)];
      return [c, s, -s, c, 0, 0];
    });
    def('concat', () => {
      this.gs.ctm = mul(this.matrixArg(this.pop()), this.gs.ctm);
    });
    def('concatmatrix', () => {
      const out = this.array();
      const b = this.matrixArg(this.pop());
      const a = this.matrixArg(this.pop());
      fillMatrix(out, mul(a, b));
      this.push(out);
    });
    def('invertmatrix', () => {
      const out = this.array();
      fillMatrix(out, invert(this.matrixArg(this.pop())));
      this.push(out);
    });
    const pointOp = (name: string, f: (x: number, y: number, m: Mat) => [number, number]): void => def(name, () => {
      let m = this.gs.ctm;
      if (this.isMatrix(this.s[this.sp - 1])) m = this.matrixArg(this.pop());
      const y = this.num();
      const x = this.num();
      const [a, b] = f(x, y, m);
      this.pushReal(a);
      this.pushReal(b);
    });
    pointOp('transform', (x, y, m) => apply(m, x, y));
    pointOp('itransform', (x, y, m) => apply(invert(m), x, y));
    pointOp('dtransform', (x, y, m) => [m[0] * x + m[2] * y, m[1] * x + m[3] * y]);
    pointOp('idtransform', (x, y, m) => {
      const i = invert(m);
      return [i[0] * x + i[2] * y, i[1] * x + i[3] * y];
    });
    def('erasepage', () => {
      this.canvas.clear();
    });
    def('stroke', () => this.stroke());
    def('fill', () => this.fill(false));
    def('eofill', () => this.fill(true));
    const rects = (): number[] => {
      const top = this.pop();
      if (top instanceof PsArray) return top.numbers();
      if (top instanceof PsString) return rectsFromEncoded(top);
      const h = numberIn(top);
      if (h === undefined) throw new PsError('typecheck');
      const w = this.num();
      const y = this.num();
      const x = this.num();
      return [x, y, w, h];
    };
    const withRects = (r: number[], then: () => void): void => {
      const savedPath = this.gs.path;
      const savedShared = this.gs.pathShared;
      const savedCur = this.gs.cur;
      const savedStart = this.gs.start;
      this.gs.path = [];
      this.gs.pathShared = false;
      for (let i = 0; i + 3 < r.length; i += 4) this.addRect(r[i], r[i + 1], r[i + 2], r[i + 3]);
      then();
      this.gs.path = savedPath;
      this.gs.pathShared = savedShared;
      this.gs.cur = savedCur;
      this.gs.start = savedStart;
    };
    def('rectfill', () => withRects(rects(), () => this.fill(false)));
    def('rectstroke', () => {
      let matrix: Mat | null = null;
      if (this.isMatrix(this.s[this.sp - 1])) matrix = this.matrixArg(this.pop());
      const r = rects();
      withRects(r, () => {
        if (matrix) {
          const saved = this.gs.ctm;
          this.gs.ctm = mul(matrix, saved);
          this.stroke();
          this.gs.ctm = saved;
        } else this.stroke();
      });
    });
    def('rectclip', () => {
      const r = rects();
      withRects(r, () => this.clip(false));
    });
    def('clip', () => this.clip(false));
    def('eoclip', () => this.clip(true));
    def('initclip', () => {
      this.gs.clip = null;
    });
    def('clippath', () => {
      const p = this.clipPathSegments();
      this.gs.path = p.slice();
      this.gs.pathShared = false;
      const first = p[0];
      this.gs.cur = first ? [first.pts[0], first.pts[1]] : null;
      this.gs.start = this.gs.cur;
    });
    def('image', () => this.opImage(false));
    def('imagemask', () => this.opImage(true));
    def('colorimage', () => {
      const n = this.int();
      const multi = this.bool();
      if (n !== 1 && n !== 3 && n !== 4) throw new PsError('rangecheck');
      const sources: PsValue[] = [];
      if (multi) for (let i = 0; i < n; i++) sources.unshift(this.pop());
      else sources.push(this.pop());
      const m = this.matrixArg(this.pop());
      const bits = this.int();
      const h = this.int();
      const w = this.int();
      const space = n === 1 ? this.deviceGray : n === 3 ? this.deviceRgb : this.deviceCmyk;
      const made = this.sampledImage(w, h, bits, space, multi ? null : sources[0], multi ? sources : null, null, false);
      if (made.ref) this.placeImage(made.ref, w, made.rows, m, false);
    });
    def('shfill', () => {
      const d = this.dict();
      if (this.pathCollect) return;
      const ref = this.makeShading(d);
      const name = `Sh${ref.num}`;
      this.beforeMark();
      this.canvas.res.shadings.set(name, ref);
      this.canvas.paint(`q ${this.cmString(this.gs.ctm)} cm /${name} sh Q`);
    });
    def('makepattern', () => {
      const m = this.matrixArg(this.pop());
      const d = this.dict();
      this.push(this.makePattern(d, m));
    });
    def('setpattern', () => {
      // A shorthand: into a Pattern space over the current one, if not in one yet, and on to setcolor.
      const sp = this.gs.space;
      if (sp.family !== 'Pattern') this.gs.space = { family: 'Pattern', n: sp.n, value: arrayOf([literal('Pattern'), sp.value]), initial: [], base: sp, id: this.nextSpaceId++, rgb: () => [0, 0, 0] };
      this.setPatternColor();
    });
    def('execform', () => {
      const f = this.dict();
      const proc = f.get('PaintProc');
      if (proc === undefined) throw new PsError('typecheck');
      const m = matrixOf(f.get('Matrix')) ?? [1, 0, 0, 1, 0, 0];
      const bbox = f.get('BBox');
      const saved = this.gs;
      this.gstack.push({ ...saved, isSave: false, pathShared: true });
      this.gs = { ...saved, pathShared: false, path: [], cur: null, start: null };
      const depth = this.gstack.length;
      this.gs.ctm = mul(m, this.gs.ctm);
      if (bbox instanceof PsArray && bbox.length === 4) {
        const [x0, y0, x1, y1] = bbox.numbers();
        this.addRect(x0, y0, x1 - x0, y1 - y0);
        this.clip(false);
        this.newPath();
      }
      this.push(f);
      this.exec(proc);
      this.gstack.length = depth;
      this.gs = this.gstack.pop()!;
    });
    def('nulldevice', () => {});
  }

  private opImage(mask: boolean): void {
    const top = this.s[this.sp - 1];
    if (top instanceof PsDict) {
      this.sp--;
      this.opImageDict(top, mask);
      return;
    }
    const src = this.pop();
    const m = this.matrixArg(this.pop());
    if (mask) {
      const polarity = this.bool();
      const h = this.int();
      const w = this.int();
      this.drawStencil(w, h, m, src, polarity, false);
      return;
    }
    const bits = this.int();
    const h = this.int();
    const w = this.int();
    const made = this.sampledImage(w, h, bits, this.deviceGray, src, null, null, false);
    if (made.ref) this.placeImage(made.ref, w, made.rows, m, false);
  }

  private definePaths(def: (name: string, fn: () => void) => void): void {
    def('newpath', () => this.newPath());
    def('moveto', () => {
      const y = this.num();
      const x = this.num();
      const m = this.gs.ctm;
      this.moveTo(m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]);
    });
    def('lineto', () => {
      const y = this.num();
      const x = this.num();
      if (!this.gs.cur) throw new PsError('nocurrentpoint');
      const m = this.gs.ctm;
      this.lineTo(m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]);
    });
    def('rmoveto', () => {
      const dy = this.num();
      const dx = this.num();
      const c = this.gs.cur;
      if (!c) throw new PsError('nocurrentpoint');
      const m = this.gs.ctm;
      this.moveTo(c[0] + m[0] * dx + m[2] * dy, c[1] + m[1] * dx + m[3] * dy);
    });
    def('rlineto', () => {
      const dy = this.num();
      const dx = this.num();
      const c = this.gs.cur;
      if (!c) throw new PsError('nocurrentpoint');
      const m = this.gs.ctm;
      this.lineTo(c[0] + m[0] * dx + m[2] * dy, c[1] + m[1] * dx + m[3] * dy);
    });
    def('curveto', () => {
      const f = this.num();
      const e = this.num();
      const d = this.num();
      const c = this.num();
      const b = this.num();
      const a = this.num();
      if (!this.gs.cur) throw new PsError('nocurrentpoint');
      const m = this.gs.ctm;
      const p = apply(m, a, b);
      const q = apply(m, c, d);
      const r = apply(m, e, f);
      this.curveTo(p[0], p[1], q[0], q[1], r[0], r[1]);
    });
    def('rcurveto', () => {
      const f = this.num();
      const e = this.num();
      const d = this.num();
      const c = this.num();
      const b = this.num();
      const a = this.num();
      const at = this.gs.cur;
      if (!at) throw new PsError('nocurrentpoint');
      const m = this.gs.ctm;
      const rel = (x: number, y: number): [number, number] => [at[0] + m[0] * x + m[2] * y, at[1] + m[1] * x + m[3] * y];
      const p = rel(a, b);
      const q = rel(c, d);
      const r = rel(e, f);
      this.curveTo(p[0], p[1], q[0], q[1], r[0], r[1]);
    });
    def('closepath', () => {
      const p = this.segs();
      if (p.length && p[p.length - 1].op !== 'h') {
        p.push({ op: 'h', pts: [] });
        this.gs.cur = this.gs.start;
      }
    });
    def('arc', () => {
      const a1 = this.num();
      const a0 = this.num();
      const r = this.num();
      const y = this.num();
      const x = this.num();
      this.arc(x, y, r, a0, a1, false);
    });
    def('arcn', () => {
      const a1 = this.num();
      const a0 = this.num();
      const r = this.num();
      const y = this.num();
      const x = this.num();
      this.arc(x, y, r, a0, a1, true);
    });
    def('arct', () => {
      const r = this.num();
      const y2 = this.num();
      const x2 = this.num();
      const y1 = this.num();
      const x1 = this.num();
      this.arct(x1, y1, x2, y2, r);
    });
    def('arcto', () => {
      const r = this.num();
      const y2 = this.num();
      const x2 = this.num();
      const y1 = this.num();
      const x1 = this.num();
      for (const v of this.arct(x1, y1, x2, y2, r)) this.pushReal(v);
    });
    def('currentpoint', () => {
      const [x, y] = this.userPoint();
      this.pushReal(x);
      this.pushReal(y);
    });
    def('flattenpath', () => {
      this.gs.path = flatten(this.gs.path, this.tolerance);
      this.gs.pathShared = false;
    });
    def('reversepath', () => {
      const path = reversed(this.gs.path);
      this.gs.path = path;
      this.gs.pathShared = false;
      this.placeAtEnd(path);
    });
    def('strokepath', () => {
      const g = this.gs;
      const out = strokeOutline(g.path, g.ctm, { width: g.lineWidth, cap: g.cap, join: g.join, miter: g.miter, dash: g.dash, phase: g.dashPhase }, this.tolerance);
      g.path = out;
      g.pathShared = false;
      const last = out[out.length - 2];
      g.cur = last ? [last.pts[0], last.pts[1]] : null;
      g.start = g.cur;
    });
    def('pathbbox', () => {
      const p = this.gs.path;
      if (!p.length) throw new PsError('nocurrentpoint');
      const inverse = invert(this.gs.ctm);
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const s of p) {
        for (let i = 0; i + 1 < s.pts.length; i += 2) {
          const [x, y] = apply(inverse, s.pts[i], s.pts[i + 1]);
          x0 = Math.min(x0, x);
          y0 = Math.min(y0, y);
          x1 = Math.max(x1, x);
          y1 = Math.max(y1, y);
        }
      }
      this.pushReal(x0);
      this.pushReal(y0);
      this.pushReal(x1);
      this.pushReal(y1);
    });
    def('pathforall', () => {
      const close = this.pop();
      const curve = this.pop();
      const line = this.pop();
      const move = this.pop();
      const inverse = invert(this.gs.ctm);
      const path = this.gs.path;
      const looped = (): void => {
        for (const s of path) {
          if (s.op === 'h') {
            this.exec(close);
            continue;
          }
          for (let i = 0; i + 1 < s.pts.length; i += 2) {
            const [x, y] = apply(inverse, s.pts[i], s.pts[i + 1]);
            this.pushReal(x);
            this.pushReal(y);
          }
          this.exec(s.op === 'm' ? move : s.op === 'l' ? line : curve);
        }
      };
      try {
        looped();
      } catch (e) {
        if (!(e instanceof PsExit)) throw e;
      }
    });
    def('setbbox', () => {
      this.num();
      this.num();
      this.num();
      this.num();
    });
    def('ucache', () => {});
    const runUserPath = (v: PsValue): void => {
      if (!(v instanceof PsArray)) throw new PsError('typecheck');
      const items = v.items();
      // Numbers and their operators in strings are the encoded kind.
      if (items.length === 2 && items[0] instanceof PsString && items[1] instanceof PsString) {
        this.encodedUserPath(items[0], items[1]);
        return;
      }
      if (items.length === 2 && items[0] instanceof PsArray && items[1] instanceof PsString) {
        this.encodedUserPathNumbers(items[0].numbers(), items[1].bytes);
        return;
      }
      for (const item of items) {
        if (item instanceof PsName && item.exec && item.name === 'ucache') continue;
        if (item instanceof PsArray && item.exec) this.exec(item);
        else this.exec(item);
      }
    };
    def('uappend', () => runUserPath(this.pop()));
    const scoped = (body: () => void): void => {
      const saved = this.gs;
      this.gs = { ...saved, path: [], pathShared: false, cur: null, start: null };
      saved.pathShared = true;
      body();
      this.gs = saved;
    };
    def('ufill', () => {
      const v = this.pop();
      scoped(() => {
        runUserPath(v);
        this.fill(false);
      });
    });
    def('ueofill', () => {
      const v = this.pop();
      scoped(() => {
        runUserPath(v);
        this.fill(true);
      });
    });
    def('ustroke', () => {
      let matrix: Mat | null = null;
      if (this.isMatrix(this.s[this.sp - 1])) matrix = this.matrixArg(this.pop());
      const v = this.pop();
      scoped(() => {
        runUserPath(v);
        if (matrix) this.gs.ctm = mul(matrix, this.gs.ctm);
        this.stroke();
      });
    });
    def('ustrokepath', () => {
      let matrix: Mat | null = null;
      if (this.isMatrix(this.s[this.sp - 1])) matrix = this.matrixArg(this.pop());
      const v = this.pop();
      const g = this.gs;
      g.path = [];
      g.cur = null;
      runUserPath(v);
      const ctm = matrix ? mul(matrix, g.ctm) : g.ctm;
      g.path = strokeOutline(g.path, ctm, { width: g.lineWidth, cap: g.cap, join: g.join, miter: g.miter, dash: g.dash, phase: g.dashPhase }, this.tolerance);
      g.pathShared = false;
    });
    def('upath', () => {
      this.pop();
      const inverse = invert(this.gs.ctm);
      const items: PsValue[] = [];
      for (const s of this.gs.path) {
        if (s.op === 'h') {
          items.push(this.scanContext.execName('closepath'));
          continue;
        }
        for (let i = 0; i + 1 < s.pts.length; i += 2) {
          const [x, y] = apply(inverse, s.pts[i], s.pts[i + 1]);
          items.push(real(x), real(y));
        }
        items.push(this.scanContext.execName(s.op === 'm' ? 'moveto' : s.op === 'l' ? 'lineto' : 'curveto'));
      }
      this.push(this.newArray(items, true));
    });
    const inside = (name: string, evenOdd: boolean, user: boolean): void => def(name, () => {
      let path: Seg[];
      if (user) {
        const v = this.pop();
        const saved = this.gs;
        this.gs = { ...saved, path: [], pathShared: false, cur: null, start: null };
        try {
          runUserPath(v);
          path = this.gs.path;
        } finally {
          this.gs = saved;
        }
      } else path = this.gs.path;
      const hit = this.hitPoint(this.gs.ctm);
      this.push(hit.some(([x, y]) => pointInside(path, x, y, evenOdd, this.tolerance)));
    });
    inside('infill', false, false);
    inside('ineofill', true, false);
    inside('inufill', false, true);
    inside('inueofill', true, true);
    const onStroke = (name: string, user: boolean): void => def(name, () => {
      let matrix: Mat | null = null;
      if (user && this.isMatrix(this.s[this.sp - 1])) matrix = this.matrixArg(this.pop());
      let path = this.gs.path;
      if (user) {
        const v = this.pop();
        const saved = this.gs;
        this.gs = { ...saved, path: [], pathShared: false, cur: null, start: null };
        try {
          runUserPath(v);
          path = this.gs.path;
        } finally {
          this.gs = saved;
        }
      }
      const g = this.gs;
      const ctm = matrix ? mul(matrix, g.ctm) : g.ctm;
      const outline = strokeOutline(path, ctm, { width: g.lineWidth, cap: g.cap, join: g.join, miter: g.miter, dash: g.dash, phase: g.dashPhase }, this.tolerance);
      const hit = this.hitPoint(this.gs.ctm);
      this.push(hit.some(([x, y]) => pointInside(outline, x, y, false, this.tolerance)));
    });
    onStroke('instroke', false);
    onStroke('inustroke', true);
  }

  /** The aperture that the insideness tests ask about: a point, or a path of a user's own. */
  private hitPoint(ctm: Mat): Array<[number, number]> {
    const top = this.pop();
    if (top instanceof PsArray) {
      const path = top.numbers();
      const out: Array<[number, number]> = [];
      for (let i = 0; i + 1 < path.length; i += 2) out.push(apply(ctm, path[i], path[i + 1]));
      return out;
    }
    const y = numberIn(top);
    if (y === undefined) throw new PsError('typecheck');
    const x = this.num();
    return [apply(ctm, x, y)];
  }

  private encodedUserPath(data: PsString, ops: PsString): void {
    const f = new BytesFile(data.bytes);
    const first = f.readByte();
    if (first !== 149) throw new PsError('typecheck');
    const r = f.readByte();
    const big = r < 128;
    const scale = r & 127;
    const count = big ? (f.readByte() << 8) | f.readByte() : f.readByte() | (f.readByte() << 8);
    const numbers: number[] = [];
    const view = new DataView(data.bytes.buffer, data.bytes.byteOffset + 4, data.bytes.length - 4);
    for (let i = 0; i < count; i++) {
      if (scale < 32) numbers.push(view.getInt32(i * 4, !big) / 2 ** scale);
      else if (scale < 48) numbers.push(view.getInt16(i * 2, !big) / 2 ** (scale - 32));
      else numbers.push(view.getFloat32(i * 4, !big));
    }
    this.encodedUserPathNumbers(numbers, ops.bytes);
  }

  private encodedUserPathNumbers(numbers: number[], ops: Uint8Array): void {
    const names = ['setbbox', 'moveto', 'rmoveto', 'lineto', 'rlineto', 'curveto', 'rcurveto', 'arc', 'arcn', 'arct', 'closepath', 'ucache'];
    const counts = [4, 2, 2, 2, 2, 6, 6, 5, 5, 5, 0, 0];
    let at = 0;
    let repeat = 1;
    for (const op of ops) {
      if (op >= 32) {
        repeat = op - 32 + 1;
        continue;
      }
      for (let r = 0; r < repeat; r++) {
        for (let i = 0; i < counts[op]; i++) this.push(numbers[at++]);
        this.exec(this.scanContext.execName(names[op]));
      }
      repeat = 1;
    }
  }

  private defineColor(def: (name: string, fn: () => void) => void): void {
    const setDevice = (space: ColorSpace, n: number): void => {
      const c: number[] = new Array(n);
      for (let i = n - 1; i >= 0; i--) c[i] = this.num();
      this.gs.space = space;
      this.gs.color = c;
      this.gs.pattern = null;
    };
    def('setgray', () => setDevice(this.deviceGray, 1));
    def('setrgbcolor', () => setDevice(this.deviceRgb, 3));
    def('setcmykcolor', () => setDevice(this.deviceCmyk, 4));
    def('sethsbcolor', () => {
      const b = this.num();
      const sat = this.num();
      const h = this.num();
      const i = Math.floor(h * 6);
      const f = h * 6 - i;
      const p = b * (1 - sat);
      const q = b * (1 - f * sat);
      const t = b * (1 - (1 - f) * sat);
      this.gs.space = this.deviceRgb;
      this.gs.color = [[b, t, p], [q, b, p], [p, b, t], [p, q, b], [t, p, b], [b, p, q]][((i % 6) + 6) % 6];
      this.gs.pattern = null;
    });
    def('currentgray', () => {
      const [r, g, b] = this.currentRgb();
      if (this.gs.space.family === 'DeviceGray') this.pushReal(this.gs.color[0]);
      else this.pushReal(0.3 * r + 0.59 * g + 0.11 * b);
    });
    def('currentrgbcolor', () => {
      for (const v of this.currentRgb()) this.pushReal(v);
    });
    def('currenthsbcolor', () => {
      const [r, g, b] = this.currentRgb();
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const d = max - min;
      let h = 0;
      if (d) {
        if (max === r) h = ((g - b) / d + 6) % 6;
        else if (max === g) h = (b - r) / d + 2;
        else h = (r - g) / d + 4;
      }
      this.pushReal(h / 6);
      this.pushReal(max ? d / max : 0);
      this.pushReal(max);
    });
    def('currentcmykcolor', () => {
      if (this.gs.space.family === 'DeviceCMYK') {
        for (const v of this.gs.color) this.pushReal(v);
        return;
      }
      const [r, g, b] = this.currentRgb();
      const k = 1 - Math.max(r, g, b);
      const f = 1 - k || 1;
      this.pushReal((1 - r - k) / f);
      this.pushReal((1 - g - k) / f);
      this.pushReal((1 - b - k) / f);
      this.pushReal(k);
    });
    def('setcolorspace', () => {
      const v = this.pop();
      const space = this.parseSpace(v);
      this.gs.space = space;
      this.gs.color = [...space.initial];
      this.gs.pattern = null;
    });
    def('currentcolorspace', () => {
      const v = this.gs.space.value;
      this.push(v instanceof PsArray ? v : this.newArray([v]));
    });
    def('setcolor', () => {
      const sp = this.gs.space;
      if (sp.family === 'Pattern') {
        this.setPatternColor();
        return;
      }
      const n = sp.n;
      const c: number[] = new Array(n);
      for (let i = n - 1; i >= 0; i--) c[i] = this.num();
      this.gs.color = c;
    });
    def('setcolorn', () => {
      const n = this.gs.space.n;
      const c: number[] = new Array(n);
      for (let i = n - 1; i >= 0; i--) c[i] = this.num();
      this.gs.color = c;
    });
    def('currentcolor', () => {
      const indexed = this.gs.space.family === 'Indexed';
      for (const v of this.gs.color) this.push(indexed ? v : real(v));
      if (this.gs.space.family === 'Pattern' && this.gs.pattern) this.push(this.gs.pattern);
    });
    def('findcolorrendering', () => {
      if (!(this.pop() instanceof PsName)) throw new PsError('typecheck');
      this.push(literal('DefaultColorRendering'));
      this.push(false);
    });
  }

  private setPatternColor(): void {
    const top = this.pop();
    if (!(top instanceof PsDict)) throw new PsError('typecheck');
    const made = this.patternRefs.get(top);
    if (!made) throw new PsError('typecheck');
    const n = made.uncolored ? this.gs.space.n : 0;
    const c: number[] = new Array(n);
    for (let i = n - 1; i >= 0; i--) c[i] = this.num();
    if (this.glyphDepth > 0) this.glyphUsedPattern = true;
    this.gs.pattern = top;
    this.gs.color = c;
  }

  private transformedFont(font: PsDict, t: Mat): PsDict {
    const out = this.newDict(font.map.size);
    for (const [k, v] of font.map) out.map.set(k, v);
    out.map.set('FontMatrix', this.newArray([...mul(this.fontMatrixOf(font), t)]));
    out.fontRoot = font.fontRoot ?? font;
    out.global = font.global;
    out.access = Access.ReadOnly;
    return out;
  }

  private namedFont(k: PsValue): PsDict {
    const name = k instanceof PsName ? k.name : k instanceof PsString ? k.text : '';
    const known = this.fontDirectory.map.get(name);
    if (known instanceof PsDict) return known;
    const defined = this.resources.get('Font')?.map.get(name);
    if (defined instanceof PsDict) return defined;
    // A CID font with its encoding, named as one.
    const dashes = [...name.matchAll(/-/g)].map((m) => m.index!);
    for (const d of dashes) {
      const cmapName = name.slice(d + 1);
      if (cmapName === 'Identity-H' || cmapName === 'Identity-V' || loadPredefinedCMap(cmapName)) {
        const font = this.newDict(8);
        font.map.set('FontType', 0);
        font.map.set('FMapType', 9);
        font.map.set('FontName', literal(name));
        font.map.set('FontMatrix', arrayOf([1, 0, 0, 1, 0, 0]));
        font.map.set('CMap', literal(cmapName));
        font.map.set('FolioNamedCid', literal(name.slice(0, d)));
        font.map.set('FID', new PsFontId());
        font.map.set('Encoding', arrayOf([0]));
        font.map.set('FDepVector', arrayOf([]));
        font.global = true;
        this.fontDirectory.map.set(name, font);
        return font;
      }
    }
    return this.residentFont(name || 'Courier');
  }

  private residentFont(name: string): PsDict {
    const known = this.fontDirectory.map.get(name);
    if (known instanceof PsDict) return known;
    const font = new PsDict(16);
    font.global = true;
    font.set('FontName', literal(name));
    font.set('FolioResident', literal(name));
    font.set('FontType', 1);
    font.set('PaintType', 0);
    font.set('FontMatrix', arrayOf([0.001, 0, 0, 0.001, 0, 0]));
    font.set('FontBBox', arrayOf([-200, -300, 1200, 1000]));
    font.set('Encoding', name === 'Symbol' ? arrayOf(symbolNames()) : name === 'ZapfDingbats' ? arrayOf(zapfNames()) : (this.system.get('StandardEncoding') as PsValue));
    font.set('CharStrings', this.residentGlyphs());
    font.set('Private', new PsDict());
    font.set('FontInfo', new PsDict());
    font.set('FID', new PsFontId());
    font.access = Access.ReadOnly;
    this.fontDirectory.map.set(name, font);
    return font;
  }

  private glyphTable: PsDict | null = null;
  private residentGlyphs(): PsDict {
    if (!this.glyphTable) {
      const d = new PsDict(512);
      d.global = true;
      d.set('.notdef', new PsString(new Uint8Array(0)));
      for (const table of [standardTable(), winAnsiTable()]) {
        for (const ch of table) {
          const name = ch ? unicodeToGlyphName(ch.codePointAt(0)!) : undefined;
          if (name) d.set(name, new PsString(new Uint8Array(0)));
        }
      }
      d.access = Access.ReadOnly;
      this.glyphTable = d;
    }
    return this.glyphTable;
  }

  private defineText(def: (name: string, fn: () => void) => void): void {
    def('findfont', () => this.push(this.namedFont(this.pop())));
    def('definefont', () => {
      const f = this.dict();
      const k = this.pop();
      if (!f.has('FontType')) throw new PsError('invalidfont');
      if (!f.has('FontMatrix')) throw new PsError('invalidfont');
      if (f.get('FontType') !== 0 && !f.has('Encoding')) throw new PsError('invalidfont');
      f.map.set('FID', new PsFontId());
      if (typeof k === 'string' || k instanceof PsName || k instanceof PsString) {
        if (!f.has('FontName') && f.get('FontType') !== 0) f.map.set('FontName', k instanceof PsName ? k : literal((k as PsString).text));
      }
      f.access = Math.max(f.access, Access.ReadOnly);
      f.fontRoot = undefined;
      this.dictPut(this.fontDirectory, keyOf(k), f);
      this.push(f);
    });
    def('undefinefont', () => {
      const k = keyOf(this.pop());
      this.fontDirectory.map.delete(k);
    });
    def('composefont', () => {
      const list = this.array();
      const cmap = this.pop();
      const name = this.pop();
      const font = this.newDict(8);
      font.map.set('FontType', 0);
      font.map.set('FMapType', 9);
      font.map.set('FontMatrix', arrayOf([1, 0, 0, 1, 0, 0]));
      font.map.set('FontName', name instanceof PsName ? name : literal('Composed'));
      const descendants = list.items().map((x) => (x instanceof PsDict ? x : this.cidFontNamed(x)));
      font.map.set('FDepVector', arrayOf(descendants));
      font.map.set('Encoding', arrayOf(descendants.map((_, i) => i)));
      if (cmap instanceof PsDict) font.map.set('CMap', cmap);
      else {
        const res = this.resources.get('CMap')?.map.get(cmap instanceof PsName ? cmap.name : cmap instanceof PsString ? cmap.text : '');
        font.map.set('CMap', res instanceof PsDict ? res : cmap instanceof PsString ? literal(cmap.text) : cmap);
      }
      const held = font.map.get('CMap');
      const held2 = held instanceof PsDict ? held.get('CMapName') : held;
      font.map.set('WMode', held2 instanceof PsName && held2.name.endsWith('-V') ? 1 : held instanceof PsDict ? Number(held.get('WMode') ?? 0) : 0);
      font.map.set('FID', new PsFontId());
      this.dictPut(this.fontDirectory, keyOf(name), font);
      this.push(font);
    });
    def('scalefont', () => {
      const k = this.num();
      this.push(this.transformedFont(this.dict(), [k, 0, 0, k, 0, 0]));
    });
    def('makefont', () => {
      const m = this.matrixArg(this.pop());
      this.push(this.transformedFont(this.dict(), m));
    });
    def('setfont', () => {
      this.gs.font = this.dict();
    });
    def('selectfont', () => {
      const top = this.pop();
      const f = this.namedFont(this.pop());
      const k = numberIn(top);
      const size = k !== undefined ? ([k, 0, 0, k, 0, 0] as Mat) : this.matrixArg(top);
      this.gs.font = this.transformedFont(f, size);
    });
    def('currentfont', () => this.push(this.gs.font ?? this.transformedFont(this.residentFont('Courier'), [1, 0, 0, 1, 0, 0])));
    def('rootfont', () => this.push(this.gs.font ?? this.residentFont('Courier')));
    def('show', () => this.showString(this.string().bytes, null));
    def('ashow', () => {
      const str = this.string();
      const ay = this.num();
      const ax = this.num();
      this.showString(str.bytes, () => [ax, ay]);
    });
    def('widthshow', () => {
      const str = this.string();
      const c = this.num();
      const cy = this.num();
      const cx = this.num();
      this.showString(str.bytes, (_, code) => (code === c ? [cx, cy] : [0, 0]));
    });
    def('awidthshow', () => {
      const str = this.string();
      const ay = this.num();
      const ax = this.num();
      const c = this.num();
      const cy = this.num();
      const cx = this.num();
      this.showString(str.bytes, (_, code) => (code === c ? [cx + ax, cy + ay] : [ax, ay]));
    });
    const positioned = (name: string, pair: (a: number[], i: number) => [number, number]): void => def(name, () => {
      const a = this.pop();
      const str = this.string();
      let nums: number[];
      if (a instanceof PsArray) nums = a.numbers();
      else if (a instanceof PsString) nums = numbersFromEncoded(a);
      else throw new PsError('typecheck');
      this.showPositioned(str.bytes, (i) => pair(nums, i));
    });
    positioned('xshow', (a, i) => [a[i] ?? 0, 0]);
    positioned('yshow', (a, i) => [0, a[i] ?? 0]);
    positioned('xyshow', (a, i) => [a[i * 2] ?? 0, a[i * 2 + 1] ?? 0]);
    def('stringwidth', () => {
      const [x, y] = this.stringWidth(this.string().bytes);
      this.pushReal(x);
      this.pushReal(y);
    });
    def('kshow', () => {
      const str = this.string();
      const proc = this.pop();
      if (this.gs.font && this.useOf(this.gs.font).kind === 'composite') throw new PsError('invalidfont');
      this.showString(str.bytes, null, (i, code, last) => {
        if (last) return;
        this.push(code);
        this.push(str.bytes[i + 1]);
        this.exec(proc);
      });
    });
    def('cshow', () => {
      const str = this.string();
      const proc = this.pop();
      const font = this.gs.font;
      if (!font) throw new PsError('invalidfont');
      for (const c of this.characters(font, str.bytes)) {
        const m = c.matrix;
        this.push(c.code);
        this.pushReal(c.glyph.wx * m[0] + c.glyph.wy * m[2]);
        this.pushReal(c.glyph.wx * m[1] + c.glyph.wy * m[3]);
        try {
          this.exec(proc);
        } catch (e) {
          if (e instanceof PsExit) break;
          throw e;
        }
      }
    });
    def('glyphshow', () => {
      const v = this.pop();
      const font = this.gs.font;
      if (!font) throw new PsError('invalidfont');
      const g = this.gs;
      if (!g.cur) throw new PsError('nocurrentpoint');
      let glyph: OutGlyph | null = null;
      let base: Mat;
      let m = this.fontMatrixOf(font);
      if (font.has('CIDFontType')) {
        if (typeof v !== 'number') throw new PsError('typecheck');
        const cid = this.cidUseOf(font);
        glyph = cid.glyph(v);
        base = cid.base(v);
        m = mul(cid.matrix(v), m);
      } else {
        const use = this.useOf(font);
        if (use.kind === 'composite') throw new PsError('invalidfont');
        base = use.base;
        const out = use.out;
        if (out instanceof Type1Out || out instanceof ResidentOut || out instanceof CffOut) {
          if (!(v instanceof PsName)) throw new PsError('typecheck');
          const known = glyphNameToUnicode(v.name);
          glyph = out.glyph(v.name, known && known.length === 1 && known.charCodeAt(0) < 256 ? known.charCodeAt(0) : 65);
        } else if (out instanceof TrueTypeOut) {
          if (typeof v === 'number') glyph = out.glyph(v);
          else if (v instanceof PsName) {
            const chars = font.get('CharStrings');
            const gid = chars instanceof PsDict ? chars.map.get(v.name) ?? chars.map.get('.notdef') : undefined;
            glyph = out.glyph(typeof gid === 'number' ? gid : 0, glyphNameToUnicode(v.name));
          } else throw new PsError('typecheck');
        } else if (out instanceof Type3Out && v instanceof PsName) {
          const encoding = font.get('Encoding');
          const code = encoding instanceof PsArray ? encoding.items().findIndex((x) => x instanceof PsName && x.name === v.name) : -1;
          if (code >= 0) glyph = out.glyph(code, v.name);
        }
      }
      if (!glyph) return;
      if (!this.pathCollect) {
        this.beforeMark();
        this.canvas.setFill(this.colorKey(false));
        this.canvas.res.fonts.set(glyph.font, glyph.ref);
        this.canvas.beginText();
        const toDevice = mul(mul(invert(base), m), [g.ctm[0], g.ctm[1], g.ctm[2], g.ctm[3], 0, 0]);
        const k = this.canvas.k;
        this.canvas.glyph(glyph.font, glyph.hex, [toDevice[0] * k, toDevice[1] * k, toDevice[2] * k, toDevice[3] * k, g.cur[0] * k, g.cur[1] * k], glyph.advance);
        this.canvas.endText();
      }
      const ux = glyph.wx * m[0] + glyph.wy * m[2];
      const uy = glyph.wx * m[1] + glyph.wy * m[3];
      this.moveTo(g.cur[0] + g.ctm[0] * ux + g.ctm[2] * uy, g.cur[1] + g.ctm[1] * ux + g.ctm[3] * uy);
    });
    def('charpath', () => {
      this.bool();
      this.charPath(this.string().bytes);
    });
    const glyphStart = (wx: number, wy: number, box: number[]): void => {
      const st = this.glyphState;
      if (!st) return;
      st.wx = wx;
      st.wy = wy;
      if (st.started) return;
      st.started = true;
      this.canvas.emit(`${fmt(wx)} ${fmt(wy)} ${box.map(fmt).join(' ')} d1`);
      this.canvas.colorless = true;
    };
    def('setcachedevice', () => {
      const ury = this.num();
      const urx = this.num();
      const lly = this.num();
      const llx = this.num();
      const wy = this.num();
      const wx = this.num();
      glyphStart(wx, wy, [llx, lly, urx, ury]);
    });
    def('setcachedevice2', () => {
      for (let i = 0; i < 4; i++) this.num();
      const ury = this.num();
      const urx = this.num();
      const lly = this.num();
      const llx = this.num();
      const wy = this.num();
      const wx = this.num();
      glyphStart(wx, wy, [llx, lly, urx, ury]);
    });
    def('setcharwidth', () => {
      const wy = this.num();
      const wx = this.num();
      const st = this.glyphState;
      if (!st) return;
      st.wx = wx;
      st.wy = wy;
      if (!st.started) {
        st.started = true;
        this.canvas.emit(`${fmt(wx)} ${fmt(wy)} d0`);
      }
    });
    def('findencoding', () => {
      const k = this.pop();
      const name = k instanceof PsName ? k.name : '';
      const v = this.resources.get('Encoding')?.map.get(name);
      if (v === undefined) throw new PsError('undefinedresource');
      this.push(v);
    });
  }

  private showPositioned(bytes: Uint8Array, delta: (i: number) => [number, number]): void {
    const g = this.gs;
    const font = g.font;
    if (!font) throw new PsError('invalidfont');
    if (!g.cur) throw new PsError('nocurrentpoint');
    let i = 0;
    let at = 0;
    const ctm = g.ctm;
    const use = this.useOf(font);
    // Each character on its own, with the pen moved by the numbers and not by the font.
    let [x, y] = g.cur;
    if (!this.pathCollect) {
      this.beforeMark();
      this.canvas.setFill(this.colorKey(false));
    }
    const k = this.canvas.k;
    while (at < bytes.length) {
      const chars = use.kind === 'composite' ? use.decode!(bytes, at).length : 1;
      const piece = bytes.subarray(at, at + Math.max(1, chars));
      for (const c of this.characters(font, piece)) {
        if (!this.pathCollect) {
          this.canvas.res.fonts.set(c.glyph.font, c.glyph.ref);
          this.canvas.beginText();
          const toDevice = mul(mul(invert(c.base), c.matrix), [ctm[0], ctm[1], ctm[2], ctm[3], 0, 0]);
          this.canvas.glyph(c.glyph.font, c.glyph.hex, [toDevice[0] * k, toDevice[1] * k, toDevice[2] * k, toDevice[3] * k, x * k, y * k], c.glyph.advance);
        }
      }
      const [dx, dy] = delta(i);
      x += ctm[0] * dx + ctm[2] * dy;
      y += ctm[1] * dx + ctm[3] * dy;
      at += Math.max(1, chars);
      i++;
    }
    if (!this.pathCollect) this.canvas.endText();
    this.moveTo(x, y);
  }

  private cidFontNamed(v: PsValue): PsDict {
    const name = v instanceof PsName ? v.name : v instanceof PsString ? v.text : '';
    const found = this.resources.get('CIDFont')?.map.get(name) ?? this.fontDirectory.map.get(name);
    if (found instanceof PsDict) return found;
    throw new PsError('undefinedresource');
  }

  private defineDevice(def: (name: string, fn: () => void) => void): void {
    def('showpage', () => this.showPage());
    def('copypage', () => {
      // A job can ask for it to be taken as a showpage.
      if (this.distiller.get('PreserveCopyPage') === false) {
        this.showPage();
        return;
      }
      if (this.endOfPage(1)) this.deliverPage(true);
      this.beginningOfPage();
    });
    def('setpagedevice', () => this.setPageDevice(this.dict()));
    def('currentpagedevice', () => {
      const d = this.newDict(this.pageDevice.map.size);
      for (const [k, v] of this.pageDevice.map) d.map.set(k, v);
      this.push(d);
    });
    def('setdistillerparams', () => {
      const d = this.dict();
      for (const [k, v] of d.map) if (typeof k === 'string') this.distiller.set(k, v);
    });
    def('currentdistillerparams', () => {
      const d = this.newDict(this.distiller.map.size);
      for (const [k, v] of this.distiller.map) d.map.set(k, v);
      this.push(d);
    });
    def('pdfmark', () => this.opPdfmark());
    def('.setpdfwrite', () => {});
    // Resources.
    def('defineresource', () => {
      const cat = this.pop();
      const v = this.pop();
      const k = this.pop();
      const name = cat instanceof PsName ? cat.name : '';
      const table = this.resourceTable(name);
      if (name === 'Font' || name === 'CIDFont') {
        if (v instanceof PsDict) {
          if (!v.has('FID')) v.map.set('FID', new PsFontId());
          if (name === 'Font') this.fontDirectory.map.set(keyOf(k), v);
        }
      }
      if (name === 'Category' && v instanceof PsDict) this.resources.set(k instanceof PsName ? k.name : '', v);
      table.map.set(keyOf(k), v);
      this.push(v);
    });
    def('undefineresource', () => {
      const cat = this.pop();
      const k = keyOf(this.pop());
      this.resourceTable(cat instanceof PsName ? cat.name : '').map.delete(k);
    });
    def('findresource', () => {
      const cat = this.pop();
      const k = this.pop();
      const name = cat instanceof PsName ? cat.name : '';
      if (name === 'Font') {
        this.push(this.namedFont(k));
        return;
      }
      const key = keyOf(k);
      const table = this.resourceTable(name);
      let v = table.map.get(key);
      if (v === undefined && name === 'CMap' && typeof key === 'string') {
        if (key === 'Identity-H' || key === 'Identity-V' || loadPredefinedCMap(key)) {
          const d = new PsDict(4);
          d.set('CMapName', literal(key));
          d.set('CMapType', 1);
          d.set('WMode', key.endsWith('-V') ? 1 : 0);
          table.map.set(key, d);
          v = d;
        }
      }
      if (v === undefined && name === 'CIDFont' && typeof key === 'string') {
        const d = new PsDict(4);
        d.set('CIDFontName', literal(key));
        d.set('CIDFontType', 0);
        d.set('FolioNamed', literal(key));
        d.set('FontMatrix', arrayOf([1, 0, 0, 1, 0, 0]));
        v = d;
      }
      if (v === undefined) throw new PsError('undefinedresource');
      this.push(v);
    });
    def('resourcestatus', () => {
      const cat = this.pop();
      const k = keyOf(this.pop());
      const name = cat instanceof PsName ? cat.name : '';
      const table = this.resourceTable(name);
      const known = table.map.has(k) || (name === 'Font' && this.fontDirectory.map.has(k)) || (name === 'CMap' && typeof k === 'string' && (k === 'Identity-H' || k === 'Identity-V' || !!loadPredefinedCMap(k)));
      if (known) {
        this.push(1);
        this.push(0);
        this.push(true);
      } else this.push(false);
    });
    def('resourceforall', () => {
      const cat = this.pop();
      const scratch = this.string();
      const proc = this.pop();
      const template = this.string().text;
      const name = cat instanceof PsName ? cat.name : '';
      const re = new RegExp(`^${template.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
      const keys = [...this.resourceTable(name).map.keys()].filter((k): k is string => typeof k === 'string' && re.test(k));
      try {
        for (const k of keys) {
          const b = latin1(k);
          scratch.bytes.set(b.subarray(0, scratch.bytes.length));
          this.push(new PsString(scratch.bytes.subarray(0, Math.min(b.length, scratch.bytes.length))));
          this.exec(proc);
        }
      } catch (e) {
        if (!(e instanceof PsExit)) throw e;
      }
    });
  }

  private resourceTable(name: string): PsDict {
    let t = this.resources.get(name);
    if (!t) {
      t = new PsDict(16);
      this.resources.set(name, t);
    }
    return t;
  }

  private defineResources(): void {
    const categories = this.resourceTable('Category');
    for (const name of ['Category', 'Generic', 'Font', 'Encoding', 'Form', 'Pattern', 'ProcSet', 'ColorSpace', 'Halftone', 'ColorRendering', 'Filter', 'ColorSpaceFamily', 'Emulator', 'IODevice', 'ColorRenderingType', 'FMapType', 'FontType', 'FormType', 'HalftoneType', 'ImageType', 'PatternType', 'FunctionType', 'ShadingType', 'CMap', 'CIDFont', 'CIDMap']) {
      const d = new PsDict(4);
      d.set('Category', literal(name));
      categories.set(name, d);
    }
    const encodings = this.resourceTable('Encoding');
    encodings.set('StandardEncoding', this.system.get('StandardEncoding') as PsValue);
    encodings.set('ISOLatin1Encoding', this.system.get('ISOLatin1Encoding') as PsValue);
    const procsets = this.resourceTable('ProcSet');
    const cidInit = new PsDict(32);
    procsets.set('CIDInit', cidInit);
    const fontSet = new PsDict(4);
    procsets.set('FontSetInit', fontSet);
    const op = (d: PsDict, name: string, fn: () => void): void => d.set(name, new PsOperator(name, fn));
    // What findcolorrendering is made of, for a program that calls the parts itself. Halftones and devices have no names here, as in Ghostscript.
    const colorRendering = new PsDict(4);
    procsets.set('ColorRendering', colorRendering);
    op(colorRendering, 'GetHalftoneName', () => this.push(literal('none')));
    op(colorRendering, 'GetPageDeviceName', () => this.push(literal('none')));
    op(colorRendering, 'GetSubstituteCRD', () => {
      this.pop();
      this.push(literal('DefaultColorRendering'));
    });
    // Building a CMap: the program's numbers are gathered and given to the same reader as any other CMap.
    let parts: string[] = [];
    let parent: string | null = null;
    const hexOf = (v: PsValue): string => (v instanceof PsString ? `<${[...v.bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}>` : v instanceof PsArray ? `[${v.items().map(hexOf).join(' ')}]` : `${Number(v)}`);
    const section = (begin: string, end: string, width: number): void => {
      op(cidInit, begin, () => {
        this.pop();
        this.push(MARK);
      });
      op(cidInit, end, () => {
        let at = this.sp - 1;
        while (at >= 0 && this.s[at] !== MARK) at--;
        if (at < 0) throw new PsError('unmatchedmark');
        const items = this.s.slice(at + 1, this.sp);
        this.sp = at;
        const lines: string[] = [];
        for (let i = 0; i + width <= items.length; i += width) lines.push(items.slice(i, i + width).map(hexOf).join(' '));
        parts.push(`${lines.length} ${begin}\n${lines.join('\n')}\n${end}`);
      });
    };
    section('begincodespacerange', 'endcodespacerange', 2);
    section('begincidrange', 'endcidrange', 3);
    section('begincidchar', 'endcidchar', 2);
    section('beginnotdefrange', 'endnotdefrange', 3);
    section('beginnotdefchar', 'endnotdefchar', 2);
    section('beginbfrange', 'endbfrange', 3);
    section('beginbfchar', 'endbfchar', 2);
    op(cidInit, 'begincmap', () => {
      parts = [];
      parent = null;
    });
    op(cidInit, 'usefont', () => void this.pop());
    op(cidInit, 'usecmap', () => {
      const n = this.pop();
      parent = n instanceof PsName ? n.name : null;
    });
    op(cidInit, 'endcmap', () => {
      const d = this.dicts[this.dicts.length - 1];
      const cmap = CMap.parse(latin1(parts.join('\n')));
      if (parent) {
        const fromTable = this.resources.get('CMap')?.map.get(parent);
        cmap.parent = (fromTable instanceof PsDict ? this.cmaps.get(fromTable) : null) ?? loadPredefinedCMap(parent);
        if (cmap.parent && !cmap.codespaces.length) cmap.codespaces = cmap.parent.codespaces;
      }
      const wmode = d.get('WMode');
      if (typeof wmode === 'number') cmap.wmode = wmode;
      this.cmaps.set(d, cmap);
    });
    op(cidInit, 'beginrearrangedfont', () => {
      this.pop();
      this.pop();
      this.push(this.newDict());
    });
    op(cidInit, 'endrearrangedfont', () => {});
    // A matrix for one font of a rearranged font. Each is drawn at its own size here, so the matrix is taken and set aside.
    op(cidInit, 'beginusematrix', () => void this.int());
    op(cidInit, 'endusematrix', () => void this.pop());
    // Glyphs of a CID font as one block of binary data, with a table in front.
    op(cidInit, 'StartData', () => {
      const n = this.int();
      const kind = this.string().text;
      const f = this.currentFile();
      if (!f) throw new PsError('ioerror');
      let data: Uint8Array;
      if (/Hex/i.test(kind)) {
        data = new Uint8Array(n);
        let got = 0;
        let high = -1;
        while (got < n) {
          const c = f.readByte();
          if (c < 0) break;
          const v = c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1;
          if (v < 0) continue;
          if (high < 0) high = v;
          else {
            data[got++] = high * 16 + v;
            high = -1;
          }
        }
        // What ends it comes after the last of the data.
        while (f.peekByte() === 10 || f.peekByte() === 13 || f.peekByte() === 32) f.readByte();
        if (f.peekByte() === 62) f.readByte();
      } else {
        data = f.read(n);
      }
      // The data is the last thing a CID font has: it is defined now, and the dictionaries it was begun in end.
      const d = this.dicts[this.dicts.length - 1];
      d.map.set('FolioCidData', new PsString(data));
      if (!d.has('FontType')) d.map.set('FontType', 9);
      if (!d.has('FID')) d.map.set('FID', new PsFontId());
      const name = d.get('CIDFontName');
      if (name !== undefined) this.resourceTable('CIDFont').map.set(keyOf(name), d);
      if (this.dicts.length > 3) this.dicts.pop();
      if (this.dicts.length > 3 && this.dicts[this.dicts.length - 1] === cidInit) this.dicts.pop();
    });
    op(cidInit, 'beginresource', () => {});
    // A font in Compact Font Format.
    op(fontSet, 'StartData', () => {
      const n = this.int();
      this.pop();
      const f = this.currentFile();
      if (!f) throw new PsError('ioerror');
      const data = f.read(n);
      this.defineCffFonts(data);
      if (this.dicts.length > 3 && this.dicts[this.dicts.length - 1] === fontSet) this.dicts.pop();
    });
    op(fontSet, 'FontSetInit', () => {});
    this.system.set('CIDInit', cidInit);
  }

  /** The names in a font set, each as a font of its own. */
  private defineCffFonts(data: Uint8Array): void {
    const name = cffFontName(data);
    const font = this.newDict(16);
    font.map.set('FontName', literal(name));
    font.map.set('FontType', 2);
    font.map.set('PaintType', 0);
    font.map.set('FontMatrix', arrayOf([0.001, 0, 0, 0.001, 0, 0]));
    font.map.set('FontBBox', arrayOf([0, 0, 1000, 1000]));
    font.map.set('Encoding', this.system.get('StandardEncoding') as PsValue);
    font.map.set('FolioCff', new PsString(data));
    font.map.set('FID', new PsFontId());
    font.map.set('CharStrings', new PsDict());
    font.map.set('Private', new PsDict());
    this.fontDirectory.map.set(name, font);
    this.resourceTable('Font').map.set(name, font);
  }

  private defineFonts(): void {
    for (const name of RESIDENT_FONTS) this.residentFont(name);
    // The private dictionary a font's program may ask for.
    const internal = new PsDict(16);
    this.system.set('internaldict', new PsOperator('internaldict', () => {
      const key = this.int();
      if (key !== 1183615869) throw new PsError('invalidaccess');
      this.push(internal);
    }));
  }

  private defineCompatibility(def: (name: string, fn: () => void) => void, statusdict: PsDict): void {
    const user = this.user;
    const sizes: Record<string, [number, number]> = { letter: [612, 792], lettersmall: [612, 792], legal: [612, 1008], ledger: [1224, 792], tabloid: [792, 1224], a3: [842, 1191], a4: [595, 842], a4small: [595, 842], a5: [420, 595], b5: [516, 729], note: [612, 792] };
    for (const [name, size] of Object.entries(sizes)) {
      const op = new PsOperator(name, () => {
        const d = this.newDict();
        d.map.set('PageSize', arrayOf([...size]));
        this.setPageDevice(d);
      });
      user.set(name, op);
      statusdict.set(name, op);
      statusdict.set(`${name}tray`, op);
    }
    statusdict.set('waittimeout', 0);
    statusdict.set('product', stringOf('Folio Distiller'));
    statusdict.set('jobname', stringOf(''));
    statusdict.set('duplexmode', new PsOperator('duplexmode', () => this.push(false)));
    statusdict.set('setduplexmode', new PsOperator('setduplexmode', () => void this.bool()));
    statusdict.set('settumble', new PsOperator('settumble', () => void this.bool()));
    statusdict.set('tumble', new PsOperator('tumble', () => this.push(false)));
    statusdict.set('setpagetype', new PsOperator('setpagetype', () => void this.int()));
    statusdict.set('pagetype', new PsOperator('pagetype', () => this.push(0)));
    statusdict.set('setpapertray', new PsOperator('setpapertray', () => void this.int()));
    statusdict.set('papertray', new PsOperator('papertray', () => this.push(1)));
    statusdict.set('setjobtimeout', new PsOperator('setjobtimeout', () => void this.int()));
    statusdict.set('jobtimeout', new PsOperator('jobtimeout', () => this.push(0)));
    statusdict.set('setpageparams', new PsOperator('setpageparams', () => {
      this.int();
      this.num();
      const h = this.num();
      const w = this.num();
      const d = this.newDict();
      d.map.set('PageSize', arrayOf([w, h]));
      this.setPageDevice(d);
    }));
    statusdict.set('setmargins', new PsOperator('setmargins', () => {
      this.num();
      this.num();
    }));
    statusdict.set('setresolution', new PsOperator('setresolution', () => void this.num()));
    statusdict.set('resolution', new PsOperator('resolution', () => this.push(this.dpi)));
    statusdict.set('checkpassword', new PsOperator('checkpassword', () => {
      this.pop();
      this.push(true);
    }));
    statusdict.set('printername', new PsOperator('printername', () => {
      const buf = this.string();
      const b = latin1('Folio Distiller');
      buf.bytes.set(b.subarray(0, buf.bytes.length));
      this.push(new PsString(buf.bytes.subarray(0, Math.min(b.length, buf.bytes.length))));
    }));
    const serverdict = new PsDict(4);
    this.system.set('serverdict', serverdict);
    serverdict.set('exitserver', new PsOperator('exitserver', () => void this.pop()));
    user.set('#copies', 1);
    def('setscreenparams', () => {});
    // Printer drivers look for these when they want to know what they are talking to.
    user.set('product', stringOf('Folio Distiller'));
    user.set('deviceinfo', new PsOperator('deviceinfo', () => this.push(this.newDict())));
  }
}

function applyTable(data: Uint8Array, table: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = table[data[i]];
  return out;
}

function padded(b: Uint8Array, need: number): Uint8Array {
  if (b.length >= need) return b;
  const out = new Uint8Array(need);
  out.set(b);
  return out;
}

function passParams(p: PassParams): PdfDict {
  const d = new PdfDict();
  for (const [k, v] of Object.entries(p)) d.set(k, v);
  return d;
}

function nonDefaultDecode(decode: number[] | null, space: ColorSpace, bits: number): number[] | null {
  if (!decode) return null;
  if (space.family === 'Indexed') {
    return decode[0] === 0 && decode[1] === 2 ** bits - 1 ? null : decode;
  }
  return decode.every((v, i) => v === i % 2) ? null : decode;
}

function indexOfBytes(hay: Uint8Array, needle: Uint8Array): number {
  if (!needle.length) return 0;
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

function reversed(path: Seg[]): Seg[] {
  // Each subpath goes the other way, starting from where it ended.
  const subs: Seg[][] = [];
  let cur: Seg[] = [];
  for (const s of path) {
    if (s.op === 'm' && cur.length) {
      subs.push(cur);
      cur = [];
    }
    cur.push(s);
  }
  if (cur.length) subs.push(cur);
  const out: Seg[] = [];
  for (const sub of subs) {
    const closed = sub[sub.length - 1].op === 'h';
    const body = closed ? sub.slice(0, -1) : sub;
    const ends: number[][] = body.map((s) => (s.op === 'c' ? s.pts.slice(4) : s.pts));
    const last = ends[ends.length - 1];
    out.push({ op: 'm', pts: [...last] });
    for (let i = body.length - 1; i > 0; i--) {
      const s = body[i];
      const to = ends[i - 1];
      if (s.op === 'c') out.push({ op: 'c', pts: [s.pts[2], s.pts[3], s.pts[0], s.pts[1], to[0], to[1]] });
      else out.push({ op: 'l', pts: [...to] });
    }
    if (closed) out.push({ op: 'h', pts: [] });
  }
  return out;
}

function rectsFromEncoded(s: PsString): number[] {
  return numbersFromEncoded(s);
}

/** A string of numbers in the binary form, as some operators take. */
function numbersFromEncoded(s: PsString): number[] {
  const b = s.bytes;
  if (b[0] !== 149) throw new PsError('typecheck');
  const big = b[1] < 128;
  const scale = b[1] & 127;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const count = view.getUint16(2, !big);
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    if (scale < 32) out.push(view.getInt32(4 + i * 4, !big) / 2 ** scale);
    else if (scale < 48) out.push(view.getInt16(4 + i * 2, !big) / 2 ** (scale - 32));
    else out.push(view.getFloat32(4 + i * 4, !big));
  }
  return out;
}

/** A name as a content stream writes it. */
function pdfNameText(s: string): string {
  return s.replace(/[^\x21-\x7e]|[#()<>[\]{}/%]/g, (c) => `#${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

function cvsText(v: PsValue): string {
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : realText(v);
  if (v instanceof PsReal) return realText(v.value);
  if (typeof v === 'boolean') return String(v);
  if (v instanceof PsName) return v.name;
  if (v instanceof PsString) return v.text;
  if (v instanceof PsOperator) return v.name;
  return '--nostringval--';
}

/** As printf's %g has it, with six digits, and always with something to say it is a real. */
function realText(v: number): string {
  if (v === 0) return Object.is(v, -0) ? '-0.0' : '0.0';
  const [mantissa, power] = v.toExponential(5).split('e');
  const exp = Number(power);
  let out: string;
  if (exp < -4 || exp >= 6) {
    out = `${mantissa.includes('.') ? mantissa.replace(/\.?0+$/, '') : mantissa}e${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(2, '0')}`;
  } else {
    const fixed = v.toFixed(5 - exp);
    out = fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
  }
  return /[.e]/.test(out) ? out : `${out}.0`;
}

/** Text that is the same for values that hold the same things, or null if they are too much to compare this way. */
function contentKey(v: PsValue, depth: number, budget: { left: number }): string | null {
  if (depth > 16 || budget.left <= 0) return null;
  budget.left--;
  if (v instanceof PsName) return `${v.exec ? '' : '/'}${v.name}`;
  if (v instanceof PsString) {
    budget.left -= v.bytes.length;
    return `(${v.text})`;
  }
  if (v instanceof PsArray) {
    const parts: string[] = [];
    for (const item of v.items()) {
      const k = contentKey(item, depth + 1, budget);
      if (k === null) return null;
      parts.push(k);
    }
    return `${v.exec ? '{' : '['}${parts.join(' ')}${v.exec ? '}' : ']'}`;
  }
  if (v instanceof PsDict) {
    const parts: string[] = [];
    for (const [key, x] of v.map) {
      const k = contentKey(x, depth + 1, budget);
      if (k === null) return null;
      parts.push(`${String(key)}=${k}`);
    }
    return `<<${parts.sort().join(' ')}>>`;
  }
  if (v instanceof PsOperator) return v.name;
  if (typeof v === 'number' || typeof v === 'boolean' || v === null || v instanceof PsReal) return String(v);
  // A file, say, which holds what no comparison can see.
  return null;
}

function deepText(v: PsValue, depth = 0): string {
  if (v instanceof PsName) return v.exec ? v.name : `/${v.name}`;
  if (v instanceof PsString) return v.bytes.length > 200 ? '(...)' : `(${v.text})`;
  if (v instanceof PsArray) {
    // An array can hold itself.
    const inner = depth > 3 || v.length > 400 ? '...' : v.items().map((x) => deepText(x, depth + 1)).join(' ');
    return v.exec ? `{${inner}}` : `[${inner}]`;
  }
  if (v instanceof PsOperator) return `--${v.name}--`;
  if (v === null) return 'null';
  if (v === MARK) return '-mark-';
  if (v instanceof PsDict) return '-dict-';
  if (typeof v === 'number' || typeof v === 'boolean' || v instanceof PsReal) return cvsText(v);
  return '-file-';
}

function describe(v: PsValue): string {
  if (v instanceof PsName) return v.name;
  if (v instanceof PsOperator) return v.name;
  return deepText(v).slice(0, 80);
}

/** Bookmarks and notes in UTF-16 stay as they are, and otherwise are text in PDFDocEncoding, close enough to Latin-1. */
function textOrBytes(b: Uint8Array): PdfObject {
  return new PdfString(b);
}

function pdfText(b: Uint8Array): string {
  if (b[0] === 0xfe && b[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < b.length; i += 2) out += String.fromCharCode((b[i] << 8) | b[i + 1]);
    return out;
  }
  let out = '';
  for (const c of b) out += String.fromCharCode(c);
  return out;
}

function nameText(v: PsValue | undefined): string | undefined {
  if (v instanceof PsName) return v.name;
  if (v instanceof PsString) return v.text;
  return undefined;
}

function namesOfTable(table: Array<string | undefined>): PsValue[] {
  const out: PsValue[] = [];
  for (let c = 0; c < 256; c++) {
    const ch = table[c];
    out.push(literal(ch ? (unicodeToGlyphName(ch.codePointAt(0)!) ?? '.notdef') : '.notdef'));
  }
  return out;
}

function isoLatin1Names(): PsValue[] {
  const out: PsValue[] = [];
  for (let c = 0; c < 256; c++) {
    if (c < 32 || (c >= 127 && c < 160)) {
      out.push(literal('.notdef'));
      continue;
    }
    let name = unicodeToGlyphName(c) ?? '.notdef';
    // The few places this encoding has names of its own.
    if (c === 45) name = 'minus';
    if (c === 39) name = 'quoteright';
    if (c === 96) name = 'quoteleft';
    if (c === 173) name = 'hyphen';
    if (c === 0xb7) name = 'periodcentered';
    if (c === 0xaf) name = 'macron';
    out.push(literal(name));
  }
  // The accents above the second control range.
  const accents: Record<number, string> = { 144: 'dotlessi', 145: 'grave', 146: 'acute', 147: 'circumflex', 148: 'tilde', 149: 'macron', 150: 'breve', 151: 'dotaccent', 152: 'dieresis', 154: 'ring', 155: 'cedilla', 157: 'hungarumlaut', 158: 'ogonek', 159: 'caron' };
  for (const [c, name] of Object.entries(accents)) out[Number(c)] = literal(name);
  return out;
}

function symbolNames(): PsValue[] {
  const table = symbolTable();
  const out: PsValue[] = [];
  for (let c = 0; c < 256; c++) out.push(literal((table[c] && glyphNameForSymbolCode('Symbol', c)) || '.notdef'));
  return out;
}

function zapfNames(): PsValue[] {
  const table = zapfTable();
  const out: PsValue[] = [];
  for (let c = 0; c < 256; c++) out.push(literal((table[c] && glyphNameForSymbolCode('ZapfDingbats', c)) || '.notdef'));
  return out;
}

/** A tint program as the text of a PDF Type 4 function, if it stays within what those can do. */
function calculatorText(p: PsArray): string | null {
  const parts: string[] = [];
  for (const item of p.items()) {
    if (typeof item === 'number') parts.push(fmt(item));
    else if (item instanceof PsReal) parts.push(fmt(item.value));
    else if (typeof item === 'boolean') parts.push(String(item));
    else if (item instanceof PsArray && item.exec) {
      const inner = calculatorText(item);
      if (inner === null) return null;
      parts.push(inner);
    } else {
      const name = item instanceof PsName && item.exec ? item.name : item instanceof PsOperator ? item.name : null;
      if (!name || !CALCULATOR.has(name)) return null;
      parts.push(name);
    }
  }
  return `{ ${parts.join(' ')} }`;
}

/** Mesh data given as numbers, as a stream of the kind a PDF wants. */
function encodeMesh(type: number, numbers: number[], comps: number, _perRow: number): { bytes: Uint8Array; entries: Record<string, PdfObject> } {
  const points: number[] = [];
  const colors: number[] = [];
  const out: Array<{ value: number; kind: 'flag' | 'x' | 'y' | 'c' }> = [];
  let at = 0;
  const point = (): void => {
    out.push({ value: numbers[at], kind: 'x' });
    out.push({ value: numbers[at + 1], kind: 'y' });
    points.push(numbers[at], numbers[at + 1]);
    at += 2;
  };
  const color = (): void => {
    for (let i = 0; i < comps; i++) {
      out.push({ value: numbers[at], kind: 'c' });
      colors.push(numbers[at]);
      at++;
    }
  };
  const flag = (): number => {
    const f = numbers[at++];
    out.push({ value: f, kind: 'flag' });
    return f;
  };
  while (at < numbers.length) {
    if (type === 4) {
      flag();
      point();
      color();
    } else if (type === 5) {
      point();
      color();
    } else {
      const f = flag();
      const pts = (type === 6 ? 12 : 16) - (f ? 4 : 0);
      for (let i = 0; i < pts; i++) point();
      for (let i = 0; i < (f ? 2 : 4); i++) color();
    }
  }
  const xs = points.filter((_, i) => i % 2 === 0);
  const ys = points.filter((_, i) => i % 2 === 1);
  const [x0, x1] = [Math.min(...xs), Math.max(...xs)];
  const [y0, y1] = [Math.min(...ys), Math.max(...ys)];
  const [c0, c1] = colors.length ? [Math.min(...colors), Math.max(...colors)] : [0, 1];
  const decode = [x0, x1 === x0 ? x0 + 1 : x1, y0, y1 === y0 ? y0 + 1 : y1];
  for (let i = 0; i < comps; i++) decode.push(c0, c1 === c0 ? c0 + 1 : c1);
  const bytes: number[] = [];
  const put = (v: number, n: number): void => {
    for (let i = n - 1; i >= 0; i--) bytes.push(Math.floor(v / 256 ** i) & 255);
  };
  for (const o of out) {
    if (o.kind === 'flag') put(o.value, 1);
    else if (o.kind === 'x') put(Math.round(((o.value - decode[0]) / (decode[1] - decode[0])) * 0xffffff), 3);
    else if (o.kind === 'y') put(Math.round(((o.value - decode[2]) / (decode[3] - decode[2])) * 0xffffff), 3);
    else put(Math.round(((o.value - decode[4]) / (decode[5] - decode[4])) * 0xffff), 2);
  }
  return { bytes: Uint8Array.from(bytes), entries: { BitsPerCoordinate: 24, BitsPerComponent: 16, BitsPerFlag: 8, Decode: decode } };
}

function rosOfCMap(name: string): [string, string, number] {
  if (/^(GB|UniGB)/.test(name)) return ['Adobe', 'GB1', 5];
  if (/^(B5|ETen|HK|CNS|UniCNS)/.test(name)) return ['Adobe', 'CNS1', 7];
  if (/^(KS|UniKS)/.test(name)) return ['Adobe', 'Korea1', 2];
  if (/^Identity/.test(name)) return ['Adobe', 'Identity', 0];
  return ['Adobe', 'Japan1', 6];
}

function cffFontName(data: Uint8Array): string {
  // The Name INDEX comes right after the header.
  const headerSize = data[2];
  const count = (data[headerSize] << 8) | data[headerSize + 1];
  if (!count) return 'Font';
  const offSize = data[headerSize + 2];
  const read = (at: number): number => {
    let v = 0;
    for (let i = 0; i < offSize; i++) v = v * 256 + data[at + i];
    return v;
  };
  const a = read(headerSize + 3);
  const b = read(headerSize + 3 + offSize);
  const base = headerSize + 3 + (count + 1) * offSize - 1;
  let out = '';
  for (let i = a; i < b; i++) out += String.fromCharCode(data[base + i]);
  return out || 'Font';
}

/** A job can come wrapped: a binary header on an EPS, or a printer's language switch in front. */
function prepareSource(source: Uint8Array): Uint8Array {
  let b = source;
  if (b[0] === 0xc5 && b[1] === 0xd0 && b[2] === 0xd3 && b[3] === 0xc6) {
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const at = view.getUint32(4, true);
    const length = view.getUint32(8, true);
    b = b.subarray(at, at + length);
  }
  const limit = Math.min(b.length, 8192);
  if (b[0] !== 0x25 || b[1] !== 0x21) {
    for (let i = 0; i + 1 < limit; i++) {
      if (b[i] === 0x25 && b[i + 1] === 0x21 && (i === 0 || b[i - 1] === 10 || b[i - 1] === 13 || b[i - 1] === 4)) {
        b = b.subarray(i);
        break;
      }
    }
  }
  return b;
}

function headText(b: Uint8Array): string {
  let out = '';
  const n = Math.min(b.length, 8192);
  for (let i = 0; i < n; i++) out += String.fromCharCode(b[i]);
  const end = out.indexOf('%%EndComments');
  return end > 0 ? out.slice(0, end) : out;
}

function findBoundingBox(b: Uint8Array): [number, number, number, number] | null {
  let text = '';
  const n = Math.min(b.length, 16384);
  for (let i = 0; i < n; i++) text += String.fromCharCode(b[i]);
  const parse = (t: string): [number, number, number, number] | null => {
    const hi = /%%HiResBoundingBox:\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)/.exec(t);
    const lo = /%%BoundingBox:\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)/.exec(t);
    const m = hi ?? lo;
    return m ? (m.slice(1, 5).map(Number) as [number, number, number, number]) : null;
  };
  const found = parse(text);
  if (found) return found;
  // At the end, if the comment up front said so.
  let tail = '';
  for (let i = Math.max(0, b.length - 16384); i < b.length; i++) tail += String.fromCharCode(b[i]);
  return parse(tail);
}

