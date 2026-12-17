/** PDF object model (ISO 32000-2 §7.3). */

export class PdfName {
  private static table = new Map<string, PdfName>();
  private constructor(readonly name: string) {}
  static of(name: string): PdfName {
    let n = PdfName.table.get(name);
    if (!n) {
      n = new PdfName(name);
      PdfName.table.set(name, n);
    }
    return n;
  }
  toString(): string {
    return '/' + this.name;
  }
}

export const N = (s: string): PdfName => PdfName.of(s);

export class PdfRef {
  constructor(
    readonly num: number,
    readonly gen: number = 0,
  ) {}
  toString(): string {
    return `${this.num} ${this.gen} R`;
  }
}

const PDFDOC_TO_UNICODE: Record<number, number> = {
  0x18: 0x02d8, 0x19: 0x02c7, 0x1a: 0x02c6, 0x1b: 0x02d9, 0x1c: 0x02dd, 0x1d: 0x02db, 0x1e: 0x02da, 0x1f: 0x02dc,
  0x80: 0x2022, 0x81: 0x2020, 0x82: 0x2021, 0x83: 0x2026, 0x84: 0x2014, 0x85: 0x2013, 0x86: 0x0192, 0x87: 0x2044,
  0x88: 0x2039, 0x89: 0x203a, 0x8a: 0x2212, 0x8b: 0x2030, 0x8c: 0x201e, 0x8d: 0x201c, 0x8e: 0x201d, 0x8f: 0x2018,
  0x90: 0x2019, 0x91: 0x201a, 0x92: 0x2122, 0x93: 0xfb01, 0x94: 0xfb02, 0x95: 0x0141, 0x96: 0x0152, 0x97: 0x0160,
  0x98: 0x0178, 0x99: 0x017d, 0x9a: 0x0131, 0x9b: 0x0142, 0x9c: 0x0153, 0x9d: 0x0161, 0x9e: 0x017e, 0xa0: 0x20ac,
};
const UNICODE_TO_PDFDOC = new Map<number, number>(Object.entries(PDFDOC_TO_UNICODE).map(([k, v]) => [v, Number(k)]));

export class PdfString {
  constructor(
    readonly bytes: Uint8Array,
    readonly hex: boolean = false,
  ) {}

  static fromText(text: string): PdfString {
    let ascii = true;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c < 0x20 ? c !== 9 && c !== 10 && c !== 13 : c > 0x7e) {
        ascii = false;
        break;
      }
    }
    if (ascii) return new PdfString(latin1Bytes(text));
    const pd = encodePdfDoc(text);
    if (pd) return new PdfString(pd);
    const out = new Uint8Array(2 + text.length * 2);
    out[0] = 0xfe;
    out[1] = 0xff;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      out[2 + i * 2] = c >> 8;
      out[3 + i * 2] = c & 0xff;
    }
    return new PdfString(out);
  }

  static fromLatin1(s: string): PdfString {
    return new PdfString(latin1Bytes(s));
  }

  static hexOf(bytes: Uint8Array): PdfString {
    return new PdfString(bytes, true);
  }

  toText(): string {
    const b = this.bytes;
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
      let s = '';
      for (let i = 2; i + 1 < b.length; i += 2) {
        const c = (b[i] << 8) | b[i + 1];
        if (c === 0x1b) {
          // Language escape sequence: skip to the closing ESC.
          i += 2;
          while (i + 1 < b.length && ((b[i] << 8) | b[i + 1]) !== 0x1b) i += 2;
          continue;
        }
        s += String.fromCharCode(c);
      }
      return s;
    }
    if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) {
      let s = '';
      for (let i = 2; i + 1 < b.length; i += 2) s += String.fromCharCode(b[i] | (b[i + 1] << 8));
      return s;
    }
    if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
      return new TextDecoder('utf-8').decode(b.subarray(3));
    }
    let s = '';
    for (let i = 0; i < b.length; i++) {
      const u = PDFDOC_TO_UNICODE[b[i]];
      s += String.fromCharCode(u ?? b[i]);
    }
    return s;
  }

  toLatin1(): string {
    let s = '';
    for (let i = 0; i < this.bytes.length; i++) s += String.fromCharCode(this.bytes[i]);
    return s;
  }
}

function encodePdfDoc(text: string): Uint8Array | null {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c >= 0x20 && c <= 0x7e) || c === 9 || c === 10 || c === 13 || (c >= 0xa1 && c <= 0xff && c !== 0xad)) out[i] = c;
    else {
      const m = UNICODE_TO_PDFDOC.get(c);
      if (m === undefined) return null;
      out[i] = m;
    }
  }
  return out;
}

export function latin1Bytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

export function latin1String(b: Uint8Array, start = 0, end = b.length): string {
  let s = '';
  const CHUNK = 8192;
  for (let i = start; i < end; i += CHUNK) {
    s += String.fromCharCode.apply(null, b.subarray(i, Math.min(end, i + CHUNK)) as unknown as number[]);
  }
  return s;
}

export type PdfObject = null | boolean | number | PdfName | PdfString | PdfRef | PdfDict | PdfArray | PdfStream;
export type PdfArray = PdfObject[];

export class PdfDict {
  readonly map = new Map<string, PdfObject>();

  constructor(entries?: Record<string, PdfObject | undefined> | Iterable<[string, PdfObject]>) {
    if (!entries) return;
    if (Symbol.iterator in Object(entries)) {
      for (const [k, v] of entries as Iterable<[string, PdfObject]>) this.map.set(k, v);
    } else {
      for (const [k, v] of Object.entries(entries as Record<string, PdfObject | undefined>)) {
        if (v !== undefined) this.map.set(k, v);
      }
    }
  }

  get(key: string): PdfObject | undefined {
    return this.map.get(key);
  }
  set(key: string, value: PdfObject): this {
    this.map.set(key, value);
    return this;
  }
  has(key: string): boolean {
    return this.map.has(key);
  }
  delete(key: string): boolean {
    return this.map.delete(key);
  }
  keys(): string[] {
    return [...this.map.keys()];
  }
  get size(): number {
    return this.map.size;
  }
  clone(): PdfDict {
    return new PdfDict(this.map.entries());
  }
}

export class PdfStream {
  private rawBytes: Uint8Array | null;
  private rawLoader: (() => Uint8Array) | null;
  /** Bumped whenever the stream bytes are replaced, so saves can detect changes without comparing data. */
  revision = 0;

  constructor(
    public dict: PdfDict,
    raw: Uint8Array | (() => Uint8Array),
  ) {
    if (typeof raw === 'function') {
      this.rawBytes = null;
      this.rawLoader = raw;
    } else {
      this.rawBytes = raw;
      this.rawLoader = null;
    }
  }

  /** Encoded (filtered) stream bytes, already decrypted. */
  get raw(): Uint8Array {
    if (this.rawBytes === null) {
      this.rawBytes = this.rawLoader!();
      this.rawLoader = null;
    }
    return this.rawBytes;
  }

  setRaw(raw: Uint8Array): void {
    this.rawBytes = raw;
    this.rawLoader = null;
    this.revision++;
    this.dict.set('Length', raw.length);
  }
}

export const isName = (o: unknown, name?: string): o is PdfName => o instanceof PdfName && (name === undefined || o.name === name);
export const isDict = (o: unknown): o is PdfDict => o instanceof PdfDict;
export const isStream = (o: unknown): o is PdfStream => o instanceof PdfStream;
export const isRef = (o: unknown): o is PdfRef => o instanceof PdfRef;
export const isStr = (o: unknown): o is PdfString => o instanceof PdfString;
export const isNum = (o: unknown): o is number => typeof o === 'number';
export const isArr = (o: unknown): o is PdfArray => Array.isArray(o);

export const Str = (s: string): PdfString => PdfString.fromText(s);

/** Formats a number the way PDF wants it: no exponent, trimmed fractional part. */
export function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (Number.isInteger(n)) {
    if (Math.abs(n) < 1e21) return n.toString();
  }
  // Small numbers keep their significant digits. A scale of 0.0000787402 is not 0.000079.
  const size = Math.abs(n);
  let s = n.toFixed(size >= 1 || size === 0 ? 6 : Math.min(15, 6 + Math.ceil(-Math.log10(size))));
  if (s.includes('.')) {
    s = s.replace(/0+$/, '');
    if (s.endsWith('.')) s = s.slice(0, -1);
  }
  if (s === '-0') return '0';
  return s;
}

export function bytesToHex(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
  return s;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/[^0-9a-fA-F]/g, '');
  const padded = clean.length % 2 ? clean + '0' : clean;
  const out = new Uint8Array(padded.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(padded.substr(i * 2, 2), 16);
  return out;
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export class ByteWriter {
  private buf: Uint8Array;
  length = 0;
  constructor(initial = 1 << 16) {
    this.buf = new Uint8Array(initial);
  }
  private ensure(n: number): void {
    if (this.length + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.length + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }
  writeBytes(b: Uint8Array): void {
    this.ensure(b.length);
    this.buf.set(b, this.length);
    this.length += b.length;
  }
  write(s: string): void {
    this.ensure(s.length);
    for (let i = 0; i < s.length; i++) this.buf[this.length + i] = s.charCodeAt(i) & 0xff;
    this.length += s.length;
  }
  toBytes(): Uint8Array {
    return this.buf.slice(0, this.length);
  }
}

export class PdfError extends Error {
  constructor(
    message: string,
    readonly code: string = 'PDF_ERROR',
  ) {
    super(message);
    this.name = 'PdfError';
  }
}

export class PasswordError extends PdfError {
  constructor(message = 'A password is required to open this document') {
    super(message, 'PASSWORD_REQUIRED');
  }
}

/**
 * A document whose key a Folio server holds: it opens for whoever that server says, until it is revoked or runs out.
 * The server and the document's number there are written in the open, where any program can read them.
 */
export class RightsServerError extends PdfError {
  constructor(
    readonly server: string,
    readonly rightsId: string,
  ) {
    super(`This document opens through the Folio server at ${server}. Sign in to it, and it gives the key to those the document's owner allows.`, 'RIGHTS_SERVER');
  }
}
