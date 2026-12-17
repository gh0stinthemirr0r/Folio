// Files and filters, read as a stream. A filter over the file being run must stop exactly at its end marker, since what comes
// after it is more program, so these pull a byte at a time from what lies beneath them.
import * as jpegJs from 'jpeg-js';
import { decodeCcittRaw } from '../../images/ccitt';
import { deflate, encodeLzw } from '../../filters';
import { PsError, isSpace } from './values';

export abstract class PsFile {
  buf: Uint8Array = new Uint8Array(0);
  pos = 0;
  end = 0;
  closed = false;
  /** Whether a filter stops by itself at a marker in its data, so that it can be read to its end. */
  delimited = true;
  /** The filter most recently put over this file. Once it has been read from, its unread end has to go before this file is scanned again. */
  child: PsFile | null = null;
  source: PsFile | null = null;
  writable = false;
  /** Whether anything has asked for its data yet. A filter's data comes after the operators that set it up. */
  touched = false;

  /** Makes more available. False at the end of the data. */
  protected abstract fill(): boolean;

  readByte(): number {
    if (this.pos < this.end) return this.buf[this.pos++];
    if (this.closed) return -1;
    this.touched = true;
    return this.fill() ? this.buf[this.pos++] : -1;
  }

  peekByte(): number {
    if (this.pos < this.end) return this.buf[this.pos];
    if (this.closed) return -1;
    this.touched = true;
    return this.fill() ? this.buf[this.pos] : -1;
  }

  /** Up to n bytes. Fewer only at the end of the data. */
  read(n: number): Uint8Array {
    if (this.end - this.pos >= n) {
      // A copy, since some filters use their buffers again.
      const out = this.buf.slice(this.pos, this.pos + n);
      this.pos += n;
      return out;
    }
    const parts: Uint8Array[] = [];
    let got = 0;
    this.touched = true;
    while (got < n) {
      if (this.pos >= this.end && (this.closed || !this.fill())) break;
      const take = Math.min(n - got, this.end - this.pos);
      parts.push(this.buf.slice(this.pos, this.pos + take));
      this.pos += take;
      got += take;
    }
    return joinBytes(parts, got);
  }

  readAll(): Uint8Array {
    const parts: Uint8Array[] = [];
    let got = 0;
    this.touched = true;
    for (;;) {
      if (this.pos >= this.end && (this.closed || !this.fill())) break;
      parts.push(this.buf.slice(this.pos, this.end));
      got += this.end - this.pos;
      this.pos = this.end;
    }
    return joinBytes(parts, got);
  }

  close(): void {
    this.closed = true;
    this.pos = this.end;
  }

  get seekable(): boolean {
    return false;
  }

  write(_b: Uint8Array): void {
    throw new PsError('invalidaccess');
  }
}

export function joinBytes(parts: Uint8Array[], total = parts.reduce((n, p) => n + p.length, 0)): Uint8Array {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export class BytesFile extends PsFile {
  constructor(data: Uint8Array) {
    super();
    this.buf = data;
    this.end = data.length;
  }
  protected fill(): boolean {
    return false;
  }
  override get seekable(): boolean {
    return true;
  }
  reset(): void {
    this.pos = 0;
    this.closed = false;
  }
}

/** What a program writes. Text to the standard outputs goes to the log, and nothing here reaches the disk. */
export class SinkFile extends PsFile {
  private parts: Uint8Array[] = [];
  constructor(private readonly onClose?: (data: Uint8Array) => void) {
    super();
    this.writable = true;
  }
  protected fill(): boolean {
    return false;
  }
  override write(b: Uint8Array): void {
    this.parts.push(b.slice());
  }
  data(): Uint8Array {
    return joinBytes(this.parts);
  }
  override close(): void {
    if (this.closed) return;
    super.close();
    this.onClose?.(this.data());
  }
}

export class ProcFile extends PsFile {
  constructor(private readonly next: () => Uint8Array) {
    super();
    this.delimited = false;
  }
  protected fill(): boolean {
    const part = this.next();
    if (!part.length) return false;
    this.buf = part;
    this.pos = 0;
    this.end = part.length;
    return true;
  }
}

abstract class FilterFile extends PsFile {
  constructor(source: PsFile) {
    super();
    this.source = source;
    source.child = this;
  }
  /** Sets what the filter has decoded. */
  protected serve(data: Uint8Array, length = data.length): boolean {
    this.buf = data;
    this.pos = 0;
    this.end = length;
    return length > 0;
  }
}

export class Ascii85File extends FilterFile {
  private done = false;
  protected fill(): boolean {
    if (this.done) return false;
    const src = this.source!;
    const out = new Uint8Array(4096);
    let n = 0;
    const group: number[] = [];
    while (n < 4092) {
      const c = src.readByte();
      if (c < 0) {
        this.done = true;
        break;
      }
      if (isSpace(c)) continue;
      if (c === 0x7e) {
        // The closing marker.
        let d = src.readByte();
        while (d >= 0 && isSpace(d)) d = src.readByte();
        this.done = true;
        break;
      }
      if (c === 0x7a && group.length === 0) {
        n += 4;
        continue;
      }
      if (c < 33 || c > 117) throw new PsError('ioerror');
      group.push(c - 33);
      if (group.length === 5) {
        const v = group[0] * 52200625 + group[1] * 614125 + group[2] * 7225 + group[3] * 85 + group[4];
        out[n++] = Math.floor(v / 16777216) & 255;
        out[n++] = Math.floor(v / 65536) & 255;
        out[n++] = Math.floor(v / 256) & 255;
        out[n++] = v & 255;
        group.length = 0;
      }
    }
    if (group.length > 1) {
      const count = group.length - 1;
      while (group.length < 5) group.push(84);
      const v = group[0] * 52200625 + group[1] * 614125 + group[2] * 7225 + group[3] * 85 + group[4];
      const tail = [Math.floor(v / 16777216) & 255, Math.floor(v / 65536) & 255, Math.floor(v / 256) & 255, v & 255];
      for (let i = 0; i < count; i++) out[n++] = tail[i];
    }
    return this.serve(out, n);
  }
}

const hexValue = (c: number): number => (c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1);

export class AsciiHexFile extends FilterFile {
  private done = false;
  protected fill(): boolean {
    if (this.done) return false;
    const src = this.source!;
    const out = new Uint8Array(4096);
    let n = 0;
    let high = -1;
    while (n < 4096) {
      const c = src.readByte();
      if (c < 0 || c === 62) {
        this.done = true;
        break;
      }
      const v = hexValue(c);
      if (v < 0) {
        if (isSpace(c)) continue;
        throw new PsError('ioerror');
      }
      if (high < 0) high = v;
      else {
        out[n++] = high * 16 + v;
        high = -1;
      }
    }
    if (high >= 0) out[n++] = high * 16;
    return this.serve(out, n);
  }
}

export class RunLengthFile extends FilterFile {
  private done = false;
  protected fill(): boolean {
    if (this.done) return false;
    const src = this.source!;
    const out = new Uint8Array(4096 + 128);
    let n = 0;
    while (n < 4096) {
      const c = src.readByte();
      if (c < 0 || c === 128) {
        this.done = true;
        break;
      }
      if (c < 128) {
        for (let i = 0; i <= c; i++) {
          const d = src.readByte();
          if (d < 0) break;
          out[n++] = d;
        }
      } else {
        const d = src.readByte();
        if (d < 0) break;
        for (let i = 0; i < 257 - c; i++) out[n++] = d;
      }
    }
    return this.serve(out, n);
  }
}

export class LzwFile extends FilterFile {
  private done = false;
  private bits = 0;
  private count = 0;
  private width = 9;
  private next = 258;
  private prefix = new Uint16Array(4097);
  private suffix = new Uint8Array(4097);
  private lens = new Uint16Array(4097);
  private prev = -1;
  constructor(source: PsFile, private readonly early: number) {
    super(source);
  }
  private code(): number {
    const src = this.source!;
    while (this.count < this.width) {
      const c = src.readByte();
      if (c < 0) return -1;
      this.bits = ((this.bits << 8) | c) & 0xffffff;
      this.count += 8;
    }
    const v = (this.bits >> (this.count - this.width)) & ((1 << this.width) - 1);
    this.count -= this.width;
    return v;
  }
  protected fill(): boolean {
    if (this.done) return false;
    let out = new Uint8Array(8192);
    let n = 0;
    const put = (code: number): number => {
      const len = code < 256 ? 1 : this.lens[code];
      if (n + len > out.length) {
        const bigger = new Uint8Array((n + len) * 2);
        bigger.set(out.subarray(0, n));
        out = bigger;
      }
      let at = n + len - 1;
      let c = code;
      while (c >= 256) {
        out[at--] = this.suffix[c];
        c = this.prefix[c];
      }
      out[at] = c;
      n += len;
      return c;
    };
    while (n < 4096) {
      const code = this.code();
      if (code < 0 || code === 257) {
        this.done = true;
        break;
      }
      if (code === 256) {
        this.width = 9;
        this.next = 258;
        this.prev = -1;
        continue;
      }
      if (this.prev < 0) {
        if (code >= 256) throw new PsError('ioerror');
        put(code);
        this.prev = code;
        continue;
      }
      let first: number;
      if (code < this.next) {
        first = put(code);
      } else if (code === this.next) {
        // A code that is being defined by this very use.
        const p = this.prev;
        const start = n;
        first = put(p);
        if (n + 1 > out.length) {
          const bigger = new Uint8Array((n + 1) * 2);
          bigger.set(out.subarray(0, n));
          out = bigger;
        }
        out[n++] = out[start];
      } else throw new PsError('ioerror');
      if (this.next < 4096) {
        this.prefix[this.next] = this.prev;
        this.suffix[this.next] = first;
        this.lens[this.next] = (this.prev < 256 ? 1 : this.lens[this.prev]) + 1;
        this.next++;
      }
      if (this.next + this.early >= 1 << this.width && this.width < 12) this.width++;
      this.prev = code;
    }
    return this.serve(out, n);
  }
}

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface Huffman {
  counts: Uint16Array;
  symbols: Uint16Array;
}

function buildHuffman(lengths: Uint8Array, n: number): Huffman {
  const counts = new Uint16Array(16);
  for (let i = 0; i < n; i++) counts[lengths[i]]++;
  counts[0] = 0;
  const offsets = new Uint16Array(16);
  for (let i = 1; i < 15; i++) offsets[i + 1] = offsets[i] + counts[i];
  const symbols = new Uint16Array(n);
  for (let i = 0; i < n; i++) if (lengths[i]) symbols[offsets[lengths[i]]++] = i;
  return { counts, symbols };
}

let FIXED_LIT: Huffman | null = null;
let FIXED_DIST: Huffman | null = null;

/** Inflate over a source read a byte at a time, so that it leaves that source right after its own end. */
export class FlateFile extends FilterFile {
  private bitBuf = 0;
  private bitCount = 0;
  private started = false;
  private lastBlock = false;
  private out = new Uint8Array(1 << 17);
  private n = 0;
  private stored = false;
  private storedLeft = 0;
  private lit: Huffman | null = null;
  private dist: Huffman | null = null;
  private finished = false;

  private bits(need: number): number {
    while (this.bitCount < need) {
      const c = this.source!.readByte();
      if (c < 0) throw new PsError('ioerror');
      this.bitBuf |= c << this.bitCount;
      this.bitCount += 8;
    }
    const v = this.bitBuf & ((1 << need) - 1);
    this.bitBuf >>>= need;
    this.bitCount -= need;
    return v;
  }

  private symbol(h: Huffman): number {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= 15; len++) {
      if (this.bitCount === 0) {
        const c = this.source!.readByte();
        if (c < 0) throw new PsError('ioerror');
        this.bitBuf = c;
        this.bitCount = 8;
      }
      code |= this.bitBuf & 1;
      this.bitBuf >>>= 1;
      this.bitCount--;
      const count = h.counts[len];
      if (code - count < first) return h.symbols[index + (code - first)];
      index += count;
      first += count;
      first <<= 1;
      code <<= 1;
    }
    throw new PsError('ioerror');
  }

  private room(extra: number): void {
    if (this.n + extra <= this.out.length) return;
    const bigger = new Uint8Array(Math.max(this.out.length * 2, this.n + extra));
    bigger.set(this.out.subarray(0, this.n));
    this.out = bigger;
  }

  private beginBlock(): void {
    this.lastBlock = this.bits(1) === 1;
    const type = this.bits(2);
    if (type === 0) {
      this.bitBuf = 0;
      this.bitCount = 0;
      const src = this.source!;
      const a = src.readByte();
      const b = src.readByte();
      src.readByte();
      src.readByte();
      if (b < 0) throw new PsError('ioerror');
      this.stored = true;
      this.storedLeft = a | (b << 8);
      return;
    }
    this.stored = false;
    if (type === 1) {
      if (!FIXED_LIT) {
        const l = new Uint8Array(288);
        l.fill(8, 0, 144);
        l.fill(9, 144, 256);
        l.fill(7, 256, 280);
        l.fill(8, 280, 288);
        FIXED_LIT = buildHuffman(l, 288);
        FIXED_DIST = buildHuffman(new Uint8Array(30).fill(5), 30);
      }
      this.lit = FIXED_LIT;
      this.dist = FIXED_DIST;
      return;
    }
    if (type !== 2) throw new PsError('ioerror');
    const hlit = this.bits(5) + 257;
    const hdist = this.bits(5) + 1;
    const hclen = this.bits(4) + 4;
    const lengths = new Uint8Array(320);
    for (let i = 0; i < hclen; i++) lengths[ORDER[i]] = this.bits(3);
    const codes = buildHuffman(lengths, 19);
    const all = new Uint8Array(320);
    let i = 0;
    while (i < hlit + hdist) {
      const sym = this.symbol(codes);
      if (sym < 16) all[i++] = sym;
      else {
        let repeat = 0;
        let value = 0;
        if (sym === 16) {
          if (!i) throw new PsError('ioerror');
          value = all[i - 1];
          repeat = 3 + this.bits(2);
        } else if (sym === 17) repeat = 3 + this.bits(3);
        else repeat = 11 + this.bits(7);
        while (repeat--) all[i++] = value;
      }
    }
    this.lit = buildHuffman(all, hlit);
    this.dist = buildHuffman(all.subarray(hlit), hdist);
  }

  /** Runs until there is enough to hand over, or the data has ended. */
  protected fill(): boolean {
    if (this.finished) return false;
    if (!this.started) {
      this.started = true;
      const src = this.source!;
      const cmf = src.peekByte();
      if (cmf < 0) {
        this.finished = true;
        return false;
      }
      src.readByte();
      const flg = src.readByte();
      if ((cmf & 15) !== 8 || ((cmf << 8) | flg) % 31) throw new PsError('ioerror');
    }
    // What came before stays within reach, for what refers back to it.
    const keep = Math.min(this.n, 32768);
    if (keep && this.n > keep) this.out.copyWithin(0, this.n - keep, this.n);
    this.n = keep;
    const start = keep;
    const target = start + 65536;
    while (this.n < target) {
      if (this.stored) {
        if (this.storedLeft === 0) {
          this.stored = false;
          this.lit = null;
          if (this.lastBlock) {
            this.finish();
            break;
          }
          continue;
        }
        const take = Math.min(this.storedLeft, 65536);
        this.room(take);
        for (let i = 0; i < take; i++) {
          const c = this.source!.readByte();
          if (c < 0) throw new PsError('ioerror');
          this.out[this.n++] = c;
        }
        this.storedLeft -= take;
        continue;
      }
      if (!this.lit) {
        this.beginBlock();
        continue;
      }
      const sym = this.symbol(this.lit);
      if (sym < 256) {
        this.room(1);
        this.out[this.n++] = sym;
      } else if (sym === 256) {
        this.lit = null;
        if (this.lastBlock) {
          this.finish();
          break;
        }
      } else {
        const li = sym - 257;
        if (li >= 29) throw new PsError('ioerror');
        const length = LENGTH_BASE[li] + this.bits(LENGTH_EXTRA[li]);
        const di = this.symbol(this.dist!);
        if (di >= 30) throw new PsError('ioerror');
        const distance = DIST_BASE[di] + this.bits(DIST_EXTRA[di]);
        if (distance > this.n) throw new PsError('ioerror');
        this.room(length);
        for (let i = 0; i < length; i++) {
          this.out[this.n] = this.out[this.n - distance];
          this.n++;
        }
      }
    }
    this.buf = this.out;
    this.pos = start;
    this.end = this.n;
    return this.end > start;
  }

  private finish(): void {
    this.finished = true;
    // Bits left of the last byte count for nothing. Then the checksum.
    this.bitBuf = 0;
    this.bitCount = 0;
    for (let i = 0; i < 4; i++) this.source!.readByte();
  }
}

/** Passes on a run of a file, up to a count or a marker. */
export class SubFile extends FilterFile {
  private passed = 0;
  private matches = 0;
  private done = false;
  private held: number[] = [];
  constructor(source: PsFile, private readonly count: number, private readonly marker: Uint8Array) {
    super(source);
    this.delimited = marker.length > 0 || count > 0;
  }
  protected fill(): boolean {
    if (this.done) return false;
    const src = this.source!;
    const out = new Uint8Array(4096);
    let n = 0;
    if (!this.marker.length) {
      if (!this.count) {
        const part = src.read(4096);
        if (!part.length) this.done = true;
        return this.serve(part);
      }
      const part = src.read(Math.min(4096, this.count - this.passed));
      this.passed += part.length;
      if (this.passed >= this.count) this.done = true;
      return this.serve(part);
    }
    const m = this.marker;
    while (n < 4096 - m.length) {
      const c = src.readByte();
      if (c < 0) {
        for (const h of this.held) out[n++] = h;
        this.held = [];
        this.done = true;
        break;
      }
      this.held.push(c);
      // The longest start of the marker that the held bytes end with stays held, and the rest goes on.
      while (this.held.length) {
        let fits = true;
        for (let i = 0; i < this.held.length; i++) {
          if (this.held[i] !== m[i]) {
            fits = false;
            break;
          }
        }
        if (fits) break;
        out[n++] = this.held.shift()!;
      }
      if (this.held.length === m.length) {
        // With no count the marker ends it and is left out. With one, that many occurrences go through, and the last one ends it.
        if (this.count === 0) {
          this.held = [];
          this.done = true;
          break;
        }
        for (const h of this.held) out[n++] = h;
        this.held = [];
        if (++this.matches === this.count) {
          this.done = true;
          break;
        }
      }
    }
    return this.serve(out, n);
  }
}

/** Reads all of what is under it at once, and can go back to the start. */
export class ReusableFile extends BytesFile {
  constructor(data: Uint8Array) {
    super(data);
  }
  override close(): void {
    this.pos = this.end;
  }
}

/** Type 1 encryption. One byte at a time, so that closing it leaves the file right where the font's private part ended. */
export class EexecFile extends FilterFile {
  private r = 55665;
  private hex: boolean | null = null;
  private skip = 4;
  private one = new Uint8Array(1);
  constructor(source: PsFile) {
    super(source);
    this.buf = this.one;
    this.end = 0;
    this.delimited = false;
  }
  private start(): void {
    const src = this.source!;
    while (isSpace(src.peekByte())) src.readByte();
    if (src.end - src.pos < 4) src.peekByte();
    let hex = src.end - src.pos >= 4;
    for (let i = 0; i < 4 && hex; i++) hex = hexValue(src.buf[src.pos + i]) >= 0;
    this.hex = hex;
  }
  private cipher(): number {
    const src = this.source!;
    if (!this.hex) return src.readByte();
    let high = -1;
    for (;;) {
      const c = src.readByte();
      if (c < 0) return -1;
      const v = hexValue(c);
      if (v < 0) continue;
      if (high < 0) high = v;
      else return high * 16 + v;
    }
  }
  protected fill(): boolean {
    if (this.hex === null) this.start();
    for (;;) {
      const c = this.cipher();
      if (c < 0) return false;
      const p = c ^ (this.r >> 8);
      this.r = ((c + this.r) * 52845 + 22719) & 0xffff;
      if (this.skip > 0) {
        this.skip--;
        continue;
      }
      this.one[0] = p;
      this.pos = 0;
      this.end = 1;
      return true;
    }
  }
}

/** JPEG, which goes into the PDF as it is, and is only decoded if a program reads it. */
export class DctFile extends FilterFile {
  private jpegBytes: Uint8Array | null = null;
  private served = false;
  /** The picture as written, read to its end marker. */
  raw(): Uint8Array {
    if (this.jpegBytes) return this.jpegBytes;
    const src = this.source!;
    const out: number[] = [];
    const take = (): number => {
      const c = src.readByte();
      if (c >= 0) out.push(c);
      return c;
    };
    while (src.peekByte() >= 0 && src.peekByte() !== 0xff) src.readByte();
    for (;;) {
      let c = take();
      if (c < 0) break;
      if (c !== 0xff) continue;
      c = take();
      while (c === 0xff) c = take();
      if (c < 0 || c === 0xd9) break;
      if (c === 0xd8 || c === 0 || (c >= 0xd0 && c <= 0xd7)) continue;
      const hi = take();
      const lo = take();
      if (lo < 0) break;
      const len = (hi << 8) | lo;
      for (let i = 2; i < len; i++) {
        if (take() < 0) break;
      }
    }
    this.jpegBytes = Uint8Array.from(out);
    return this.jpegBytes;
  }
  protected fill(): boolean {
    if (this.served) return false;
    this.served = true;
    const j = jpegJs.decode(this.raw(), { useTArray: true, formatAsRGBA: false, tolerantDecoding: true, maxMemoryUsageInMB: 2048 });
    return this.serve(j.data as unknown as Uint8Array);
  }
}

export interface PassParams {
  [key: string]: number | boolean;
}

/** Fax, JBIG2 and JPEG 2000 go into the PDF as they are. Fax can also be read, for a program that does so. */
export class PassThroughFile extends FilterFile {
  private rawBytes: Uint8Array | null = null;
  private served = false;
  constructor(source: PsFile, readonly filterName: string, readonly params: PassParams) {
    super(source);
    this.delimited = false;
  }
  raw(): Uint8Array {
    if (!this.rawBytes) this.rawBytes = this.source!.readAll();
    return this.rawBytes;
  }
  protected fill(): boolean {
    if (this.served) return false;
    this.served = true;
    if (this.filterName !== 'CCITTFaxDecode') throw new PsError('ioerror');
    const p = this.params;
    return this.serve(decodeCcittRaw(this.raw(), {
      k: Number(p.K ?? 0),
      columns: Number(p.Columns ?? 1728),
      rows: Number(p.Rows ?? 0),
      blackIs1: p.BlackIs1 === true,
      byteAlign: p.EncodedByteAlign === true,
      endOfBlock: p.EndOfBlock !== false,
    }));
  }
}

/** Undoes a PNG or TIFF predictor after Flate or LZW. */
export class PredictorFile extends FilterFile {
  private served = false;
  constructor(source: PsFile, private readonly predictor: number, private readonly colors: number, private readonly bits: number, private readonly columns: number) {
    super(source);
  }
  protected fill(): boolean {
    if (this.served) return false;
    this.served = true;
    const data = this.source!.readAll();
    const bytesPerPixel = Math.max(1, (this.colors * this.bits) >> 3);
    const rowBytes = (this.colors * this.bits * this.columns + 7) >> 3;
    if (this.predictor === 2) {
      const out = new Uint8Array(data);
      if (this.bits === 8) {
        for (let at = 0; at + rowBytes <= out.length; at += rowBytes) {
          for (let i = bytesPerPixel; i < rowBytes; i++) out[at + i] = (out[at + i] + out[at + i - bytesPerPixel]) & 255;
        }
      }
      return this.serve(out);
    }
    const rows = Math.floor(data.length / (rowBytes + 1));
    const out = new Uint8Array(rows * rowBytes);
    for (let y = 0; y < rows; y++) {
      const type = data[y * (rowBytes + 1)];
      const from = y * (rowBytes + 1) + 1;
      const to = y * rowBytes;
      for (let i = 0; i < rowBytes; i++) {
        const a = i >= bytesPerPixel ? out[to + i - bytesPerPixel] : 0;
        const b = y ? out[to + i - rowBytes] : 0;
        const c = y && i >= bytesPerPixel ? out[to + i - rowBytes - bytesPerPixel] : 0;
        const v = data[from + i];
        let p = 0;
        if (type === 1) p = a;
        else if (type === 2) p = b;
        else if (type === 3) p = (a + b) >> 1;
        else if (type === 4) {
          const q = a + b - c;
          const pa = Math.abs(q - a);
          const pb = Math.abs(q - b);
          const pc = Math.abs(q - c);
          p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        out[to + i] = (v + p) & 255;
      }
    }
    return this.serve(out);
  }
}

/** Encoders, for a program that writes through one. What they write goes on when they are closed. */
/** The encoding filters there are. CCITTFaxEncode is not among them, and DCTEncode takes three colors only, since that is what the JPEG writer here makes. */
export const ENCODE_FILTERS = new Set(['ASCIIHexEncode', 'ASCII85Encode', 'FlateEncode', 'LZWEncode', 'RunLengthEncode', 'DCTEncode', 'NullEncode']);

/** Runs of a byte become two bytes, and the rest go in pieces of up to 128, each with its length before it. A record size starts a new run at each record. */
function runLength(data: Uint8Array, record: number): Uint8Array {
  const out: number[] = [];
  const step = record > 0 ? record : data.length || 1;
  for (let start = 0; start < data.length; start += step) {
    const end = Math.min(data.length, start + step);
    let i = start;
    while (i < end) {
      let run = 1;
      while (i + run < end && run < 128 && data[i + run] === data[i]) run++;
      if (run > 1) {
        out.push(257 - run, data[i]);
        i += run;
        continue;
      }
      let n = 1;
      while (i + n < end && n < 128 && !(i + n + 1 < end && data[i + n] === data[i + n + 1])) n++;
      out.push(n - 1);
      for (let k = 0; k < n; k++) out.push(data[i + k]);
      i += n;
    }
  }
  out.push(128);
  return Uint8Array.from(out);
}

export interface EncodeParams {
  recordSize?: number;
  columns?: number;
  rows?: number;
  colors?: number;
  quality?: number;
}

export function encodingSink(kind: string, target: PsFile | ((b: Uint8Array) => void), p: EncodeParams = {}): SinkFile {
  if (!ENCODE_FILTERS.has(kind)) throw new PsError('undefined');
  if (kind === 'DCTEncode' && (p.colors !== 3 || !p.columns || !p.rows)) throw new PsError('rangecheck');
  const put = (b: Uint8Array): void => {
    if (typeof target === 'function') target(b);
    else target.write(b);
  };
  return new SinkFile((data) => {
    switch (kind) {
      case 'RunLengthEncode':
        put(runLength(data, p.recordSize ?? 0));
        return;
      case 'LZWEncode':
        put(encodeLzw(data));
        return;
      case 'DCTEncode': {
        const w = p.columns!;
        const h = p.rows!;
        const rgba = new Uint8Array(w * h * 4);
        for (let i = 0; i < w * h; i++) {
          rgba[i * 4] = data[i * 3] ?? 0;
          rgba[i * 4 + 1] = data[i * 3 + 1] ?? 0;
          rgba[i * 4 + 2] = data[i * 3 + 2] ?? 0;
          rgba[i * 4 + 3] = 255;
        }
        const g = globalThis as { Buffer?: unknown };
        const had = 'Buffer' in g;
        // The JPEG writer asks for Node's Buffer by name, and makes do with a stand-in.
        if (!had) g.Buffer = { from: (a: number[]) => Uint8Array.from(a) };
        try {
          put(new Uint8Array(jpegJs.encode({ data: rgba, width: w, height: h }, p.quality ?? 75).data));
        } finally {
          if (!had) delete g.Buffer;
        }
        return;
      }
      case 'ASCIIHexEncode': {
        const hex: string[] = [];
        for (const v of data) hex.push(v.toString(16).padStart(2, '0'));
        put(asciiBytes(`${hex.join('')}>`));
        return;
      }
      case 'ASCII85Encode': {
        let out = '';
        let i = 0;
        for (; i + 4 <= data.length; i += 4) {
          const v = data[i] * 16777216 + (data[i + 1] << 16) + (data[i + 2] << 8) + data[i + 3];
          if (v === 0) out += 'z';
          else {
            const c = [0, 0, 0, 0, 0];
            let r = v;
            for (let k = 4; k >= 0; k--) {
              c[k] = r % 85;
              r = Math.floor(r / 85);
            }
            out += String.fromCharCode(...c.map((x) => x + 33));
          }
        }
        if (i < data.length) {
          const rest = data.length - i;
          let v = 0;
          for (let k = 0; k < 4; k++) v = v * 256 + (data[i + k] ?? 0);
          const c = [0, 0, 0, 0, 0];
          for (let k = 4; k >= 0; k--) {
            c[k] = v % 85;
            v = Math.floor(v / 85);
          }
          out += String.fromCharCode(...c.slice(0, rest + 1).map((x) => x + 33));
        }
        put(asciiBytes(`${out}~>`));
        return;
      }
      case 'FlateEncode':
        put(deflate(data));
        return;
      default:
        put(data);
    }
  });
}

function asciiBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
