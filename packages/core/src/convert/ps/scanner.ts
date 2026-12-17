// Turns the bytes of a file into PostScript values.
import { decodeAscii85, decodeAsciiHex } from '../../filters';
import type { PsFile } from './files';
import { BinarySequence, SEQUENCE_TYPE, SYSTEM_NAMES } from './binary';
import { MARK, PsArray, PsError, PsName, PsString, PsValue, Store, isDelim, isSpace, real } from './values';

export interface ScanContext {
  /** What an immediately evaluated name, //like this, stands for. */
  lookup(name: string): PsValue | undefined;
  /** Executable names recur endlessly, and one object for each saves making them over and over. */
  execName(text: string): PsName;
}

function parseNumber(t: string): PsValue | null {
  const c = t.charCodeAt(0);
  if (!((c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46)) return null;
  const hash = t.indexOf('#');
  if (hash > 0) {
    const radix = Number(t.slice(0, hash));
    const digits = t.slice(hash + 1);
    if (!Number.isInteger(radix) || radix < 2 || radix > 36 || !digits) return null;
    let v = 0;
    for (let i = 0; i < digits.length; i++) {
      const d = parseInt(digits[i], 36);
      if (Number.isNaN(d) || d >= radix) return null;
      v = v * radix + d;
    }
    // Radix numbers are read as 32 bits without a sign.
    if (v > 0xffffffff) throw new PsError('limitcheck');
    return v > 0x7fffffff ? v - 0x100000000 : v;
  }
  if (/^[-+]?\d+$/.test(t)) {
    const n = Number(t);
    // Too big for an integer, it is a real.
    return n >= -2147483648 && n <= 2147483647 ? n : real(n);
  }
  if (!/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t)) return null;
  const v = Number(t);
  if (Math.abs(Math.fround(v)) === Infinity) throw new PsError('limitcheck');
  return real(v);
}

function readLiteralString(f: PsFile): PsString {
  const out: number[] = [];
  let depth = 1;
  for (;;) {
    const c = f.readByte();
    if (c < 0) throw new PsError('syntaxerror');
    if (c === 92) {
      const e = f.readByte();
      if (e < 0) throw new PsError('syntaxerror');
      if (e >= 48 && e <= 55) {
        let v = e - 48;
        for (let k = 0; k < 2; k++) {
          const d = f.peekByte();
          if (d < 48 || d > 55) break;
          v = v * 8 + d - 48;
          f.readByte();
        }
        out.push(v & 255);
      } else if (e === 110) out.push(10);
      else if (e === 114) out.push(13);
      else if (e === 116) out.push(9);
      else if (e === 98) out.push(8);
      else if (e === 102) out.push(12);
      else if (e === 13) {
        if (f.peekByte() === 10) f.readByte();
      } else if (e !== 10) out.push(e);
    } else if (c === 40) {
      depth++;
      out.push(c);
    } else if (c === 41) {
      if (--depth === 0) break;
      out.push(c);
    } else if (c === 13) {
      // Any end of line is a newline within a string.
      if (f.peekByte() === 10) f.readByte();
      out.push(10);
    } else out.push(c);
  }
  return new PsString(Uint8Array.from(out));
}

function regularToken(f: PsFile): string {
  let text = '';
  for (;;) {
    const c = f.peekByte();
    if (c < 0 || isSpace(c) || isDelim(c)) break;
    text += String.fromCharCode(c);
    f.readByte();
  }
  // The space that ends a token is part of it, which is what lets binary data start right after.
  const c = f.peekByte();
  if (c >= 0 && isSpace(c)) {
    f.readByte();
    if (c === 13 && f.peekByte() === 10) f.readByte();
  }
  return text;
}

function binaryNumber(f: PsFile, count: number, bigEndian: boolean): number {
  let v = 0;
  for (let i = 0; i < count; i++) {
    const b = f.readByte();
    if (b < 0) throw new PsError('syntaxerror');
    v = bigEndian ? v * 256 + b : v + b * 2 ** (8 * i);
  }
  return v;
}

const signed = (v: number, bits: number): number => (v >= 2 ** (bits - 1) ? v - 2 ** bits : v);

function ieee(v: number): number {
  const view = new DataView(new ArrayBuffer(4));
  view.setUint32(0, v);
  return view.getFloat32(0);
}

/** A name by its number in the system's table. There is no table of the user's, as only Display PostScript has one. */
function systemName(index: number, exec: boolean, ctx: ScanContext): PsName {
  const name = SYSTEM_NAMES[index];
  if (!name) throw new PsError('undefined');
  return exec ? ctx.execName(name) : new PsName(name, false);
}

/**
 * A binary object sequence: a header, the objects at the top, each eight bytes, and after them the contents of arrays and the text of
 * strings and names, found by offsets from the first object. Whatever points outside it, or goes round in a circle, is a syntax error.
 */
function binarySequence(f: PsFile, first: number, ctx: ScanContext): BinarySequence {
  const little = first === 129 || first === 131;
  let count = f.readByte();
  let total: number;
  let head: number;
  const number = (n: number): number => binaryNumber(f, n, !little);
  if (count < 0) throw new PsError('syntaxerror');
  if (count === 0) {
    count = number(2);
    total = number(4);
    head = 8;
  } else {
    total = number(2);
    head = 4;
  }
  if (total < head + count * 8) throw new PsError('syntaxerror');
  const body = f.read(total - head);
  if (body.length < total - head) throw new PsError('syntaxerror');
  const view = new DataView(body.buffer, body.byteOffset, body.length);
  let made = 0;
  const textAt = (offset: number, length: number): Uint8Array => {
    if (offset + length > body.length) throw new PsError('syntaxerror');
    return body.slice(offset, offset + length);
  };
  const objectAt = (offset: number, depth: number): PsValue => {
    if (offset + 8 > body.length || depth > 64) throw new PsError('syntaxerror');
    if (++made > 1 << 20) throw new PsError('limitcheck');
    const type = body[offset] & 127;
    const exec = body[offset] >= 128;
    const length = view.getUint16(offset + 2, little);
    switch (type) {
      case SEQUENCE_TYPE.null:
        return null;
      case SEQUENCE_TYPE.integer:
        return view.getInt32(offset + 4, little);
      case SEQUENCE_TYPE.real:
        if (length === 0) return real(view.getFloat32(offset + 4, little));
        if (length > 31) throw new PsError('syntaxerror');
        return real(view.getInt32(offset + 4, little) / 2 ** length);
      case SEQUENCE_TYPE.boolean:
        return view.getUint32(offset + 4, little) !== 0;
      case SEQUENCE_TYPE.mark:
        return MARK;
      case SEQUENCE_TYPE.string:
        return new PsString(textAt(view.getUint32(offset + 4, little), length), exec);
      case SEQUENCE_TYPE.name:
      case SEQUENCE_TYPE.immediate: {
        const value = view.getUint32(offset + 4, little);
        if (length === 0) throw new PsError('undefined');
        const name = length === 0xffff ? systemName(value, exec, ctx) : new PsName(String.fromCharCode(...textAt(value, length)), exec);
        if (type === SEQUENCE_TYPE.name) return name.exec ? ctx.execName(name.name) : name;
        const found = ctx.lookup(name.name);
        if (found === undefined) throw new UndefinedImmediate(name.name);
        return found;
      }
      case SEQUENCE_TYPE.array: {
        const at = view.getUint32(offset + 4, little);
        const items: PsValue[] = [];
        for (let i = 0; i < length; i++) items.push(objectAt(at + i * 8, depth + 1));
        return new PsArray(items as Store, 0, items.length, exec);
      }
      default:
        throw new PsError('syntaxerror');
    }
  };
  const top: PsValue[] = [];
  for (let i = 0; i < count; i++) top.push(objectAt(i * 8, 0));
  return new BinarySequence(top as Store, 0, top.length, true);
}

/** The binary encodings of Level 2. Reals in a machine's own form are taken as IEEE with the low byte first, as on the machines of today. */
function binaryToken(f: PsFile, first: number, ctx: ScanContext): PsValue {
  switch (first) {
    case 128:
    case 129:
    case 130:
    case 131:
      return binarySequence(f, first, ctx);
    case 132:
      return signed(binaryNumber(f, 4, true), 32);
    case 133:
      return signed(binaryNumber(f, 4, false), 32);
    case 134:
      return signed(binaryNumber(f, 2, true), 16);
    case 135:
      return signed(binaryNumber(f, 2, false), 16);
    case 136:
      return signed(binaryNumber(f, 1, true), 8);
    case 137: {
      const r = f.readByte();
      const big = r < 128;
      const scale = r & 127;
      const v = scale < 32 ? signed(binaryNumber(f, 4, big), 32) : signed(binaryNumber(f, 2, big), 16);
      return scale === 0 || scale === 32 ? v : real(v / 2 ** (scale < 32 ? scale : scale - 32));
    }
    case 138:
      return real(ieee(binaryNumber(f, 4, true)));
    case 139:
    case 140:
      return real(ieee(binaryNumber(f, 4, false)));
    case 141:
      return f.readByte() !== 0;
    case 142:
      return new PsString(f.read(binaryNumber(f, 1, true)));
    case 143:
      return new PsString(f.read(binaryNumber(f, 2, true)));
    case 144:
      return new PsString(f.read(binaryNumber(f, 2, false)));
    case 145:
    case 146: {
      const index = f.readByte();
      if (index < 0) throw new PsError('syntaxerror');
      return systemName(index, first === 146, ctx);
    }
    case 147:
    case 148:
      f.readByte();
      throw new PsError('undefined');
    case 149: {
      const r = f.readByte();
      const big = r < 128;
      const scale = r & 127;
      const n = binaryNumber(f, 2, big);
      const items: PsValue[] = [];
      for (let i = 0; i < n; i++) {
        if (scale < 32) {
          const v = signed(binaryNumber(f, 4, big), 32);
          items.push(scale ? real(v / 2 ** scale) : v);
        } else if (scale < 48) {
          const v = signed(binaryNumber(f, 2, big), 16);
          items.push(scale > 32 ? real(v / 2 ** (scale - 32)) : v);
        } else items.push(real(ieee(binaryNumber(f, 4, big))));
      }
      return new PsArray(items as Store);
    }
    default:
      throw new PsError('syntaxerror');
  }
}

/** The next value in a file, or undefined at its end. */
export function scan(f: PsFile, ctx: ScanContext): PsValue | undefined {
  return next(f, ctx, false) as PsValue | undefined;
}

const CLOSE = Symbol('close');

function next(f: PsFile, ctx: ScanContext, inProc: boolean): PsValue | undefined | typeof CLOSE {
  if (f.child) drainChild(f);
  for (;;) {
    const c = f.peekByte();
    if (c < 0) return undefined;
    if (isSpace(c) || c === 4) {
      f.readByte();
      continue;
    }
    if (c === 37) {
      let d = f.readByte();
      while (d >= 0 && d !== 10 && d !== 13) d = f.readByte();
      continue;
    }
    if (c === 27) {
      // What a printer driver puts at the end of a job, to leave the language.
      return undefined;
    }
    switch (c) {
      case 40:
        f.readByte();
        return readLiteralString(f);
      case 41:
        throw new PsError('syntaxerror');
      case 60: {
        f.readByte();
        const n = f.peekByte();
        if (n === 60) {
          f.readByte();
          return ctx.execName('<<');
        }
        if (n === 126) {
          f.readByte();
          const body: number[] = [];
          for (;;) {
            const d = f.readByte();
            if (d < 0) throw new PsError('syntaxerror');
            if (d === 126) {
              f.readByte();
              break;
            }
            if (!isSpace(d)) body.push(d);
          }
          body.push(126, 62);
          return new PsString(decodeAscii85(Uint8Array.from(body)));
        }
        const body: number[] = [];
        for (;;) {
          const d = f.readByte();
          if (d < 0) throw new PsError('syntaxerror');
          if (d === 62) break;
          if (!isSpace(d)) {
            const hex = (d >= 48 && d <= 57) || (d >= 65 && d <= 70) || (d >= 97 && d <= 102);
            if (!hex) throw new PsError('syntaxerror');
            body.push(d);
          }
        }
        body.push(62);
        return new PsString(decodeAsciiHex(Uint8Array.from(body)));
      }
      case 62:
        f.readByte();
        if (f.peekByte() === 62) {
          f.readByte();
          return ctx.execName('>>');
        }
        throw new PsError('syntaxerror');
      case 91:
        f.readByte();
        return ctx.execName('[');
      case 93:
        f.readByte();
        return ctx.execName(']');
      case 123: {
        f.readByte();
        const items: PsValue[] = [];
        for (;;) {
          const v = next(f, ctx, true);
          if (v === undefined) throw new PsError('syntaxerror');
          if (v === CLOSE) break;
          items.push(v as PsValue);
        }
        return new PsArray(items as Store, 0, items.length, true);
      }
      case 125:
        if (!inProc) throw new PsError('syntaxerror');
        f.readByte();
        return CLOSE;
      case 47: {
        f.readByte();
        if (f.peekByte() === 47) {
          f.readByte();
          const text = regularToken(f);
          const v = ctx.lookup(text);
          if (v === undefined) throw new UndefinedImmediate(text);
          return v;
        }
        return new PsName(regularToken(f), false);
      }
      default:
        break;
    }
    if (c >= 128 && c <= 159) {
      f.readByte();
      return binaryToken(f, c, ctx);
    }
    const t = regularToken(f);
    const num = parseNumber(t);
    if (num !== null) return num;
    return ctx.execName(t);
  }
}

export class UndefinedImmediate extends PsError {
  constructor(readonly text: string) {
    super('undefined');
  }
}

/** The unread end of a filter over this file, down to its own end marker. */
export function drainChild(f: PsFile): void {
  const child = f.child!;
  // One not read from yet has its data still to come, and the operators before that data are what is being scanned.
  if (!child.touched) return;
  f.child = null;
  if (child.closed || !child.delimited) return;
  if (child.child) drainChild(child);
  // Bad data here is as far as the filter gets, and the program goes on from there.
  try {
    while (child.readByte() >= 0) {
      if (child.pos < child.end) child.pos = child.end;
    }
  } catch (e) {
    if (!(e instanceof PsError)) throw e;
  }
}
