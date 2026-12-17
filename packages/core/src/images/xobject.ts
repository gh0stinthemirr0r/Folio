import type { PdfDocument } from '../document';
import { decodeStreamData, deflate, newStream } from '../filters';
import { N, PdfDict, PdfRef, PdfStream, isArr } from '../objects';
import { parseColorSpace } from '../content/color';
import { Raster, decodeImageFile } from './codecs';
import { readJpegInfo } from './codecs';
import * as jpegJs from 'jpeg-js';

/** Creates an image XObject from a raster or passes encoded data straight through. */
export function imageXObjectFromRaster(doc: PdfDocument, r: Raster): PdfRef {
  const d = new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: r.width, Height: r.height, BitsPerComponent: r.bpc });
  if (r.passthrough) {
    const { filter, bytes, parms } = r.passthrough;
    d.set('Filter', N(filter));
    if (filter !== 'JPXDecode') d.set('ColorSpace', N(r.components === 1 ? 'DeviceGray' : r.components === 4 ? 'DeviceCMYK' : 'DeviceRGB'));
    if (filter === 'DCTDecode' && r.components === 4) d.set('Decode', [1, 0, 1, 0, 1, 0, 1, 0]);
    if (parms) d.set('DecodeParms', new PdfDict(parms));
    d.set('Length', bytes.length);
    return doc.alloc(new PdfStream(d, bytes));
  }
  d.set('ColorSpace', N(r.components === 1 ? 'DeviceGray' : r.components === 4 ? 'DeviceCMYK' : 'DeviceRGB'));
  if (r.alpha) {
    const smask = new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: r.width, Height: r.height, ColorSpace: N('DeviceGray'), BitsPerComponent: 8 });
    d.set('SMask', doc.alloc(newStream(r.alpha, smask)));
  }
  return doc.alloc(newStream(r.data, d));
}

export function imageXObjectFromFile(doc: PdfDocument, bytes: Uint8Array, page = 0): { ref: PdfRef; width: number; height: number; dpiX?: number; dpiY?: number } {
  const r = decodeImageFile(bytes, page);
  return { ref: imageXObjectFromRaster(doc, r), width: r.width, height: r.height, dpiX: r.dpiX, dpiY: r.dpiY };
}

export interface DecodedImage {
  width: number;
  height: number;
  /** RGBA 8-bit, top row first. */
  rgba: Uint8Array;
  /** The original encoded payload when it is a whole JPEG or JPEG 2000 file. */
  encoded?: { format: 'jpeg' | 'jp2' | 'jbig2'; bytes: Uint8Array };
  colorSpace: string;
  bitsPerComponent: number;
}

function bitReader(data: Uint8Array, rowBytes: number, bpc: number): (x: number, y: number, c: number, comps: number) => number {
  if (bpc === 8) return (x, y, c, comps) => data[y * rowBytes + x * comps + c] ?? 0;
  if (bpc === 16) return (x, y, c, comps) => data[y * rowBytes + (x * comps + c) * 2] ?? 0;
  const mask = (1 << bpc) - 1;
  return (x, y, c, comps) => {
    const bit = (x * comps + c) * bpc;
    const byte = data[y * rowBytes + (bit >> 3)] ?? 0;
    return (byte >> (8 - bpc - (bit & 7))) & mask;
  };
}

/**
 * Decodes an image dictionary + data to RGBA. Returns null for codecs that need an external decoder
 * (JPEG 2000, JBIG2), though those still report their encoded payload separately.
 */
/** An image's samples as stored, before any change of color, where they are eight bits each. */
export function rawImageSamples(doc: PdfDocument, dict: PdfDict, raw: Uint8Array, resources?: PdfDict): { data: Uint8Array; components: number; width: number; height: number; inverted: boolean } | null {
  const width = doc.numberOf(dict.get('Width'), 0);
  const height = doc.numberOf(dict.get('Height'), 0);
  if (width <= 0 || height <= 0 || doc.resolve(dict.get('ImageMask')) === true) return null;
  const decoded = decodeStreamData(raw, dict, (o) => doc.resolve(o));
  const filter = decoded.imageFilter?.name;
  const decode = doc.arrayOf(dict.get('Decode'))?.map((x) => doc.numberOf(x, 0));
  const inverted = !!decode && decode[0] === 1 && decode[1] === 0;
  if (filter === 'DCTDecode' || filter === 'DCT') {
    try {
      const j = jpegJs.decode(decoded.data, { useTArray: true, formatAsRGBA: false, tolerantDecoding: true, maxMemoryUsageInMB: 2048 });
      if (j.width !== width || j.height !== height) return null;
      return { data: j.data as unknown as Uint8Array, components: Math.round(j.data.length / (width * height)), width, height, inverted };
    } catch {
      return null;
    }
  }
  if (filter || doc.numberOf(dict.get('BitsPerComponent'), 8) !== 8) return null;
  const components = parseColorSpace(doc, dict.get('ColorSpace'), resources).components || 1;
  if (decoded.data.length < width * height * components) return null;
  return { data: decoded.data, components, width, height, inverted };
}

export function decodeImageStream(doc: PdfDocument, dict: PdfDict, raw: Uint8Array, resources?: PdfDict): DecodedImage | null {
  const res = decodeStreamData(raw, dict, (o) => doc.resolve(o));
  const w = doc.numberOf(dict.get('Width'), 0);
  const h = doc.numberOf(dict.get('Height'), 0);
  if (w <= 0 || h <= 0) return null;
  const isMask = doc.resolve(dict.get('ImageMask')) === true;
  let bpc = isMask ? 1 : doc.numberOf(dict.get('BitsPerComponent'), 8);
  const decodeArr = doc.arrayOf(dict.get('Decode'))?.map((x) => doc.numberOf(x, 0));
  const filter = res.imageFilter?.name;
  let pixels = res.data;
  const cs = isMask ? null : parseColorSpace(doc, dict.get('ColorSpace'), resources);
  let comps = isMask ? 1 : cs!.components || 1;
  if (filter === 'DCTDecode' || filter === 'DCT') {
    const info = readJpegInfo(res.data);
    try {
      const j = jpegJs.decode(res.data, { useTArray: true, formatAsRGBA: false, tolerantDecoding: true, maxMemoryUsageInMB: 2048 });
      pixels = j.data as unknown as Uint8Array;
      comps = Math.round(pixels.length / (j.width * j.height));
      bpc = 8;
      if (j.width !== w || j.height !== h) return null;
    } catch {
      return null;
    }
    void info;
  } else if (filter) {
    return null;
  }
  const rgba = new Uint8Array(w * h * 4);
  const rowBytes = (w * comps * bpc + 7) >> 3;
  const read = bitReader(pixels, rowBytes, bpc);
  if (isMask) {
    const invert = decodeArr && decodeArr[0] === 1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = read(x, y, 0, 1);
        const painted = invert ? v === 1 : v === 0;
        const i = (y * w + x) * 4;
        rgba[i + 3] = painted ? 255 : 0;
      }
    }
    return { width: w, height: h, rgba, colorSpace: 'Mask', bitsPerComponent: 1 };
  }
  const maxV = bpc === 16 ? 255 : (1 << bpc) - 1;
  const fam = cs!.family;
  const defaultDecode: number[] = [];
  for (let c = 0; c < comps; c++) {
    if (fam === 'Indexed') defaultDecode.push(0, (1 << bpc) - 1);
    else if (fam === 'Lab') {
      const r = cs!.labRange!;
      if (c === 0) defaultDecode.push(0, 100);
      else defaultDecode.push(r[(c - 1) * 2], r[(c - 1) * 2 + 1]);
    } else defaultDecode.push(0, 1);
  }
  const dec = decodeArr && decodeArr.length >= comps * 2 ? decodeArr : defaultDecode;
  // A small cache avoids reconverting repeated colors, which dominate typical images.
  const cache = new Map<number, [number, number, number]>();
  const buf = new Array<number>(comps);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let key = 0;
      for (let c = 0; c < comps; c++) {
        const v = read(x, y, c, comps);
        key = key * 256 + v;
        buf[c] = dec[c * 2] + (v / maxV) * (dec[c * 2 + 1] - dec[c * 2]);
      }
      let rgb = comps <= 4 ? cache.get(key) : undefined;
      if (!rgb) {
        const c = cs!.toRgb(buf);
        rgb = [Math.round(c[0] * 255), Math.round(c[1] * 255), Math.round(c[2] * 255)];
        if (comps <= 4 && cache.size < 65536) cache.set(key, rgb);
      }
      const i = (y * w + x) * 4;
      rgba[i] = rgb[0];
      rgba[i + 1] = rgb[1];
      rgba[i + 2] = rgb[2];
      rgba[i + 3] = 255;
    }
  }
  // Soft masks and stencil masks become the alpha channel, scaled to the image.
  const sm = doc.resolve(dict.get('SMask')) ?? doc.resolve(dict.get('Mask'));
  if (sm instanceof PdfStream) {
    const m = decodeImageStream(doc, sm.dict, sm.raw, resources);
    if (m) {
      const stencil = doc.resolve(sm.dict.get('ImageMask')) === true;
      for (let y = 0; y < h; y++) {
        const my = Math.min(m.height - 1, Math.floor((y * m.height) / h));
        for (let x = 0; x < w; x++) {
          const mx = Math.min(m.width - 1, Math.floor((x * m.width) / w));
          const q = (my * m.width + mx) * 4;
          rgba[(y * w + x) * 4 + 3] = stencil ? m.rgba[q + 3] : m.rgba[q];
        }
      }
    }
  } else if (isArr(sm)) {
    // Color key masking.
    const ranges = sm.map((v) => doc.numberOf(v, 0));
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let masked = true;
        for (let c = 0; c < comps; c++) {
          const v = read(x, y, c, comps);
          if (v < ranges[c * 2] || v > ranges[c * 2 + 1]) {
            masked = false;
            break;
          }
        }
        if (masked) rgba[(y * w + x) * 4 + 3] = 0;
      }
    }
  }
  const encoded = filter === 'DCTDecode' || filter === 'DCT' ? { format: 'jpeg' as const, bytes: res.data } : undefined;
  return { width: w, height: h, rgba, encoded, colorSpace: fam, bitsPerComponent: bpc };
}

export function encodedPayload(doc: PdfDocument, dict: PdfDict, raw: Uint8Array): { format: 'jpeg' | 'jp2' | 'jbig2' | 'ccitt'; bytes: Uint8Array } | null {
  const res = decodeStreamData(raw, dict, (o) => doc.resolve(o));
  const f = res.imageFilter?.name;
  if (f === 'DCTDecode' || f === 'DCT') return { format: 'jpeg', bytes: res.data };
  if (f === 'JPXDecode') return { format: 'jp2', bytes: res.data };
  if (f === 'JBIG2Decode') return { format: 'jbig2', bytes: res.data };
  return null;
}

/**
 * jpeg-js hands back a Node Buffer, and fails where there is no such thing, which is everywhere in the desktop app. So for the length
 * of the call there is just enough of one, and nothing is left behind for other code to mistake for the real thing.
 */
function withBuffer<T>(run: () => T): T {
  const g = globalThis as { Buffer?: unknown };
  if (g.Buffer !== undefined) return run();
  g.Buffer = { from: (a: ArrayLike<number>) => Uint8Array.from(a), alloc: (n: number) => new Uint8Array(n) };
  try {
    return run();
  } finally {
    delete g.Buffer;
  }
}

export function encodeJpeg(rgba: Uint8Array, width: number, height: number, quality = 80): Uint8Array {
  const out = withBuffer(() => jpegJs.encode({ data: rgba, width, height }, quality));
  return new Uint8Array(out.data);
}

/** Replaces an image stream's pixels in place, used by redaction and downsampling. */
export function writeImagePixels(doc: PdfDocument, stream: PdfStream, rgba: Uint8Array, width: number, height: number, mode: { jpegQuality?: number; gray?: boolean } = {}): void {
  const d = stream.dict;
  d.delete('Filter');
  d.delete('DecodeParms');
  d.delete('Decode');
  d.delete('Mask');
  d.delete('SMask');
  d.delete('ImageMask');
  d.set('Width', width);
  d.set('Height', height);
  d.set('BitsPerComponent', 8);
  const n = width * height;
  let hasAlpha = false;
  const alpha = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    alpha[i] = rgba[i * 4 + 3];
    if (alpha[i] !== 255) hasAlpha = true;
  }
  if (hasAlpha) {
    const sm = new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: width, Height: height, ColorSpace: N('DeviceGray'), BitsPerComponent: 8 });
    d.set('SMask', doc.alloc(newStream(alpha, sm)));
  }
  if (mode.gray) {
    const g = new Uint8Array(n);
    for (let i = 0; i < n; i++) g[i] = Math.round(rgba[i * 4] * 0.299 + rgba[i * 4 + 1] * 0.587 + rgba[i * 4 + 2] * 0.114);
    d.set('ColorSpace', N('DeviceGray'));
    if (mode.jpegQuality) {
      const expanded = new Uint8Array(n * 4);
      for (let i = 0; i < n; i++) {
        expanded[i * 4] = expanded[i * 4 + 1] = expanded[i * 4 + 2] = g[i];
        expanded[i * 4 + 3] = 255;
      }
      d.set('ColorSpace', N('DeviceRGB'));
      d.set('Filter', N('DCTDecode'));
      stream.setRaw(encodeJpeg(expanded, width, height, mode.jpegQuality));
    } else {
      d.set('Filter', N('FlateDecode'));
      stream.setRaw(deflate(g));
    }
    return;
  }
  d.set('ColorSpace', N('DeviceRGB'));
  if (mode.jpegQuality) {
    d.set('Filter', N('DCTDecode'));
    stream.setRaw(encodeJpeg(rgba, width, height, mode.jpegQuality));
    return;
  }
  const rgb = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) {
    rgb[i * 3] = rgba[i * 4];
    rgb[i * 3 + 1] = rgba[i * 4 + 1];
    rgb[i * 3 + 2] = rgba[i * 4 + 2];
  }
  d.set('Filter', N('FlateDecode'));
  stream.setRaw(deflate(rgb));
}

export function resampleRgba(src: Uint8Array, sw: number, sh: number, dw: number, dh: number): Uint8Array {
  const out = new Uint8Array(dw * dh * 4);
  // Box filter when shrinking: it is what preserves text legibility in scans.
  const sx = sw / dw;
  const sy = sh / dh;
  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.min(sh, Math.max(y0 + 1, Math.floor((y + 1) * sy)));
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.min(sw, Math.max(x0 + 1, Math.floor((x + 1) * sx)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let n = 0;
      for (let j = y0; j < y1; j++) {
        for (let i = x0; i < x1; i++) {
          const p = (j * sw + i) * 4;
          r += src[p];
          g += src[p + 1];
          b += src[p + 2];
          a += src[p + 3];
          n++;
        }
      }
      const q = (y * dw + x) * 4;
      out[q] = r / n;
      out[q + 1] = g / n;
      out[q + 2] = b / n;
      out[q + 3] = a / n;
    }
  }
  return out;
}

