// FormCalc, the calculation language of XFA forms, interpreted over a form's tree. It can read and set the form, and nothing else.
import { XfaForm, XfaNode, XfaValue } from './xfa-model';

type Value = XfaValue | Value[] | XfaNode;

interface Ctx {
  form: XfaForm;
  self: XfaNode;
  scopes: Array<Map<string, Value>>;
  functions: Map<string, { params: string[]; body: Stmt[] }>;
  steps: { left: number };
  /** Reading and setting properties goes through whoever runs scripts. */
  get(node: XfaNode, prop: string): Value;
  set(node: XfaNode, prop: string, value: Value): void;
}

type Token = { kind: 'num'; value: number } | { kind: 'str'; value: string } | { kind: 'id'; value: string } | { kind: 'op'; value: string } | { kind: 'end' };

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === ';' || (c === '/' && src[i + 1] === '/')) {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (/\d/.test(c) || (c === '.' && /\d/.test(src[i + 1] ?? ''))) {
      const m = /^(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/.exec(src.slice(i))!;
      out.push({ kind: 'num', value: Number(m[0]) });
      i += m[0].length;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let s = '';
      while (j < src.length) {
        if (src[j] === '"') {
          if (src[j + 1] === '"') {
            s += '"';
            j += 2;
            continue;
          }
          break;
        }
        if (src[j] === '\\' && src[j + 1] === 'u') {
          s += String.fromCharCode(parseInt(src.slice(j + 2, j + 6), 16));
          j += 6;
          continue;
        }
        s += src[j++];
      }
      out.push({ kind: 'str', value: s });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_$!#]/.test(c) || c.charCodeAt(0) > 127) {
      let j = i + 1;
      while (j < src.length && (/[A-Za-z0-9_$]/.test(src[j]) || src.charCodeAt(j) > 127)) j++;
      out.push({ kind: 'id', value: src.slice(i, j) });
      i = j;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['<=', '>=', '==', '<>', '..', '.#', '.*'].includes(two)) {
      out.push({ kind: 'op', value: two });
      i += 2;
      continue;
    }
    out.push({ kind: 'op', value: c });
    i++;
  }
  out.push({ kind: 'end' });
  return out;
}

type Expr =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'null' }
  | { t: 'ref'; path: RefPart[] }
  | { t: 'call'; target: Expr | null; name: string; args: Expr[] }
  | { t: 'bin'; op: string; a: Expr; b: Expr }
  | { t: 'un'; op: string; a: Expr };

interface RefPart {
  name: string;
  index?: Expr | '*';
  deep?: boolean;
}

type Stmt =
  | { t: 'expr'; e: Expr }
  | { t: 'assign'; to: Expr; e: Expr }
  | { t: 'var'; name: string; e: Expr | null }
  | { t: 'if'; arms: Array<{ c: Expr; body: Stmt[] }>; other: Stmt[] | null }
  | { t: 'while'; c: Expr; body: Stmt[] }
  | { t: 'for'; name: string; from: Expr; to: Expr; down: boolean; step: Expr | null; body: Stmt[] }
  | { t: 'foreach'; name: string; list: Expr[]; body: Stmt[] }
  | { t: 'break' }
  | { t: 'continue' }
  | { t: 'do'; body: Stmt[] }
  | { t: 'func'; name: string; params: string[]; body: Stmt[] };

const lower = (t: Token): string | null => (t.kind === 'id' ? t.value.toLowerCase() : null);

class Parser {
  private i = 0;
  constructor(private toks: Token[]) {}

  private peek(): Token {
    return this.toks[this.i];
  }

  private isWord(...words: string[]): boolean {
    const w = lower(this.peek());
    return !!w && words.includes(w);
  }

  private isOp(op: string): boolean {
    const t = this.peek();
    return t.kind === 'op' && t.value === op;
  }

  private takeOp(op: string): boolean {
    if (this.isOp(op)) {
      this.i++;
      return true;
    }
    return false;
  }

  private takeWord(word: string): boolean {
    if (this.isWord(word)) {
      this.i++;
      return true;
    }
    return false;
  }

  private expectWord(word: string): void {
    if (!this.takeWord(word)) throw new Error(`Expected ${word} in a FormCalc script`);
  }

  program(until: string[] = []): Stmt[] {
    const out: Stmt[] = [];
    while (this.peek().kind !== 'end' && !this.isWord(...until)) out.push(this.statement());
    return out;
  }

  private statement(): Stmt {
    if (this.takeWord('if')) {
      const arms: Array<{ c: Expr; body: Stmt[] }> = [];
      const paren = (): Expr => {
        if (!this.takeOp('(')) throw new Error('Expected ( after if');
        const c = this.expr();
        if (!this.takeOp(')')) throw new Error('Expected ) in if');
        return c;
      };
      const c = paren();
      this.expectWord('then');
      arms.push({ c, body: this.program(['elseif', 'else', 'endif']) });
      while (this.takeWord('elseif')) {
        const more = paren();
        this.expectWord('then');
        arms.push({ c: more, body: this.program(['elseif', 'else', 'endif']) });
      }
      const other = this.takeWord('else') ? this.program(['endif']) : null;
      this.expectWord('endif');
      return { t: 'if', arms, other };
    }
    if (this.takeWord('while')) {
      this.takeOp('(');
      const c = this.expr();
      this.takeOp(')');
      this.expectWord('do');
      const body = this.program(['endwhile']);
      this.expectWord('endwhile');
      return { t: 'while', c, body };
    }
    if (this.takeWord('for')) {
      this.takeWord('var');
      const name = (this.toks[this.i++] as { value: string }).value;
      this.takeOp('=');
      const from = this.expr();
      const down = this.isWord('downto');
      if (!this.takeWord('upto') && !this.takeWord('downto')) throw new Error('Expected upto in a for');
      const to = this.expr();
      const step = this.takeWord('step') ? this.expr() : null;
      this.expectWord('do');
      const body = this.program(['endfor']);
      this.expectWord('endfor');
      return { t: 'for', name, from, to, down, step, body };
    }
    if (this.takeWord('foreach')) {
      const name = (this.toks[this.i++] as { value: string }).value;
      this.expectWord('in');
      this.takeOp('(');
      const list: Expr[] = [];
      while (!this.isOp(')')) {
        list.push(this.expr());
        if (!this.takeOp(',')) break;
      }
      this.takeOp(')');
      this.expectWord('do');
      const body = this.program(['endfor']);
      this.expectWord('endfor');
      return { t: 'foreach', name, list, body };
    }
    if (this.takeWord('func')) {
      const name = (this.toks[this.i++] as { value: string }).value;
      this.takeOp('(');
      const params: string[] = [];
      while (!this.isOp(')')) {
        params.push((this.toks[this.i++] as { value: string }).value);
        if (!this.takeOp(',')) break;
      }
      this.takeOp(')');
      this.expectWord('do');
      const body = this.program(['endfunc']);
      this.expectWord('endfunc');
      return { t: 'func', name: name.toLowerCase(), params, body };
    }
    if (this.takeWord('do')) {
      const body = this.program(['end']);
      this.expectWord('end');
      return { t: 'do', body };
    }
    if (this.takeWord('break')) return { t: 'break' };
    if (this.takeWord('continue')) return { t: 'continue' };
    if (this.takeWord('var')) {
      const name = (this.toks[this.i++] as { value: string }).value;
      const e = this.takeOp('=') ? this.expr() : null;
      return { t: 'var', name, e };
    }
    const e = this.expr();
    if (this.takeOp('=')) return { t: 'assign', to: e, e: this.expr() };
    return { t: 'expr', e };
  }

  private expr(): Expr {
    return this.or();
  }

  private binary(next: () => Expr, ops: string[]): Expr {
    let a = next();
    for (;;) {
      const t = this.peek();
      const op = t.kind === 'op' ? t.value : lower(t);
      if (!op || !ops.includes(op)) return a;
      this.i++;
      a = { t: 'bin', op, a, b: next() };
    }
  }

  private or(): Expr {
    return this.binary(() => this.and(), ['|', 'or']);
  }

  private and(): Expr {
    return this.binary(() => this.equal(), ['&', 'and']);
  }

  private equal(): Expr {
    return this.binary(() => this.relate(), ['==', '<>', 'eq', 'ne']);
  }

  private relate(): Expr {
    return this.binary(() => this.add(), ['<', '>', '<=', '>=', 'lt', 'gt', 'le', 'ge']);
  }

  private add(): Expr {
    return this.binary(() => this.mul(), ['+', '-']);
  }

  private mul(): Expr {
    return this.binary(() => this.unary(), ['*', '/']);
  }

  private unary(): Expr {
    const t = this.peek();
    if (t.kind === 'op' && (t.value === '-' || t.value === '+')) {
      this.i++;
      return { t: 'un', op: t.value, a: this.unary() };
    }
    if (lower(t) === 'not') {
      this.i++;
      return { t: 'un', op: 'not', a: this.unary() };
    }
    return this.primary();
  }

  private args(): Expr[] {
    const out: Expr[] = [];
    while (!this.isOp(')')) {
      out.push(this.expr());
      if (!this.takeOp(',')) break;
    }
    this.takeOp(')');
    return out;
  }

  private primary(): Expr {
    const t = this.toks[this.i++];
    if (t.kind === 'num') return { t: 'num', v: t.value };
    if (t.kind === 'str') return { t: 'str', v: t.value };
    if (t.kind === 'op' && t.value === '(') {
      const e = this.expr();
      this.takeOp(')');
      return e;
    }
    if (t.kind === 'id') {
      const w = t.value.toLowerCase();
      if (w === 'null') return { t: 'null' };
      if (this.takeOp('(')) return { t: 'call', target: null, name: w, args: this.args() };
      const path: RefPart[] = [{ name: t.value }];
      return this.refRest(path);
    }
    throw new Error('A FormCalc script could not be read');
  }

  private refRest(path: RefPart[]): Expr {
    const index = (): RefPart['index'] => {
      if (!this.takeOp('[')) return undefined;
      if (this.takeOp('*')) {
        this.takeOp(']');
        return '*';
      }
      const e = this.expr();
      this.takeOp(']');
      return e;
    };
    path[path.length - 1].index = index();
    for (;;) {
      if (this.isOp('.') || this.isOp('..') || this.isOp('.#')) {
        const op = (this.toks[this.i++] as { value: string }).value;
        const next = this.toks[this.i++];
        if (next.kind !== 'id') throw new Error('Expected a name in a reference');
        const name = op === '.#' ? `#${next.value}` : next.value;
        if (this.takeOp('(')) {
          // A method on what the reference finds.
          return { t: 'call', target: { t: 'ref', path }, name: name.toLowerCase(), args: this.args() };
        }
        path.push({ name, deep: op === '..' || undefined });
        path[path.length - 1].index = index();
        continue;
      }
      return { t: 'ref', path };
    }
  }
}

class Break extends Error {}
class Continue extends Error {}

const STEP_LIMIT = 200000;

const isNode = (v: Value): v is XfaNode => v instanceof XfaNode;

function plain(c: Ctx, v: Value): XfaValue {
  if (isNode(v)) return plain(c, c.get(v, 'rawValue'));
  if (Array.isArray(v)) return v.length ? plain(c, v[0]) : null;
  return v as XfaValue;
}

function toNumber(c: Ctx, v: Value): number {
  const p = plain(c, v);
  if (p === null || p === '') return 0;
  if (typeof p === 'number') return p;
  if (typeof p === 'boolean') return p ? 1 : 0;
  const n = Number(p);
  return Number.isNaN(n) ? 0 : n;
}

const toText = (c: Ctx, v: Value): string => {
  const p = plain(c, v);
  if (p === null) return '';
  if (typeof p === 'number') return fmtNumber(p);
  return String(p);
};

function fmtNumber(n: number): string {
  if (!Number.isFinite(n)) return '0';
  return String(Math.round(n * 1e11) / 1e11);
}

function flatten(c: Ctx, values: Value[]): Value[] {
  const out: Value[] = [];
  for (const v of values) {
    if (Array.isArray(v)) out.push(...flatten(c, v));
    else out.push(v);
  }
  return out;
}

const numbersOf = (c: Ctx, values: Value[]): number[] => flatten(c, values).filter((v) => plain(c, v) !== null && plain(c, v) !== '').map((v) => toNumber(c, v));

const DAY = 86400000;
// Day numbers count from the first of January 1900, which is day one.
const dayFromDate = (d: Date): number => Math.round((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(1900, 0, 1)) / DAY) + 1;
const dateFromDay = (n: number): Date => new Date(Date.UTC(1900, 0, 1) + (n - 1) * DAY);
const pad = (v: number, w = 2): string => String(v).padStart(w, '0');

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function parseDate(text: string, picture: string): Date | null {
  const pic = picture || 'YYYY-MM-DD';
  let i = 0;
  let year = 1900;
  let month = 1;
  let day = 1;
  for (const m of pic.matchAll(/YYYY|YY|MMMM|MMM|MM|M|DD|D|[^YMD]+/g)) {
    const tok = m[0];
    if (tok === 'YYYY' || tok === 'MM' || tok === 'DD' || tok === 'YY') {
      const len = tok.length;
      const part = text.slice(i, i + len);
      if (!/^\d+$/.test(part)) return null;
      i += len;
      if (tok === 'YYYY') year = Number(part);
      else if (tok === 'YY') year = 2000 + Number(part);
      else if (tok === 'MM') month = Number(part);
      else day = Number(part);
    } else if (tok === 'M' || tok === 'D') {
      const d = /^\d{1,2}/.exec(text.slice(i));
      if (!d) return null;
      i += d[0].length;
      if (tok === 'M') month = Number(d[0]);
      else day = Number(d[0]);
    } else if (tok === 'MMMM' || tok === 'MMM') {
      const found = MONTHS.findIndex((name) => text.slice(i).toLowerCase().startsWith((tok === 'MMM' ? name.slice(0, 3) : name).toLowerCase()));
      if (found < 0) return null;
      month = found + 1;
      i += tok === 'MMM' ? 3 : MONTHS[found].length;
    } else i += tok.length;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCMonth() === month - 1 ? d : null;
}

function formatDate(d: Date, picture: string): string {
  return (picture || 'YYYY-MM-DD').replace(/YYYY|YY|MMMM|MMM|MM|M|EEEE|EEE|DD|D/g, (t) => {
    switch (t) {
      case 'YYYY': return String(d.getUTCFullYear());
      case 'YY': return pad(d.getUTCFullYear() % 100);
      case 'MMMM': return MONTHS[d.getUTCMonth()];
      case 'MMM': return MONTHS[d.getUTCMonth()].slice(0, 3);
      case 'MM': return pad(d.getUTCMonth() + 1);
      case 'M': return String(d.getUTCMonth() + 1);
      case 'EEEE': return DAYS[d.getUTCDay()];
      case 'EEE': return DAYS[d.getUTCDay()].slice(0, 3);
      case 'DD': return pad(d.getUTCDate());
      default: return String(d.getUTCDate());
    }
  });
}

const FUNCTIONS: Record<string, (c: Ctx, a: Value[]) => Value> = {
  abs: (c, a) => (plain(c, a[0]) === null ? null : Math.abs(toNumber(c, a[0]))),
  avg: (c, a) => {
    const n = numbersOf(c, a);
    return n.length ? n.reduce((x, y) => x + y, 0) / n.length : null;
  },
  ceil: (c, a) => (plain(c, a[0]) === null ? null : Math.ceil(toNumber(c, a[0]))),
  count: (c, a) => flatten(c, a).filter((v) => plain(c, v) !== null).length,
  floor: (c, a) => (plain(c, a[0]) === null ? null : Math.floor(toNumber(c, a[0]))),
  max: (c, a) => {
    const n = numbersOf(c, a);
    return n.length ? Math.max(...n) : null;
  },
  min: (c, a) => {
    const n = numbersOf(c, a);
    return n.length ? Math.min(...n) : null;
  },
  mod: (c, a) => {
    const d = toNumber(c, a[1]);
    if (!d) throw new Error('Mod by zero');
    return toNumber(c, a[0]) % d;
  },
  round: (c, a) => {
    if (plain(c, a[0]) === null) return null;
    const k = 10 ** (a[1] === undefined ? 0 : toNumber(c, a[1]));
    const v = toNumber(c, a[0]);
    return (Math.sign(v) * Math.round(Math.abs(v) * k + 1e-9)) / k;
  },
  sum: (c, a) => {
    const n = numbersOf(c, a);
    return n.length ? n.reduce((x, y) => x + y, 0) : null;
  },
  concat: (c, a) => flatten(c, a).map((v) => toText(c, v)).join(''),
  left: (c, a) => toText(c, a[0]).slice(0, Math.max(0, toNumber(c, a[1]))),
  right: (c, a) => {
    const s = toText(c, a[0]);
    return s.slice(Math.max(0, s.length - toNumber(c, a[1])));
  },
  substr: (c, a) => toText(c, a[0]).substr(Math.max(0, toNumber(c, a[1]) - 1), toNumber(c, a[2])),
  len: (c, a) => toText(c, a[0]).length,
  lower: (c, a) => toText(c, a[0]).toLowerCase(),
  upper: (c, a) => toText(c, a[0]).toUpperCase(),
  ltrim: (c, a) => toText(c, a[0]).replace(/^\s+/, ''),
  rtrim: (c, a) => toText(c, a[0]).replace(/\s+$/, ''),
  replace: (c, a) => toText(c, a[0]).split(toText(c, a[1])).join(a[2] === undefined ? '' : toText(c, a[2])),
  at: (c, a) => toText(c, a[0]).indexOf(toText(c, a[1])) + 1,
  space: (c, a) => ' '.repeat(Math.max(0, toNumber(c, a[0]))),
  stuff: (c, a) => {
    const s = toText(c, a[0]);
    const start = Math.max(0, toNumber(c, a[1]) - 1);
    return s.slice(0, start) + (a[3] === undefined ? '' : toText(c, a[3])) + s.slice(start + toNumber(c, a[2]));
  },
  str: (c, a) => {
    const width = a[1] === undefined ? 10 : toNumber(c, a[1]);
    const digits = a[2] === undefined ? 0 : toNumber(c, a[2]);
    return toNumber(c, a[0]).toFixed(digits).padStart(width, ' ');
  },
  num2date: (c, a) => formatDate(dateFromDay(toNumber(c, a[0])), a[1] === undefined ? 'MMM D, YYYY' : toText(c, a[1])),
  date2num: (c, a) => {
    const d = parseDate(toText(c, a[0]), a[1] === undefined ? 'MMM D, YYYY' : toText(c, a[1]));
    return d ? dayFromDate(d) : 0;
  },
  date: () => dayFromDate(new Date()),
  time: () => Date.now() % DAY,
  datefmt: () => 'MMM D, YYYY',
  localdatefmt: () => 'MMM D, YYYY',
  isodate2num: (c, a) => {
    const d = parseDate(toText(c, a[0]).replace(/-/g, '').replace(/^(\d{4})(\d{2})(\d{2}).*/, '$1-$2-$3'), 'YYYY-MM-DD');
    return d ? dayFromDate(d) : 0;
  },
  hasvalue: (c, a) => (toText(c, a[0]).trim() !== '' ? 1 : 0),
  exists: (c, a) => (isNode(a[0]) || (Array.isArray(a[0]) && a[0].length > 0) ? 1 : 0),
  oneof: (c, a) => {
    const v = toText(c, a[0]);
    return flatten(c, a.slice(1)).some((x) => toText(c, x) === v) ? 1 : 0;
  },
  within: (c, a) => {
    const v = plain(c, a[0]);
    if (typeof v === 'number' || (typeof v === 'string' && v !== '' && !Number.isNaN(Number(v)))) {
      const n = Number(v);
      return n >= toNumber(c, a[1]) && n <= toNumber(c, a[2]) ? 1 : 0;
    }
    const s = toText(c, a[0]);
    return s >= toText(c, a[1]) && s <= toText(c, a[2]) ? 1 : 0;
  },
  choose: (c, a) => {
    const n = toNumber(c, a[0]);
    return n >= 1 && n < a.length ? toText(c, a[n]) : '';
  },
  iif: (c, a) => (toNumber(c, a[0]) ? a[1] : a[2]),
  ref: (_c, a) => a[0],
  pmt: (c, a) => {
    const [p, r, n] = [toNumber(c, a[0]), toNumber(c, a[1]), toNumber(c, a[2])];
    return r === 0 ? p / n : (p * r) / (1 - (1 + r) ** -n);
  },
  fv: (c, a) => {
    const [p, r, n] = [toNumber(c, a[0]), toNumber(c, a[1]), toNumber(c, a[2])];
    return r === 0 ? p * n : (p * ((1 + r) ** n - 1)) / r;
  },
  pv: (c, a) => {
    const [p, r, n] = [toNumber(c, a[0]), toNumber(c, a[1]), toNumber(c, a[2])];
    return r === 0 ? p * n : (p * (1 - (1 + r) ** -n)) / r;
  },
  rate: (c, a) => ((toNumber(c, a[0]) / toNumber(c, a[1])) ** (1 / toNumber(c, a[2])) - 1),
  term: (c, a) => {
    const [p, r, f] = [toNumber(c, a[0]), toNumber(c, a[1]), toNumber(c, a[2])];
    return Math.log(1 + (f * r) / p) / Math.log(1 + r);
  },
  apr: (c, a) => {
    // By bisection: the rate at which the payments repay the principal.
    const [p, pay, n] = [toNumber(c, a[0]), toNumber(c, a[1]), toNumber(c, a[2])];
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 60; i++) {
      const r = (lo + hi) / 2;
      if ((pay * (1 - (1 + r) ** -n)) / r > p) lo = r;
      else hi = r;
    }
    return ((lo + hi) / 2) * 12;
  },
};

function evaluate(c: Ctx, e: Expr): Value {
  if (--c.steps.left < 0) throw new Error('A FormCalc script ran too long');
  switch (e.t) {
    case 'num':
      return e.v;
    case 'str':
      return e.v;
    case 'null':
      return null;
    case 'ref':
      return reference(c, e.path);
    case 'un': {
      const v = evaluate(c, e.a);
      if (e.op === 'not') return toNumber(c, v) ? 0 : 1;
      if (plain(c, v) === null) return null;
      return e.op === '-' ? -toNumber(c, v) : toNumber(c, v);
    }
    case 'bin':
      return binary(c, e.op, e.a, e.b);
    case 'call': {
      if (e.target) {
        const target = evaluate(c, e.target);
        return method(c, target, e.name, e.args.map((a) => evaluate(c, a)));
      }
      const own = c.functions.get(e.name);
      if (own) {
        const scope = new Map<string, Value>();
        own.params.forEach((p, i) => scope.set(p, e.args[i] ? evaluate(c, e.args[i]) : null));
        c.scopes.push(scope);
        try {
          return runBlock(c, own.body);
        } finally {
          c.scopes.pop();
        }
      }
      if (e.name === 'if') return toNumber(c, evaluate(c, e.args[0])) ? evaluate(c, e.args[1]) : e.args[2] ? evaluate(c, e.args[2]) : null;
      const fn = FUNCTIONS[e.name];
      if (!fn) throw new Error(`FormCalc has no function here called ${e.name}`);
      return fn(c, e.args.map((a) => evaluate(c, a)));
    }
    default:
      return null;
  }
}

function binary(c: Ctx, op: string, ax: Expr, bx: Expr): Value {
  const a = evaluate(c, ax);
  if (op === '&' || op === 'and') return toNumber(c, a) && toNumber(c, evaluate(c, bx)) ? 1 : 0;
  if (op === '|' || op === 'or') return toNumber(c, a) || toNumber(c, evaluate(c, bx)) ? 1 : 0;
  const b = evaluate(c, bx);
  const pa = plain(c, a);
  const pb = plain(c, b);
  switch (op) {
    case '+':
      if (pa === null && pb === null) return null;
      return toNumber(c, a) + toNumber(c, b);
    case '-':
      if (pa === null && pb === null) return null;
      return toNumber(c, a) - toNumber(c, b);
    case '*':
      if (pa === null && pb === null) return null;
      return toNumber(c, a) * toNumber(c, b);
    case '/': {
      if (pa === null && pb === null) return null;
      const d = toNumber(c, b);
      if (d === 0) throw new Error('Division by zero');
      return toNumber(c, a) / d;
    }
    case '==':
    case 'eq':
      return same(pa, pb) ? 1 : 0;
    case '<>':
    case 'ne':
      return same(pa, pb) ? 0 : 1;
    default: {
      const textual = typeof pa === 'string' && typeof pb === 'string' && (Number.isNaN(Number(pa)) || Number.isNaN(Number(pb)));
      const x = textual ? (pa as string) : toNumber(c, a);
      const y = textual ? (pb as string) : toNumber(c, b);
      if (op === '<' || op === 'lt') return x < y ? 1 : 0;
      if (op === '>' || op === 'gt') return x > y ? 1 : 0;
      if (op === '<=' || op === 'le') return x <= y ? 1 : 0;
      return x >= y ? 1 : 0;
    }
  }
}

function same(a: XfaValue, b: XfaValue): boolean {
  if (a === null || b === null) return (a === null || a === '') && (b === null || b === '');
  if (typeof a === 'string' && typeof b === 'string') return a === b;
  return Number(a) === Number(b);
}

function lookupVariable(c: Ctx, name: string): { found: boolean; value?: Value; scope?: Map<string, Value> } {
  for (let i = c.scopes.length - 1; i >= 0; i--) {
    if (c.scopes[i].has(name)) return { found: true, value: c.scopes[i].get(name), scope: c.scopes[i] };
  }
  return { found: false };
}

/** Where a reference goes. Properties of a node have to be told from its children, and the runner knows them. */
function reference(c: Ctx, path: RefPart[]): Value {
  const [head, ...rest] = path;
  const variable = lookupVariable(c, head.name);
  if (variable.found && !rest.length) return variable.value!;
  if (head.name === '$' && !rest.length) return c.self;
  let level: XfaNode[] = [];
  let start = 0;
  if (head.name === '$' || head.name === 'this') {
    level = [c.self];
    start = 1;
  } else if (variable.found && isNode(variable.value!)) {
    level = [variable.value as XfaNode];
    start = 1;
  } else {
    const som = head.index === '*' ? `${head.name}[*]` : head.name;
    const index = head.index !== undefined && head.index !== '*' ? toNumber(c, evaluate(c, head.index)) : undefined;
    level = c.form.resolve(index !== undefined ? `${head.name}[${index}]` : som, c.self);
    start = 1;
    if (!level.length) {
      // Perhaps a property of this very node, such as rawValue.
      const v = c.get(c.self, head.name);
      if (v !== undefined && v !== null && !rest.length) return v;
      return null;
    }
  }
  for (let i = start; i < path.length; i++) {
    const part = path[i];
    const name = part.name;
    const next: XfaNode[] = [];
    let propertyValue: Value | undefined;
    for (const n of level) {
      const found = part.deep ? c.form.resolve(`..${name}`, n) : c.form.namedChildren(n, name);
      if (found.length) {
        if (part.index === '*') next.push(...found);
        else {
          const at = part.index !== undefined ? toNumber(c, evaluate(c, part.index)) : 0;
          const byIndex = found.find((x) => x.index === at) ?? found[at];
          if (byIndex) next.push(byIndex);
        }
      } else {
        const v = c.get(n, name.replace(/^#/, ''));
        if (i === path.length - 1) propertyValue = v;
        else if (isNode(v)) next.push(v);
      }
    }
    if (propertyValue !== undefined && !next.length) return propertyValue;
    level = next;
    if (!level.length) return null;
  }
  const star = path.some((p) => p.index === '*');
  if (star) return level;
  return level.length === 1 ? level[0] : level;
}

function method(c: Ctx, target: Value, name: string, args: Value[]): Value {
  const node = isNode(target) ? target : Array.isArray(target) && isNode(target[0] as Value) ? (target[0] as XfaNode) : null;
  if (!node) return null;
  const fn = c.get(node, name);
  return typeof fn === 'function' ? (fn as unknown as (...a: Value[]) => Value)(...args) : invokeProperty(c, node, name, args);
}

function invokeProperty(c: Ctx, node: XfaNode, name: string, args: Value[]): Value {
  const invoke = (c.get(node, `__call:${name}`) as unknown) as ((a: Value[]) => Value) | null;
  return typeof invoke === 'function' ? invoke(args) : null;
}

function assign(c: Ctx, to: Expr, value: Value): void {
  if (to.t !== 'ref') throw new Error('Only references can be set in FormCalc');
  const path = to.path;
  if (path.length === 1) {
    const v = lookupVariable(c, path[0].name);
    if (v.found) {
      v.scope!.set(path[0].name, value);
      return;
    }
    if (path[0].name === '$') {
      c.set(c.self, 'rawValue', value);
      return;
    }
  }
  // All but the last part find the node, and the last may be a property of it or a child with a value.
  const last = path[path.length - 1];
  const direct = reference(c, path);
  if (isNode(direct)) {
    c.set(direct, 'rawValue', value);
    return;
  }
  const ownerPath = path.slice(0, -1);
  const owner = ownerPath.length ? reference(c, ownerPath) : c.self;
  const target = Array.isArray(owner) ? owner[0] : owner;
  if (isNode(target as Value)) c.set(target as XfaNode, last.name.replace(/^#/, ''), value);
}

function runBlock(c: Ctx, body: Stmt[]): Value {
  let last: Value = null;
  for (const s of body) last = execute(c, s);
  return last;
}

function execute(c: Ctx, s: Stmt): Value {
  if (--c.steps.left < 0) throw new Error('A FormCalc script ran too long');
  switch (s.t) {
    case 'expr':
      return evaluate(c, s.e);
    case 'assign': {
      const v = evaluate(c, s.e);
      const raw = isNode(v) ? plain(c, v) : Array.isArray(v) ? plain(c, v) : v;
      assign(c, s.to, raw);
      return raw;
    }
    case 'var': {
      const v = s.e ? evaluate(c, s.e) : '';
      c.scopes[c.scopes.length - 1].set(s.name, v);
      return v;
    }
    case 'if':
      for (const arm of s.arms) if (toNumber(c, evaluate(c, arm.c))) return runBlock(c, arm.body);
      return s.other ? runBlock(c, s.other) : null;
    case 'while': {
      let last: Value = null;
      while (toNumber(c, evaluate(c, s.c))) {
        try {
          last = runBlock(c, s.body);
        } catch (e) {
          if (e instanceof Break) break;
          if (!(e instanceof Continue)) throw e;
        }
      }
      return last;
    }
    case 'for': {
      let i = toNumber(c, evaluate(c, s.from));
      const to = toNumber(c, evaluate(c, s.to));
      const step = s.step ? toNumber(c, evaluate(c, s.step)) : s.down ? -1 : 1;
      const scope = c.scopes[c.scopes.length - 1];
      let last: Value = null;
      for (; s.down ? i >= to : i <= to; i += step) {
        scope.set(s.name, i);
        try {
          last = runBlock(c, s.body);
        } catch (e) {
          if (e instanceof Break) break;
          if (!(e instanceof Continue)) throw e;
        }
        i = toNumber(c, scope.get(s.name) ?? i);
      }
      return last;
    }
    case 'foreach': {
      const scope = c.scopes[c.scopes.length - 1];
      let last: Value = null;
      for (const v of flatten(c, s.list.map((e) => evaluate(c, e)))) {
        scope.set(s.name, v);
        try {
          last = runBlock(c, s.body);
        } catch (e) {
          if (e instanceof Break) break;
          if (!(e instanceof Continue)) throw e;
        }
      }
      return last;
    }
    case 'break':
      throw new Break();
    case 'continue':
      throw new Continue();
    case 'do':
      return runBlock(c, s.body);
    case 'func':
      c.functions.set(s.name, { params: s.params, body: s.body });
      return null;
    default:
      return null;
  }
}

export interface FormCalcHost {
  get(node: XfaNode, prop: string): XfaValue | XfaNode | XfaNode[] | undefined;
  set(node: XfaNode, prop: string, value: XfaValue): void;
}

const parsed = new Map<string, Stmt[]>();

/** Runs a script with a node as its current one. Its value is that of its last expression. */
export function runFormCalc(form: XfaForm, self: XfaNode, code: string, host: FormCalcHost): XfaValue {
  let program = parsed.get(code);
  if (!program) {
    program = new Parser(tokenize(code)).program();
    if (parsed.size > 4000) parsed.clear();
    parsed.set(code, program);
  }
  const c: Ctx = {
    form,
    self,
    scopes: [new Map()],
    functions: new Map(),
    steps: { left: STEP_LIMIT },
    get: (n, p) => host.get(n, p) as Value,
    set: (n, p, v) => host.set(n, p, isNode(v) || Array.isArray(v) ? plain(c, v) : (v as XfaValue)),
  };
  return plain(c, runBlock(c, program));
}
