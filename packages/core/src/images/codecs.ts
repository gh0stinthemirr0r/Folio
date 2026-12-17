import { unzlibSync } from 'fflate';
import { decodeLzw, deflate, inflateRobust } from '../filters';
import { ccittTiffParams, decodeCcittRawForTiff } from './tiff-ccitt';

/** Raster in memory. `data` is interleaved, 8 bits per component unless bpc says otherwise. */
export interface Raster {
  width: number;
  height: number;
  components: 1 | 3 | 4;
  bpc: 1 | 8;
  data: Uint8Array;
  /** Optional 8-bit alpha plane, width*height bytes. */
  alpha?: Uint8Array;
  /** Set when the source is JPEG/JPEG 2000 data that should be embedded as is. */
  passthrough?: { filter: 'DCTDecode' | 'JPXDecode' | 'CCITTFaxDecode'; bytes: Uint8Array; parms?: Record<string, number | boolean> };
  dpiX?: number;
  dpiY?: number;
}

// ------------------------------------------------------------------ JPEG

export interface JpegInfo {
  width: number;
  height: number;
  components: number;
  bits: number;
  adobeTransform?: number;
  dpiX?: number;
  dpiY?: number;
}

export function readJpegInfo(b: Uint8Array): JpegInfo | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  let p = 2;
  let adobe: number | undefined;
  let dpiX: number | undefined;
  let dpiY: number | undefined;
  while (p + 4 < b.length) {
    if (b[p] !== 0xff) {
      p++;
      continue;
    }
    const marker = b[p + 1];
    if (marker === 0xff) {
      p++;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break;
    const len = (b[p + 2] << 8) | b[p + 3];
    if (marker === 0xe0 && b[p + 4] === 0x4a && b[p + 5] === 0x46) {
      const unit = b[p + 11];
      const x = (b[p + 12] << 8) | b[p + 13];
      const y = (b[p + 14] << 8) | b[p + 15];
      if (unit === 1 && x > 1) {
        dpiX = x;
        dpiY = y;
      } else if (unit === 2 && x > 1) {
        dpiX = x * 2.54;
        dpiY = y * 2.54;
      }
    }
    if (marker === 0xee && len >= 14 && b[p + 4] === 0x41 && b[p + 5] === 0x64) adobe = b[p + 15];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { bits: b[p + 4], height: (b[p + 5] << 8) | b[p + 6], width: (b[p + 7] << 8) | b[p + 8], components: b[p + 9], adobeTransform: adobe, dpiX, dpiY };
    }
    p += 2 + len;
  }
  return null;
}

// ------------------------------------------------------------------ PNG

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function isPng(b: Uint8Array): boolean {
  return PNG_SIG.every((v, i) => b[i] === v);
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function unfilter(data: Uint8Array, w: number, h: number, bpp: number, rowBytes: number): Uint8Array {
  const out = new Uint8Array(rowBytes * h);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const type = data[p++];
    const row = y * rowBytes;
    const prev = row - rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const raw = data[p++] ?? 0;
      const a = x >= bpp ? out[row + x - bpp] : 0;
      const b = y > 0 ? out[prev + x] : 0;
      const c = x >= bpp && y > 0 ? out[prev + x - bpp] : 0;
      let v: number;
      switch (type) {
        case 1:
          v = raw + a;
          break;
        case 2:
          v = raw + b;
          break;
        case 3:
          v = raw + ((a + b) >> 1);
          break;
        case 4:
          v = raw + paeth(a, b, c);
          break;
        default:
          v = raw;
      }
      out[row + x] = v & 0xff;
    }
  }
  void w;
  return out;
}

export function decodePng(b: Uint8Array): Raster {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let p = 8;
  let width = 0;
  let height = 0;
  let depth = 8;
  let ctype = 2;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let dpiX: number | undefined;
  let dpiY: number | undefined;
  while (p + 8 <= b.length) {
    const len = view.getUint32(p);
    const type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
    const body = b.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(p + 8);
      height = view.getUint32(p + 12);
      depth = b[p + 16];
      ctype = b[p + 17];
      interlace = b[p + 20];
    } else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') trns = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'pHYs' && b[p + 16] === 1) {
      dpiX = view.getUint32(p + 8) * 0.0254;
      dpiY = view.getUint32(p + 12) * 0.0254;
    } else if (type === 'IEND') break;
    p += 12 + len;
  }
  let total = 0;
  for (const d of idat) total += d.length;
  const z = new Uint8Array(total);
  let o = 0;
  for (const d of idat) {
    z.set(d, o);
    o += d.length;
  }
  const raw = inflateRobust(z);
  const channels = ctype === 0 ? 1 : ctype === 2 ? 3 : ctype === 3 ? 1 : ctype === 4 ? 2 : 4;
  const bitsPerPixel = channels * depth;
  const bpp = Math.max(1, bitsPerPixel >> 3);

  const samples = new Uint8Array(width * height * channels);
  const sample = (row: Uint8Array, rowOff: number, x: number, c: number): number => {
    if (depth === 8) return row[rowOff + x * channels + c];
    if (depth === 16) return row[rowOff + (x * channels + c) * 2];
    const bit = (x * channels + c) * depth;
    const byte = row[rowOff + (bit >> 3)];
    const v = (byte >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
    return ctype === 3 ? v : (v * 255) / ((1 << depth) - 1);
  };
  if (interlace === 0) {
    const rowBytes = (width * bitsPerPixel + 7) >> 3;
    const u = unfilter(raw, width, height, bpp, rowBytes);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        for (let c = 0; c < channels; c++) samples[(y * width + x) * channels + c] = sample(u, y * rowBytes, x, c);
      }
    }
  } else {
    const xS = [0, 4, 0, 2, 0, 1, 0];
    const yS = [0, 0, 4, 0, 2, 0, 1];
    const xD = [8, 8, 4, 4, 2, 2, 1];
    const yD = [8, 8, 8, 4, 4, 2, 2];
    let offset = 0;
    for (let pass = 0; pass < 7; pass++) {
      const pw = Math.ceil((width - xS[pass]) / xD[pass]);
      const ph = Math.ceil((height - yS[pass]) / yD[pass]);
      if (pw <= 0 || ph <= 0) continue;
      const rowBytes = (pw * bitsPerPixel + 7) >> 3;
      const size = (rowBytes + 1) * ph;
      const u = unfilter(raw.subarray(offset, offset + size), pw, ph, bpp, rowBytes);
      offset += size;
      for (let y = 0; y < ph; y++) {
        for (let x = 0; x < pw; x++) {
          const dx = xS[pass] + x * xD[pass];
          const dy = yS[pass] + y * yD[pass];
          for (let c = 0; c < channels; c++) samples[(dy * width + dx) * channels + c] = sample(u, y * rowBytes, x, c);
        }
      }
    }
  }
  const n = width * height;
  let out: Uint8Array;
  let comps: 1 | 3 = 3;
  let alpha: Uint8Array | undefined;
  switch (ctype) {
    case 0:
      out = samples;
      comps = 1;
      if (trns) {
        const key = ((trns[0] << 8) | trns[1]) >> (depth === 16 ? 8 : 0);
        alpha = new Uint8Array(n);
        for (let i = 0; i < n; i++) alpha[i] = samples[i] === key ? 0 : 255;
      }
      break;
    case 2:
      out = samples;
      if (trns) {
        alpha = new Uint8Array(n);
        for (let i = 0; i < n; i++) alpha[i] = samples[i * 3] === trns[1] && samples[i * 3 + 1] === trns[3] && samples[i * 3 + 2] === trns[5] ? 0 : 255;
      }
      break;
    case 3: {
      out = new Uint8Array(n * 3);
      const pal = palette ?? new Uint8Array(0);
      for (let i = 0; i < n; i++) {
        const v = samples[i];
        out[i * 3] = pal[v * 3];
        out[i * 3 + 1] = pal[v * 3 + 1];
        out[i * 3 + 2] = pal[v * 3 + 2];
      }
      if (trns) {
        alpha = new Uint8Array(n);
        for (let i = 0; i < n; i++) alpha[i] = trns[samples[i]] ?? 255;
      }
      break;
    }
    case 4:
      out = new Uint8Array(n);
      alpha = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        out[i] = samples[i * 2];
        alpha[i] = samples[i * 2 + 1];
      }
      comps = 1;
      break;
    default:
      out = new Uint8Array(n * 3);
      alpha = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        out[i * 3] = samples[i * 4];
        out[i * 3 + 1] = samples[i * 4 + 1];
        out[i * 3 + 2] = samples[i * 4 + 2];
        alpha[i] = samples[i * 4 + 3];
      }
  }
  if (alpha && alpha.every((a) => a === 255)) alpha = undefined;
  return { width, height, components: comps, bpc: 8, data: out, alpha, dpiX, dpiY };
}

const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(d: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < d.length; i++) c = crcTable[(c ^ d[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function encodePng(r: { width: number; height: number; components: number; data: Uint8Array; alpha?: Uint8Array; dpi?: number }): Uint8Array {
  const channels = r.alpha ? (r.components === 1 ? 2 : 4) : r.components === 4 ? 4 : r.components;
  const colorType = channels === 1 ? 0 : channels === 2 ? 4 : channels === 3 ? 2 : 6;
  const rowBytes = r.width * channels;
  const raw = new Uint8Array((rowBytes + 1) * r.height);
  let p = 0;
  for (let y = 0; y < r.height; y++) {
    raw[p++] = 0;
    for (let x = 0; x < r.width; x++) {
      const i = y * r.width + x;
      if (r.components === 1) raw[p++] = r.data[i];
      else {
        raw[p++] = r.data[i * r.components];
        raw[p++] = r.data[i * r.components + 1];
        raw[p++] = r.data[i * r.components + 2];
        if (r.components === 4 && !r.alpha) raw[p++] = r.data[i * 4 + 3];
      }
      if (r.alpha) raw[p++] = r.alpha[i];
    }
  }
  const z = deflate(raw, 6);
  const chunk = (type: string, body: Uint8Array): Uint8Array => {
    const c = new Uint8Array(12 + body.length);
    const v = new DataView(c.buffer);
    v.setUint32(0, body.length);
    for (let i = 0; i < 4; i++) c[4 + i] = type.charCodeAt(i);
    c.set(body, 8);
    v.setUint32(8 + body.length, crc32(c.subarray(4, 8 + body.length)));
    return c;
  };
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, r.width);
  iv.setUint32(4, r.height);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const parts = [Uint8Array.from(PNG_SIG), chunk('IHDR', ihdr)];
  if (r.dpi) {
    const phys = new Uint8Array(9);
    const pv = new DataView(phys.buffer);
    const ppm = Math.round(r.dpi / 0.0254);
    pv.setUint32(0, ppm);
    pv.setUint32(4, ppm);
    phys[8] = 1;
    parts.push(chunk('pHYs', phys));
  }
  parts.push(chunk('IDAT', z), chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const q of parts) total += q.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const q of parts) {
    out.set(q, o);
    o += q.length;
  }
  return out;
}

// ------------------------------------------------------------------ GIF

export function decodeGif(b: Uint8Array): Raster {
  const w = b[6] | (b[7] << 8);
  const h = b[8] | (b[9] << 8);
  const flags = b[10];
  let p = 13;
  let globalPal: Uint8Array | null = null;
  if (flags & 0x80) {
    const size = 3 * (1 << ((flags & 7) + 1));
    globalPal = b.subarray(p, p + size);
    p += size;
  }
  let transparent = -1;
  const data = new Uint8Array(w * h * 3);
  const alpha = new Uint8Array(w * h);
  for (;;) {
    const sep = b[p++];
    if (sep === 0x21) {
      const label = b[p++];
      if (label === 0xf9) {
        if (b[p + 1] & 1) transparent = b[p + 4];
      }
      while (b[p] !== 0 && p < b.length) p += b[p] + 1;
      p++;
    } else if (sep === 0x2c) {
      const ix = b[p] | (b[p + 1] << 8);
      const iy = b[p + 2] | (b[p + 3] << 8);
      const iw = b[p + 4] | (b[p + 5] << 8);
      const ih = b[p + 6] | (b[p + 7] << 8);
      const f = b[p + 8];
      p += 9;
      let pal = globalPal;
      if (f & 0x80) {
        const size = 3 * (1 << ((f & 7) + 1));
        pal = b.subarray(p, p + size);
        p += size;
      }
      const minCode = b[p++];
      const parts: number[] = [];
      while (b[p] !== 0 && p < b.length) {
        const n = b[p++];
        for (let i = 0; i < n; i++) parts.push(b[p + i]);
        p += n;
      }
      p++;
      const idx = gifLzw(Uint8Array.from(parts), minCode, iw * ih);
      const interlaced = !!(f & 0x40);
      const rows: number[] = [];
      if (interlaced) {
        for (const [s, d] of [[0, 8], [4, 8], [2, 4], [1, 2]]) for (let y = s; y < ih; y += d) rows.push(y);
      } else for (let y = 0; y < ih; y++) rows.push(y);
      rows.forEach((row, ry) => {
        for (let x = 0; x < iw; x++) {
          const v = idx[ry * iw + x];
          const dst = (iy + row) * w + ix + x;
          if (v === transparent || !pal) continue;
          data[dst * 3] = pal[v * 3];
          data[dst * 3 + 1] = pal[v * 3 + 1];
          data[dst * 3 + 2] = pal[v * 3 + 2];
          alpha[dst] = 255;
        }
      });
      break; // First frame only.
    } else break;
  }
  return { width: w, height: h, components: 3, bpc: 8, data, alpha: alpha.every((a) => a === 255) ? undefined : alpha };
}

function gifLzw(data: Uint8Array, minCode: number, outSize: number): Uint8Array {
  const out = new Uint8Array(outSize);
  let n = 0;
  const clear = 1 << minCode;
  const end = clear + 1;
  let codeSize = minCode + 1;
  let next = end + 1;
  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4097);
  let bits = 0;
  let acc = 0;
  let p = 0;
  let prev = -1;
  let first = 0;
  for (let i = 0; i < clear; i++) suffix[i] = i;
  while (n < outSize) {
    while (bits < codeSize) {
      if (p >= data.length) return out;
      acc |= data[p++] << bits;
      bits += 8;
    }
    const code = acc & ((1 << codeSize) - 1);
    acc >>>= codeSize;
    bits -= codeSize;
    if (code === clear) {
      codeSize = minCode + 1;
      next = end + 1;
      prev = -1;
      continue;
    }
    if (code === end) break;
    let sp = 0;
    let c = code;
    if (c >= next) {
      stack[sp++] = first;
      c = prev;
    }
    while (c >= clear && sp < 4096) {
      stack[sp++] = suffix[c];
      c = prefix[c];
    }
    first = suffix[c];
    stack[sp++] = first;
    while (sp > 0 && n < outSize) out[n++] = stack[--sp];
    if (prev >= 0 && next < 4096) {
      prefix[next] = prev;
      suffix[next] = first;
      next++;
      if (next === 1 << codeSize && codeSize < 12) codeSize++;
    }
    prev = code;
  }
  return out;
}

// ------------------------------------------------------------------ BMP

export function decodeBmp(b: Uint8Array): Raster {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const dataOff = v.getUint32(10, true);
  const headerSize = v.getUint32(14, true);
  const width = v.getInt32(18, true);
  const rawH = v.getInt32(22, true);
  const height = Math.abs(rawH);
  const bits = v.getUint16(28, true);
  const comp = v.getUint32(30, true);
  if (comp !== 0 && comp !== 3) throw new Error('Compressed BMP is not supported');
  const palOff = 14 + headerSize;
  const stride = ((width * bits + 31) >> 5) * 4;
  const data = new Uint8Array(width * height * 3);
  let alpha: Uint8Array | undefined;
  if (bits === 32) alpha = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const srcY = rawH > 0 ? height - 1 - y : y;
    const row = dataOff + srcY * stride;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      if (bits === 24 || bits === 32) {
        const s = row + x * (bits >> 3);
        data[i] = b[s + 2];
        data[i + 1] = b[s + 1];
        data[i + 2] = b[s];
        if (alpha) alpha[y * width + x] = b[s + 3];
      } else if (bits === 8 || bits === 4 || bits === 1) {
        const bit = x * bits;
        const byte = b[row + (bit >> 3)];
        const idx = (byte >> (8 - bits - (bit & 7))) & ((1 << bits) - 1);
        const q = palOff + idx * 4;
        data[i] = b[q + 2];
        data[i + 1] = b[q + 1];
        data[i + 2] = b[q];
      } else throw new Error(`Unsupported BMP depth ${bits}`);
    }
  }
  if (alpha && (alpha.every((a) => a === 0) || alpha.every((a) => a === 255))) alpha = undefined;
  return { width, height, components: 3, bpc: 8, data, alpha };
}

// ------------------------------------------------------------------ TIFF

interface Ifd {
  [tag: number]: number[] | undefined;
}

export function tiffPageCount(b: Uint8Array): number {
  return readTiffIfds(b).ifds.length;
}

function readTiffIfds(b: Uint8Array): { ifds: Ifd[]; le: boolean } {
  const le = b[0] === 0x49;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const u16 = (p: number): number => v.getUint16(p, le);
  const u32 = (p: number): number => v.getUint32(p, le);
  const ifds: Ifd[] = [];
  let off = u32(4);
  const sizes = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];
  let guard = 0;
  while (off && off < b.length && guard++ < 4096) {
    const n = u16(off);
    const ifd: Ifd = {};
    for (let i = 0; i < n; i++) {
      const p = off + 2 + i * 12;
      const tag = u16(p);
      const type = u16(p + 2);
      const count = u32(p + 4);
      const sz = (sizes[type] ?? 1) * count;
      const valOff = sz <= 4 ? p + 8 : u32(p + 8);
      const vals: number[] = [];
      for (let j = 0; j < Math.min(count, 1 << 20); j++) {
        switch (type) {
          case 1:
          case 7:
            vals.push(b[valOff + j]);
            break;
          case 3:
            vals.push(u16(valOff + j * 2));
            break;
          case 4:
            vals.push(u32(valOff + j * 4));
            break;
          case 5:
            vals.push(u32(valOff + j * 8) / (u32(valOff + j * 8 + 4) || 1));
            break;
          default:
            vals.push(0);
        }
      }
      ifd[tag] = vals;
    }
    ifds.push(ifd);
    off = u32(off + 2 + n * 12);
  }
  return { ifds, le };
}

export function decodeTiff(b: Uint8Array, page = 0): Raster {
  const { ifds } = readTiffIfds(b);
  const ifd = ifds[page];
  if (!ifd) throw new Error('TIFF page out of range');
  const one = (t: number, d = 0): number => ifd[t]?.[0] ?? d;
  const width = one(256);
  const height = one(257);
  const bits = ifd[258]?.[0] ?? 1;
  const compression = one(259, 1);
  const photometric = one(262, 1);
  const spp = one(277, 1);
  const rowsPerStrip = one(278, height);
  const stripOffsets = ifd[273] ?? [];
  const stripCounts = ifd[279] ?? [];
  const predictor = one(317, 1);
  const palette = ifd[320];
  const planar = one(284, 1);
  const unit = one(296, 2);
  const res = one(282, 0);
  const dpi = res ? (unit === 3 ? res * 2.54 : res) : undefined;
  if (planar !== 1) throw new Error('Planar TIFF is not supported');
  if (compression === 7 && stripOffsets.length === 1) {
    // JPEG-in-TIFF with a single strip embeds straight through.
    const bytes = b.subarray(stripOffsets[0], stripOffsets[0] + stripCounts[0]);
    return { width, height, components: spp === 1 ? 1 : 3, bpc: 8, data: new Uint8Array(0), passthrough: { filter: 'DCTDecode', bytes }, dpiX: dpi, dpiY: dpi };
  }
  const rowBytes = (width * spp * bits + 7) >> 3;
  const raster = new Uint8Array(rowBytes * height);
  let y = 0;
  for (let s = 0; s < stripOffsets.length; s++) {
    const chunk = b.subarray(stripOffsets[s], stripOffsets[s] + (stripCounts[s] ?? 0));
    const rows = Math.min(rowsPerStrip, height - y);
    let dec: Uint8Array;
    switch (compression) {
      case 1:
        dec = chunk;
        break;
      case 5:
        dec = decodeLzw(chunk, 1);
        break;
      case 8:
      case 32946:
        dec = safeInflate(chunk);
        break;
      case 32773:
        dec = decodePackBits(chunk, rowBytes * rows);
        break;
      case 2:
      case 3:
      case 4:
        dec = decodeCcittRawForTiff(chunk, ccittTiffParams(compression, width, rows, one(292, 0), one(293, 0), one(266, 1)));
        break;
      default:
        throw new Error(`Unsupported TIFF compression ${compression}`);
    }
    if (predictor === 2 && bits === 8) {
      for (let r = 0; r < rows; r++) {
        const base = r * rowBytes;
        for (let i = spp; i < rowBytes; i++) dec[base + i] = (dec[base + i] + dec[base + i - spp]) & 0xff;
      }
    }
    raster.set(dec.subarray(0, Math.min(dec.length, rowBytes * rows)), y * rowBytes);
    y += rows;
  }
  const n = width * height;
  if (bits === 1 && spp === 1) {
    // PDF DeviceGray 1-bit: 0 is black. WhiteIsZero (photometric 0) needs inverting.
    const data = compression >= 2 && compression <= 4 ? raster : photometric === 0 ? raster.map((v) => v ^ 0xff) : raster;
    return { width, height, components: 1, bpc: 1, data, dpiX: dpi, dpiY: dpi };
  }
  if (bits === 8 && spp === 1 && photometric !== 3) {
    return { width, height, components: 1, bpc: 8, data: photometric === 0 ? raster.map((v) => 255 - v) : raster, dpiX: dpi, dpiY: dpi };
  }
  if (photometric === 3 && palette) {
    const third = palette.length / 3;
    const out = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      const idx = bits === 8 ? raster[i] : (raster[(i * bits) >> 3] >> (8 - bits - ((i * bits) & 7))) & ((1 << bits) - 1);
      out[i * 3] = palette[idx] >> 8;
      out[i * 3 + 1] = palette[third + idx] >> 8;
      out[i * 3 + 2] = palette[third * 2 + idx] >> 8;
    }
    return { width, height, components: 3, bpc: 8, data: out, dpiX: dpi, dpiY: dpi };
  }
  if (bits === 8 && spp >= 3) {
    const out = new Uint8Array(n * 3);
    let alpha: Uint8Array | undefined;
    if (spp === 4) alpha = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      out[i * 3] = raster[i * spp];
      out[i * 3 + 1] = raster[i * spp + 1];
      out[i * 3 + 2] = raster[i * spp + 2];
      if (alpha) alpha[i] = raster[i * spp + 3];
    }
    return { width, height, components: 3, bpc: 8, data: out, alpha, dpiX: dpi, dpiY: dpi };
  }
  if (bits === 16) {
    const out = new Uint8Array(n * spp);
    const le = b[0] === 0x49;
    for (let i = 0; i < n * spp; i++) out[i] = raster[i * 2 + (le ? 1 : 0)];
    return { width, height, components: spp >= 3 ? 3 : 1, bpc: 8, data: spp === 4 ? dropAlpha(out, n) : out, dpiX: dpi, dpiY: dpi };
  }
  throw new Error(`Unsupported TIFF layout (bits=${bits}, samples=${spp})`);
}

function dropAlpha(d: Uint8Array, n: number): Uint8Array {
  const o = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) {
    o[i * 3] = d[i * 4];
    o[i * 3 + 1] = d[i * 4 + 1];
    o[i * 3 + 2] = d[i * 4 + 2];
  }
  return o;
}

function safeInflate(d: Uint8Array): Uint8Array {
  try {
    return unzlibSync(d);
  } catch {
    return inflateRobust(d);
  }
}

function decodePackBits(d: Uint8Array, expected: number): Uint8Array {
  const out = new Uint8Array(expected);
  let i = 0;
  let o = 0;
  while (i < d.length && o < expected) {
    const n = (d[i++] << 24) >> 24;
    if (n >= 0) {
      for (let j = 0; j <= n && o < expected; j++) out[o++] = d[i++];
    } else if (n !== -128) {
      const v = d[i++];
      for (let j = 0; j <= -n && o < expected; j++) out[o++] = v;
    }
  }
  return out;
}

/** Multi-page TIFF writer, used by Export to TIFF. Gray or RGB, Deflate compressed. */
export function encodeTiff(pages: Array<{ width: number; height: number; components: 1 | 3; data: Uint8Array; dpi?: number }>): Uint8Array {
  const parts: Uint8Array[] = [];
  let pos = 8;
  const header = new Uint8Array(8);
  const hv = new DataView(header.buffer);
  header[0] = 0x49;
  header[1] = 0x49;
  hv.setUint16(2, 42, true);
  hv.setUint32(4, 8, true);
  parts.push(header);
  pages.forEach((pg, idx) => {
    const z = deflate(pg.data);
    const dpi = pg.dpi ?? 150;
    const entries: Array<[number, number, number, number]> = [
      [256, 4, 1, pg.width],
      [257, 4, 1, pg.height],
      [258, 3, pg.components, 0],
      [259, 3, 1, 8],
      [262, 3, 1, pg.components === 1 ? 1 : 2],
      [273, 4, 1, 0],
      [277, 3, 1, pg.components],
      [278, 4, 1, pg.height],
      [279, 4, 1, z.length],
      [282, 5, 1, 0],
      [283, 5, 1, 0],
      [296, 3, 1, 2],
    ];
    const ifdSize = 2 + entries.length * 12 + 4;
    const extraStart = pos + ifdSize;
    const bitsOff = extraStart;
    const resOff = bitsOff + 8;
    const stripOff = resOff + 16;
    const buf = new Uint8Array(ifdSize + 24);
    const v = new DataView(buf.buffer);
    v.setUint16(0, entries.length, true);
    entries.forEach(([tag, type, count, value], i) => {
      const p = 2 + i * 12;
      v.setUint16(p, tag, true);
      v.setUint16(p + 2, type, true);
      v.setUint32(p + 4, count, true);
      if (tag === 258) {
        if (pg.components === 1) v.setUint16(p + 8, 8, true);
        else v.setUint32(p + 8, bitsOff, true);
      } else if (tag === 273) v.setUint32(p + 8, stripOff, true);
      else if (tag === 282) v.setUint32(p + 8, resOff, true);
      else if (tag === 283) v.setUint32(p + 8, resOff + 8, true);
      else if (type === 3) v.setUint16(p + 8, value, true);
      else v.setUint32(p + 8, value, true);
    });
    const next = idx + 1 < pages.length ? stripOff + z.length + (z.length & 1) : 0;
    v.setUint32(2 + entries.length * 12, next, true);
    const eo = ifdSize;
    v.setUint16(eo, 8, true);
    v.setUint16(eo + 2, 8, true);
    v.setUint16(eo + 4, 8, true);
    v.setUint32(eo + 8, Math.round(dpi), true);
    v.setUint32(eo + 12, 1, true);
    v.setUint32(eo + 16, Math.round(dpi), true);
    v.setUint32(eo + 20, 1, true);
    parts.push(buf, z);
    pos = stripOff + z.length;
    if (z.length & 1) {
      parts.push(new Uint8Array(1));
      pos++;
    }
  });
  let total = 0;
  for (const q of parts) total += q.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const q of parts) {
    out.set(q, o);
    o += q.length;
  }
  return out;
}

export type ImageFormat = 'png' | 'jpeg' | 'gif' | 'bmp' | 'tiff' | 'jp2' | 'unknown';

export function sniffImage(b: Uint8Array): ImageFormat {
  if (b[0] === 0xff && b[1] === 0xd8) return 'jpeg';
  if (isPng(b)) return 'png';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'gif';
  if (b[0] === 0x42 && b[1] === 0x4d) return 'bmp';
  if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 42) || (b[0] === 0x4d && b[1] === 0x4d && b[3] === 42)) return 'tiff';
  if (b[4] === 0x6a && b[5] === 0x50 && b[6] === 0x20) return 'jp2';
  if (b[0] === 0xff && b[1] === 0x4f && b[2] === 0xff && b[3] === 0x51) return 'jp2';
  return 'unknown';
}

export function decodeImageFile(b: Uint8Array, page = 0): Raster {
  switch (sniffImage(b)) {
    case 'png':
      return decodePng(b);
    case 'jpeg': {
      const info = readJpegInfo(b);
      if (!info) throw new Error('Malformed JPEG');
      return { width: info.width, height: info.height, components: info.components === 1 ? 1 : info.components === 4 ? 4 : 3, bpc: 8, data: new Uint8Array(0), passthrough: { filter: 'DCTDecode', bytes: b }, dpiX: info.dpiX, dpiY: info.dpiY };
    }
    case 'gif':
      return decodeGif(b);
    case 'bmp':
      return decodeBmp(b);
    case 'tiff':
      return decodeTiff(b, page);
    case 'jp2': {
      const dims = readJp2Dimensions(b);
      return { width: dims.width, height: dims.height, components: 3, bpc: 8, data: new Uint8Array(0), passthrough: { filter: 'JPXDecode', bytes: b } };
    }
    default:
      throw new Error('Unrecognized image format');
  }
}

function readJp2Dimensions(b: Uint8Array): { width: number; height: number } {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let p = 0; p + 40 < b.length; p++) {
    // SIZ marker of the codestream.
    if (b[p] === 0xff && b[p + 1] === 0x51) {
      const xs = v.getUint32(p + 6);
      const ys = v.getUint32(p + 10);
      const xo = v.getUint32(p + 14);
      const yo = v.getUint32(p + 18);
      return { width: xs - xo, height: ys - yo };
    }
  }
  throw new Error('Malformed JPEG 2000');
}
