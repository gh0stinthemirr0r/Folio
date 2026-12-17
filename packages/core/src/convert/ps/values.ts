// The values of the PostScript language.
import type { PsFile } from './files';

export const enum Access {
  Unlimited = 0,
  ReadOnly = 1,
  ExecuteOnly = 2,
  None = 3,
}

export class PsName {
  constructor(
    readonly name: string,
    readonly exec: boolean,
  ) {}
}

export class PsString {
  constructor(
    public bytes: Uint8Array,
    public exec = false,
    public access: Access = Access.Unlimited,
  ) {}
  get text(): string {
    let out = '';
    const b = this.bytes;
    for (let i = 0; i < b.length; i += 8192) out += String.fromCharCode.apply(null, b.subarray(i, i + 8192) as unknown as number[]);
    return out;
  }
}

/** Arrays are views: getinterval shares its storage, and a value's attributes belong to that view alone. */
export interface Store extends Array<PsValue> {
  /** How many saves were open when it was made. */
  level?: number;
  /** The save it was last copied for. */
  snap?: number;
  global?: boolean;
}

export class PsArray {
  constructor(
    public store: Store,
    public start = 0,
    public length = store.length,
    public exec = false,
    public access: Access = Access.Unlimited,
  ) {}
  items(): PsValue[] {
    return this.store.slice(this.start, this.start + this.length);
  }
  view(start: number, length: number): PsArray {
    return new PsArray(this.store, this.start + start, length, this.exec, this.access);
  }
  numbers(): number[] {
    const out: number[] = [];
    for (let i = 0; i < this.length; i++) out.push(Number(this.store[this.start + i]));
    return out;
  }
}

export class PsDict {
  map = new Map<unknown, PsValue>();
  access: Access = Access.Unlimited;
  level = 0;
  snap?: number;
  global = false;
  /** What a scaled font was scaled from, so that the two are known as one. */
  fontRoot?: PsDict;
  constructor(public capacity = 0) {}
  get(k: string): PsValue | undefined {
    return this.map.get(k);
  }
  /** For the interpreter's own tables. A program's writes go through the interpreter, to be undone by restore. */
  set(k: string, v: PsValue): void {
    this.map.set(k, v);
  }
  has(k: string): boolean {
    return this.map.has(k);
  }
}

export class PsOperator {
  constructor(
    readonly name: string,
    readonly fn: () => void,
  ) {}
}

export class PsSave {
  valid = true;
  constructor(
    readonly id: number,
    readonly journalAt: number,
    readonly gstackAt: number,
    readonly wasGlobal: boolean,
  ) {}
}

export class PsFontId {}

/** A real number with nothing after the point. PostScript tells these from integers, and a JavaScript number cannot. */
export class PsReal {
  constructor(readonly value: number) {}
  valueOf(): number {
    return this.value;
  }
}

/** A real, of the 32 bits that the language's reals have. */
export function real(v: number): number | PsReal {
  const f = Math.fround(v);
  return Number.isInteger(f) ? new PsReal(f === 0 ? 0 : f) : f;
}

/** A number of either kind as JavaScript's, or undefined for anything else. */
export function numberIn(v: PsValue | undefined): number | undefined {
  return typeof v === 'number' ? v : v instanceof PsReal ? v.value : undefined;
}

/** A saved graphics state as a value. What it holds is the interpreter's business. */
export class PsGStateValue {
  constructor(public state: unknown) {}
}

/** An executable reference to a file, as cvx gives. */
export class PsExecFile {
  constructor(readonly file: PsFile) {}
}

export const MARK = Symbol('mark');

export type PsValue = number | PsReal | boolean | null | PsName | PsString | PsArray | PsDict | PsOperator | PsFile | PsExecFile | PsSave | PsFontId | PsGStateValue | typeof MARK;

export class PsError extends Error {
  constructor(readonly errorName: string) {
    super(errorName);
  }
}
export class PsExit extends Error {}
export class PsStop extends Error {}
export class PsQuit extends Error {}

/** What a value is known as when it is a dictionary's key. */
export function keyOf(v: PsValue): unknown {
  if (v instanceof PsName) return v.name;
  if (v instanceof PsString) return v.text;
  if (v instanceof PsReal) return v.value;
  if (v === null) throw new PsError('typecheck');
  return v;
}

export function nameFromKey(k: unknown): PsValue {
  return typeof k === 'string' ? new PsName(k, false) : (k as PsValue);
}

export const literal = (s: string): PsName => new PsName(s, false);
export const executable = (s: string): PsName => new PsName(s, true);

export function latin1(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export const stringOf = (s: string): PsString => new PsString(latin1(s));

export function arrayOf(items: PsValue[], exec = false): PsArray {
  return new PsArray(items as Store, 0, items.length, exec);
}

export type Mat = [number, number, number, number, number, number];

export const mul = (a: Mat, b: Mat): Mat => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];

export function invert(m: Mat): Mat {
  const d = m[0] * m[3] - m[1] * m[2];
  if (d === 0 || !Number.isFinite(d)) throw new PsError('undefinedresult');
  return [m[3] / d, -m[1] / d, -m[2] / d, m[0] / d, (m[2] * m[5] - m[3] * m[4]) / d, (m[1] * m[4] - m[0] * m[5]) / d];
}

export const apply = (m: Mat, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

export interface Seg {
  op: 'm' | 'l' | 'c' | 'h';
  /** In device space. */
  pts: number[];
}

export const isSpace = (c: number): boolean => c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 0;
export const isDelim = (c: number): boolean => c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37;
