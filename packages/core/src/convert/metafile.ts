/**
 * Windows metafiles, EMF and WMF, played into a form XObject that draws like a picture in the unit square.
 * They are lists of drawing calls rather than pixels, so what they draw stays as lines and text in the PDF.
 *
 * Inside the form, the picture is a space of at most 1000 units on its longer side, with y running down.
 * The form's matrix takes that to the unit square. Keeping coordinates in that range is what lets them survive
 * being written with six decimals, which a matrix of 1 / 25400 would not.
 */
import { unzlibSync } from 'fflate';
import { PdfDocument } from '../document';
import { N, PdfDict, PdfRef, formatNumber as fmt } from '../objects';
import { newStream } from '../filters';
import { FontHandle, fontsOf } from '../fonts/embed';
import { addFontResource, addXObjectResource } from '../edit/stamping';
import { hexString } from '../annots/appearance';
import { pagesOf } from '../pages';
import { Raster, decodeImageFile, readJpegInfo, sniffImage } from '../images/codecs';
import { imageXObjectFromFile, imageXObjectFromRaster } from '../images/xobject';
import { PathCommand, arcTo, ellipsePath } from './shapes';
import { playEmfPlus } from './metafile-plus';

export type Mat = [number, number, number, number, number, number];
export const IDENTITY: Mat = [1, 0, 0, 1, 0, 0];
/** The matrix that applies m and then n. */
export const multiply = (m: Mat, n: Mat): Mat => [
  m[0] * n[0] + m[1] * n[2],
  m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2],
  m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4],
  m[4] * n[1] + m[5] * n[3] + n[5],
];
export const apply = (m: Mat, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
export const invert = (m: Mat): Mat | null => {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det || !Number.isFinite(det)) return null;
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
};
/** How much a matrix scales lengths, taken evenly. */
export const scaleOf = (m: Mat): number => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));

export type Rgb = [number, number, number];
export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const colorRef = (v: number): Rgb => [(v & 255) / 255, ((v >> 8) & 255) / 255, ((v >> 16) & 255) / 255];
const BLACK: Rgb = [0, 0, 0];
const WHITE: Rgb = [1, 1, 1];

// ------------------------------------------------------------------ what to draw on

/** Writes drawing operators into a form, tracking what it needs in its resources. */
export class FormCanvas {
  readonly ops: string[] = [];
  readonly dict: PdfDict;
  readonly resources = new PdfDict();
  private gsCache = new Map<string, string>();
  private patternCount = 0;
  private shadingCount = 0;
  private clipOpen = false;
  private clipKey = '';

  constructor(
    readonly doc: PdfDocument,
    readonly width: number,
    readonly height: number,
  ) {
    this.dict = new PdfDict({ Type: N('XObject'), Subtype: N('Form'), BBox: [0, 0, width, height], Matrix: [1 / width, 0, 0, -1 / height, 0, 1], Resources: this.resources });
  }

  private subDict(name: string): PdfDict {
    let d = this.doc.dictOf(this.resources.get(name));
    if (!d) {
      d = new PdfDict();
      this.resources.set(name, d);
    }
    return d;
  }

  graphicsState(entries: Record<string, number | string>): string {
    const key = JSON.stringify(entries);
    const known = this.gsCache.get(key);
    if (known) return known;
    const d = this.subDict('ExtGState');
    const name = `G${d.size}`;
    const g = new PdfDict({ Type: N('ExtGState') });
    for (const [k, v] of Object.entries(entries)) g.set(k, typeof v === 'string' ? N(v) : v);
    d.set(name, g);
    this.gsCache.set(key, name);
    return name;
  }

  font(font: FontHandle): string {
    return addFontResource(this.doc, this.dict, font);
  }

  xobject(ref: PdfRef): string {
    return addXObjectResource(this.doc, this.dict, ref, 'I');
  }

  pattern(ref: PdfRef): string {
    const d = this.subDict('Pattern');
    const name = `P${this.patternCount++}`;
    d.set(name, ref);
    return name;
  }

  shading(value: PdfRef | PdfDict): string {
    const d = this.subDict('Shading');
    const name = `S${this.shadingCount++}`;
    d.set(name, value);
    return name;
  }

  /** Sets what clips everything from here on, leaving the graphics state as it was when no clip is active. */
  setClip(ops: string): void {
    if (ops === this.clipKey) return;
    if (this.clipOpen) this.ops.push('Q');
    this.clipOpen = !!ops;
    this.clipKey = ops;
    if (ops) this.ops.push(`q ${ops}`);
  }

  push(op: string): void {
    this.ops.push(op);
  }

  finish(): PdfRef {
    this.setClip('');
    const data = new TextEncoder().encode(this.ops.join('\n'));
    return this.doc.alloc(newStream(data, this.dict));
  }
}

export function pathOps(path: PathCommand[]): string {
  let out = '';
  for (const c of path) {
    if (c[0] === 'M') out += `${fmt(c[1])} ${fmt(c[2])} m `;
    else if (c[0] === 'L') out += `${fmt(c[1])} ${fmt(c[2])} l `;
    else if (c[0] === 'C') out += `${fmt(c[1])} ${fmt(c[2])} ${fmt(c[3])} ${fmt(c[4])} ${fmt(c[5])} ${fmt(c[6])} c `;
    else out += 'h ';
  }
  return out;
}

export function transformPath(path: PathCommand[], m: Mat): PathCommand[] {
  return path.map((c): PathCommand => {
    if (c[0] === 'Z') return c;
    if (c[0] === 'C') {
      const [a, b] = apply(m, c[1], c[2]);
      const [d, e] = apply(m, c[3], c[4]);
      const [f, g] = apply(m, c[5], c[6]);
      return ['C', a, b, d, e, f, g];
    }
    const [x, y] = apply(m, c[1], c[2]);
    return [c[0], x, y];
  });
}

/** A smooth shading over triangles with a color at each corner, in the canvas's coordinates. */
export function meshShading(doc: PdfDocument, triangles: Array<Array<{ x: number; y: number; rgb: Rgb }>>): PdfRef | null {
  const points = triangles.flat();
  if (!points.length) return null;
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const dx = x1 - x0 || 1;
  const dy = y1 - y0 || 1;
  const out = new Uint8Array(points.length * 8);
  const view = new DataView(out.buffer);
  points.forEach((p, i) => {
    const at = i * 8;
    out[at] = 0;
    view.setUint16(at + 1, Math.round(((p.x - x0) / dx) * 65535));
    view.setUint16(at + 3, Math.round(((p.y - y0) / dy) * 65535));
    out[at + 5] = Math.round(p.rgb[0] * 255);
    out[at + 6] = Math.round(p.rgb[1] * 255);
    out[at + 7] = Math.round(p.rgb[2] * 255);
  });
  const d = new PdfDict({ ShadingType: 4, ColorSpace: N('DeviceRGB'), BitsPerCoordinate: 16, BitsPerComponent: 8, BitsPerFlag: 8, Decode: [x0, x0 + dx, y0, y0 + dy, 0, 1, 0, 1, 0, 1] });
  return doc.alloc(newStream(out, d));
}

// ------------------------------------------------------------------ bitmaps

/** Reads a device-independent bitmap, top row first. */
export function decodeDib(bmi: Uint8Array, bits: Uint8Array, palette?: Rgb[]): Raster | null {
  if (bmi.length < 12) return null;
  const v = new DataView(bmi.buffer, bmi.byteOffset, bmi.byteLength);
  const size = v.getUint32(0, true);
  let width: number;
  let rawH: number;
  let depth: number;
  let compression = 0;
  let used = 0;
  let entry = 4;
  if (size === 12) {
    width = v.getUint16(4, true);
    rawH = v.getUint16(6, true);
    depth = v.getUint16(10, true);
    entry = 3;
  } else {
    width = v.getInt32(4, true);
    rawH = v.getInt32(8, true);
    depth = v.getUint16(14, true);
    compression = v.getUint32(16, true);
    used = size >= 36 ? v.getUint32(32, true) : 0;
  }
  const height = Math.abs(rawH);
  if (compression === 4 || compression === 5) {
    if (sniffImage(bits) === 'unknown') return null;
    const r = decodeImageFile(bits);
    return r.passthrough && !readJpegInfo(bits) ? null : r;
  }
  if (width <= 0 || height <= 0 || width * height > 64_000_000) return null;
  const count = depth <= 8 ? used || 1 << depth : 0;
  const colors: Rgb[] = [];
  let at = size;
  // Masks follow a short header, or sit within a longer one.
  const masks = [0, 0, 0, 0];
  if (compression === 3 || compression === 6) {
    const place = size >= 52 ? 40 : size;
    if (place + 12 <= bmi.length) for (let i = 0; i < 3; i++) masks[i] = v.getUint32(place + i * 4, true);
    if (size >= 56) masks[3] = v.getUint32(52, true);
    if (size < 52) at += 12;
  }
  for (let i = 0; i < count && at + 3 <= bmi.length; i++, at += entry) colors.push([bmi[at + 2] / 255, bmi[at + 1] / 255, bmi[at] / 255]);
  while (colors.length < count) colors.push(palette?.[colors.length] ?? [colors.length ? 1 : 0, colors.length ? 1 : 0, colors.length ? 1 : 0]);
  const data = new Uint8Array(width * height * 3);
  let alpha: Uint8Array | undefined;
  const put = (x: number, y: number, c: Rgb): void => {
    const row = rawH > 0 ? height - 1 - y : y;
    const i = (row * width + x) * 3;
    data[i] = Math.round(c[0] * 255);
    data[i + 1] = Math.round(c[1] * 255);
    data[i + 2] = Math.round(c[2] * 255);
  };
  if (compression === 1 || compression === 2) {
    // Run-length coded rows, each pair a count and an index, with an escape for what else may come.
    let [x, y, i] = [0, 0, 0];
    const color = (n: number): Rgb => colors[n] ?? BLACK;
    while (i + 1 < bits.length && y < height) {
      const a = bits[i++];
      const b = bits[i++];
      if (a > 0) {
        for (let k = 0; k < a && x < width; k++, x++) put(x, y, color(compression === 1 ? b : k & 1 ? b & 15 : b >> 4));
      } else if (b === 0) {
        x = 0;
        y++;
      } else if (b === 1) {
        break;
      } else if (b === 2) {
        x += bits[i++];
        y += bits[i++];
      } else {
        for (let k = 0; k < b; k++) {
          const c = compression === 1 ? bits[i + k] : k & 1 ? bits[i + (k >> 1)] & 15 : bits[i + (k >> 1)] >> 4;
          if (x < width) put(x++, y, color(c));
        }
        const taken = compression === 1 ? b : (b + 1) >> 1;
        i += taken + (taken & 1);
      }
    }
    return { width, height, components: 3, bpc: 8, data };
  }
  const stride = ((width * depth + 31) >> 5) * 4;
  const shift = (mask: number): [number, number] => {
    if (!mask) return [0, 1];
    let s = 0;
    while (!((mask >>> s) & 1)) s++;
    return [s, (mask >>> s) || 1];
  };
  const [rs, rm] = shift(masks[0] || (depth === 16 ? 0x7c00 : 0xff0000));
  const [gs, gm] = shift(masks[1] || (depth === 16 ? 0x3e0 : 0xff00));
  const [bs, bm] = shift(masks[2] || (depth === 16 ? 0x1f : 0xff));
  const readable = Math.min(height, Math.floor(bits.length / Math.max(1, stride)) + (bits.length % stride ? 1 : 0));
  for (let y = 0; y < readable; y++) {
    const row = y * stride;
    for (let x = 0; x < width; x++) {
      if (depth === 24) {
        const s = row + x * 3;
        put(x, y, [(bits[s + 2] ?? 0) / 255, (bits[s + 1] ?? 0) / 255, (bits[s] ?? 0) / 255]);
      } else if (depth === 32) {
        const s = row + x * 4;
        if (compression === 3 || compression === 6) {
          const p = ((bits[s + 3] << 24) | (bits[s + 2] << 16) | (bits[s + 1] << 8) | bits[s]) >>> 0;
          put(x, y, [((p >>> rs) & rm) / rm, ((p >>> gs) & gm) / gm, ((p >>> bs) & bm) / bm]);
        } else put(x, y, [(bits[s + 2] ?? 0) / 255, (bits[s + 1] ?? 0) / 255, (bits[s] ?? 0) / 255]);
        if (!alpha) alpha = new Uint8Array(width * height);
        alpha[(rawH > 0 ? height - 1 - y : y) * width + x] = bits[s + 3] ?? 0;
      } else if (depth === 16) {
        const s = row + x * 2;
        const p = (bits[s] ?? 0) | ((bits[s + 1] ?? 0) << 8);
        put(x, y, [((p >>> rs) & rm) / rm, ((p >>> gs) & gm) / gm, ((p >>> bs) & bm) / bm]);
      } else if (depth === 8 || depth === 4 || depth === 1) {
        const bit = x * depth;
        const index = ((bits[row + (bit >> 3)] ?? 0) >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
        put(x, y, colors[index] ?? BLACK);
      } else return null;
    }
  }
  return { width, height, components: 3, bpc: 8, data, alpha };
}

export function cropRaster(r: Raster, x: number, y: number, w: number, h: number): Raster {
  if (r.passthrough || (x === 0 && y === 0 && w === r.width && h === r.height) || w <= 0 || h <= 0) return r;
  const [x0, y0, x1, y1] = [Math.max(0, x), Math.max(0, y), Math.min(r.width, x + w), Math.min(r.height, y + h)];
  const [cw, ch] = [x1 - x0, y1 - y0];
  if (cw <= 0 || ch <= 0) return r;
  const data = new Uint8Array(cw * ch * r.components);
  const alpha = r.alpha ? new Uint8Array(cw * ch) : undefined;
  for (let j = 0; j < ch; j++) {
    const from = ((y0 + j) * r.width + x0) * r.components;
    data.set(r.data.subarray(from, from + cw * r.components), j * cw * r.components);
    if (alpha && r.alpha) alpha.set(r.alpha.subarray((y0 + j) * r.width + x0, (y0 + j) * r.width + x0 + cw), j * cw);
  }
  return { width: cw, height: ch, components: r.components, bpc: r.bpc, data, alpha };
}

// ------------------------------------------------------------------ the drawing state

interface Pen {
  kind: 'pen';
  style: number;
  width: number;
  color: Rgb;
  cap: number;
  join: number;
  geometric: boolean;
  dashes: number[];
}
interface Brush {
  kind: 'brush';
  style: 'solid' | 'null' | 'hatch' | 'image';
  color: Rgb;
  hatch: number;
  image?: Raster;
}
interface LogFont {
  kind: 'font';
  height: number;
  width: number;
  escapement: number;
  orientation: number;
  weight: number;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  charset: number;
  face: string;
}
interface Palette {
  kind: 'palette';
  colors: Rgb[];
}
interface Region {
  kind: 'region';
  rects: Rect[];
}
type GdiObject = Pen | Brush | LogFont | Palette | Region;

interface DcState {
  pen: Pen;
  brush: Brush;
  font: LogFont;
  palette: Rgb[];
  textColor: Rgb;
  bkColor: Rgb;
  bkMode: number;
  fillMode: number;
  rop2: number;
  textAlign: number;
  arcClockwise: boolean;
  miter: number;
  mapMode: number;
  winOrg: [number, number];
  winExt: [number, number];
  vpOrg: [number, number];
  vpExt: [number, number];
  world: Mat;
  clipRects: Rect[] | null;
  clipPaths: string[];
}

const DEFAULT_FONT: LogFont = { kind: 'font', height: -12, width: 0, escapement: 0, orientation: 0, weight: 400, italic: false, underline: false, strike: false, charset: 0, face: 'Arial' };
const stockBrush = (style: Brush['style'], gray = 0): Brush => ({ kind: 'brush', style, color: [gray, gray, gray], hatch: 0 });
const stockPen = (style: number, gray: number): Pen => ({ kind: 'pen', style, width: 0, color: [gray, gray, gray], cap: 0, join: 0, geometric: false, dashes: [] });
const STOCK: Record<number, GdiObject> = {
  0: stockBrush('solid', 1),
  1: stockBrush('solid', 0.75),
  2: stockBrush('solid', 0.5),
  3: stockBrush('solid', 0.25),
  4: stockBrush('solid', 0),
  5: stockBrush('null'),
  6: stockPen(0, 1),
  7: stockPen(0, 0),
  8: stockPen(5, 0),
  10: { ...DEFAULT_FONT, face: 'Courier New' },
  11: { ...DEFAULT_FONT, face: 'Courier New' },
  12: DEFAULT_FONT,
  13: DEFAULT_FONT,
  14: DEFAULT_FONT,
  16: { ...DEFAULT_FONT, face: 'Courier New' },
  17: { ...DEFAULT_FONT, face: 'Segoe UI' },
};

const clipRectsOp = (rects: Rect[]): string => {
  if (!rects.length) return '0 0 0 0 re W n';
  return `${rects.map((r) => `${fmt(r.x0)} ${fmt(r.y0)} ${fmt(r.x1 - r.x0)} ${fmt(r.y1 - r.y0)} re`).join(' ')} W n`;
};

const intersectRect = (a: Rect, b: Rect): Rect | null => {
  const r = { x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) };
  return r.x0 < r.x1 && r.y0 < r.y1 ? r : null;
};
const subtractRect = (a: Rect, b: Rect): Rect[] => {
  const cut = intersectRect(a, b);
  if (!cut) return [a];
  const out: Rect[] = [];
  if (cut.y0 > a.y0) out.push({ x0: a.x0, y0: a.y0, x1: a.x1, y1: cut.y0 });
  if (cut.y1 < a.y1) out.push({ x0: a.x0, y0: cut.y1, x1: a.x1, y1: a.y1 });
  if (cut.x0 > a.x0) out.push({ x0: a.x0, y0: cut.y0, x1: cut.x0, y1: cut.y1 });
  if (cut.x1 < a.x1) out.push({ x0: cut.x1, y0: cut.y0, x1: a.x1, y1: cut.y1 });
  return out;
};

const CHARSET_DECODER: Record<number, string> = { 128: 'shift_jis', 129: 'euc-kr', 134: 'gbk', 136: 'big5', 161: 'windows-1253', 162: 'windows-1254', 163: 'windows-1258', 177: 'windows-1255', 178: 'windows-1256', 186: 'windows-1257', 204: 'windows-1251', 222: 'windows-874', 238: 'windows-1250' };
const SYMBOLIC = /^(symbol|wingdings( [23])?|webdings|marlett|mt extra)$/i;

/** Decodes eight-bit text as the font's character set says. */
function decodeAnsi(bytes: Uint8Array, font: LogFont): string {
  if (font.charset === 2 || SYMBOLIC.test(font.face)) return String.fromCodePoint(...bytes);
  try {
    return new TextDecoder(CHARSET_DECODER[font.charset] ?? 'windows-1252').decode(bytes);
  } catch {
    return String.fromCharCode(...bytes);
  }
}

// ------------------------------------------------------------------ playing

export class GdiPlayer {
  dc: DcState;
  private stack: DcState[] = [];
  /** Device units to the picture's own space. */
  readonly toPicture: Mat;
  objects: Array<GdiObject | undefined> = [];
  private path: PathCommand[] | null = null;
  private lastPath: PathCommand[] = [];
  private cur: [number, number] = [0, 0];
  private figureStart: [number, number] | null = null;
  private dither: { key: string; stage: 1 | 2; brush: Brush; share: number; x: number; y: number; w: number; h: number } | null = null;
  private readonly deviceScale: number;
  private readonly fonts = new Map<string, FontHandle>();
  readonly notes = new Set<string>();

  constructor(
    readonly canvas: FormCanvas,
    toPicture: Mat,
    /** Pixels of the device per millimeter, which fixed map modes go by. */
    readonly pixelsPerMm: [number, number],
    /** Picture units to a point, for what is sized in the output's terms: a hatch, a thin line's dashes. */
    readonly perPoint: number,
  ) {
    this.toPicture = toPicture;
    this.deviceScale = scaleOf(toPicture);
    this.dc = {
      pen: STOCK[7] as Pen,
      brush: STOCK[0] as Brush,
      font: DEFAULT_FONT,
      palette: [],
      textColor: BLACK,
      bkColor: WHITE,
      bkMode: 2,
      fillMode: 1,
      rop2: 13,
      textAlign: 0,
      arcClockwise: false,
      miter: 10,
      mapMode: 1,
      winOrg: [0, 0],
      winExt: [1, 1],
      vpOrg: [0, 0],
      vpExt: [1, 1],
      world: IDENTITY,
      clipRects: null,
      clipPaths: [],
    };
  }

  // ---------------------------------------------------------------- coordinates

  private pageToDevice(): Mat {
    const d = this.dc;
    let [wx, wy] = d.winExt;
    let [vx, vy] = d.vpExt;
    const [px, py] = this.pixelsPerMm;
    switch (d.mapMode) {
      case 1:
        return [1, 0, 0, 1, d.vpOrg[0] - d.winOrg[0], d.vpOrg[1] - d.winOrg[1]];
      case 2:
        [wx, wy, vx, vy] = [10, 10, px, -py];
        break;
      case 3:
        [wx, wy, vx, vy] = [100, 100, px, -py];
        break;
      case 4:
        [wx, wy, vx, vy] = [100, 100, px * 25.4, -py * 25.4];
        break;
      case 5:
        [wx, wy, vx, vy] = [1000, 1000, px * 25.4, -py * 25.4];
        break;
      case 6:
        [wx, wy, vx, vy] = [1440, 1440, px * 25.4, -py * 25.4];
        break;
      case 7: {
        // The same scale both ways, the smaller of the two, keeping each axis's direction.
        const [ax, ay] = [Math.abs(vx / (wx || 1)), Math.abs(vy / (wy || 1))];
        const s = Math.min(ax, ay);
        vx = (vx < 0 ? -1 : 1) * s * Math.abs(wx);
        vy = (vy < 0 ? -1 : 1) * s * Math.abs(wy);
        break;
      }
      default:
        break;
    }
    const sx = vx / (wx || 1);
    const sy = vy / (wy || 1);
    return [sx, 0, 0, sy, d.vpOrg[0] - d.winOrg[0] * sx, d.vpOrg[1] - d.winOrg[1] * sy];
  }

  /** From the coordinates a record gives to the picture. */
  ctm(): Mat {
    return multiply(multiply(this.dc.world, this.pageToDevice()), this.toPicture);
  }

  private pt(x: number, y: number): [number, number] {
    return apply(this.ctm(), x, y);
  }

  // ---------------------------------------------------------------- state

  save(): void {
    this.stack.push({ ...this.dc });
  }

  restore(n: number): void {
    // A negative number counts back from the current state, and a positive one names a saved state.
    const index = n < 0 ? this.stack.length + n : n - 1;
    if (index < 0 || index >= this.stack.length) return;
    this.dc = this.stack[index];
    this.stack.length = index;
  }

  setWorld(m: Mat): void {
    this.dc.world = m;
  }

  modifyWorld(m: Mat, mode: number): void {
    if (mode === 1) this.dc.world = IDENTITY;
    else if (mode === 2) this.dc.world = multiply(m, this.dc.world);
    else if (mode === 3) this.dc.world = multiply(this.dc.world, m);
    else if (mode === 4) this.dc.world = m;
  }

  select(obj: GdiObject | undefined): void {
    if (!obj) return;
    if (obj.kind === 'pen') this.dc.pen = obj;
    else if (obj.kind === 'brush') this.dc.brush = obj;
    else if (obj.kind === 'font') this.dc.font = obj;
    else if (obj.kind === 'palette') this.dc.palette = obj.colors;
    else if (obj.kind === 'region') this.selectClipRegion(obj.rects, 5);
  }

  stock(index: number): GdiObject | undefined {
    return STOCK[index];
  }

  // ---------------------------------------------------------------- clipping

  private syncClip(): void {
    this.flushDither();
    const d = this.dc;
    const parts = d.clipRects ? [clipRectsOp(d.clipRects)] : [];
    this.canvas.setClip([...parts, ...d.clipPaths].join(' '));
  }

  private wholePicture(): Rect {
    return { x0: -1e6, y0: -1e6, x1: 1e6, y1: 1e6 };
  }

  /** Rectangles in picture space, from ones in device space. Turned ones become their outer box. */
  private rectsToPicture(rects: Rect[]): Rect[] {
    return rects.map((r) => {
      const [a, b] = apply(this.toPicture, r.x0, r.y0);
      const [c, e] = apply(this.toPicture, r.x1, r.y1);
      return { x0: Math.min(a, c), y0: Math.min(b, e), x1: Math.max(a, c), y1: Math.max(b, e) };
    });
  }

  /** Combines a region, in device coordinates, with the clip. */
  selectClipRegion(device: Rect[] | null, mode: number): void {
    const d = this.dc;
    if (mode === 5 && !device) {
      d.clipRects = null;
      d.clipPaths = [];
      return;
    }
    const rects = this.rectsToPicture(device ?? []);
    const current = d.clipRects ?? [this.wholePicture()];
    if (mode === 5) {
      d.clipRects = rects;
      d.clipPaths = [];
    } else if (mode === 1) {
      const out: Rect[] = [];
      for (const a of current) for (const b of rects) {
        const c = intersectRect(a, b);
        if (c) out.push(c);
      }
      d.clipRects = out;
    } else if (mode === 2) {
      d.clipRects = d.clipRects ? [...current, ...rects] : null;
    } else if (mode === 4) {
      d.clipRects = rects.reduce<Rect[]>((list, r) => list.flatMap((a) => subtractRect(a, r)), current);
    } else if (mode === 3) {
      const onlyA = rects.reduce<Rect[]>((list, r) => list.flatMap((a) => subtractRect(a, r)), current);
      const onlyB = current.reduce<Rect[]>((list, r) => list.flatMap((a) => subtractRect(a, r)), rects);
      d.clipRects = [...onlyA, ...onlyB];
    }
  }

  /** A rectangle in logical coordinates. A turned one can only intersect, as a path. */
  clipRectLogical(x0: number, y0: number, x1: number, y1: number, exclude: boolean): void {
    const m = this.ctm();
    const d = this.dc;
    if (m[1] || m[2]) {
      if (!exclude) d.clipPaths = [...d.clipPaths, `${pathOps(transformPath(rectPath(x0, y0, x1, y1), m))}W n`];
      return;
    }
    const [a, b] = apply(m, x0, y0);
    const [c, e] = apply(m, x1, y1);
    const r = { x0: Math.min(a, c), y0: Math.min(b, e), x1: Math.max(a, c), y1: Math.max(b, e) };
    const current = d.clipRects ?? [this.wholePicture()];
    if (exclude) d.clipRects = current.flatMap((q) => subtractRect(q, r));
    else d.clipRects = current.flatMap((q) => intersectRect(q, r) ?? []);
  }

  offsetClip(x: number, y: number): void {
    const s = multiply(this.pageToDevice(), this.toPicture);
    const [dx, dy] = [s[0] * x, s[3] * y];
    if (this.dc.clipRects) this.dc.clipRects = this.dc.clipRects.map((r) => ({ x0: r.x0 + dx, y0: r.y0 + dy, x1: r.x1 + dx, y1: r.y1 + dy }));
  }

  selectClipPath(mode: number): void {
    const ops = pathOps(this.lastPath);
    const rule = this.dc.fillMode === 1 ? 'W*' : 'W';
    if (!ops) return;
    if (mode === 5) {
      this.dc.clipRects = null;
      this.dc.clipPaths = [`${ops}${rule} n`];
    } else if (mode === 1) {
      this.dc.clipPaths = [...this.dc.clipPaths, `${ops}${rule} n`];
    } else {
      this.notes.add('A clip made by adding or removing a shape was simplified.');
    }
    this.lastPath = [];
  }

  // ---------------------------------------------------------------- paint

  private rop(): { skip: boolean; color?: Rgb; gs: string } {
    switch (this.dc.rop2) {
      case 11:
        return { skip: true, gs: '' };
      case 1:
        return { skip: false, color: BLACK, gs: '' };
      case 16:
        return { skip: false, color: WHITE, gs: '' };
      case 9:
        return { skip: false, gs: `/${this.canvas.graphicsState({ BM: 'Multiply' })} gs ` };
      case 15:
        return { skip: false, gs: `/${this.canvas.graphicsState({ BM: 'Lighten' })} gs ` };
      case 6:
      case 7:
        return { skip: false, gs: `/${this.canvas.graphicsState({ BM: 'Difference' })} gs ` };
      default:
        return { skip: false, gs: '' };
    }
  }

  private brushSetup(b: Brush, color?: Rgb): string | null {
    if (b.style === 'null') return null;
    if (b.style === 'solid' || color) return `${(color ?? b.color).map(fmt).join(' ')} rg `;
    const scale = multiply(this.pageToDevice(), this.toPicture);
    // Eight pixels of whatever draws it, which at the usual 96 to the inch is six points.
    const cell = 6 * this.perPoint;
    if (b.style === 'hatch') {
      const c = b.color.map(fmt).join(' ');
      const w = fmt(Math.min(this.deviceScale, 0.75 * this.perPoint));
      const lines: Record<number, string> = {
        0: `0 ${fmt(cell / 2)} m ${fmt(cell)} ${fmt(cell / 2)} l S`,
        1: `${fmt(cell / 2)} 0 m ${fmt(cell / 2)} ${fmt(cell)} l S`,
        2: `0 0 m ${fmt(cell)} ${fmt(cell)} l S`,
        3: `0 ${fmt(cell)} m ${fmt(cell)} 0 l S`,
        4: `0 ${fmt(cell / 2)} m ${fmt(cell)} ${fmt(cell / 2)} l S ${fmt(cell / 2)} 0 m ${fmt(cell / 2)} ${fmt(cell)} l S`,
        5: `0 0 m ${fmt(cell)} ${fmt(cell)} l S 0 ${fmt(cell)} m ${fmt(cell)} 0 l S`,
      };
      const content = `${c} RG ${w} w ${lines[b.hatch] ?? lines[0]}`;
      const d = new PdfDict({ Type: N('Pattern'), PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, cell, cell], XStep: cell, YStep: cell, Resources: new PdfDict() });
      const ref = this.canvas.doc.alloc(newStream(new TextEncoder().encode(content), d));
      return `/Pattern cs /${this.canvas.pattern(ref)} scn `;
    }
    const image = b.image;
    if (!image) return `${b.color.map(fmt).join(' ')} rg `;
    const [w, h] = [image.width * Math.abs(scale[0] || this.deviceScale), image.height * Math.abs(scale[3] || this.deviceScale)];
    const pic = imageXObjectFromRaster(this.canvas.doc, image);
    const d = new PdfDict({ Type: N('Pattern'), PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, w, h], XStep: w, YStep: h, Resources: new PdfDict({ XObject: new PdfDict({ I: pic }) }) });
    const ref = this.canvas.doc.alloc(newStream(new TextEncoder().encode(`q ${fmt(w)} 0 0 ${fmt(-h)} 0 ${fmt(h)} cm /I Do Q`), d));
    return `/Pattern cs /${this.canvas.pattern(ref)} scn `;
  }

  private fillOps(path: PathCommand[], brush: Brush = this.dc.brush, rule: 'f' | 'f*' = this.dc.fillMode === 1 ? 'f*' : 'f'): void {
    const r = this.rop();
    if (r.skip) return;
    const setup = this.brushSetup(brush, r.color);
    if (!setup) return;
    this.syncClip();
    const ops = pathOps(path);
    let out = 'q ';
    out += r.gs;
    if (brush.style === 'hatch' && this.dc.bkMode === 2 && !r.color) out += `${this.dc.bkColor.map(fmt).join(' ')} rg ${ops}${rule} `;
    // GDI snaps edges to pixels, so fills laid side by side meet exactly. Smoothed edges would leave seams,
    // which a fine outline of the same color closes. It is much less than the rounding GDI would do.
    if (brush.style === 'solid' && !r.gs && (this.dc.pen.style === 5 || this.path === null)) {
      const color = (r.color ?? brush.color).map(fmt).join(' ');
      this.canvas.push(`${out}${color} rg ${color} RG ${fmt(this.deviceScale * 0.35)} w ${ops}${rule === 'f' ? 'B' : 'B*'} Q`);
      return;
    }
    this.canvas.push(`${out}${setup}${ops}${rule} Q`);
  }

  private strokeOps(path: PathCommand[]): void {
    const pen = this.dc.pen;
    if (pen.style === 5) return;
    const r = this.rop();
    if (r.skip) return;
    this.syncClip();
    const m = this.ctm();
    const scale = scaleOf(m);
    const logical = pen.geometric || pen.width > 1;
    const width = pen.width > 0 && logical ? Math.max(pen.width * scale, this.deviceScale * 0.25) : pen.width > 0 ? Math.max(pen.width * scale, this.deviceScale) : this.deviceScale;
    const color = r.color ?? pen.color;
    let out = `q ${r.gs}${color.map(fmt).join(' ')} RG ${fmt(width)} w ${pen.cap} J ${pen.join} j `;
    if (pen.join === 0) out += `${fmt(Math.max(1, this.dc.miter))} M `;
    const dashes = pen.style === 7 && pen.dashes.length ? pen.dashes.map((v) => v * scale) : dashOf(pen.style, width);
    if (dashes.length) out += `[${dashes.map(fmt).join(' ')}] 0 d `;
    // Spaces in an opaque dashed line show the background color.
    if (dashes.length && this.dc.bkMode === 2) this.canvas.push(`${out.replace(/\[.*\] 0 d /, '')}${this.dc.bkColor.map(fmt).join(' ')} RG ${pathOps(path)}S Q`);
    this.canvas.push(`${out}${pathOps(path)}S Q`);
  }

  private draw(path: PathCommand[], fill: boolean, stroke: boolean): void {
    if (this.path) {
      this.path.push(...path);
      return;
    }
    if (fill) this.fillOps(path);
    if (stroke) this.strokeOps(path);
  }

  private logicalPath(path: PathCommand[]): PathCommand[] {
    return transformPath(path, this.ctm());
  }

  // ---------------------------------------------------------------- path records

  beginPath(): void {
    this.path = [];
    this.figureStart = null;
  }

  endPath(): void {
    this.lastPath = this.path ?? [];
    this.path = null;
  }

  abortPath(): void {
    this.path = null;
    this.lastPath = [];
  }

  closeFigure(): void {
    if (this.path) {
      this.path.push(['Z']);
      if (this.figureStart) this.cur = this.figureStart;
    }
  }

  fillPath(fill: boolean, stroke: boolean): void {
    const path = this.lastPath;
    if (fill) this.fillOps(path);
    if (stroke) this.strokeOps(path);
    this.lastPath = [];
  }

  moveTo(x: number, y: number): void {
    this.cur = [x, y];
    if (this.path) {
      const [a, b] = this.pt(x, y);
      this.path.push(['M', a, b]);
      this.figureStart = [x, y];
    }
  }

  private ensureStart(path: PathCommand[]): void {
    const [a, b] = this.pt(this.cur[0], this.cur[1]);
    if (!this.path || !this.path.length || this.path[this.path.length - 1][0] === 'Z') path.push(['M', a, b]);
    if (!this.figureStart) this.figureStart = this.cur;
  }

  lineTo(x: number, y: number): void {
    const path: PathCommand[] = [];
    if (this.path) this.ensureStart(path);
    else path.push(['M', ...this.pt(this.cur[0], this.cur[1])]);
    path.push(['L', ...this.pt(x, y)]);
    this.cur = [x, y];
    this.draw(path, false, true);
  }

  polyline(points: Array<[number, number]>, to: boolean, close: boolean, fill: boolean): void {
    if (!points.length) return;
    const path: PathCommand[] = [];
    if (to) {
      if (this.path) this.ensureStart(path);
      else path.push(['M', ...this.pt(this.cur[0], this.cur[1])]);
    }
    points.forEach(([x, y], i) => path.push([to || i ? 'L' : 'M', ...this.pt(x, y)]));
    if (close) path.push(['Z']);
    if (to) this.cur = points[points.length - 1];
    this.draw(path, fill, true);
  }

  polybezier(points: Array<[number, number]>, to: boolean): void {
    if (!points.length) return;
    const path: PathCommand[] = [];
    let i = 0;
    if (to) {
      if (this.path) this.ensureStart(path);
      else path.push(['M', ...this.pt(this.cur[0], this.cur[1])]);
    } else {
      path.push(['M', ...this.pt(points[0][0], points[0][1])]);
      i = 1;
    }
    for (; i + 2 < points.length; i += 3) path.push(['C', ...this.pt(points[i][0], points[i][1]), ...this.pt(points[i + 1][0], points[i + 1][1]), ...this.pt(points[i + 2][0], points[i + 2][1])]);
    if (to) this.cur = points[points.length - 1];
    this.draw(path, false, true);
  }

  polypoly(groups: Array<Array<[number, number]>>, close: boolean): void {
    const path: PathCommand[] = [];
    for (const g of groups) {
      g.forEach(([x, y], i) => path.push([i ? 'L' : 'M', ...this.pt(x, y)]));
      if (close && g.length) path.push(['Z']);
    }
    this.draw(path, close, true);
  }

  polydraw(points: Array<[number, number]>, types: number[]): void {
    const path: PathCommand[] = [];
    for (let i = 0; i < points.length; i++) {
      const t = types[i] & 6;
      if (t === 6) path.push(['M', ...this.pt(points[i][0], points[i][1])]);
      else if (t === 2) path.push(['L', ...this.pt(points[i][0], points[i][1])]);
      else if (t === 4 && i + 2 < points.length) {
        path.push(['C', ...this.pt(points[i][0], points[i][1]), ...this.pt(points[i + 1][0], points[i + 1][1]), ...this.pt(points[i + 2][0], points[i + 2][1])]);
        i += 2;
      }
      if (types[i] & 1) path.push(['Z']);
    }
    if (points.length) this.cur = points[points.length - 1];
    this.draw(path, false, true);
  }

  rectangle(x0: number, y0: number, x1: number, y1: number): void {
    this.draw(this.logicalPath(rectPath(x0, y0, x1, y1)), true, true);
  }

  ellipse(x0: number, y0: number, x1: number, y1: number): void {
    this.draw(this.logicalPath(ellipsePath((x0 + x1) / 2, (y0 + y1) / 2, Math.abs(x1 - x0) / 2, Math.abs(y1 - y0) / 2)), true, true);
  }

  roundRect(x0: number, y0: number, x1: number, y1: number, cw: number, ch: number): void {
    const [l, r] = [Math.min(x0, x1), Math.max(x0, x1)];
    const [t, b] = [Math.min(y0, y1), Math.max(y0, y1)];
    const rx = Math.min(Math.abs(cw) / 2, (r - l) / 2);
    const ry = Math.min(Math.abs(ch) / 2, (b - t) / 2);
    const path: PathCommand[] = [['M', l + rx, t], ['L', r - rx, t], ...arcTo(r - rx, t + ry, rx, ry, -90, 90), ['L', r, b - ry], ...arcTo(r - rx, b - ry, rx, ry, 0, 90), ['L', l + rx, b], ...arcTo(l + rx, b - ry, rx, ry, 90, 90), ['L', l, t + ry], ...arcTo(l + rx, t + ry, rx, ry, 180, 90), ['Z']];
    this.draw(this.logicalPath(path), true, true);
  }

  /** Arc, chord and pie share a shape: part of an ellipse from a point on one radial to a point on another. */
  arc(x0: number, y0: number, x1: number, y1: number, xs: number, ys: number, xe: number, ye: number, kind: 'arc' | 'arcto' | 'chord' | 'pie'): void {
    const [cx, cy] = [(x0 + x1) / 2, (y0 + y1) / 2];
    const [rx, ry] = [Math.abs(x1 - x0) / 2 || 1, Math.abs(y1 - y0) / 2 || 1];
    const start = (Math.atan2((ys - cy) / ry, (xs - cx) / rx) * 180) / Math.PI;
    const end = (Math.atan2((ye - cy) / ry, (xe - cx) / rx) * 180) / Math.PI;
    let sweep = end - start;
    if (this.dc.arcClockwise) {
      if (sweep <= 0) sweep += 360;
    } else if (sweep >= 0) sweep -= 360;
    const pointAt = (deg: number): [number, number] => [cx + rx * Math.cos((deg * Math.PI) / 180), cy + ry * Math.sin((deg * Math.PI) / 180)];
    const first = pointAt(start);
    const pieces: PathCommand[] = kind === 'arcto' ? [['M', this.cur[0], this.cur[1]], ['L', first[0], first[1]]] : [['M', first[0], first[1]]];
    pieces.push(...arcTo(cx, cy, rx, ry, start, sweep));
    if (kind === 'pie') pieces.push(['L', cx, cy], ['Z']);
    if (kind === 'chord') pieces.push(['Z']);
    if (kind === 'arcto') this.cur = pointAt(start + sweep);
    this.draw(this.logicalPath(pieces), kind === 'pie' || kind === 'chord', true);
  }

  angleArc(x: number, y: number, radius: number, start: number, sweep: number): void {
    // Positive angles run counterclockwise on screen, which is against the direction y runs down.
    const first: [number, number] = [x + radius * Math.cos((start * Math.PI) / 180), y - radius * Math.sin((start * Math.PI) / 180)];
    const pieces: PathCommand[] = [['M', this.cur[0], this.cur[1]], ['L', first[0], first[1]], ...arcTo(x, y, radius, radius, -start, -sweep)];
    this.cur = [x + radius * Math.cos(((start + sweep) * Math.PI) / 180), y - radius * Math.sin(((start + sweep) * Math.PI) / 180)];
    this.draw(this.logicalPath(pieces), false, true);
  }

  setPixel(x: number, y: number, color: Rgb): void {
    const [a, b] = this.pt(x, y);
    this.syncClip();
    const s = this.deviceScale;
    this.canvas.push(`q ${color.map(fmt).join(' ')} rg ${fmt(a)} ${fmt(b)} ${fmt(s)} ${fmt(s)} re f Q`);
  }

  region(rects: Rect[], brush: Brush): void {
    const pic = this.rectsToPicture(rects);
    const path: PathCommand[] = pic.flatMap((r) => rectPath(r.x0, r.y0, r.x1, r.y1));
    this.fillOps(path, brush, 'f');
  }

  frameRegion(rects: Rect[], brush: Brush, w: number, h: number): void {
    const s = multiply(this.pageToDevice(), this.toPicture);
    const pic = this.rectsToPicture(rects);
    const [dx, dy] = [Math.abs(s[0] * w), Math.abs(s[3] * h)];
    const path: PathCommand[] = [];
    for (const r of pic) {
      path.push(...rectPath(r.x0, r.y0, r.x1, r.y0 + dy), ...rectPath(r.x0, r.y1 - dy, r.x1, r.y1), ...rectPath(r.x0, r.y0, r.x0 + dx, r.y1), ...rectPath(r.x1 - dx, r.y0, r.x1, r.y1));
    }
    this.fillOps(path, brush, 'f');
  }

  invertRegion(rects: Rect[]): void {
    this.syncClip();
    const pic = this.rectsToPicture(rects);
    const path = pic.flatMap((r) => rectPath(r.x0, r.y0, r.x1, r.y1));
    this.canvas.push(`q /${this.canvas.graphicsState({ BM: 'Difference' })} gs 1 1 1 rg ${pathOps(path)}f Q`);
  }

  gradient(triangles: Array<Array<{ x: number; y: number; rgb: Rgb }>>): void {
    const toPic = triangles.map((t) => t.map((p) => {
      const [x, y] = this.pt(p.x, p.y);
      return { x, y, rgb: p.rgb };
    }));
    const ref = meshShading(this.canvas.doc, toPic);
    if (!ref) return;
    this.syncClip();
    this.canvas.push(`q /${this.canvas.shading(ref)} sh Q`);
  }

  // ---------------------------------------------------------------- bitmaps and blocks

  /** Paints a raster onto a parallelogram, given by its top left corner and its two edges, in logical coordinates. */
  raster(image: Raster, x: number, y: number, ux: number, uy: number, vx: number, vy: number, opts: { rop?: number; alpha?: number } = {}): void {
    const m = this.ctm();
    const [tlx, tly] = apply(m, x, y);
    const [wx, wy] = apply([m[0], m[1], m[2], m[3], 0, 0], ux, uy);
    const [hx, hy] = apply([m[0], m[1], m[2], m[3], 0, 0], vx, vy);
    this.syncClip();
    const ref = imageXObjectFromRaster(this.canvas.doc, image);
    const name = this.canvas.xobject(ref);
    let gs = '';
    switch (opts.rop) {
      case 0x8800c6:
      case 0xc000ca:
        gs = `/${this.canvas.graphicsState({ BM: 'Multiply' })} gs `;
        break;
      case 0xee0086:
        gs = `/${this.canvas.graphicsState({ BM: 'Screen' })} gs `;
        break;
      case 0x660046:
        gs = `/${this.canvas.graphicsState({ BM: 'Difference' })} gs `;
        break;
      default:
        break;
    }
    if (opts.alpha !== undefined && opts.alpha < 1) gs += `/${this.canvas.graphicsState({ ca: opts.alpha })} gs `;
    this.canvas.push(`q ${gs}${fmt(wx)} ${fmt(wy)} ${fmt(-hx)} ${fmt(-hy)} ${fmt(tlx + hx)} ${fmt(tly + hy)} cm /${name} Do Q`);
  }

  /** A block transfer that uses no source: paints with the brush, black or white, or inverts. */
  patBlt(x: number, y: number, w: number, h: number, rop: number): void {
    const key = `${x},${y},${w},${h}`;
    const held = this.dither;
    if (rop === 0x5a0049 && held?.stage === 2 && held.key === key && held.brush.color.join() === this.dc.brush.color.join()) {
      // Invert, mask, invert again leaves the color where the mask is black and what was there elsewhere.
      this.dither = null;
      this.syncClip();
      const path = this.logicalPath(rectPath(x, y, x + w, y + h));
      const alpha = held.share < 1 ? `/${this.canvas.graphicsState({ ca: held.share })} gs ` : '';
      this.canvas.push(`q ${alpha}${held.brush.color.map(fmt).join(' ')} rg ${pathOps(path)}f Q`);
      return;
    }
    if (rop === 0xa000c9 && held?.stage === 1 && held.key === key && this.dc.brush.image) {
      held.stage = 2;
      held.share = darkShare(this.dc.brush.image);
      return;
    }
    this.flushDither();
    if (rop === 0x5a0049 && this.dc.brush.style === 'solid') {
      this.dither = { key, stage: 1, brush: this.dc.brush, share: 1, x, y, w, h };
      return;
    }
    this.blockOps(x, y, w, h, rop);
  }

  /** What was held back as the start of a dither turned out to be only itself. */
  private flushDither(): void {
    const held = this.dither;
    if (!held) return;
    this.dither = null;
    const saved = this.dc.brush;
    this.dc.brush = held.brush;
    this.blockOps(held.x, held.y, held.w, held.h, 0x5a0049);
    this.dc.brush = saved;
  }

  private blockOps(x: number, y: number, w: number, h: number, rop: number): void {
    const path = this.logicalPath(rectPath(x, y, x + w, y + h));
    if (rop === 0x000042 || rop === 0xff0062) {
      this.syncClip();
      const c = rop === 0x42 ? '0 0 0' : '1 1 1';
      this.canvas.push(`q ${c} rg ${pathOps(path)}f Q`);
    } else if (rop === 0x550009 || rop === 0x5a0049) {
      this.syncClip();
      const setup = rop === 0x550009 ? '1 1 1 rg ' : this.brushSetup(this.dc.brush) ?? '1 1 1 rg ';
      this.canvas.push(`q /${this.canvas.graphicsState({ BM: 'Difference' })} gs ${setup}${pathOps(path)}f Q`);
    } else if (rop === 0xaa0029) {
      // Leaves what is there.
    } else this.fillOps(path);
  }

  // ---------------------------------------------------------------- text

  private fontFor(font: LogFont, text: string): FontHandle {
    const bold = font.weight >= 600;
    const key = `${font.face}|${bold}|${font.italic}|${text ? '' : 'x'}`;
    const manager = fontsOf(this.canvas.doc);
    const known = this.fonts.get(key);
    if (known && known.canDisplay(text)) return known;
    const f = manager.forFamily(font.face || 'Arial', text, { bold, italic: font.italic });
    this.fonts.set(key, f);
    return f;
  }

  /** Writes text at a reference point. Given gaps run from each letter to the next, in logical units. */
  text(raw: string, x: number, y: number, dx: number[] | null, opts: { opaque?: Rect | null; clipped?: Rect | null; advanced: boolean; useCurrent?: boolean; exScale?: number }): void {
    const d = this.dc;
    const lf = d.font;
    const symbolic = lf.charset === 2 || SYMBOLIC.test(lf.face);
    let text = raw;
    if (symbolic) text = [...raw].map((c) => (c.charCodeAt(0) < 256 ? String.fromCharCode(0xf000 + c.charCodeAt(0)) : c)).join('');
    if (!text) {
      if (opts.opaque) this.opaqueRect(opts.opaque);
      return;
    }
    let font = this.fontFor(lf, text);
    if (symbolic && !font.canDisplay(text)) {
      text = raw;
      font = this.fontFor(lf, text);
    }
    const m = this.ctm();
    const align = d.textAlign;
    const updateCp = (align & 1) !== 0;
    const [rx, ry] = updateCp || opts.useCurrent ? this.cur : [x, y];
    // The directions of a line of text and of the tops of its letters, on the page.
    let axisX: [number, number];
    let scaleX: number;
    let scaleY: number;
    const angle = (lf.escapement / 10) * (Math.PI / 180);
    const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
    if (opts.advanced) {
      const vx: [number, number] = [m[0] * cos - m[2] * -sin, m[1] * cos - m[3] * -sin];
      const len = Math.hypot(vx[0], vx[1]) || 1;
      axisX = [vx[0] / len, vx[1] / len];
      scaleX = Math.hypot(m[0], m[1]) || 1;
      scaleY = Math.hypot(m[2], m[3]) || 1;
    } else {
      // In the older mode text stays upright on the device however the axes run, and turns only by its own angle.
      const [dirX, dirY] = [this.toPicture[0] >= 0 ? 1 : -1, this.toPicture[3] >= 0 ? 1 : -1];
      axisX = [dirX * cos, -dirY * sin];
      scaleX = Math.abs(m[0]) || Math.hypot(m[0], m[1]) || 1;
      scaleY = Math.abs(m[3]) || Math.hypot(m[2], m[3]) || 1;
    }
    const axisY: [number, number] = [axisX[1], -axisX[0]];
    const metrics = font.lineMetrics ?? { ascent: font.ascent, descent: Math.abs(font.descent), gap: 0 };
    const [ascent, descent] = [metrics.ascent / 1000, Math.abs(metrics.descent) / 1000];
    let em = Math.abs(lf.height);
    if (lf.height > 0) em /= ascent + descent || 1;
    if (!em) em = 12;
    const size = em * scaleY;
    const chars = [...text];
    const natural = chars.map((c) => font.widthOf(c, 1));
    const totalNatural = natural.reduce((a, b) => a + b, 0);
    let hscale = 1;
    let gaps: number[];
    if (dx && dx.length >= chars.length) {
      gaps = dx.slice(0, chars.length).map((v) => v * scaleX);
      if (lf.width) hscale = Math.min(4, Math.max(0.2, gaps.reduce((a, b) => a + b, 0) / Math.max(0.001, totalNatural * size)));
    } else {
      if (lf.width) hscale = Math.min(4, Math.max(0.2, (lf.width * scaleX) / Math.max(0.001, size * 0.45)));
      gaps = natural.map((w) => w * size * hscale);
    }
    const advance = gaps.reduce((a, b) => a + b, 0);
    const [ox, oy] = apply(m, rx, ry);
    const horizontal = align & 6;
    const offX = horizontal === 2 ? -advance : horizontal === 6 ? -advance / 2 : 0;
    const vertical = align & 24;
    const offY = vertical === 24 ? 0 : vertical === 8 ? -descent * size : ascent * size;
    const px = ox + axisX[0] * offX + axisY[0] * -offY;
    const py = oy + axisX[1] * offX + axisY[1] * -offY;
    if (opts.opaque) this.opaqueRect(opts.opaque);
    this.syncClip();
    const r = this.rop();
    if (d.bkMode === 2 && !opts.opaque) {
      const a = (t: number, u: number): [number, number] => [px + axisX[0] * t + axisY[0] * u, py + axisX[1] * t + axisY[1] * u];
      const [p0, p1, p2, p3] = [a(0, ascent * size), a(advance, ascent * size), a(advance, -descent * size), a(0, -descent * size)];
      this.canvas.push(`q ${d.bkColor.map(fmt).join(' ')} rg ${fmt(p0[0])} ${fmt(p0[1])} m ${fmt(p1[0])} ${fmt(p1[1])} l ${fmt(p2[0])} ${fmt(p2[1])} l ${fmt(p3[0])} ${fmt(p3[1])} l h f Q`);
    }
    let clip = '';
    if (opts.clipped) {
      const q = transformPath(rectPath(opts.clipped.x0, opts.clipped.y0, opts.clipped.x1, opts.clipped.y1), m);
      clip = `${pathOps(q)}W n `;
    }
    const name = this.canvas.font(font);
    // The form runs y down, so the text matrix turns letters back up.
    const tm = [axisX[0] * size * hscale, axisX[1] * size * hscale, axisY[0] * size, axisY[1] * size, px, py];
    let run = '[';
    chars.forEach((c, i) => {
      run += hexString(font.encodeString(c));
      if (i < chars.length - 1) {
        const adj = ((natural[i] * size * hscale - gaps[i]) / (size * hscale)) * 1000;
        if (Math.abs(adj) > 0.01) run += ` ${fmt(adj)} `;
      }
    });
    run += ']';
    this.canvas.push(`q ${clip}${r.gs}${(r.color ?? d.textColor).map(fmt).join(' ')} rg BT /${name} 1 Tf ${tm.map(fmt).join(' ')} Tm ${run} TJ ET Q`);
    if (lf.underline || lf.strike) {
      const at = (t: number, u: number): [number, number] => [px + axisX[0] * t + axisY[0] * u, py + axisX[1] * t + axisY[1] * u];
      const lines = [lf.underline ? -0.11 * size : null, lf.strike ? 0.28 * size : null].filter((v): v is number => v !== null);
      for (const u of lines) {
        const [a0, a1] = at(0, u);
        const [b0, b1] = at(advance, u);
        this.canvas.push(`q ${d.textColor.map(fmt).join(' ')} RG ${fmt(Math.max(size * 0.05, this.deviceScale))} w ${fmt(a0)} ${fmt(a1)} m ${fmt(b0)} ${fmt(b1)} l S Q`);
      }
    }
    if (updateCp || opts.useCurrent) {
      const inv = invert(m);
      if (inv) {
        const v = apply([inv[0], inv[1], inv[2], inv[3], 0, 0], axisX[0] * advance, axisX[1] * advance);
        this.cur = [this.cur[0] + v[0], this.cur[1] + v[1]];
      }
    }
  }

  private opaqueRect(r: Rect): void {
    this.syncClip();
    const path = this.logicalPath(rectPath(r.x0, r.y0, r.x1, r.y1));
    this.canvas.push(`q ${this.dc.bkColor.map(fmt).join(' ')} rg ${pathOps(path)}f Q`);
  }
}

function rectPath(x0: number, y0: number, x1: number, y1: number): PathCommand[] {
  return [['M', x0, y0], ['L', x1, y0], ['L', x1, y1], ['L', x0, y1], ['Z']];
}

/** Dashes in lengths of the line's own width, as Word and GDI+ both draw them at any weight. */
function dashOf(style: number, u: number): number[] {
  const table: Record<number, number[]> = { 1: [3 * u, u], 2: [u, u], 3: [3 * u, u, u, u], 4: [3 * u, u, u, u, u, u] };
  return table[style] ?? [];
}

// ------------------------------------------------------------------ record readers

class Reader {
  readonly v: DataView;
  constructor(readonly b: Uint8Array) {
    this.v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  u8 = (at: number): number => this.b[at];
  u16 = (at: number): number => this.v.getUint16(at, true);
  i16 = (at: number): number => this.v.getInt16(at, true);
  u32 = (at: number): number => this.v.getUint32(at, true);
  i32 = (at: number): number => this.v.getInt32(at, true);
  f32 = (at: number): number => this.v.getFloat32(at, true);
}

function readRegionData(r: Reader, at: number, size: number): Rect[] {
  if (size < 32) return [];
  const count = r.u32(at + 8);
  const rects: Rect[] = [];
  for (let i = 0; i < count && at + 32 + i * 16 + 16 <= at + size; i++) {
    const p = at + 32 + i * 16;
    rects.push({ x0: r.i32(p), y0: r.i32(p + 4), x1: r.i32(p + 8), y1: r.i32(p + 12) });
  }
  return rects;
}

function readLogFont(r: Reader, at: number, end: number): LogFont {
  const face = new TextDecoder('utf-16le').decode(r.b.subarray(at + 28, Math.min(end, at + 28 + 64)));
  return {
    kind: 'font',
    height: r.i32(at),
    width: r.i32(at + 4),
    escapement: r.i32(at + 8),
    orientation: r.i32(at + 12),
    weight: r.i32(at + 16),
    italic: !!r.u8(at + 20),
    underline: !!r.u8(at + 21),
    strike: !!r.u8(at + 22),
    charset: r.u8(at + 23),
    face: face.split('\0')[0].trim(),
  };
}

function dibOf(r: Reader, base: number, offBmi: number, cbBmi: number, offBits: number, cbBits: number, palette: Rgb[], usage: number): Raster | null {
  if (!cbBmi || !cbBits) return null;
  const bmi = r.b.subarray(base + offBmi, base + offBmi + cbBmi);
  const bits = r.b.subarray(base + offBits, base + offBits + cbBits);
  return decodeDib(bmi, bits, usage === 1 ? palette : undefined);
}

export interface EmfHeader {
  bounds: Rect;
  frame: Rect;
  device: [number, number];
  millimeters: [number, number];
  emfPlusOnly: boolean;
}

function readEmfHeader(r: Reader): EmfHeader | null {
  if (r.b.length < 88 || r.u32(0) !== 1 || r.u32(40) !== 0x464d4520) return null;
  return {
    bounds: { x0: r.i32(8), y0: r.i32(12), x1: r.i32(16), y1: r.i32(20) },
    frame: { x0: r.i32(24), y0: r.i32(28), x1: r.i32(32), y1: r.i32(36) },
    device: [r.i32(72), r.i32(76)],
    millimeters: [r.i32(80), r.i32(84)],
    emfPlusOnly: false,
  };
}

function polyPoints(r: Reader, at: number, count: number, wide: boolean): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < count; i++) out.push(wide ? [r.i32(at + i * 8), r.i32(at + i * 8 + 4)] : [r.i16(at + i * 4), r.i16(at + i * 4 + 2)]);
  return out;
}

/** Plays the records of an enhanced metafile. Anything drawn through EMF+ comments goes to `plus`. */
function playEmf(r: Reader, player: GdiPlayer, header: EmfHeader, plus: (at: number, size: number) => boolean): void {
  let at = 0;
  const limit = r.b.length;
  let guard = 0;
  // After EMF+ has taken over, the ordinary records that follow are only there for readers without it.
  let skipGdi = false;
  while (at + 8 <= limit && guard++ < 4_000_000) {
    const type = r.u32(at);
    const size = r.u32(at + 4);
    if (size < 8 || at + size > limit) break;
    try {
      if (type === 70 && size >= 16 && r.u32(at + 12) === 0x2b464d45) {
        const dataSize = r.u32(at + 8);
        skipGdi = plus(at + 16, dataSize - 4);
      } else if (!skipGdi || type === 14) {
        if (type === 14) break;
        playEmfRecord(r, player, at, type, size, header);
      }
    } catch {
      player.notes.add('Parts of a metafile picture could not be read.');
    }
    at += size;
  }
}

function playEmfRecord(r: Reader, p: GdiPlayer, at: number, type: number, size: number, header: EmfHeader): void {
  const d = p.dc;
  const pointsAt = (wide: boolean): Array<[number, number]> => polyPoints(r, at + 28, r.u32(at + 24), wide);
  const groups = (wide: boolean): Array<Array<[number, number]>> => {
    const n = r.u32(at + 24);
    const counts: number[] = [];
    for (let i = 0; i < n; i++) counts.push(r.u32(at + 32 + i * 4));
    let q = at + 32 + n * 4;
    return counts.map((c) => {
      const pts = polyPoints(r, q, c, wide);
      q += c * (wide ? 8 : 4);
      return pts;
    });
  };
  switch (type) {
    case 1:
      break;
    case 2:
    case 85:
      p.polybezier(pointsAt(type === 2), false);
      break;
    case 3:
    case 86:
      p.polyline(pointsAt(type === 3), false, true, true);
      break;
    case 4:
    case 87:
      p.polyline(pointsAt(type === 4), false, false, false);
      break;
    case 5:
    case 88:
      p.polybezier(pointsAt(type === 5), true);
      break;
    case 6:
    case 89:
      p.polyline(pointsAt(type === 6), true, false, false);
      break;
    case 7:
    case 90:
      p.polypoly(groups(type === 7), false);
      break;
    case 8:
    case 91:
      p.polypoly(groups(type === 8), true);
      break;
    case 9:
      d.winExt = [r.i32(at + 8), r.i32(at + 12)];
      break;
    case 10:
      d.winOrg = [r.i32(at + 8), r.i32(at + 12)];
      break;
    case 11:
      d.vpExt = [r.i32(at + 8), r.i32(at + 12)];
      break;
    case 12:
      d.vpOrg = [r.i32(at + 8), r.i32(at + 12)];
      break;
    case 15:
      p.setPixel(r.i32(at + 8), r.i32(at + 12), colorRef(r.u32(at + 16)));
      break;
    case 17:
      d.mapMode = r.u32(at + 8);
      break;
    case 18:
      d.bkMode = r.u32(at + 8);
      break;
    case 19:
      d.fillMode = r.u32(at + 8);
      break;
    case 20:
      d.rop2 = r.u32(at + 8);
      break;
    case 22:
      d.textAlign = r.u32(at + 8);
      break;
    case 24:
      d.textColor = colorRef(r.u32(at + 8));
      break;
    case 25:
      d.bkColor = colorRef(r.u32(at + 8));
      break;
    case 26:
      p.offsetClip(r.i32(at + 8), r.i32(at + 12));
      break;
    case 27:
      p.moveTo(r.i32(at + 8), r.i32(at + 12));
      break;
    case 29:
    case 30:
      p.clipRectLogical(r.i32(at + 8), r.i32(at + 12), r.i32(at + 16), r.i32(at + 20), type === 29);
      break;
    case 31:
      d.vpExt = [(d.vpExt[0] * r.i32(at + 8)) / (r.i32(at + 12) || 1), (d.vpExt[1] * r.i32(at + 16)) / (r.i32(at + 20) || 1)];
      break;
    case 32:
      d.winExt = [(d.winExt[0] * r.i32(at + 8)) / (r.i32(at + 12) || 1), (d.winExt[1] * r.i32(at + 16)) / (r.i32(at + 20) || 1)];
      break;
    case 33:
      p.save();
      break;
    case 34:
      p.restore(r.i32(at + 8));
      break;
    case 35:
      p.setWorld([r.f32(at + 8), r.f32(at + 12), r.f32(at + 16), r.f32(at + 20), r.f32(at + 24), r.f32(at + 28)]);
      break;
    case 36:
      p.modifyWorld([r.f32(at + 8), r.f32(at + 12), r.f32(at + 16), r.f32(at + 20), r.f32(at + 24), r.f32(at + 28)], r.u32(at + 32));
      break;
    case 37: {
      const h = r.u32(at + 8);
      p.select(h & 0x80000000 ? p.stock(h & 0x7fffffff) : p.objects[h]);
      break;
    }
    case 38: {
      const style = r.u32(at + 12);
      p.objects[r.u32(at + 8)] = { kind: 'pen', style: style & 15, width: r.i32(at + 16), color: colorRef(r.u32(at + 24)), cap: 1, join: 1, geometric: false, dashes: [] };
      break;
    }
    case 39: {
      const style = r.u32(at + 12);
      const kind: Brush['style'] = style === 1 ? 'null' : style === 2 ? 'hatch' : 'solid';
      p.objects[r.u32(at + 8)] = { kind: 'brush', style: kind, color: colorRef(r.u32(at + 16)), hatch: r.u32(at + 20) };
      break;
    }
    case 40:
      p.objects[r.u32(at + 8)] = undefined;
      break;
    case 41:
      p.angleArc(r.i32(at + 8), r.i32(at + 12), r.u32(at + 16), r.f32(at + 20), r.f32(at + 24));
      break;
    case 42:
      p.ellipse(r.i32(at + 8), r.i32(at + 12), r.i32(at + 16), r.i32(at + 20));
      break;
    case 43:
      p.rectangle(r.i32(at + 8), r.i32(at + 12), r.i32(at + 16), r.i32(at + 20));
      break;
    case 44:
      p.roundRect(r.i32(at + 8), r.i32(at + 12), r.i32(at + 16), r.i32(at + 20), r.i32(at + 24), r.i32(at + 28));
      break;
    case 45:
    case 46:
    case 47:
    case 55:
      p.arc(r.i32(at + 8), r.i32(at + 12), r.i32(at + 16), r.i32(at + 20), r.i32(at + 24), r.i32(at + 28), r.i32(at + 32), r.i32(at + 36), type === 45 ? 'arc' : type === 46 ? 'chord' : type === 47 ? 'pie' : 'arcto');
      break;
    case 49: {
      // A palette: its version and count come first, and then four bytes for each entry.
      const count = r.u16(at + 14);
      const colors: Rgb[] = [];
      for (let i = 0; i < count; i++) {
        const q = at + 16 + i * 4;
        colors.push([r.u8(q) / 255, r.u8(q + 1) / 255, r.u8(q + 2) / 255]);
      }
      p.objects[r.u32(at + 8)] = { kind: 'palette', colors };
      break;
    }
    case 54:
      p.lineTo(r.i32(at + 8), r.i32(at + 12));
      break;
    case 56:
    case 92: {
      const wide = type === 56;
      const count = r.u32(at + 24);
      const pts = polyPoints(r, at + 28, count, wide);
      const typesAt = at + 28 + count * (wide ? 8 : 4);
      const types: number[] = [];
      for (let i = 0; i < count; i++) types.push(r.u8(typesAt + i));
      p.polydraw(pts, types);
      break;
    }
    case 57:
      d.arcClockwise = r.u32(at + 8) === 2;
      break;
    case 58:
      d.miter = r.u32(at + 8);
      break;
    case 59:
      p.beginPath();
      break;
    case 60:
      p.endPath();
      break;
    case 61:
      p.closeFigure();
      break;
    case 62:
      p.fillPath(true, false);
      break;
    case 63:
      p.fillPath(true, true);
      break;
    case 64:
      p.fillPath(false, true);
      break;
    case 67:
      p.selectClipPath(r.u32(at + 8));
      break;
    case 68:
      p.abortPath();
      break;
    case 71: {
      const brush = objectBrush(p, r.u32(at + 28));
      if (brush) p.region(readRegionData(r, at + 32, r.u32(at + 24)), brush);
      break;
    }
    case 72: {
      const brush = objectBrush(p, r.u32(at + 28));
      if (brush) p.frameRegion(readRegionData(r, at + 40, r.u32(at + 24)), brush, r.i32(at + 32), r.i32(at + 36));
      break;
    }
    case 73:
      p.invertRegion(readRegionData(r, at + 28, r.u32(at + 24)));
      break;
    case 74:
      p.region(readRegionData(r, at + 28, r.u32(at + 24)), d.brush);
      break;
    case 75: {
      const cb = r.u32(at + 8);
      const mode = r.u32(at + 12);
      p.selectClipRegion(cb ? readRegionData(r, at + 16, cb) : null, mode);
      break;
    }
    case 76:
    case 77: {
      const [x, y, w, h, rop] = [r.i32(at + 24), r.i32(at + 28), r.i32(at + 32), r.i32(at + 36), r.u32(at + 40)];
      const cbBmi = r.u32(at + 88);
      if (!cbBmi) {
        p.patBlt(x, y, w, h, rop);
        break;
      }
      const image = dibOf(r, at, r.u32(at + 84), cbBmi, r.u32(at + 92), r.u32(at + 96), d.palette, r.u32(at + 80));
      if (!image) break;
      const [sx, sy] = [r.i32(at + 44), r.i32(at + 48)];
      const [sw, sh] = type === 77 ? [r.i32(at + 100), r.i32(at + 104)] : [Math.abs(w), Math.abs(h)];
      p.raster(cropRaster(stripBitAlpha(image), sx, sy, sw, sh), x, y, w, 0, 0, h, { rop });
      break;
    }
    case 78: {
      const [x, y, w, h, rop] = [r.i32(at + 24), r.i32(at + 28), r.i32(at + 32), r.i32(at + 36), r.u32(at + 40)];
      const image = dibOf(r, at, r.u32(at + 84), r.u32(at + 88), r.u32(at + 92), r.u32(at + 96), d.palette, r.u32(at + 80));
      if (!image) {
        p.patBlt(x, y, w, h, rop);
        break;
      }
      const cropped = cropRaster(stripBitAlpha(image), r.i32(at + 44), r.i32(at + 48), Math.abs(w), Math.abs(h));
      const mask = dibOf(r, at, r.u32(at + 112), r.u32(at + 116), r.u32(at + 120), r.u32(at + 124), [], r.u32(at + 108));
      if (mask) {
        const m = cropRaster(mask, r.i32(at + 100), r.i32(at + 104), cropped.width, cropped.height);
        const alpha = new Uint8Array(cropped.width * cropped.height);
        for (let i = 0; i < alpha.length; i++) alpha[i] = m.data[i * m.components] ? 255 : 0;
        p.raster({ ...cropped, alpha }, x, y, w, 0, 0, h);
      } else p.raster(cropped, x, y, w, 0, 0, h);
      break;
    }
    case 79: {
      const [ax, ay, bx, by, cx, cy] = [r.i32(at + 24), r.i32(at + 28), r.i32(at + 32), r.i32(at + 36), r.i32(at + 40), r.i32(at + 44)];
      const image = dibOf(r, at, r.u32(at + 96), r.u32(at + 100), r.u32(at + 104), r.u32(at + 108), d.palette, r.u32(at + 92));
      if (image) p.raster(cropRaster(stripBitAlpha(image), r.i32(at + 48), r.i32(at + 52), r.i32(at + 56), r.i32(at + 60)), ax, ay, bx - ax, by - ay, cx - ax, cy - ay);
      break;
    }
    case 80: {
      const [x, y, sx, sy, sw, sh] = [r.i32(at + 24), r.i32(at + 28), r.i32(at + 32), r.i32(at + 36), r.i32(at + 40), r.i32(at + 44)];
      const image = dibOf(r, at, r.u32(at + 48), r.u32(at + 52), r.u32(at + 56), r.u32(at + 60), d.palette, r.u32(at + 64));
      if (image) p.raster(cropRaster(stripBitAlpha(image), sx, sy, sw, sh), x, y, sw, 0, 0, sh);
      break;
    }
    case 81: {
      const [x, y, sx, sy, sw, sh] = [r.i32(at + 24), r.i32(at + 28), r.i32(at + 32), r.i32(at + 36), r.i32(at + 40), r.i32(at + 44)];
      const [rop, w, h] = [r.u32(at + 68), r.i32(at + 72), r.i32(at + 76)];
      const image = dibOf(r, at, r.u32(at + 48), r.u32(at + 52), r.u32(at + 56), r.u32(at + 60), d.palette, r.u32(at + 64));
      if (!image) {
        p.patBlt(x, y, w, h, rop);
        break;
      }
      p.raster(cropRaster(stripBitAlpha(image), sx, sy, sw, sh), x, y, w, 0, 0, h, { rop });
      break;
    }
    case 82:
      p.objects[r.u32(at + 8)] = readLogFont(r, at + 12, at + size);
      break;
    case 83:
    case 84:
      playEmfText(r, p, at, at + 36, type === 84, r.u32(at + 24));
      break;
    case 93:
    case 94: {
      const image = dibOf(r, at, r.u32(at + 16), r.u32(at + 20), r.u32(at + 24), r.u32(at + 28), d.palette, r.u32(at + 12));
      p.objects[r.u32(at + 8)] = image ? { kind: 'brush', style: 'image', color: BLACK, hatch: 0, image: stripBitAlpha(image) } : { kind: 'brush', style: 'solid', color: [0.5, 0.5, 0.5], hatch: 0 };
      break;
    }
    case 95: {
      const style = r.u32(at + 28);
      const count = r.u32(at + 48);
      const dashes: number[] = [];
      for (let i = 0; i < count && i < 32; i++) dashes.push(r.u32(at + 52 + i * 4));
      const end = style & 0xf00;
      const join = style & 0xf000;
      const brushStyle = r.u32(at + 36);
      p.objects[r.u32(at + 8)] = {
        kind: 'pen',
        style: brushStyle === 1 ? 5 : style & 15,
        width: r.u32(at + 32),
        color: colorRef(r.u32(at + 40)),
        cap: end === 0 ? 1 : end === 0x100 ? 2 : 0,
        join: join === 0 ? 1 : join === 0x1000 ? 2 : 0,
        geometric: (style & 0xf0000) === 0x10000,
        dashes,
      };
      break;
    }
    case 96:
    case 97: {
      const count = r.u32(at + 36);
      const advanced = r.u32(at + 24) === 2;
      for (let i = 0; i < count; i++) playEmfText(r, p, at, at + 40 + i * 40, type === 97, advanced ? 2 : 1);
      break;
    }
    case 108:
      playSmallText(r, p, at);
      break;
    case 114: {
      const [x, y, w, h] = [r.i32(at + 24), r.i32(at + 28), r.i32(at + 32), r.i32(at + 36)];
      const [sca, format] = [r.u8(at + 42), r.u8(at + 43)];
      const image = dibOf(r, at, r.u32(at + 84), r.u32(at + 88), r.u32(at + 92), r.u32(at + 96), d.palette, r.u32(at + 80));
      if (!image) break;
      const cropped = cropRaster(format & 1 ? unpremultiply(image) : stripBitAlpha(image), r.i32(at + 44), r.i32(at + 48), r.i32(at + 100), r.i32(at + 104));
      p.raster(cropped, x, y, w, 0, 0, h, { alpha: sca / 255 });
      break;
    }
    case 116: {
      const [x, y, w, h] = [r.i32(at + 24), r.i32(at + 28), r.i32(at + 32), r.i32(at + 36)];
      const key = colorRef(r.u32(at + 40));
      const image = dibOf(r, at, r.u32(at + 84), r.u32(at + 88), r.u32(at + 92), r.u32(at + 96), d.palette, r.u32(at + 80));
      if (!image) break;
      const cropped = cropRaster(stripBitAlpha(image), r.i32(at + 44), r.i32(at + 48), r.i32(at + 100), r.i32(at + 104));
      const alpha = new Uint8Array(cropped.width * cropped.height).fill(255);
      const keyBytes = key.map((c) => Math.round(c * 255));
      for (let i = 0; i < alpha.length; i++) {
        if (cropped.data[i * 3] === keyBytes[0] && cropped.data[i * 3 + 1] === keyBytes[1] && cropped.data[i * 3 + 2] === keyBytes[2]) alpha[i] = 0;
      }
      p.raster({ ...cropped, alpha }, x, y, w, 0, 0, h);
      break;
    }
    case 118: {
      const [nv, nt, mode] = [r.u32(at + 24), r.u32(at + 28), r.u32(at + 32)];
      const vertex = (i: number): { x: number; y: number; rgb: Rgb } => {
        const q = at + 36 + i * 16;
        return { x: r.i32(q), y: r.i32(q + 4), rgb: [r.u16(q + 8) / 65280, r.u16(q + 10) / 65280, r.u16(q + 12) / 65280].map((c) => Math.min(1, c)) as Rgb };
      };
      const list = at + 36 + nv * 16;
      const triangles: Array<Array<{ x: number; y: number; rgb: Rgb }>> = [];
      for (let i = 0; i < nt; i++) {
        if (mode === 2) {
          const q = list + i * 12;
          triangles.push([vertex(r.u32(q)), vertex(r.u32(q + 4)), vertex(r.u32(q + 8))]);
        } else {
          const q = list + i * 8;
          const [a, b] = [vertex(r.u32(q)), vertex(r.u32(q + 4))];
          const corner1 = mode === 0 ? { x: b.x, y: a.y, rgb: b.rgb } : { x: b.x, y: a.y, rgb: a.rgb };
          const corner2 = mode === 0 ? { x: a.x, y: b.y, rgb: a.rgb } : { x: a.x, y: b.y, rgb: b.rgb };
          triangles.push([a, corner1, b], [a, b, corner2]);
        }
      }
      p.gradient(triangles);
      break;
    }
    default:
      void header;
      break;
  }
}

function objectBrush(p: GdiPlayer, h: number): Brush | null {
  const o = h & 0x80000000 ? p.stock(h & 0x7fffffff) : p.objects[h];
  return o?.kind === 'brush' ? o : null;
}

/** How much of a small pattern is dark. */
function darkShare(r: Raster): number {
  const n = r.width * r.height;
  let dark = 0;
  for (let i = 0; i < n; i++) if (r.data[i * r.components] < 128) dark++;
  return n ? dark / n : 1;
}

/** A 32-bit bitmap's fourth byte means nothing without a blend that asks for it. */
function stripBitAlpha(r: Raster): Raster {
  return r.alpha ? { ...r, alpha: undefined } : r;
}

function unpremultiply(r: Raster): Raster {
  if (!r.alpha) return r;
  const data = new Uint8Array(r.data);
  const n = r.width * r.height;
  for (let i = 0; i < n; i++) {
    const a = r.alpha[i];
    if (a && a < 255) for (let k = 0; k < 3; k++) data[i * 3 + k] = Math.min(255, Math.round((data[i * 3 + k] * 255) / a));
  }
  return { ...r, data };
}

function playEmfText(r: Reader, p: GdiPlayer, recordAt: number, at: number, wide: boolean, mode: number): void {
  const [x, y] = [r.i32(at), r.i32(at + 4)];
  const count = r.u32(at + 8);
  const offString = r.u32(at + 12);
  const options = r.u32(at + 16);
  const rect = { x0: r.i32(at + 20), y0: r.i32(at + 24), x1: r.i32(at + 28), y1: r.i32(at + 32) };
  const offDx = r.u32(at + 36);
  const start = recordAt + offString;
  let text = '';
  if (wide) {
    if (options & 0x10) text = glyphsToText(r, start, count, p);
    else text = new TextDecoder('utf-16le').decode(r.b.subarray(start, start + count * 2));
  } else {
    text = decodeAnsi(r.b.subarray(start, start + count), p.dc.font);
  }
  let dx: number[] | null = null;
  if (offDx) {
    dx = [];
    const step = options & 0x2000 ? 8 : 4;
    for (let i = 0; i < count; i++) dx.push(r.i32(recordAt + offDx + i * step));
    // Characters beyond the basic plane take two code units and one gap, so gaps follow the letters.
    if (text.length !== [...text].length) {
      const out: number[] = [];
      let unit = 0;
      for (const ch of text) {
        let sum = 0;
        for (let k = 0; k < ch.length; k++) sum += dx[unit++] ?? 0;
        out.push(sum);
      }
      dx = out;
    }
  }
  const opaque = options & 2 ? rect : null;
  const clipped = options & 4 ? rect : null;
  p.text(text, x, y, dx, { opaque, clipped, advanced: mode === 2 });
}

function glyphsToText(r: Reader, start: number, count: number, p: GdiPlayer): string {
  const glyphs: number[] = [];
  for (let i = 0; i < count; i++) glyphs.push(r.u16(start + i * 2));
  const font = p.dc.font;
  const handle = fontsOf(p.canvas.doc).forFamily(font.face || 'Arial', 'A', { bold: font.weight >= 600, italic: font.italic });
  const reverse = handle.textForGlyphs?.(glyphs);
  if (reverse) return reverse;
  p.notes.add('Some text in a metafile picture is stored as glyph numbers for a font that is not here.');
  return glyphs.map(() => ' ').join('');
}

function playSmallText(r: Reader, p: GdiPlayer, at: number): void {
  const [x, y, count, options] = [r.i32(at + 8), r.i32(at + 12), r.u32(at + 16), r.u32(at + 20)];
  const mode = r.u32(at + 24);
  let q = at + 36;
  let rect: Rect | null = null;
  if (!(options & 0x100)) {
    rect = { x0: r.i32(q), y0: r.i32(q + 4), x1: r.i32(q + 8), y1: r.i32(q + 12) };
    q += 16;
  }
  let text: string;
  if (options & 0x200) text = decodeAnsi(r.b.subarray(q, q + count), p.dc.font);
  else if (options & 0x10) text = glyphsToText(r, q, count, p);
  else text = new TextDecoder('utf-16le').decode(r.b.subarray(q, q + count * 2));
  p.text(text, x, y, null, { opaque: options & 2 ? rect : null, clipped: options & 4 ? rect : null, advanced: mode === 2 });
}

// ------------------------------------------------------------------ WMF

function playWmf(r: Reader, start: number, p: GdiPlayer): void {
  const d = (): DcState => p.dc;
  let at = start;
  const add = (o: GdiObject): void => {
    let i = 0;
    while (p.objects[i]) i++;
    p.objects[i] = o;
  };
  let guard = 0;
  while (at + 6 <= r.b.length && guard++ < 4_000_000) {
    const words = r.u32(at);
    const fn = r.u16(at + 4);
    if (words < 3 || at + words * 2 > r.b.length) break;
    const q = at + 6;
    const end = at + words * 2;
    try {
      if (fn === 0) break;
      switch (fn) {
        case 0x0201:
          d().bkColor = colorRef(r.u32(q));
          break;
        case 0x0102:
          d().bkMode = r.u16(q);
          break;
        case 0x0103:
          d().mapMode = r.u16(q);
          break;
        case 0x0104:
          d().rop2 = r.u16(q);
          break;
        case 0x0106:
          d().fillMode = r.u16(q);
          break;
        case 0x0209:
          d().textColor = colorRef(r.u32(q));
          break;
        case 0x012e:
          d().textAlign = r.u16(q);
          break;
        case 0x020b:
          d().winOrg = [r.i16(q + 2), r.i16(q)];
          break;
        case 0x020c:
          d().winExt = [r.i16(q + 2), r.i16(q)];
          break;
        case 0x020d:
          d().vpOrg = [r.i16(q + 2), r.i16(q)];
          break;
        case 0x020e:
          d().vpExt = [r.i16(q + 2), r.i16(q)];
          break;
        case 0x020f:
          d().winOrg = [d().winOrg[0] + r.i16(q + 2), d().winOrg[1] + r.i16(q)];
          break;
        case 0x0211:
          d().vpOrg = [d().vpOrg[0] + r.i16(q + 2), d().vpOrg[1] + r.i16(q)];
          break;
        case 0x0410:
          d().winExt = [(d().winExt[0] * r.i16(q + 6)) / (r.i16(q + 4) || 1), (d().winExt[1] * r.i16(q + 2)) / (r.i16(q) || 1)];
          break;
        case 0x0412:
          d().vpExt = [(d().vpExt[0] * r.i16(q + 6)) / (r.i16(q + 4) || 1), (d().vpExt[1] * r.i16(q + 2)) / (r.i16(q) || 1)];
          break;
        case 0x0213:
          p.lineTo(r.i16(q + 2), r.i16(q));
          break;
        case 0x0214:
          p.moveTo(r.i16(q + 2), r.i16(q));
          break;
        case 0x0415:
        case 0x0416:
          p.clipRectLogical(r.i16(q + 6), r.i16(q + 4), r.i16(q + 2), r.i16(q), fn === 0x0415);
          break;
        case 0x0220:
          p.offsetClip(r.i16(q + 2), r.i16(q));
          break;
        case 0x0418:
          p.ellipse(r.i16(q + 6), r.i16(q + 4), r.i16(q + 2), r.i16(q));
          break;
        case 0x041b:
          p.rectangle(r.i16(q + 6), r.i16(q + 4), r.i16(q + 2), r.i16(q));
          break;
        case 0x061c:
          p.roundRect(r.i16(q + 10), r.i16(q + 8), r.i16(q + 6), r.i16(q + 4), r.i16(q + 2), r.i16(q));
          break;
        case 0x0817:
        case 0x081a:
        case 0x0830:
          p.arc(r.i16(q + 14), r.i16(q + 12), r.i16(q + 10), r.i16(q + 8), r.i16(q + 6), r.i16(q + 4), r.i16(q + 2), r.i16(q), fn === 0x0817 ? 'arc' : fn === 0x081a ? 'pie' : 'chord');
          break;
        case 0x061d:
          p.patBlt(r.i16(q + 10), r.i16(q + 8), r.i16(q + 6), r.i16(q + 4), r.u32(q));
          break;
        case 0x001e:
          p.save();
          break;
        case 0x0127:
          p.restore(r.i16(q));
          break;
        case 0x041f:
          p.setPixel(r.i16(q + 6), r.i16(q + 4), colorRef(r.u32(q)));
          break;
        case 0x0324:
        case 0x0325:
          p.polyline(polyPoints(r, q + 2, r.i16(q), false), false, fn === 0x0324, fn === 0x0324);
          break;
        case 0x0538: {
          const n = r.u16(q);
          const counts: number[] = [];
          for (let i = 0; i < n; i++) counts.push(r.u16(q + 2 + i * 2));
          let s = q + 2 + n * 2;
          const groups = counts.map((c) => {
            const pts = polyPoints(r, s, c, false);
            s += c * 4;
            return pts;
          });
          p.polypoly(groups, true);
          break;
        }
        case 0x0521: {
          const len = r.i16(q);
          const text = decodeAnsi(r.b.subarray(q + 2, q + 2 + len), d().font);
          const after = q + 2 + len + (len & 1);
          p.text(text, r.i16(after + 2), r.i16(after), null, { advanced: false });
          break;
        }
        case 0x0a32: {
          const [y, x, len, opts] = [r.i16(q), r.i16(q + 2), r.i16(q + 4), r.u16(q + 6)];
          let s = q + 8;
          let rect: Rect | null = null;
          if (opts & 6) {
            rect = { x0: r.i16(s), y0: r.i16(s + 2), x1: r.i16(s + 4), y1: r.i16(s + 6) };
            s += 8;
          }
          const text = decodeAnsi(r.b.subarray(s, s + len), d().font);
          s += len + (len & 1);
          let dx: number[] | null = null;
          if (s + len * 2 <= end) {
            dx = [];
            for (let i = 0; i < len; i++) dx.push(r.i16(s + i * 2));
            // Multibyte text keeps a gap per byte, and a letter takes them together.
            if ([...text].length !== len && CHARSET_DECODER[d().font.charset]) dx = null;
          }
          p.text(text, x, y, dx, { opaque: opts & 2 ? rect : null, clipped: opts & 4 ? rect : null, advanced: false });
          break;
        }
        case 0x0940:
        case 0x0922: {
          const rop = r.u32(q);
          const hasSource = words !== 12 && (rop >>> 16 ^ rop >>> 18) & 0x33;
          if (words === 12 || !hasSource) {
            const b = q + (words === 12 ? 6 : 4);
            p.patBlt(r.i16(b + 6), r.i16(b + 4), r.i16(b + 2), r.i16(b), rop);
            break;
          }
          const image = wmfDib(r, q + 16, end);
          if (image) p.raster(cropRaster(stripBitAlpha(image), r.i16(q + 6), r.i16(q + 4), r.i16(q + 10), r.i16(q + 8)), r.i16(q + 14), r.i16(q + 12), r.i16(q + 10), 0, 0, r.i16(q + 8), { rop });
          break;
        }
        case 0x0b41:
        case 0x0b23: {
          const rop = r.u32(q);
          const hasSource = words !== 14;
          if (!hasSource) {
            const b = q + 8;
            p.patBlt(r.i16(b + 8), r.i16(b + 6), r.i16(b + 4), r.i16(b + 2), rop);
            break;
          }
          const image = wmfDib(r, q + 20, end);
          if (image) p.raster(cropRaster(stripBitAlpha(image), r.i16(q + 10), r.i16(q + 8), r.i16(q + 6), r.i16(q + 4)), r.i16(q + 18), r.i16(q + 16), r.i16(q + 14), 0, 0, r.i16(q + 12), { rop });
          break;
        }
        case 0x0f43: {
          const rop = r.u32(q);
          const image = wmfDib(r, q + 22, end);
          if (image) p.raster(cropRaster(stripBitAlpha(image), r.i16(q + 12), r.i16(q + 10), r.i16(q + 8), r.i16(q + 6)), r.i16(q + 20), r.i16(q + 18), r.i16(q + 16), 0, 0, r.i16(q + 14), { rop });
          break;
        }
        case 0x0d33: {
          const image = wmfDib(r, q + 18, end);
          if (image) p.raster(cropRaster(stripBitAlpha(image), r.i16(q + 8), r.i16(q + 6), r.i16(q + 12), r.i16(q + 10)), r.i16(q + 16), r.i16(q + 14), r.i16(q + 12), 0, 0, r.i16(q + 10));
          break;
        }
        case 0x012d: {
          p.select(p.objects[r.u16(q)]);
          break;
        }
        case 0x01f0:
          p.objects[r.u16(q)] = undefined;
          break;
        case 0x02fa: {
          const style = r.u16(q);
          const width = r.i16(q + 2);
          add({ kind: 'pen', style: style & 15, width, color: colorRef(r.u32(q + 6)), cap: 1, join: 1, geometric: width > 1, dashes: [] });
          break;
        }
        case 0x02fc: {
          const style = r.u16(q);
          const kind: Brush['style'] = style === 1 ? 'null' : style === 2 ? 'hatch' : 'solid';
          add({ kind: 'brush', style: kind, color: colorRef(r.u32(q + 2)), hatch: r.u16(q + 6) });
          break;
        }
        case 0x02fb: {
          const charset = r.u8(q + 13);
          const nameEnd = Math.min(end, q + 18 + 32);
          let face = '';
          try {
            face = new TextDecoder(CHARSET_DECODER[charset] ?? 'windows-1252').decode(r.b.subarray(q + 18, nameEnd));
          } catch {
            face = new TextDecoder('latin1').decode(r.b.subarray(q + 18, nameEnd));
          }
          add({ kind: 'font', height: r.i16(q), width: r.i16(q + 2), escapement: r.i16(q + 4), orientation: r.i16(q + 6), weight: r.i16(q + 8), italic: !!r.u8(q + 10), underline: !!r.u8(q + 11), strike: !!r.u8(q + 12), charset, face: face.split('\0')[0].trim() });
          break;
        }
        case 0x0142: {
          const image = wmfDib(r, q + 4, end);
          add(image ? { kind: 'brush', style: 'image', color: BLACK, hatch: 0, image: stripBitAlpha(image) } : { kind: 'brush', style: 'solid', color: [0.5, 0.5, 0.5], hatch: 0 });
          break;
        }
        case 0x01f9:
          add({ kind: 'brush', style: 'solid', color: [0.5, 0.5, 0.5], hatch: 0 });
          break;
        case 0x00f7: {
          const count = r.u16(q + 2);
          const colors: Rgb[] = [];
          for (let i = 0; i < count; i++) colors.push([r.u8(q + 4 + i * 4) / 255, r.u8(q + 5 + i * 4) / 255, r.u8(q + 6 + i * 4) / 255]);
          add({ kind: 'palette', colors });
          break;
        }
        case 0x06ff:
          add({ kind: 'region', rects: readWmfRegion(r, q, end) });
          break;
        case 0x012c: {
          const o = p.objects[r.u16(q)];
          p.selectClipRegion(o?.kind === 'region' ? o.rects : null, 5);
          break;
        }
        case 0x0228: {
          const [o, b] = [p.objects[r.u16(q)], p.objects[r.u16(q + 2)]];
          if (o?.kind === 'region' && b?.kind === 'brush') p.region(o.rects, b);
          break;
        }
        case 0x0429: {
          const [o, b] = [p.objects[r.u16(q)], p.objects[r.u16(q + 2)]];
          if (o?.kind === 'region' && b?.kind === 'brush') p.frameRegion(o.rects, b, r.i16(q + 6), r.i16(q + 4));
          break;
        }
        case 0x012a: {
          const o = p.objects[r.u16(q)];
          if (o?.kind === 'region') p.invertRegion(o.rects);
          break;
        }
        case 0x012b: {
          const o = p.objects[r.u16(q)];
          if (o?.kind === 'region') p.region(o.rects, d().brush);
          break;
        }
        default:
          break;
      }
    } catch {
      p.notes.add('Parts of a metafile picture could not be read.');
    }
    at = end;
  }
}

function wmfDib(r: Reader, at: number, end: number): Raster | null {
  if (at + 12 > end) return null;
  const size = r.u32(at);
  if (size !== 12 && size < 40) return null;
  const depth = size === 12 ? r.u16(at + 10) : r.u16(at + 14);
  const compression = size === 12 ? 0 : r.u32(at + 16);
  const used = size === 12 ? 0 : r.u32(at + 32);
  const colors = depth <= 8 ? used || 1 << depth : 0;
  const masks = compression === 3 && size === 40 ? 12 : 0;
  const header = size + masks + colors * (size === 12 ? 3 : 4);
  return decodeDib(r.b.subarray(at, at + header), r.b.subarray(at + header, end));
}

function readWmfRegion(r: Reader, at: number, end: number): Rect[] {
  const scans = r.i16(at + 12);
  let q = at + 22;
  const rects: Rect[] = [];
  for (let i = 0; i < scans && q + 6 <= end; i++) {
    const count = r.u16(q);
    const [top, bottom] = [r.i16(q + 2), r.i16(q + 4)];
    q += 6;
    for (let k = 0; k + 1 < count; k += 2) {
      rects.push({ x0: r.i16(q), y0: top, x1: r.i16(q + 2), y1: bottom });
      q += 4;
    }
    q += 2;
  }
  return rects;
}

/** A WMF can carry a whole EMF in its comments, as the better copy of the same picture. */
function embeddedEmf(r: Reader, start: number): Uint8Array | null {
  let at = start;
  let total = 0;
  const parts: Uint8Array[] = [];
  while (at + 6 <= r.b.length) {
    const words = r.u32(at);
    const fn = r.u16(at + 4);
    if (words < 3 || at + words * 2 > r.b.length) break;
    if (fn === 0) break;
    if (fn === 0x0626 && r.u16(at + 6) === 0x000f && words * 2 > 40 && r.u32(at + 10) === 0x43464d57) {
      const size = r.u32(at + 40);
      total = size;
      parts.push(r.b.subarray(at + 44, at + 44 + size));
    }
    at += words * 2;
  }
  if (!parts.length) return null;
  const whole = new Uint8Array(parts.reduce((a, b) => a + b.length, 0));
  let q = 0;
  for (const p of parts) {
    whole.set(p, q);
    q += p.length;
  }
  void total;
  const check = new Reader(whole);
  return readEmfHeader(check) ? whole : null;
}

// ------------------------------------------------------------------ the whole picture

export type MetafileKind = 'emf' | 'wmf' | null;

export function sniffMetafile(b: Uint8Array): MetafileKind {
  if (b.length < 88) {
    if (b.length >= 18) {
      const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
      if ((v.getUint16(0, true) === 1 || v.getUint16(0, true) === 2) && v.getUint16(2, true) === 9) return 'wmf';
    }
    return null;
  }
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (v.getUint32(0, true) === 1 && v.getUint32(40, true) === 0x464d4520) return 'emf';
  if (v.getUint32(0, true) === 0x9ac6cdd7) return 'wmf';
  const t = v.getUint16(0, true);
  if ((t === 1 || t === 2) && v.getUint16(2, true) === 9 && (v.getUint16(4, true) === 0x300 || v.getUint16(4, true) === 0x100)) return 'wmf';
  return null;
}

export interface MetafilePicture {
  ref: PdfRef;
  /** Its own size, in points. */
  width: number;
  height: number;
  notes: string[];
}

function pictureSpace(w: number, h: number): [number, number] {
  const long = Math.max(w, h) || 1;
  return [Math.max(1, (w / long) * 1000), Math.max(1, (h / long) * 1000)];
}

function emfPicture(doc: PdfDocument, b: Uint8Array): MetafilePicture | null {
  const r = new Reader(b);
  const h = readEmfHeader(r);
  if (!h) return null;
  // Device units go to the frame through the device's own pixels and millimeters.
  const [dw, dh] = [h.device[0] || 1, h.device[1] || 1];
  const [mw, mh] = [h.millimeters[0] || (dw * 25.4) / 96, h.millimeters[1] || (dh * 25.4) / 96];
  let frame = h.frame;
  const ppx = dw / mw;
  const ppy = dh / mh;
  if (frame.x1 <= frame.x0 || frame.y1 <= frame.y0) {
    frame = { x0: (h.bounds.x0 / ppx) * 100, y0: (h.bounds.y0 / ppy) * 100, x1: (h.bounds.x1 / ppx) * 100, y1: (h.bounds.y1 / ppy) * 100 };
  }
  const [fw, fh] = [frame.x1 - frame.x0, frame.y1 - frame.y0];
  if (!(fw > 0 && fh > 0)) return null;
  const [W, H] = pictureSpace(fw, fh);
  const canvas = new FormCanvas(doc, W, H);
  const toPicture: Mat = [((100 / ppx) * W) / fw, 0, 0, ((100 / ppy) * H) / fh, (-frame.x0 * W) / fw, (-frame.y0 * H) / fh];
  const player = new GdiPlayer(canvas, toPicture, [ppx, ppy], W / ((fw / 2540) * 72));
  playEmf(r, player, h, (at, size) => playEmfPlus(r.b, at, size, player, canvas));
  return { ref: canvas.finish(), width: (fw / 2540) * 72, height: (fh / 2540) * 72, notes: [...player.notes] };
}

function wmfPicture(doc: PdfDocument, b: Uint8Array, size?: [number, number]): MetafilePicture | null {
  const r = new Reader(b);
  let at = 0;
  let box: Rect | null = null;
  let inch = 0;
  if (r.u32(0) === 0x9ac6cdd7) {
    box = { x0: r.i16(6), y0: r.i16(8), x1: r.i16(10), y1: r.i16(12) };
    inch = r.u16(14);
    at = 22;
  }
  const headerWords = r.u16(at + 2);
  const start = at + headerWords * 2;
  const embedded = embeddedEmf(r, start);
  if (embedded) {
    const e = emfPicture(doc, embedded);
    if (e) return e;
  }
  // The window a metafile sets first says what its coordinates cover.
  let org: [number, number] | null = null;
  let ext: [number, number] | null = null;
  let q = start;
  for (let guard = 0; guard < 400 && q + 6 <= b.length; guard++) {
    const words = r.u32(q);
    const fn = r.u16(q + 4);
    if (words < 3) break;
    if (fn === 0x020b && !org) org = [r.i16(q + 8), r.i16(q + 6)];
    if (fn === 0x020c && !ext) ext = [r.i16(q + 8), r.i16(q + 6)];
    if (org && ext) break;
    q += words * 2;
  }
  const window: Rect = box && box.x1 !== box.x0 && box.y1 !== box.y0
    ? box
    : ext ? { x0: org?.[0] ?? 0, y0: org?.[1] ?? 0, x1: (org?.[0] ?? 0) + ext[0], y1: (org?.[1] ?? 0) + ext[1] } : { x0: 0, y0: 0, x1: 1000, y1: 1000 };
  const [lw, lh] = [Math.abs(window.x1 - window.x0) || 1, Math.abs(window.y1 - window.y0) || 1];
  const natural: [number, number] = size ?? (inch ? [(lw / inch) * 72, (lh / inch) * 72] : [(lw / 96) * 72, (lh / 96) * 72]);
  const [W, H] = pictureSpace(natural[0], natural[1]);
  const canvas = new FormCanvas(doc, W, H);
  const [left, top] = [Math.min(window.x0, window.x1), Math.min(window.y0, window.y1)];
  const toPicture: Mat = [W / lw, 0, 0, H / lh, (-left * W) / lw, (-top * H) / lh];
  const player = new GdiPlayer(canvas, toPicture, [96 / 25.4, 96 / 25.4], W / natural[0]);
  // Playing back, the window and viewport start out equal, with a mapping that follows what the file sets.
  player.dc.mapMode = 8;
  player.dc.winOrg = org ?? [left, top];
  player.dc.winExt = ext ?? [lw, lh];
  player.dc.vpOrg = org ?? [left, top];
  player.dc.vpExt = ext ?? [lw, lh];
  player.dc.bkMode = 2;
  playWmf(r, start, player);
  return { ref: canvas.finish(), width: natural[0], height: natural[1], notes: [...player.notes] };
}

/** Plays a metafile into a form that draws in the unit square, as a picture does. Null if it cannot be read. */
export function metafileToForm(doc: PdfDocument, bytes: Uint8Array, opts: { size?: [number, number] } = {}): MetafilePicture | null {
  const kind = sniffMetafile(bytes);
  try {
    if (kind === 'emf') return emfPicture(doc, bytes);
    if (kind === 'wmf') return wmfPicture(doc, bytes, opts.size);
  } catch {
    return null;
  }
  return null;
}

/** Office stores metafiles in its old binary files squeezed, behind a header that says how big they were. */
export function officeMetafileBlip(data: Uint8Array): { bytes: Uint8Array; size?: [number, number] } | null {
  // A metafile header: its size unpacked, a rectangle, a size in EMUs, its size packed, then how it was packed.
  if (data.length < 34) return null;
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const packed = v.getUint32(28, true);
  const compression = data[32];
  const body = data.subarray(34, Math.min(data.length, 34 + packed));
  const [cx, cy] = [v.getUint32(20, true), v.getUint32(24, true)];
  const size: [number, number] | undefined = cx && cy ? [cx / 12700, cy / 12700] : undefined;
  if (compression === 0xfe) return { bytes: body, size };
  try {
    return { bytes: unzlibSync(body), size };
  } catch {
    return null;
  }
}

/** Any picture file as something to draw in the unit square, with its size in pixels at its own resolution. */
export function pictureFromFile(doc: PdfDocument, bytes: Uint8Array): { ref: PdfRef; width: number; height: number; dpiX?: number; dpiY?: number } {
  if (sniffMetafile(bytes)) {
    const m = metafileToForm(doc, bytes);
    if (!m) throw new Error('This metafile could not be read');
    return { ref: m.ref, width: m.width, height: m.height, dpiX: 72, dpiY: 72 };
  }
  return imageXObjectFromFile(doc, bytes);
}

/** A metafile on a page of its own size. */
export function metafileToPdf(bytes: Uint8Array): PdfDocument {
  const doc = PdfDocument.create();
  const m = metafileToForm(doc, bytes);
  if (!m) throw new Error('This metafile could not be read');
  const tree = pagesOf(doc);
  const page = tree.addPage([m.width, m.height]);
  const name = addXObjectResource(doc, page.dict, m.ref, 'I');
  tree.setContentBytes(page.dict, new TextEncoder().encode(`q ${fmt(m.width)} 0 0 ${fmt(m.height)} 0 0 cm /${name} Do Q`));
  return doc;
}
