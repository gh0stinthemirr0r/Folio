/**
 * Works out spreadsheet formulas, for those saved without a value, from programs that write workbooks without
 * calculating them, and for what a sheet asks at print time, such as a print area that depends on its data.
 */
import { formatCellValue } from './numfmt';

export type FormulaScalar = number | string | boolean | null;
export type FormulaValue = FormulaScalar | FormulaRange | FormulaArray;

/** Several values, as a function's array result. */
export class FormulaArray {
  constructor(readonly items: FormulaValue[]) {}
}

export interface EvaluateOptions {
  /** What a defined name stands for. */
  names?: (name: string, sheet: string | undefined) => string | undefined;
  /** The cell the formula is in, for ROW() and for a range used as one value. */
  at?: { col: number; row: number; sheet?: string };
  /** The extent of a sheet, for whole rows and columns. */
  size?: (sheet: string | undefined) => { rows: number; cols: number };
}

type Lookup = (sheet: string | undefined, col: number, row: number) => FormulaScalar;

/** A rectangle of cells. Its values are read only when something asks for them. */
export class FormulaRange {
  constructor(
    readonly sheet: string | undefined,
    readonly c0: number,
    readonly r0: number,
    readonly c1: number,
    readonly r1: number,
    private readonly look: Lookup,
  ) {}

  get width(): number {
    return this.c1 - this.c0 + 1;
  }

  get height(): number {
    return this.r1 - this.r0 + 1;
  }

  cell(col: number, row: number): FormulaScalar {
    return this.look(this.sheet, col, row);
  }

  values(): FormulaScalar[] {
    if (this.width * this.height > 2000000) throw new Error('#REF!');
    const out: FormulaScalar[] = [];
    for (let r = this.r0; r <= this.r1; r++) for (let c = this.c0; c <= this.c1; c++) out.push(this.look(this.sheet, c, r));
    return out;
  }
}

/** Cell references to numbers. Column letters and row numbers count from one, and the result from zero. */
export function parseCellRef(ref: string): { col: number; row: number } | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(ref);
  if (!m) return null;
  let col = 0;
  for (const ch of m[1].toUpperCase()) col = col * 26 + ch.charCodeAt(0) - 64;
  return { col: col - 1, row: Number(m[2]) - 1 };
}

const columnNumber = (letters: string): number => {
  let col = 0;
  for (const ch of letters.replace(/\$/g, '').toUpperCase()) col = col * 26 + ch.charCodeAt(0) - 64;
  return col - 1;
};

function flatten(args: FormulaValue[]): FormulaScalar[] {
  const out: FormulaScalar[] = [];
  for (const a of args) {
    if (a instanceof FormulaRange) out.push(...a.values());
    else if (a instanceof FormulaArray) out.push(...flatten(a.items));
    else out.push(a);
  }
  return out;
}

/** Numbers among a function's arguments. Those typed in directly count even as text, and those in cells do not. */
function numbersIn(args: FormulaValue[]): number[] {
  const out: number[] = [];
  for (const a of args) {
    if (a instanceof FormulaRange || a instanceof FormulaArray) {
      for (const v of flatten([a])) if (typeof v === 'number') out.push(v);
    } else if (typeof a === 'number') out.push(a);
    else if (typeof a === 'boolean') out.push(a ? 1 : 0);
    else if (typeof a === 'string' && a !== '') {
      const n = Number(a);
      if (!Number.isFinite(n)) throw new Error('#VALUE!');
      out.push(n);
    }
  }
  return out;
}

const toNumber = (v: FormulaScalar): number => {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v === null || v === '') return 0;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error('#VALUE!');
  return n;
};
const toText = (v: FormulaScalar): string => (v === null ? '' : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : typeof v === 'number' ? formatCellValue(v, undefined).text : v);
const truth = (v: FormulaScalar): boolean => (typeof v === 'string' ? v.length > 0 && v.toUpperCase() !== 'FALSE' : !!v);

/** Tests a value against a criterion as SUMIF writes it, such as ">5" or "apple". */
function criterion(test: FormulaScalar): (v: FormulaScalar) => boolean {
  const m = typeof test === 'string' ? /^(<=|>=|<>|<|>|=)?(.*)$/.exec(test) : null;
  const op = m?.[1] ?? '=';
  const raw = m ? m[2] : test;
  const n = raw === '' || raw === null || typeof raw === 'boolean' ? NaN : Number(raw);
  if (Number.isFinite(n)) {
    return (v) => {
      if (typeof v !== 'number') return op === '<>';
      return op === '=' ? v === n : op === '<>' ? v !== n : op === '<' ? v < n : op === '<=' ? v <= n : op === '>' ? v > n : v >= n;
    };
  }
  const text = String(raw ?? '').toLowerCase();
  const wild = new RegExp(`^${text.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 's');
  return (v) => {
    const hit = wild.test(toText(v).toLowerCase());
    return op === '<>' ? !hit : op === '=' ? hit && v !== null : false;
  };
}

const serialFromDate = (y: number, m: number, d: number): number => {
  const days = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000);
  // Excel counts a February 29 in 1900 that never was.
  return days < 61 && days > 0 ? days - 1 : days;
};

function dateFromSerial(serial: number): Date {
  const whole = Math.floor(serial);
  return new Date(Date.UTC(1899, 11, whole < 61 ? 31 : 30) + whole * 86400000);
}

class Formula {
  private i = 0;
  private readonly src: string;

  constructor(
    formula: string,
    private readonly look: Lookup,
    private readonly o: EvaluateOptions,
    private readonly depth: number,
  ) {
    this.src = formula.replace(/^=/, '');
  }

  run(): FormulaValue {
    const v = this.expression();
    this.skip();
    if (this.i < this.src.length) throw new Error('#NAME?');
    return v;
  }

  /** One value from what might be a range: the cell in line with this one, as Excel takes it. */
  private scalar(v: FormulaValue): FormulaScalar {
    if (v instanceof FormulaArray) return v.items.length ? this.scalar(v.items[0]) : null;
    if (!(v instanceof FormulaRange)) return v;
    if (v.width === 1 && v.height === 1) return v.cell(v.c0, v.r0);
    const at = this.o.at;
    if (at) {
      if (v.width === 1 && at.row >= v.r0 && at.row <= v.r1) return v.cell(v.c0, at.row);
      if (v.height === 1 && at.col >= v.c0 && at.col <= v.c1) return v.cell(at.col, v.r0);
    }
    throw new Error('#VALUE!');
  }

  private skip(): void {
    while (this.src[this.i] === ' ' || this.src[this.i] === '\n' || this.src[this.i] === '\r') this.i++;
  }

  private expression(): FormulaValue {
    return this.comparison();
  }

  private comparison(): FormulaValue {
    let a = this.concat();
    for (;;) {
      this.skip();
      const m = /^(<=|>=|<>|=|<|>)/.exec(this.src.slice(this.i, this.i + 2));
      if (!m) return a;
      this.i += m[0].length;
      const left = this.scalar(a);
      const right = this.scalar(this.concat());
      a = this.compare(left, right, m[0]);
    }
  }

  private compare(left: FormulaScalar, right: FormulaScalar, op: string): boolean {
    // Numbers sort before text, and text before true and false. An empty cell takes the other side's type.
    const rank = (v: FormulaScalar): number => (typeof v === 'number' ? 0 : typeof v === 'string' ? 1 : typeof v === 'boolean' ? 2 : -1);
    let [x, y] = [left, right];
    if (x === null) x = typeof y === 'string' ? '' : typeof y === 'boolean' ? false : 0;
    if (y === null) y = typeof x === 'string' ? '' : typeof x === 'boolean' ? false : 0;
    let order: number;
    if (rank(x) !== rank(y)) order = rank(x) - rank(y);
    else if (typeof x === 'string') {
      const [p, q] = [x.toLowerCase(), String(y).toLowerCase()];
      order = p < q ? -1 : p > q ? 1 : 0;
    } else order = Number(x) - Number(y);
    return op === '=' ? order === 0 : op === '<>' ? order !== 0 : op === '<' ? order < 0 : op === '>' ? order > 0 : op === '<=' ? order <= 0 : order >= 0;
  }

  private concat(): FormulaValue {
    let a = this.additive();
    for (;;) {
      this.skip();
      if (this.src[this.i] !== '&') return a;
      this.i++;
      a = toText(this.scalar(a)) + toText(this.scalar(this.additive()));
    }
  }

  private additive(): FormulaValue {
    let a = this.term();
    for (;;) {
      this.skip();
      const op = this.src[this.i];
      if (op !== '+' && op !== '-') return a;
      this.i++;
      const b = this.term();
      a = op === '+' ? toNumber(this.scalar(a)) + toNumber(this.scalar(b)) : toNumber(this.scalar(a)) - toNumber(this.scalar(b));
    }
  }

  private term(): FormulaValue {
    let a = this.power();
    for (;;) {
      this.skip();
      const op = this.src[this.i];
      if (op !== '*' && op !== '/') return a;
      this.i++;
      const b = this.power();
      const right = toNumber(this.scalar(b));
      if (op === '/' && right === 0) throw new Error('#DIV/0!');
      a = op === '*' ? toNumber(this.scalar(a)) * right : toNumber(this.scalar(a)) / right;
    }
  }

  private power(): FormulaValue {
    let a = this.unary();
    this.skip();
    while (this.src[this.i] === '^') {
      this.i++;
      a = Math.pow(toNumber(this.scalar(a)), toNumber(this.scalar(this.unary())));
      this.skip();
    }
    return a;
  }

  private unary(): FormulaValue {
    this.skip();
    if (this.src[this.i] === '-') {
      this.i++;
      return -toNumber(this.scalar(this.unary()));
    }
    if (this.src[this.i] === '+') {
      this.i++;
      return this.unary();
    }
    let v = this.primary();
    this.skip();
    while (this.src[this.i] === '%') {
      this.i++;
      v = toNumber(this.scalar(v)) / 100;
      this.skip();
    }
    return v;
  }

  private skipArgument(): void {
    let depth = 0;
    const src = this.src;
    while (this.i < src.length) {
      const ch = src[this.i];
      if (ch === '"' || ch === "'") {
        this.i++;
        while (this.i < src.length) {
          if (src[this.i] === ch) {
            if (src[this.i + 1] === ch) this.i += 2;
            else break;
          } else this.i++;
        }
        this.i++;
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') {
        if (!depth) return;
        depth--;
      } else if (ch === ',' && !depth) return;
      this.i++;
    }
  }

  private closeArguments(): void {
    this.skip();
    if (this.src[this.i] !== ')') throw new Error('#NAME?');
    this.i++;
  }

  /** IF only looks at the side it takes, so that the other may hold anything at all. */
  private ifFunction(): FormulaValue {
    const yes = truth(this.scalar(this.expression()));
    this.skip();
    let result: FormulaValue = yes;
    if (this.src[this.i] === ',') {
      this.i++;
      this.skip();
      if (yes) result = this.src[this.i] === ',' || this.src[this.i] === ')' ? 0 : this.expression();
      else this.skipArgument();
      this.skip();
      if (this.src[this.i] === ',') {
        this.i++;
        this.skip();
        if (!yes) result = this.src[this.i] === ')' ? 0 : this.expression();
        else this.skipArgument();
        this.skip();
      } else if (!yes) result = false;
    }
    this.closeArguments();
    return result;
  }

  private ifError(): FormulaValue {
    let result: FormulaValue = null;
    let failed = false;
    const start = this.i;
    try {
      result = this.expression();
      if (result instanceof FormulaRange && result.width === 1 && result.height === 1) result = this.scalar(result);
    } catch {
      failed = true;
      this.i = start;
      this.skipArgument();
    }
    this.skip();
    if (this.src[this.i] === ',') {
      this.i++;
      if (failed) result = this.expression();
      else this.skipArgument();
    } else if (failed) result = '';
    this.closeArguments();
    return result;
  }

  /** A function that asks whether its argument fails has to see the failure itself. */
  private errorTest(name: string): FormulaValue {
    const start = this.i;
    let message = '';
    try {
      this.scalar(this.expression());
    } catch (e) {
      message = (e as Error).message;
      this.i = start;
      this.skipArgument();
    }
    this.closeArguments();
    if (name === 'ISNA') return message === '#N/A';
    if (name === 'ISERR') return !!message && message !== '#N/A';
    return !!message;
  }

  private range(sheet: string | undefined, c0: number, r0: number, c1: number, r1: number): FormulaRange {
    return new FormulaRange(sheet, Math.min(c0, c1), Math.min(r0, r1), Math.max(c0, c1), Math.max(r0, r1), this.look);
  }

  private primary(): FormulaValue {
    this.skip();
    const src = this.src;
    const ch = src[this.i];
    if (ch === '(') {
      this.i++;
      const v = this.expression();
      this.closeArguments();
      return v;
    }
    if (ch === '{') {
      const end = src.indexOf('}', this.i);
      if (end < 0) throw new Error('#NAME?');
      const items = src.slice(this.i + 1, end).split(/[,;]/).map((t) => {
        const s = t.trim();
        if (/^".*"$/.test(s)) return s.slice(1, -1);
        const n = Number(s);
        return Number.isFinite(n) ? n : s.toUpperCase() === 'TRUE';
      });
      this.i = end + 1;
      return new FormulaArray(items);
    }
    if (ch === '"') {
      let out = '';
      this.i++;
      while (this.i < src.length) {
        if (src[this.i] === '"') {
          if (src[this.i + 1] === '"') {
            out += '"';
            this.i += 2;
            continue;
          }
          this.i++;
          return out;
        }
        out += src[this.i++];
      }
      throw new Error('#NAME?');
    }
    if (ch === '#') {
      const m = /^#(?:REF!|VALUE!|DIV\/0!|NAME\?|NUM!|N\/A|NULL!)/.exec(src.slice(this.i));
      if (m) throw new Error(m[0]);
    }
    const rest = src.slice(this.i);
    // A row range such as 17:17 has to be told from a plain number.
    const rows = /^\$?(\d+):\$?(\d+)/.exec(rest);
    if (rows) {
      this.i += rows[0].length;
      return this.range(undefined, 0, Number(rows[1]) - 1, this.extent(undefined).cols - 1, Number(rows[2]) - 1);
    }
    const number = /^(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/.exec(rest);
    if (number) {
      this.i += number[0].length;
      return Number(number[0]);
    }
    const quoted = /^'((?:[^']|'')+)'!/.exec(rest);
    const plain = quoted ? null : /^([A-Za-z_\u0080-￿][\w.\u0080-￿]*)!/.exec(rest);
    let sheet: string | undefined;
    if (quoted) {
      sheet = quoted[1].replace(/''/g, "'");
      this.i += quoted[0].length;
    } else if (plain) {
      sheet = plain[1];
      this.i += plain[0].length;
    }
    const after = src.slice(this.i);
    const sheetRows = sheet ? /^\$?(\d+):\$?(\d+)/.exec(after) : null;
    if (sheetRows) {
      this.i += sheetRows[0].length;
      return this.range(sheet, 0, Number(sheetRows[1]) - 1, this.extent(sheet).cols - 1, Number(sheetRows[2]) - 1);
    }
    const columns = /^\$?([A-Za-z]{1,3}):\$?([A-Za-z]{1,3})(?![\w(])/.exec(after);
    if (columns) {
      this.i += columns[0].length;
      return this.range(sheet, columnNumber(columns[1]), 0, columnNumber(columns[2]), this.extent(sheet).rows - 1);
    }
    const word = /^\$?[A-Za-z_\u0080-￿][\w.\u0080-￿]*\$?\d*/.exec(after);
    if (!word) throw new Error('#NAME?');
    const token = word[0];
    this.i += token.length;
    this.skip();
    if (src[this.i] === '(' && !sheet) {
      this.i++;
      return this.call(token.toUpperCase());
    }
    const upper = token.toUpperCase();
    if (upper === 'TRUE') return true;
    if (upper === 'FALSE') return false;
    const a = parseCellRef(token);
    if (a) {
      if (src[this.i] === ':') {
        const second = /^:\$?[A-Za-z]{1,3}\$?\d{1,7}/.exec(src.slice(this.i));
        if (!second) throw new Error('#REF!');
        this.i += second[0].length;
        const b = parseCellRef(second[0].slice(1))!;
        return this.range(sheet, a.col, a.row, b.col, b.row);
      }
      return this.range(sheet, a.col, a.row, a.col, a.row);
    }
    const defined = this.o.names?.(token, sheet ?? this.o.at?.sheet);
    if (defined !== undefined) {
      if (this.depth > 40) throw new Error('#REF!');
      return new Formula(defined, this.look, this.o, this.depth + 1).run();
    }
    throw new Error('#NAME?');
  }

  private extent(sheet: string | undefined): { rows: number; cols: number } {
    return this.o.size?.(sheet ?? this.o.at?.sheet) ?? { rows: 1048576, cols: 16384 };
  }

  private call(name: string): FormulaValue {
    this.skip();
    if (name === 'IF') return this.ifFunction();
    if (name === 'IFERROR') return this.ifError();
    if (name === 'ISERROR' || name === 'ISNA' || name === 'ISERR') return this.errorTest(name);
    const args: FormulaValue[] = [];
    if (this.src[this.i] !== ')') {
      for (;;) {
        this.skip();
        if (this.src[this.i] === ',' || this.src[this.i] === ')') args.push(null);
        else args.push(this.expression());
        this.skip();
        if (this.src[this.i] === ',') {
          this.i++;
          continue;
        }
        break;
      }
    }
    this.closeArguments();
    return this.apply(name, args);
  }

  private apply(name: string, args: FormulaValue[]): FormulaValue {
    const one = (i = 0): FormulaScalar => (args[i] === undefined ? null : this.scalar(args[i]));
    const num = (i = 0): number => toNumber(one(i));
    const text = (i = 0): string => toText(one(i));
    const roundTo = (v: number, places: number, how: (x: number) => number): number => {
      const p = 10 ** places;
      // Fifteen digits are all Excel keeps, and without this 1.005 rounds the wrong way.
      return (Math.sign(v) * how(Number((Math.abs(v) * p).toPrecision(15)))) / p;
    };
    switch (name) {
      case 'SUM':
        return numbersIn(args).reduce((a, b) => a + b, 0);
      case 'PRODUCT':
        return numbersIn(args).reduce((a, b) => a * b, 1);
      case 'AVERAGE': {
        const nums = numbersIn(args);
        if (!nums.length) throw new Error('#DIV/0!');
        return nums.reduce((a, b) => a + b, 0) / nums.length;
      }
      case 'MEDIAN': {
        const nums = numbersIn(args).sort((a, b) => a - b);
        if (!nums.length) throw new Error('#NUM!');
        return nums.length % 2 ? nums[(nums.length - 1) / 2] : (nums[nums.length / 2 - 1] + nums[nums.length / 2]) / 2;
      }
      case 'STDEV':
      case 'STDEV.S':
      case 'VAR':
      case 'VAR.S': {
        const nums = numbersIn(args);
        if (nums.length < 2) throw new Error('#DIV/0!');
        const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
        const variance = nums.reduce((a, b) => a + (b - mean) ** 2, 0) / (nums.length - 1);
        return name.startsWith('VAR') ? variance : Math.sqrt(variance);
      }
      case 'MIN': {
        const nums = numbersIn(args);
        return nums.length ? Math.min(...nums) : 0;
      }
      case 'MAX': {
        const nums = numbersIn(args);
        return nums.length ? Math.max(...nums) : 0;
      }
      case 'COUNT':
        return numbersIn(args.map((a) => (a instanceof FormulaRange || a instanceof FormulaArray ? a : typeof a === 'string' && !Number.isFinite(Number(a)) ? null : a))).length;
      case 'COUNTA':
        return flatten(args).filter((a) => a !== null).length;
      case 'COUNTBLANK':
        return flatten(args).filter((a) => a === null || a === '').length;
      case 'SUBTOTAL': {
        const fn = num(0) % 100;
        const table: Record<number, string> = { 1: 'AVERAGE', 2: 'COUNT', 3: 'COUNTA', 4: 'MAX', 5: 'MIN', 6: 'PRODUCT', 7: 'STDEV', 9: 'SUM', 10: 'VAR' };
        if (!table[fn]) throw new Error('#VALUE!');
        return this.apply(table[fn], args.slice(1));
      }
      case 'SUMIF':
      case 'COUNTIF':
      case 'AVERAGEIF': {
        const range = flatten([args[0]]);
        const test = criterion(one(1));
        if (name === 'COUNTIF') return range.filter(test).length;
        const sums = args[2] !== undefined ? flatten([args[2]]) : range;
        const hits = range.flatMap((v, i) => (test(v) && typeof sums[i] === 'number' ? [sums[i] as number] : []));
        if (name === 'SUMIF') return hits.reduce((a, b) => a + b, 0);
        if (!hits.length) throw new Error('#DIV/0!');
        return hits.reduce((a, b) => a + b, 0) / hits.length;
      }
      case 'SUMPRODUCT': {
        const lists = args.map((a) => flatten([a]));
        const n = lists[0]?.length ?? 0;
        if (lists.some((l) => l.length !== n)) throw new Error('#VALUE!');
        let total = 0;
        for (let i = 0; i < n; i++) total += lists.reduce((p, l) => p * (typeof l[i] === 'number' ? (l[i] as number) : 0), 1);
        return total;
      }
      case 'ABS':
        return Math.abs(num());
      case 'SIGN':
        return Math.sign(num());
      case 'INT':
        return Math.floor(num());
      case 'ROUND':
        return roundTo(num(), num(1), (x) => Math.floor(x + 0.5));
      case 'ROUNDUP':
        return roundTo(num(), num(1), Math.ceil);
      case 'ROUNDDOWN':
      case 'TRUNC':
        return roundTo(num(), num(1), Math.floor);
      case 'CEILING': {
        const s = args[1] === undefined ? 1 : num(1);
        return s === 0 ? 0 : Math.ceil(num() / s) * s;
      }
      case 'FLOOR': {
        const s = args[1] === undefined ? 1 : num(1);
        if (s === 0) throw new Error('#DIV/0!');
        return Math.floor(num() / s) * s;
      }
      case 'MOD': {
        const d = num(1);
        if (!d) throw new Error('#DIV/0!');
        return num() - d * Math.floor(num() / d);
      }
      case 'POWER':
        return Math.pow(num(), num(1));
      case 'SQRT': {
        if (num() < 0) throw new Error('#NUM!');
        return Math.sqrt(num());
      }
      case 'EXP':
        return Math.exp(num());
      case 'LN':
        return Math.log(num());
      case 'LOG10':
        return Math.log10(num());
      case 'LOG':
        return Math.log(num()) / Math.log(args[1] === undefined ? 10 : num(1));
      case 'PI':
        return Math.PI;
      case 'AND': {
        const list = flatten(args).filter((a) => a !== null && typeof a !== 'string');
        return list.every((a) => !!a);
      }
      case 'OR':
        return flatten(args).filter((a) => typeof a !== 'string').some((a) => !!a);
      case 'NOT':
        return !truth(one());
      case 'TRUE':
        return true;
      case 'FALSE':
        return false;
      case 'NA':
        throw new Error('#N/A');
      case 'ISBLANK':
        return one() === null;
      case 'ISNUMBER':
        return typeof one() === 'number';
      case 'ISTEXT':
        return typeof one() === 'string';
      case 'ISNONTEXT':
        return typeof one() !== 'string';
      case 'ISLOGICAL':
        return typeof one() === 'boolean';
      case 'N': {
        const v = one();
        return typeof v === 'number' ? v : typeof v === 'boolean' ? (v ? 1 : 0) : 0;
      }
      case 'T': {
        const v = one();
        return typeof v === 'string' ? v : '';
      }
      case 'CONCAT':
      case 'CONCATENATE':
        return flatten(args).map(toText).join('');
      case 'TEXTJOIN': {
        const skip = truth(one(1));
        const parts = flatten(args.slice(2)).filter((v) => !skip || (v !== null && v !== '')).map(toText);
        return parts.join(text(0));
      }
      case 'LEN':
        return text().length;
      case 'UPPER':
        return text().toUpperCase();
      case 'LOWER':
        return text().toLowerCase();
      case 'PROPER':
        return text().toLowerCase().replace(/(^|[^\p{L}])(\p{L})/gu, (_m, a: string, b: string) => a + b.toUpperCase());
      case 'TRIM':
        return text().trim().replace(/ +/g, ' ');
      case 'LEFT':
        return text().slice(0, args[1] === undefined ? 1 : num(1));
      case 'RIGHT': {
        const t = text();
        return t.slice(Math.max(0, t.length - (args[1] === undefined ? 1 : num(1))));
      }
      case 'MID': {
        const start = num(1) - 1;
        return text().slice(start, start + num(2));
      }
      case 'REPT':
        return text().repeat(Math.min(32767, Math.max(0, num(1))));
      case 'EXACT':
        return text(0) === text(1);
      case 'FIND':
      case 'SEARCH': {
        const from = (args[2] === undefined ? 1 : num(2)) - 1;
        const fold = (s: string): string => (name === 'SEARCH' ? s.toLowerCase() : s);
        const at = fold(text(1)).indexOf(fold(text(0)), from);
        if (at < 0) throw new Error('#VALUE!');
        return at + 1;
      }
      case 'SUBSTITUTE': {
        const [t, from, to] = [text(0), text(1), text(2)];
        if (!from) return t;
        if (args[3] === undefined) return t.split(from).join(to);
        const nth = num(3);
        let at = -1;
        for (let i = 0; i < nth; i++) {
          at = t.indexOf(from, at + 1);
          if (at < 0) return t;
        }
        return t.slice(0, at) + to + t.slice(at + from.length);
      }
      case 'REPLACE': {
        const t = text(0);
        const start = num(1) - 1;
        return t.slice(0, start) + text(3) + t.slice(start + num(2));
      }
      case 'VALUE': {
        const v = one();
        if (typeof v === 'number') return v;
        const n = Number(toText(v).replace(/[$,\s]/g, ''));
        if (!Number.isFinite(n)) throw new Error('#VALUE!');
        return n;
      }
      case 'TEXT': {
        const v = one();
        return formatCellValue(typeof v === 'number' ? v : toText(v), text(1)).text;
      }
      case 'CHOOSE': {
        const k = Math.floor(num());
        if (k < 1 || k >= args.length) throw new Error('#VALUE!');
        return args[k];
      }
      case 'ROW': {
        const v = args[0];
        if (v instanceof FormulaRange) return v.r0 + 1;
        if (this.o.at) return this.o.at.row + 1;
        throw new Error('#VALUE!');
      }
      case 'COLUMN': {
        const v = args[0];
        if (v instanceof FormulaRange) return v.c0 + 1;
        if (this.o.at) return this.o.at.col + 1;
        throw new Error('#VALUE!');
      }
      case 'ROWS': {
        const v = args[0];
        return v instanceof FormulaRange ? v.height : 1;
      }
      case 'COLUMNS': {
        const v = args[0];
        return v instanceof FormulaRange ? v.width : 1;
      }
      case 'OFFSET': {
        const base = args[0];
        if (!(base instanceof FormulaRange)) throw new Error('#VALUE!');
        const r0 = base.r0 + num(1);
        const c0 = base.c0 + num(2);
        const h = args[3] === undefined || args[3] === null ? base.height : num(3);
        const w = args[4] === undefined || args[4] === null ? base.width : num(4);
        if (r0 < 0 || c0 < 0 || h < 1 || w < 1) throw new Error('#REF!');
        return this.range(base.sheet, c0, r0, c0 + w - 1, r0 + h - 1);
      }
      case 'INDEX': {
        const base = args[0];
        if (!(base instanceof FormulaRange)) {
          if (base instanceof FormulaArray) return base.items[Math.max(0, num(1) - 1)] ?? null;
          return base ?? null;
        }
        let row = args[1] === undefined || args[1] === null ? 0 : num(1);
        let col = args[2] === undefined || args[2] === null ? 0 : num(2);
        if (args[2] === undefined && base.height === 1) [row, col] = [1, row];
        if (row > base.height || col > base.width || row < 0 || col < 0) throw new Error('#REF!');
        return this.range(base.sheet, col ? base.c0 + col - 1 : base.c0, row ? base.r0 + row - 1 : base.r0, col ? base.c0 + col - 1 : base.c1, row ? base.r0 + row - 1 : base.r1);
      }
      case 'MATCH': {
        const want = one(0);
        const list = flatten([args[1]]);
        const kind = args[2] === undefined ? 1 : num(2);
        if (kind === 0) {
          const test = typeof want === 'string' ? criterion(want) : (v: FormulaScalar) => v === want;
          const at = list.findIndex(test);
          if (at < 0) throw new Error('#N/A');
          return at + 1;
        }
        let best = -1;
        list.forEach((v, i) => {
          if (v === null || typeof v !== typeof want) return;
          if (kind > 0 ? (v as number) <= (want as number) : (v as number) >= (want as number)) best = i;
        });
        if (best < 0) throw new Error('#N/A');
        return best + 1;
      }
      case 'VLOOKUP':
      case 'HLOOKUP': {
        const table = args[1];
        if (!(table instanceof FormulaRange)) throw new Error('#REF!');
        const want = one(0);
        const vertical = name === 'VLOOKUP';
        const index = num(2);
        const exact = args[3] !== undefined && !truth(one(3));
        const count = vertical ? table.height : table.width;
        if (index < 1 || index > (vertical ? table.width : table.height)) throw new Error('#REF!');
        const key = (i: number): FormulaScalar => (vertical ? table.cell(table.c0, table.r0 + i) : table.cell(table.c0 + i, table.r0));
        let found = -1;
        for (let i = 0; i < count; i++) {
          const k = key(i);
          if (exact) {
            if ((typeof want === 'string' && typeof k === 'string' && k.toLowerCase() === want.toLowerCase()) || k === want) {
              found = i;
              break;
            }
          } else if (k !== null && typeof k === typeof want && (k as number) <= (want as number)) found = i;
        }
        if (found < 0) throw new Error('#N/A');
        return vertical ? table.cell(table.c0 + index - 1, table.r0 + found) : table.cell(table.c0 + found, table.r0 + index - 1);
      }
      case 'TODAY': {
        const d = new Date();
        return serialFromDate(d.getFullYear(), d.getMonth() + 1, d.getDate());
      }
      case 'NOW': {
        const d = new Date();
        return serialFromDate(d.getFullYear(), d.getMonth() + 1, d.getDate()) + (d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()) / 86400;
      }
      case 'DATE':
        return serialFromDate(num(0), num(1), num(2));
      case 'YEAR':
        return dateFromSerial(num()).getUTCFullYear();
      case 'MONTH':
        return dateFromSerial(num()).getUTCMonth() + 1;
      case 'DAY':
        return dateFromSerial(num()).getUTCDate();
      case 'PMT': {
        const [rate, periods, present] = [num(0), num(1), num(2)];
        const future = args[3] === undefined ? 0 : num(3);
        const due = args[4] !== undefined && truth(one(4)) ? 1 : 0;
        if (rate === 0) return -(present + future) / periods;
        const growth = (1 + rate) ** periods;
        return -((present * growth + future) * rate) / ((1 + rate * due) * (growth - 1));
      }
      default:
        throw new Error('#NAME?');
    }
  }
}

/** Worked out from a formula's text, with nothing but arithmetic and the functions above. */
export function evaluateFormula(formula: string, lookup: Lookup, options: EvaluateOptions = {}): FormulaValue {
  return new Formula(formula, lookup, options, 0).run();
}

/** What a formula comes to as one value. */
export function evaluateToScalar(formula: string, lookup: Lookup, options: EvaluateOptions = {}): FormulaScalar {
  const v = evaluateFormula(formula, lookup, options);
  if (v instanceof FormulaRange) {
    if (v.width === 1 && v.height === 1) return v.cell(v.c0, v.r0);
    const at = options.at;
    if (at && v.width === 1 && at.row >= v.r0 && at.row <= v.r1) return v.cell(v.c0, at.row);
    if (at && v.height === 1 && at.col >= v.c0 && at.col <= v.c1) return v.cell(at.col, v.r0);
    throw new Error('#VALUE!');
  }
  if (v instanceof FormulaArray) {
    const first = v.items[0];
    return first instanceof FormulaRange || first instanceof FormulaArray || first === undefined ? null : first;
  }
  return v;
}

/** Moves a formula's relative references, as Excel does when filling down or across. */
export function shiftFormula(formula: string, dc: number, dr: number): string {
  // Strings stay as they are, and so does anything that only looks like a reference.
  return formula.replace(/("(?:[^"]|"")*")|(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?![\w(.!])/g, (whole, str, ca, col, ra, row, at, full) => {
    if (str) return whole;
    const before = full[at - 1];
    if (before && /[\w.]/.test(before)) return whole;
    let c = 0;
    for (const ch of String(col).toUpperCase()) c = c * 26 + ch.charCodeAt(0) - 64;
    const nc = ca ? c : c + dc;
    const nr = ra ? Number(row) : Number(row) + dr;
    if (nc < 1 || nr < 1) return whole;
    let letters = '';
    for (let n = nc; n > 0; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
    return `${ca}${letters}${ra}${nr}`;
  });
}
