import { N, PdfArray, PdfDict, PdfName, PdfObject, PdfRef, PdfString, hexToBytes } from './objects';

/** ISO 32000 §7.2.2 character classes. */
const WS = new Uint8Array(256);
const DELIM = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) WS[c] = 1;
for (const c of '()<>[]{}/%') DELIM[c.charCodeAt(0)] = 1;

export const isWhitespace = (c: number): boolean => WS[c] === 1;
export const isDelimiter = (c: number): boolean => DELIM[c] === 1;

export class Keyword {
  private static table = new Map<string, Keyword>();
  private constructor(readonly value: string) {}
  static of(v: string): Keyword {
    let k = Keyword.table.get(v);
    if (!k) {
      k = new Keyword(v);
      Keyword.table.set(v, k);
    }
    return k;
  }
}

export const EOF = Symbol('EOF');
export type Token = PdfObject | Keyword | typeof EOF;

const T_ARR_OPEN = Keyword.of('[');
const T_ARR_CLOSE = Keyword.of(']');
const T_DICT_OPEN = Keyword.of('<<');
const T_DICT_CLOSE = Keyword.of('>>');
const T_R = Keyword.of('R');

export class Lexer {
  pos: number;
  /** Decrypts strings as they are parsed, when set for encrypted documents. */
  stringFilter: ((b: Uint8Array) => Uint8Array) | null = null;
  /** Content streams have no indirect references, so number lookahead can be skipped. */
  allowRefs = true;
  /** Hard limit on nesting to defend against stack exhaustion from hostile files. */
  private depth = 0;
  static readonly MAX_DEPTH = 256;

  constructor(
    readonly buf: Uint8Array,
    start = 0,
    readonly end = buf.length,
  ) {
    this.pos = start;
  }

  skipWs(): void {
    const { buf, end } = this;
    let p = this.pos;
    while (p < end) {
      const c = buf[p];
      if (WS[c]) {
        p++;
      } else if (c === 0x25 /* % */) {
        while (p < end && buf[p] !== 10 && buf[p] !== 13) p++;
      } else break;
    }
    this.pos = p;
  }

  nextToken(): Token {
    this.skipWs();
    const { buf, end } = this;
    if (this.pos >= end) return EOF;
    const c = buf[this.pos];
    switch (c) {
      case 0x2f: // /
        return this.readName();
      case 0x28: // (
        return this.readLiteralString();
      case 0x3c: // <
        if (buf[this.pos + 1] === 0x3c) {
          this.pos += 2;
          return T_DICT_OPEN;
        }
        return this.readHexString();
      case 0x3e: // >
        if (buf[this.pos + 1] === 0x3e) {
          this.pos += 2;
          return T_DICT_CLOSE;
        }
        this.pos++;
        return this.nextToken();
      case 0x5b:
        this.pos++;
        return T_ARR_OPEN;
      case 0x5d:
        this.pos++;
        return T_ARR_CLOSE;
      case 0x7b:
        this.pos++;
        return Keyword.of('{');
      case 0x7d:
        this.pos++;
        return Keyword.of('}');
      case 0x29: // stray )
        this.pos++;
        return this.nextToken();
    }
    if ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e) {
      const n = this.readNumber();
      if (n !== null) return n;
    }
    return this.readKeyword();
  }

  private readNumber(): number | null {
    const { buf, end } = this;
    const start = this.pos;
    let p = start;
    let sign = 1;
    let c = buf[p];
    if (c === 0x2b) p++;
    else if (c === 0x2d) {
      sign = -1;
      p++;
      // Tolerate doubled minus signs produced by some generators.
      while (buf[p] === 0x2d) p++;
    }
    let value = 0;
    let digits = 0;
    while (p < end && (c = buf[p]) >= 0x30 && c <= 0x39) {
      value = value * 10 + (c - 0x30);
      digits++;
      p++;
    }
    if (buf[p] === 0x2e) {
      p++;
      let scale = 0.1;
      while (p < end && (c = buf[p]) >= 0x30 && c <= 0x39) {
        value += (c - 0x30) * scale;
        scale /= 10;
        digits++;
        p++;
      }
      // Trailing minus inside a real ("12.-5") appears in the wild: treat as terminator.
      while (buf[p] === 0x2d) {
        p++;
        while (p < end && buf[p] >= 0x30 && buf[p] <= 0x39) p++;
      }
    }
    if (digits === 0) {
      // A lone "." or "-" is a malformed number; PDF readers treat it as zero.
      if (p < end && !WS[buf[p]] && !DELIM[buf[p]]) return null;
      this.pos = p;
      return 0;
    }
    if (p < end && !WS[buf[p]] && !DELIM[buf[p]]) {
      if (buf[p] === 0x45 || buf[p] === 0x65) {
        // Scientific notation is illegal PDF but occurs; parse it leniently.
        let q = p + 1;
        let esign = 1;
        if (buf[q] === 0x2d) {
          esign = -1;
          q++;
        } else if (buf[q] === 0x2b) q++;
        let exp = 0;
        let ed = 0;
        while (q < end && buf[q] >= 0x30 && buf[q] <= 0x39) {
          exp = exp * 10 + buf[q] - 0x30;
          ed++;
          q++;
        }
        if (ed > 0 && (q >= end || WS[buf[q]] || DELIM[buf[q]])) {
          this.pos = q;
          return sign * value * Math.pow(10, esign * exp);
        }
      }
      return null; // Something like "12abc": a keyword.
    }
    this.pos = p;
    return sign * value;
  }

  private readKeyword(): Token {
    const { buf, end } = this;
    const start = this.pos;
    let p = start;
    while (p < end && !WS[buf[p]] && !DELIM[buf[p]]) p++;
    if (p === start) {
      this.pos = p + 1;
      return this.nextToken();
    }
    this.pos = p;
    let s = '';
    for (let i = start; i < p; i++) s += String.fromCharCode(buf[i]);
    if (s === 'true') return true;
    if (s === 'false') return false;
    if (s === 'null') return null;
    return Keyword.of(s);
  }

  private readName(): PdfName {
    const { buf, end } = this;
    let p = this.pos + 1;
    let s = '';
    let needsDecode = false;
    while (p < end) {
      const c = buf[p];
      if (WS[c] || DELIM[c]) break;
      if (c === 0x23 /* # */) {
        const h1 = hexVal(buf[p + 1]);
        const h2 = hexVal(buf[p + 2]);
        if (h1 >= 0 && h2 >= 0) {
          const v = (h1 << 4) | h2;
          s += String.fromCharCode(v);
          if (v >= 0x80) needsDecode = true;
          p += 3;
          continue;
        }
      }
      if (c >= 0x80) needsDecode = true;
      s += String.fromCharCode(c);
      p++;
    }
    this.pos = p;
    if (needsDecode) {
      // Names are UTF-8 by convention (§7.3.5); fall back to bytes when invalid.
      const bytes = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
      try {
        s = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        /* keep latin-1 */
      }
    }
    return N(s);
  }

  private readLiteralString(): PdfString {
    const { buf, end } = this;
    let p = this.pos + 1;
    let depth = 1;
    let out = new Uint8Array(64);
    let n = 0;
    const push = (v: number): void => {
      if (n === out.length) {
        const g = new Uint8Array(out.length * 2);
        g.set(out);
        out = g;
      }
      out[n++] = v;
    };
    while (p < end) {
      let c = buf[p++];
      if (c === 0x5c /* \ */) {
        c = buf[p++];
        switch (c) {
          case 0x6e:
            push(10);
            break;
          case 0x72:
            push(13);
            break;
          case 0x74:
            push(9);
            break;
          case 0x62:
            push(8);
            break;
          case 0x66:
            push(12);
            break;
          case 13:
            if (buf[p] === 10) p++;
            break;
          case 10:
            break;
          default:
            if (c >= 0x30 && c <= 0x37) {
              let v = c - 0x30;
              if (buf[p] >= 0x30 && buf[p] <= 0x37) {
                v = v * 8 + buf[p++] - 0x30;
                if (buf[p] >= 0x30 && buf[p] <= 0x37) v = v * 8 + buf[p++] - 0x30;
              }
              push(v & 0xff);
            } else push(c);
        }
      } else if (c === 0x28) {
        depth++;
        push(c);
      } else if (c === 0x29) {
        if (--depth === 0) break;
        push(c);
      } else if (c === 13) {
        // Bare CR or CRLF inside a string reads as LF (§7.3.4.2).
        if (buf[p] === 10) p++;
        push(10);
      } else push(c);
    }
    this.pos = p;
    let bytes = out.subarray(0, n).slice();
    if (this.stringFilter) bytes = this.stringFilter(bytes) as typeof bytes;
    return new PdfString(bytes, false);
  }

  private readHexString(): PdfString {
    const { buf, end } = this;
    let p = this.pos + 1;
    let s = '';
    while (p < end && buf[p] !== 0x3e) {
      const c = buf[p++];
      if (hexVal(c) >= 0) s += String.fromCharCode(c);
    }
    this.pos = p + 1;
    let bytes = hexToBytes(s);
    if (this.stringFilter) bytes = this.stringFilter(bytes) as typeof bytes;
    return new PdfString(bytes, true);
  }

  /** Parses one PDF object, resolving "n g R" indirect references with two tokens of lookahead. */
  parseObject(): PdfObject | Keyword | typeof EOF {
    const t = this.nextToken();
    return this.parseFromToken(t);
  }

  private parseFromToken(t: Token): PdfObject | Keyword | typeof EOF {
    if (t === T_ARR_OPEN) return this.parseArray();
    if (t === T_DICT_OPEN) return this.parseDict();
    if (this.allowRefs && typeof t === 'number' && Number.isInteger(t) && t >= 0) {
      // Lookahead for an indirect reference.
      const save = this.pos;
      const t2 = this.nextToken();
      if (typeof t2 === 'number' && Number.isInteger(t2) && t2 >= 0) {
        const t3 = this.nextToken();
        if (t3 === T_R) return new PdfRef(t, t2);
      }
      this.pos = save;
    }
    return t as PdfObject | Keyword;
  }

  private parseArray(): PdfArray {
    if (++this.depth > Lexer.MAX_DEPTH) throw new Error('PDF object nesting too deep');
    const arr: PdfArray = [];
    for (;;) {
      const t = this.nextToken();
      if (t === T_ARR_CLOSE || t === EOF) break;
      if (t === T_DICT_CLOSE) continue;
      if (t instanceof Keyword && t !== T_ARR_OPEN && t !== T_DICT_OPEN) {
        // Unexpected operator inside an array: recover by leaving the token out.
        if (t.value === 'endobj' || t.value === 'endstream') break;
        continue;
      }
      arr.push(this.parseFromToken(t) as PdfObject);
    }
    this.depth--;
    return arr;
  }

  private parseDict(): PdfDict {
    if (++this.depth > Lexer.MAX_DEPTH) throw new Error('PDF object nesting too deep');
    const d = new PdfDict();
    for (;;) {
      const k = this.nextToken();
      if (k === T_DICT_CLOSE || k === EOF) break;
      if (k instanceof Keyword && (k.value === 'endobj' || k.value === 'stream')) {
        this.pos -= k.value.length;
        break;
      }
      if (!(k instanceof PdfName)) continue;
      const save = this.pos;
      const t = this.nextToken();
      if (t === T_DICT_CLOSE) {
        d.set(k.name, null);
        break;
      }
      if (t instanceof PdfName) {
        // Values may legitimately be names; nothing to recover here.
        d.set(k.name, t);
        continue;
      }
      if (t instanceof Keyword && t !== T_ARR_OPEN && t !== T_DICT_OPEN) {
        if (t.value === 'endobj') {
          this.pos = save;
          break;
        }
        continue;
      }
      const v = this.parseFromToken(t);
      if (v !== EOF && !(v instanceof Keyword)) d.set(k.name, v);
    }
    this.depth--;
    return d;
  }
}

export function hexVal(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x41 && c <= 0x46) return c - 0x37;
  if (c >= 0x61 && c <= 0x66) return c - 0x57;
  return -1;
}
