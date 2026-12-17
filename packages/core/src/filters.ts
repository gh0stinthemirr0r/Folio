import { Inflate, zlibSync, unzlibSync } from 'fflate';
import { N, PdfDict, PdfName, PdfObject, PdfStream, concatBytes, isArr, isDict, isName } from './objects';
import { hexVal } from './lexer';
import { decodeCcitt } from './images/ccitt';

export type Resolver = (o: PdfObject | undefined) => PdfObject | undefined;

/** Image codecs we keep encoded because their payload is the image itself. */
export const IMAGE_FILTERS = new Set(['DCTDecode', 'DCT', 'JPXDecode', 'JBIG2Decode']);

export function inflateRobust(data: Uint8Array): Uint8Array {
  try {
    return unzlibSync(data);
  } catch {
    /* fall through to the tolerant path */
  }
  // Streams with bad checksums, truncated tails or no final block still carry usable data. Feeding
  // pieces without declaring the end keeps everything decoded so far, and corruption loses only its piece.
  const chunks: Uint8Array[] = [];
  const attempt = (input: Uint8Array): boolean => {
    try {
      const inf = new Inflate((chunk) => {
        if (chunk.length) chunks.push(chunk);
      });
      for (let i = 0; i < input.length; i += 4096) inf.push(input.subarray(i, i + 4096), false);
    } catch {
      /* keep what was decoded before the damage */
    }
    return chunks.length > 0;
  };
  // Skip the 2-byte zlib header when it looks valid; otherwise treat as raw deflate.
  const hasHeader = data.length > 2 && (data[0] & 0x0f) === 8 && ((data[0] << 8) | data[1]) % 31 === 0;
  if (attempt(hasHeader ? data.subarray(2) : data)) return concatBytes(chunks);
  chunks.length = 0;
  if (attempt(data)) return concatBytes(chunks);
  return new Uint8Array(0);
}

export function deflate(data: Uint8Array, level: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 = 6): Uint8Array {
  return zlibSync(data, { level });
}

export function decodeLzw(data: Uint8Array, earlyChange = 1): Uint8Array {
  let out = new Uint8Array(Math.max(1024, data.length * 3));
  let outLen = 0;
  const ensure = (n: number): void => {
    if (outLen + n <= out.length) return;
    let cap = out.length * 2;
    while (cap < outLen + n) cap *= 2;
    const g = new Uint8Array(cap);
    g.set(out.subarray(0, outLen));
    out = g;
  };
  // Dictionary entries are (prefix offset, length) pairs into the output for speed and memory.
  const entryPos = new Int32Array(4097);
  const entryLen = new Int32Array(4097);
  let next = 258;
  let bits = 9;
  let bitBuf = 0;
  let bitCnt = 0;
  let prevPos = -1;
  let prevLen = 0;
  let i = 0;
  for (;;) {
    while (bitCnt < bits) {
      if (i >= data.length) return out.slice(0, outLen);
      bitBuf = ((bitBuf << 8) | data[i++]) >>> 0;
      bitCnt += 8;
      if (bitCnt > 24) break;
    }
    const code = (bitBuf >>> (bitCnt - bits)) & ((1 << bits) - 1);
    bitCnt -= bits;
    bitBuf &= (1 << bitCnt) - 1;
    if (code === 256) {
      next = 258;
      bits = 9;
      prevPos = -1;
      continue;
    }
    if (code === 257) break;
    const curPos = outLen;
    if (code < 256) {
      ensure(1);
      out[outLen++] = code;
    } else if (code < next && entryLen[code] > 0) {
      const l = entryLen[code];
      ensure(l);
      out.copyWithin(outLen, entryPos[code], entryPos[code] + l);
      outLen += l;
    } else if (prevPos >= 0) {
      // KwKwK case.
      ensure(prevLen + 1);
      out.copyWithin(outLen, prevPos, prevPos + prevLen);
      out[outLen + prevLen] = out[prevPos];
      outLen += prevLen + 1;
    } else break;
    if (prevPos >= 0 && next < 4096) {
      entryPos[next] = prevPos;
      entryLen[next] = prevLen + 1;
      next++;
    }
    prevPos = curPos;
    prevLen = outLen - curPos;
    if (next + earlyChange >= 1 << bits && bits < 12) bits++;
  }
  return out.slice(0, outLen);
}

export function encodeLzw(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let bitBuf = 0;
  let bitCnt = 0;
  const emit = (code: number, bits: number): void => {
    bitBuf = (bitBuf << bits) | code;
    bitCnt += bits;
    while (bitCnt >= 8) {
      bitCnt -= 8;
      out.push((bitBuf >>> bitCnt) & 0xff);
    }
    bitBuf &= (1 << bitCnt) - 1;
  };
  let dict = new Map<number, number>();
  let next = 258;
  let bits = 9;
  emit(256, bits);
  let w = -1;
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    if (w < 0) {
      w = c;
      continue;
    }
    const key = (w << 8) | c;
    const found = dict.get(key);
    if (found !== undefined) {
      w = found;
      continue;
    }
    emit(w, bits);
    dict.set(key, next++);
    if (next + 1 > 1 << bits && bits < 12) bits++;
    if (next >= 4094) {
      emit(256, bits);
      dict = new Map();
      next = 258;
      bits = 9;
    }
    w = c;
  }
  if (w >= 0) emit(w, bits);
  emit(257, bits);
  if (bitCnt > 0) out.push((bitBuf << (8 - bitCnt)) & 0xff);
  return Uint8Array.from(out);
}

export function decodeAscii85(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let group = 0;
  let count = 0;
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    if (c === 0x7e) break; // ~
    if (c <= 32) continue;
    if (c === 0x7a && count === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    if (c < 0x21 || c > 0x75) continue;
    group = group * 85 + (c - 0x21);
    if (++count === 5) {
      out.push((group / 16777216) & 0xff, (group / 65536) & 0xff, (group / 256) & 0xff, group & 0xff);
      group = 0;
      count = 0;
    }
  }
  if (count > 1) {
    for (let i = count; i < 5; i++) group = group * 85 + 84;
    const bytes = [(group / 16777216) & 0xff, (group / 65536) & 0xff, (group / 256) & 0xff, group & 0xff];
    for (let i = 0; i < count - 1; i++) out.push(bytes[i]);
  }
  return Uint8Array.from(out);
}

export function encodeAscii85(data: Uint8Array): Uint8Array {
  let s = '';
  for (let i = 0; i < data.length; i += 4) {
    const n = Math.min(4, data.length - i);
    let v = 0;
    for (let j = 0; j < 4; j++) v = v * 256 + (j < n ? data[i + j] : 0);
    if (v === 0 && n === 4) {
      s += 'z';
    } else {
      const chars = [0, 0, 0, 0, 0];
      for (let j = 4; j >= 0; j--) {
        chars[j] = v % 85;
        v = Math.floor(v / 85);
      }
      for (let j = 0; j < n + 1; j++) s += String.fromCharCode(chars[j] + 0x21);
    }
    if ((i + 4) % 60 === 0) s += '\n';
  }
  s += '~>';
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function decodeAsciiHex(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let hi = -1;
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    if (c === 0x3e) break;
    const v = hexVal(c);
    if (v < 0) continue;
    if (hi < 0) hi = v;
    else {
      out.push((hi << 4) | v);
      hi = -1;
    }
  }
  if (hi >= 0) out.push(hi << 4);
  return Uint8Array.from(out);
}

export function decodeRunLength(data: Uint8Array): Uint8Array {
  const chunks: number[] = [];
  let i = 0;
  while (i < data.length) {
    const l = data[i++];
    if (l === 128) break;
    if (l < 128) {
      for (let j = 0; j <= l && i < data.length; j++) chunks.push(data[i++]);
    } else {
      const v = data[i++];
      for (let j = 0; j < 257 - l; j++) chunks.push(v);
    }
  }
  return Uint8Array.from(chunks);
}

export function applyPredictor(data: Uint8Array, parms: PdfDict | null, resolve: Resolver): Uint8Array {
  if (!parms) return data;
  const pred = (resolve(parms.get('Predictor')) as number) ?? 1;
  if (pred <= 1) return data;
  const colors = (resolve(parms.get('Colors')) as number) ?? 1;
  const bpc = (resolve(parms.get('BitsPerComponent')) as number) ?? 8;
  const columns = (resolve(parms.get('Columns')) as number) ?? 1;
  const bpp = Math.max(1, (colors * bpc + 7) >> 3);
  const rowBytes = (columns * colors * bpc + 7) >> 3;
  if (pred === 2) {
    const out = data.slice();
    if (bpc === 8) {
      for (let r = 0; r + rowBytes <= out.length; r += rowBytes) {
        for (let i = bpp; i < rowBytes; i++) out[r + i] = (out[r + i] + out[r + i - bpp]) & 0xff;
      }
    } else if (bpc === 16) {
      for (let r = 0; r + rowBytes <= out.length; r += rowBytes) {
        for (let i = bpp; i + 1 < rowBytes; i += 2) {
          const prev = (out[r + i - bpp] << 8) | out[r + i - bpp + 1];
          const cur = ((out[r + i] << 8) | out[r + i + 1]) + prev;
          out[r + i] = (cur >> 8) & 0xff;
          out[r + i + 1] = cur & 0xff;
        }
      }
    } else {
      // Sub-byte TIFF predictor.
      const mask = (1 << bpc) - 1;
      for (let r = 0; r + rowBytes <= out.length; r += rowBytes) {
        const prev = new Array(colors).fill(0);
        let bit = 0;
        for (let x = 0; x < columns; x++) {
          for (let c = 0; c < colors; c++) {
            const byteI = r + (bit >> 3);
            const shift = 8 - bpc - (bit & 7);
            const v = (out[byteI] >> shift) & mask;
            const nv = (v + prev[c]) & mask;
            prev[c] = nv;
            out[byteI] = (out[byteI] & ~(mask << shift)) | (nv << shift);
            bit += bpc;
          }
        }
      }
    }
    return out;
  }
  // PNG predictors: each row is prefixed by a filter-type byte.
  const stride = rowBytes + 1;
  const rows = Math.ceil(data.length / stride);
  const out = new Uint8Array(rows * rowBytes);
  let prevRow = new Uint8Array(rowBytes);
  let produced = 0;
  for (let y = 0; y < rows; y++) {
    const start = y * stride;
    if (start >= data.length) break;
    const type = data[start];
    const row = out.subarray(y * rowBytes, (y + 1) * rowBytes);
    const srcEnd = Math.min(start + stride, data.length);
    const src = data.subarray(start + 1, srcEnd);
    const n = src.length;
    switch (type) {
      case 1:
        for (let i = 0; i < n; i++) row[i] = (src[i] + (i >= bpp ? row[i - bpp] : 0)) & 0xff;
        break;
      case 2:
        for (let i = 0; i < n; i++) row[i] = (src[i] + prevRow[i]) & 0xff;
        break;
      case 3:
        for (let i = 0; i < n; i++) row[i] = (src[i] + (((i >= bpp ? row[i - bpp] : 0) + prevRow[i]) >> 1)) & 0xff;
        break;
      case 4:
        for (let i = 0; i < n; i++) {
          const a = i >= bpp ? row[i - bpp] : 0;
          const b = prevRow[i];
          const c = i >= bpp ? prevRow[i - bpp] : 0;
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          row[i] = (src[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
        }
        break;
      default:
        row.set(src);
    }
    prevRow = row;
    produced = (y + 1) * rowBytes;
  }
  return out.subarray(0, produced);
}

export interface FilterSpec {
  name: string;
  parms: PdfDict | null;
}

export function filtersOf(dict: PdfDict, resolve: Resolver): FilterSpec[] {
  const f = resolve(dict.get('Filter') ?? dict.get('F'));
  if (f === undefined || f === null) return [];
  const dp = resolve(dict.get('DecodeParms') ?? dict.get('DP'));
  if (isName(f)) {
    return [{ name: f.name, parms: isDict(dp) ? dp : isArr(dp) && isDict(resolve(dp[0])) ? (resolve(dp[0]) as PdfDict) : null }];
  }
  if (isArr(f)) {
    return f.map((x, i) => {
      const nm = resolve(x);
      const p = isArr(dp) ? resolve(dp[i]) : i === 0 ? dp : null;
      return { name: (nm as PdfName)?.name ?? '', parms: isDict(p) ? p : null };
    });
  }
  return [];
}

export interface DecodeResult {
  data: Uint8Array;
  /** The first image-codec filter left unapplied, if the chain ends in one. */
  imageFilter?: FilterSpec;
}

type StreamDecoder = (data: Uint8Array) => Uint8Array;
const extraDecoders = new Map<string, StreamDecoder>();

/** Lets a host supply a filter the engine does not carry itself (e.g. Brotli in a browser). */
export function registerStreamDecoder(name: string, decoder: StreamDecoder): void {
  extraDecoders.set(name, decoder);
}

function builtinBrotli(): StreamDecoder | null {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => { brotliDecompressSync?: (d: Uint8Array) => Uint8Array } | undefined } }).process;
  const zlib = proc?.getBuiltinModule?.('node:zlib');
  return zlib?.brotliDecompressSync ? (d) => new Uint8Array(zlib.brotliDecompressSync!(d)) : null;
}

/** Runs the non-image portion of a filter chain. Crypt filters are transparent here. */
export function decodeStreamData(raw: Uint8Array, dict: PdfDict, resolve: Resolver): DecodeResult {
  let data = raw;
  for (const spec of filtersOf(dict, resolve)) {
    switch (spec.name) {
      case 'BrotliDecode':
      case 'Br': {
        const decode = extraDecoders.get('BrotliDecode') ?? builtinBrotli();
        if (!decode) return { data, imageFilter: spec };
        data = applyPredictor(decode(data), spec.parms, resolve);
        break;
      }
      case 'FlateDecode':
      case 'Fl':
        data = applyPredictor(inflateRobust(data), spec.parms, resolve);
        break;
      case 'LZWDecode':
      case 'LZW': {
        const early = (spec.parms && (resolve(spec.parms.get('EarlyChange')) as number)) ?? 1;
        data = applyPredictor(decodeLzw(data, early), spec.parms, resolve);
        break;
      }
      case 'ASCII85Decode':
      case 'A85':
        data = decodeAscii85(data);
        break;
      case 'ASCIIHexDecode':
      case 'AHx':
        data = decodeAsciiHex(data);
        break;
      case 'RunLengthDecode':
      case 'RL':
        data = decodeRunLength(data);
        break;
      case 'CCITTFaxDecode':
      case 'CCF':
        data = decodeCcitt(data, spec.parms, dict, resolve);
        break;
      case 'Crypt':
        break;
      default:
        return { data, imageFilter: spec };
    }
  }
  return { data };
}

export function streamBytes(s: PdfStream, resolve: Resolver): Uint8Array {
  return decodeStreamData(s.raw, s.dict, resolve).data;
}

/** Sets stream content, compressing when worthwhile. */
export function setStreamData(s: PdfStream, data: Uint8Array, opts: { compress?: boolean } = {}): void {
  s.dict.delete('DecodeParms');
  s.dict.delete('DP');
  if (opts.compress !== false && data.length > 64) {
    const z = deflate(data);
    if (z.length < data.length) {
      s.dict.set('Filter', N('FlateDecode'));
      s.setRaw(z);
      return;
    }
  }
  s.dict.delete('Filter');
  s.setRaw(data);
}

export function newStream(data: Uint8Array, dict?: PdfDict, opts: { compress?: boolean } = {}): PdfStream {
  const s = new PdfStream(dict ?? new PdfDict(), new Uint8Array(0));
  setStreamData(s, data, opts);
  return s;
}

