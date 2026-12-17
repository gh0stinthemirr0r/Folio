/**
 * EMF+, the newer drawing language that travels inside an EMF's comments. A file can hold both kinds of
 * record for the same picture, and where it does these are the better ones: they know about transparency,
 * gradients and fractional coordinates, which the older records cannot say.
 */
import { N, PdfDict, PdfRef, formatNumber as fmt } from '../objects';
import { newStream } from '../filters';
import { FontHandle, fontsOf } from '../fonts/embed';
import { hexString } from '../annots/appearance';
import { Raster, decodeImageFile, sniffImage } from '../images/codecs';
import { imageXObjectFromRaster } from '../images/xobject';
import { PathCommand, arcTo, ellipsePath } from './shapes';
import { FormCanvas, GdiPlayer, IDENTITY, Mat, Rgb, apply, cropRaster, invert, meshShading, metafileToForm, multiply, pathOps, scaleOf, sniffMetafile, transformPath } from './metafile';

type Argb = { rgb: Rgb; alpha: number };
const argb = (v: number): Argb => ({ rgb: [((v >>> 16) & 255) / 255, ((v >>> 8) & 255) / 255, (v & 255) / 255], alpha: (v >>> 24) / 255 });

interface Stop {
  at: number;
  color: Argb;
}

type PlusBrush =
  | { kind: 'solid'; color: Argb }
  | { kind: 'hatch'; style: number; fore: Argb; back: Argb }
  | { kind: 'linear'; rect: [number, number, number, number]; stops: Stop[]; transform: Mat; wrap: number }
  | { kind: 'path'; center: [number, number]; centerColor: Argb; surround: Argb[]; boundary: Array<[number, number]>; stops: Stop[] | null; transform: Mat }
  | { kind: 'texture'; image: PlusImage | null; transform: Mat; wrap: number };

interface PlusPen {
  kind: 'pen';
  width: number;
  unit: number;
  transform: Mat;
  cap: number;
  join: number;
  miter: number;
  style: number;
  dashes: number[];
  dashOffset: number;
  startCap: number;
  endCap: number;
  brush: PlusBrush;
}

interface PlusPath {
  kind: 'path';
  commands: PathCommand[];
}

type RegionNode = { op: 'rect'; rect: [number, number, number, number] } | { op: 'path'; path: PathCommand[] } | { op: 'empty' } | { op: 'infinite' } | { op: 'and' | 'or' | 'xor' | 'exclude' | 'complement'; left: RegionNode; right: RegionNode };

interface PlusRegion {
  kind: 'region';
  node: RegionNode;
}

interface PlusImage {
  kind: 'image';
  raster?: Raster;
  metafile?: { ref: PdfRef; width: number; height: number };
  width: number;
  height: number;
}

interface PlusFont {
  kind: 'font';
  em: number;
  unit: number;
  style: number;
  family: string;
}

interface PlusFormat {
  kind: 'format';
  flags: number;
  align: number;
  lineAlign: number;
  leading: number;
  trailing: number;
}

type PlusObject = { kind: 'brush'; brush: PlusBrush } | PlusPen | PlusPath | PlusRegion | PlusImage | PlusFont | PlusFormat;

interface SavedState {
  world: Mat;
  pageUnit: number;
  pageScale: number;
  clip: string[];
}

class Bytes {
  readonly v: DataView;
  at: number;
  constructor(
    readonly b: Uint8Array,
    start: number,
  ) {
    this.v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    this.at = start;
  }
  u8(): number {
    return this.b[this.at++];
  }
  u16(): number {
    const x = this.v.getUint16(this.at, true);
    this.at += 2;
    return x;
  }
  i16(): number {
    const x = this.v.getInt16(this.at, true);
    this.at += 2;
    return x;
  }
  u32(): number {
    const x = this.v.getUint32(this.at, true);
    this.at += 4;
    return x;
  }
  i32(): number {
    const x = this.v.getInt32(this.at, true);
    this.at += 4;
    return x;
  }
  f32(): number {
    const x = this.v.getFloat32(this.at, true);
    this.at += 4;
    return x;
  }
  matrix(): Mat {
    return [this.f32(), this.f32(), this.f32(), this.f32(), this.f32(), this.f32()];
  }
  rectF(): [number, number, number, number] {
    return [this.f32(), this.f32(), this.f32(), this.f32()];
  }
  rectAny(compressed: boolean): [number, number, number, number] {
    return compressed ? [this.i16(), this.i16(), this.i16(), this.i16()] : this.rectF();
  }
  /** One or two bytes: a sign-carrying seven or fifteen bits. */
  smallInt(): number {
    const first = this.u8();
    if (first & 0x80) {
      const second = this.u8();
      const v = ((first & 0x7f) << 8) | second;
      return v & 0x4000 ? v - 0x8000 : v;
    }
    return first & 0x40 ? first - 0x80 : first;
  }
  points(count: number, flags: { relative: boolean; compressed: boolean }): Array<[number, number]> {
    const out: Array<[number, number]> = [];
    let [x, y] = [0, 0];
    for (let i = 0; i < count; i++) {
      if (flags.relative) {
        x += this.smallInt();
        y += this.smallInt();
        out.push([x, y]);
      } else if (flags.compressed) out.push([this.i16(), this.i16()]);
      else out.push([this.f32(), this.f32()]);
    }
    return out;
  }
}

function readPath(r: Bytes): PathCommand[] {
  r.u32();
  const count = r.i32();
  const flags = r.u32();
  const points = r.points(count, { relative: !!(flags & 0x0800), compressed: !!(flags & 0x4000) });
  const types: number[] = [];
  if (flags & 0x1000) {
    while (types.length < count) {
      const a = r.u8();
      const t = r.u8();
      const run = a & 0x3f;
      for (let i = 0; i < run && types.length < count; i++) types.push(t);
      if (!run) break;
    }
  } else for (let i = 0; i < count; i++) types.push(r.u8());
  const out: PathCommand[] = [];
  for (let i = 0; i < count; i++) {
    const t = types[i] & 7;
    if (t === 0) out.push(['M', points[i][0], points[i][1]]);
    else if (t === 1) out.push(['L', points[i][0], points[i][1]]);
    else if (t === 3 && i + 2 < count) {
      out.push(['C', points[i][0], points[i][1], points[i + 1][0], points[i + 1][1], points[i + 2][0], points[i + 2][1]]);
      i += 2;
    }
    if (types[i] & 0x80) out.push(['Z']);
  }
  return out;
}

function readRegionNode(r: Bytes): RegionNode {
  const type = r.u32();
  switch (type) {
    case 0x10000000:
      return { op: 'rect', rect: r.rectF() };
    case 0x10000001: {
      const size = r.u32();
      const end = r.at + size;
      const path = readPath(r);
      r.at = end;
      return { op: 'path', path };
    }
    case 0x10000002:
      return { op: 'empty' };
    case 0x10000003:
      return { op: 'infinite' };
    default: {
      const left = readRegionNode(r);
      const right = readRegionNode(r);
      const op = type === 1 ? 'and' : type === 2 ? 'or' : type === 3 ? 'xor' : type === 4 ? 'exclude' : 'complement';
      return { op, left, right };
    }
  }
}

function stopsFromBlend(positions: number[], factors: number[], start: Argb, end: Argb): Stop[] {
  return positions.map((at, i) => ({
    at,
    color: { rgb: start.rgb.map((c, k) => c + (end.rgb[k] - c) * factors[i]) as Rgb, alpha: start.alpha + (end.alpha - start.alpha) * factors[i] },
  }));
}

function readBrush(r: Bytes, depth = 0): PlusBrush {
  r.u32();
  const type = r.u32();
  if (type === 0) return { kind: 'solid', color: argb(r.u32()) };
  if (type === 1) {
    const style = r.u32();
    return { kind: 'hatch', style, fore: argb(r.u32()), back: argb(r.u32()) };
  }
  if (type === 4) {
    const flags = r.u32();
    const wrap = r.i32();
    const rect = r.rectF();
    const [start, end] = [argb(r.u32()), argb(r.u32())];
    r.u32();
    r.u32();
    let transform = IDENTITY;
    if (flags & 2) transform = r.matrix();
    let stops: Stop[] = [{ at: 0, color: start }, { at: 1, color: end }];
    if (flags & 4) {
      const n = r.u32();
      const pos: number[] = [];
      for (let i = 0; i < n; i++) pos.push(r.f32());
      stops = pos.map((at) => ({ at, color: start }));
      for (let i = 0; i < n; i++) stops[i].color = argb(r.u32());
    } else if (flags & 8 || flags & 16) {
      const n = r.u32();
      const pos: number[] = [];
      const fac: number[] = [];
      for (let i = 0; i < n; i++) pos.push(r.f32());
      for (let i = 0; i < n; i++) fac.push(r.f32());
      stops = stopsFromBlend(pos, fac, start, end);
    }
    return { kind: 'linear', rect, stops, transform, wrap };
  }
  if (type === 3) {
    const flags = r.u32();
    r.i32();
    const centerColor = argb(r.u32());
    const center: [number, number] = [r.f32(), r.f32()];
    const n = r.u32();
    const surround: Argb[] = [];
    for (let i = 0; i < n; i++) surround.push(argb(r.u32()));
    let boundary: Array<[number, number]> = [];
    if (flags & 1) {
      const size = r.u32();
      const end = r.at + size;
      boundary = flatten(readPath(r));
      r.at = end;
    } else {
      const count = r.u32();
      boundary = r.points(count, { relative: false, compressed: false });
    }
    let transform = IDENTITY;
    if (flags & 2) transform = r.matrix();
    let stops: Stop[] | null = null;
    if (flags & 4) {
      const c = r.u32();
      const pos: number[] = [];
      for (let i = 0; i < c; i++) pos.push(r.f32());
      stops = pos.map((at) => ({ at, color: centerColor }));
      for (let i = 0; i < c; i++) stops[i].color = argb(r.u32());
    } else if (flags & 8) {
      const c = r.u32();
      const pos: number[] = [];
      const fac: number[] = [];
      for (let i = 0; i < c; i++) pos.push(r.f32());
      for (let i = 0; i < c; i++) fac.push(r.f32());
      // A factor of one is the center's color and zero that of the edge.
      stops = stopsFromBlend(pos, fac, surround[0] ?? centerColor, centerColor);
    }
    return { kind: 'path', center, centerColor, surround, boundary, stops, transform };
  }
  if (type === 2 && depth < 2) {
    const flags = r.u32();
    const wrap = r.i32();
    let transform = IDENTITY;
    if (flags & 2) transform = r.matrix();
    const image = readImage(r);
    return { kind: 'texture', image, transform, wrap };
  }
  return { kind: 'solid', color: { rgb: [0.5, 0.5, 0.5], alpha: 1 } };
}

function flatten(path: PathCommand[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let [cx, cy] = [0, 0];
  for (const c of path) {
    if (c[0] === 'M' || c[0] === 'L') {
      [cx, cy] = [c[1], c[2]];
      out.push([cx, cy]);
    } else if (c[0] === 'C') {
      for (let k = 1; k <= 8; k++) {
        const t = k / 8;
        const u = 1 - t;
        const x = u * u * u * cx + 3 * u * u * t * c[1] + 3 * u * t * t * c[3] + t * t * t * c[5];
        const y = u * u * u * cy + 3 * u * u * t * c[2] + 3 * u * t * t * c[4] + t * t * t * c[6];
        out.push([x, y]);
      }
      [cx, cy] = [c[5], c[6]];
    }
  }
  return out;
}

function readPen(r: Bytes): PlusPen {
  r.u32();
  r.u32();
  const flags = r.u32();
  const unit = r.u32();
  const width = r.f32();
  const pen: PlusPen = { kind: 'pen', width, unit, transform: IDENTITY, cap: 0, join: 0, miter: 10, style: 0, dashes: [], dashOffset: 0, startCap: 0, endCap: 0, brush: { kind: 'solid', color: { rgb: [0, 0, 0], alpha: 1 } } };
  if (flags & 1) pen.transform = r.matrix();
  if (flags & 2) pen.startCap = r.i32();
  if (flags & 4) pen.endCap = r.i32();
  if (flags & 8) pen.join = r.u32();
  if (flags & 0x10) pen.miter = r.f32();
  if (flags & 0x20) pen.style = r.i32();
  if (flags & 0x40) r.i32();
  if (flags & 0x80) pen.dashOffset = r.f32();
  if (flags & 0x100) {
    const n = r.u32();
    for (let i = 0; i < n; i++) pen.dashes.push(r.f32());
  }
  if (flags & 0x200) r.i32();
  if (flags & 0x400) {
    const n = r.u32();
    r.at += n * 4;
  }
  if (flags & 0x800) {
    const n = r.u32();
    r.at += n;
  }
  if (flags & 0x1000) {
    const n = r.u32();
    r.at += n;
  }
  pen.brush = readBrush(r);
  return pen;
}

function readImage(r: Bytes, doc?: FormCanvas): PlusImage | null {
  r.u32();
  const type = r.u32();
  if (type === 1) {
    const [w, h, stride, format, kind] = [r.i32(), r.i32(), r.i32(), r.u32(), r.u32()];
    const end = r.b.length;
    if (kind === 1) {
      const raw = r.b.subarray(r.at, end);
      if (sniffImage(raw) === 'unknown') return null;
      const raster = decodeImageFile(raw);
      return { kind: 'image', raster, width: raster.width, height: raster.height };
    }
    const depth = (format >> 8) & 0xff;
    if (w <= 0 || h <= 0 || w * h > 64_000_000) return null;
    const data = new Uint8Array(w * h * 3);
    const hasAlpha = format === 0x0026200a || format === 0x000e200b;
    const premultiplied = format === 0x000e200b;
    const alpha = hasAlpha ? new Uint8Array(w * h) : undefined;
    for (let y = 0; y < h; y++) {
      const row = r.at + y * stride;
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 3;
        if (depth === 32 || depth === 24) {
          const s = row + x * (depth >> 3);
          let [a, b, c] = [r.b[s + 2], r.b[s + 1], r.b[s]];
          if (alpha) {
            const al = r.b[s + 3];
            alpha[y * w + x] = al;
            if (premultiplied && al && al < 255) {
              a = Math.min(255, (a * 255) / al);
              b = Math.min(255, (b * 255) / al);
              c = Math.min(255, (c * 255) / al);
            }
          }
          data[i] = a;
          data[i + 1] = b;
          data[i + 2] = c;
        } else if (depth === 16) {
          const s = row + x * 2;
          const p = r.b[s] | (r.b[s + 1] << 8);
          const five = format === 0x00021005;
          data[i] = five ? ((p >> 10) & 31) * 8 : ((p >> 11) & 31) * 8;
          data[i + 1] = five ? ((p >> 5) & 31) * 8 : ((p >> 5) & 63) * 4;
          data[i + 2] = (p & 31) * 8;
        } else return null;
      }
    }
    return { kind: 'image', raster: { width: w, height: h, components: 3, bpc: 8, data, alpha }, width: w, height: h };
  }
  if (type === 2 && doc) {
    r.u32();
    const size = r.u32();
    const raw = r.b.subarray(r.at, r.at + size);
    if (!sniffMetafile(raw)) return null;
    const m = metafileToForm(doc.doc, raw);
    return m ? { kind: 'image', metafile: { ref: m.ref, width: m.width, height: m.height }, width: m.width, height: m.height } : null;
  }
  return null;
}

// ------------------------------------------------------------------ playing

class PlusPlayer {
  readonly objects: Array<PlusObject | undefined> = [];
  private pending = new Map<number, { type: number; total: number; parts: Uint8Array[] }>();
  world: Mat;
  pageUnit = 2;
  pageScale = 1;
  clip: string[] = [];
  dpi: [number, number] = [96, 96];
  private readonly saved = new Map<number, SavedState>();
  private readonly toPicture: Mat;
  private readonly fonts = new Map<string, FontHandle>();
  private readonly canvas: FormCanvas;
  private ended = false;

  constructor(readonly gdi: GdiPlayer) {
    this.canvas = gdi.canvas;
    this.toPicture = gdi.toPicture;
    this.world = IDENTITY;
  }

  private unitToPixels(unit: number, axis: 0 | 1): number {
    const dpi = this.dpi[axis];
    switch (unit) {
      case 3:
        return dpi / 72;
      case 4:
        return dpi;
      case 5:
        return dpi / 300;
      case 6:
        return dpi / 25.4;
      default:
        return 1;
    }
  }

  /** The reference device's pixels are the same ones the older records use. Its stated resolution only converts units. */
  setDpi(x: number, y: number): void {
    if (x > 0 && y > 0) this.dpi = [x, y];
  }

  private pageMatrix(): Mat {
    const sx = this.unitToPixels(this.pageUnit, 0) * this.pageScale;
    const sy = this.unitToPixels(this.pageUnit, 1) * this.pageScale;
    return [sx, 0, 0, sy, 0, 0];
  }

  private ctm(): Mat {
    return multiply(multiply(this.world, this.pageMatrix()), this.toPicture);
  }

  private solidOps(color: Argb, stroke: boolean): string {
    const gs = color.alpha < 1 ? `/${this.canvas.graphicsState(stroke ? { CA: color.alpha } : { ca: color.alpha })} gs ` : '';
    return `${gs}${color.rgb.map(fmt).join(' ')} ${stroke ? 'RG' : 'rg'} `;
  }

  private stopsFunction(stops: Stop[]): PdfDict {
    const sorted = [...stops].sort((a, b) => a.at - b.at);
    if (sorted[0].at > 0) sorted.unshift({ at: 0, color: sorted[0].color });
    if (sorted[sorted.length - 1].at < 1) sorted.push({ at: 1, color: sorted[sorted.length - 1].color });
    const pieces = sorted.slice(1).map((s, i) => new PdfDict({ FunctionType: 2, Domain: [0, 1], N: 1, C0: sorted[i].color.rgb as number[], C1: s.color.rgb as number[] }));
    if (pieces.length === 1) return pieces[0];
    return new PdfDict({
      FunctionType: 3,
      Domain: [0, 1],
      Functions: pieces,
      Bounds: sorted.slice(1, -1).map((s) => s.at),
      Encode: pieces.flatMap(() => [0, 1]),
    });
  }

  /** A brush as color operators, given the world it is seen through. */
  private brushOps(brush: PlusBrush, stroke: boolean): string | null {
    const prefix = stroke ? '/Pattern CS' : '/Pattern cs';
    const set = stroke ? 'SCN' : 'scn';
    switch (brush.kind) {
      case 'solid':
        return brush.color.alpha === 0 ? null : this.solidOps(brush.color, stroke);
      case 'hatch': {
        // Fifty-odd hatch patterns, whose fine texture reads at this size as the mix of two colors.
        const share = hatchShare(brush.style);
        const color: Argb = { rgb: brush.fore.rgb.map((c, k) => c * share + brush.back.rgb[k] * (1 - share)) as Rgb, alpha: brush.fore.alpha * share + brush.back.alpha * (1 - share) };
        return this.solidOps(color, stroke);
      }
      case 'linear': {
        const [x, y, w] = brush.rect;
        const alpha = brush.stops.reduce((a, s) => a + s.color.alpha, 0) / brush.stops.length;
        const shading = new PdfDict({ ShadingType: 2, ColorSpace: N('DeviceRGB'), Coords: [x, y, x + w, y], Function: this.stopsFunction(brush.stops), Extend: [true, true] });
        const m = multiply(brush.transform, this.ctm());
        const ref = this.canvas.doc.alloc(new PdfDict({ Type: N('Pattern'), PatternType: 2, Shading: shading, Matrix: [...m] }));
        const gs = alpha < 0.999 ? `/${this.canvas.graphicsState(stroke ? { CA: alpha } : { ca: alpha })} gs ` : '';
        return `${gs}${prefix} /${this.canvas.pattern(ref)} ${set} `;
      }
      case 'path': {
        const ref = this.pathGradient(brush);
        if (!ref) return null;
        const d = new PdfDict({ Type: N('Pattern'), PatternType: 2, Shading: ref, Matrix: [1, 0, 0, 1, 0, 0] });
        return `${prefix} /${this.canvas.pattern(this.canvas.doc.alloc(d))} ${set} `;
      }
      case 'texture': {
        const raster = brush.image?.raster;
        if (!raster) return null;
        const [w, h] = [raster.width, raster.height];
        const pic = imageXObjectFromRaster(this.canvas.doc, raster);
        const d = new PdfDict({
          Type: N('Pattern'),
          PatternType: 1,
          PaintType: 1,
          TilingType: 1,
          BBox: [0, 0, w, h],
          XStep: w,
          YStep: h,
          Matrix: [...multiply(brush.transform, this.ctm())],
          Resources: new PdfDict({ XObject: new PdfDict({ I: pic }) }),
        });
        const ref = this.canvas.doc.alloc(newStream(new TextEncoder().encode(`q ${w} 0 0 ${-h} 0 ${h} cm /I Do Q`), d));
        return `${prefix} /${this.canvas.pattern(ref)} ${set} `;
      }
      default:
        return null;
    }
  }

  /** Fans triangles from a center to its boundary, ring by ring where colors are given between them. */
  private pathGradient(brush: Extract<PlusBrush, { kind: 'path' }>): PdfRef | null {
    const m = multiply(brush.transform, this.ctm());
    const edge = brush.boundary.map((p) => apply(m, p[0], p[1]));
    if (edge.length < 3) return null;
    const center = apply(m, brush.center[0], brush.center[1]);
    const colorAt = (i: number): Rgb => (brush.surround[i % Math.max(1, brush.surround.length)] ?? brush.surround[brush.surround.length - 1] ?? brush.centerColor).rgb;
    const stops = brush.stops ? [...brush.stops].sort((a, b) => a.at - b.at) : null;
    const triangles: Array<Array<{ x: number; y: number; rgb: Rgb }>> = [];
    const ringAt = (t: number, p: [number, number]): [number, number] => [p[0] + (center[0] - p[0]) * t, p[1] + (center[1] - p[1]) * t];
    const levels = stops ? stops.map((s) => s.at) : [0, 1];
    for (let i = 0; i < edge.length; i++) {
      const j = (i + 1) % edge.length;
      const edgeColor = (k: number): Rgb => (stops ? stops[0].color.rgb : colorAt(k));
      const [a, b] = [ringAt(0, edge[i]), ringAt(0, edge[j])];
      const [e, f] = [ringAt(-0.05, edge[i]), ringAt(-0.05, edge[j])];
      triangles.push([{ x: a[0], y: a[1], rgb: edgeColor(i) }, { x: b[0], y: b[1], rgb: edgeColor(j) }, { x: f[0], y: f[1], rgb: edgeColor(j) }]);
      triangles.push([{ x: a[0], y: a[1], rgb: edgeColor(i) }, { x: f[0], y: f[1], rgb: edgeColor(j) }, { x: e[0], y: e[1], rgb: edgeColor(i) }]);
    }
    for (let n = 0; n + 1 < levels.length; n++) {
      const [t0, t1] = [levels[n], levels[n + 1]];
      for (let i = 0; i < edge.length; i++) {
        const j = (i + 1) % edge.length;
        const c = (k: number, t: number, lvl: number): Rgb => (stops ? stops[lvl].color.rgb : t === 0 ? colorAt(k) : brush.centerColor.rgb);
        const [a, b] = [ringAt(t0, edge[i]), ringAt(t0, edge[j])];
        const [e, f] = [ringAt(t1, edge[i]), ringAt(t1, edge[j])];
        triangles.push([{ x: a[0], y: a[1], rgb: c(i, t0, n) }, { x: b[0], y: b[1], rgb: c(j, t0, n) }, { x: f[0], y: f[1], rgb: c(j, t1, n + 1) }]);
        if (t1 < 1) triangles.push([{ x: a[0], y: a[1], rgb: c(i, t0, n) }, { x: f[0], y: f[1], rgb: c(j, t1, n + 1) }, { x: e[0], y: e[1], rgb: c(i, t1, n + 1) }]);
      }
    }
    return meshShading(this.canvas.doc, triangles);
  }

  private brushFrom(flags: number, id: number): PlusBrush | null {
    if (flags & 0x8000) return { kind: 'solid', color: argb(id) };
    const o = this.objects[id & 0xff];
    return o?.kind === 'brush' ? o.brush : null;
  }

  private syncClip(): void {
    this.canvas.setClip(this.clip.join(' '));
  }

  private fill(path: PathCommand[], brush: PlusBrush | null, rule: 'f' | 'f*' = 'f*'): void {
    if (!brush) return;
    const setup = this.brushOps(brush, false);
    if (!setup) return;
    this.syncClip();
    this.canvas.push(`q ${setup}${pathOps(transformPath(path, this.ctm()))}${rule} Q`);
  }

  private stroke(path: PathCommand[], penId: number): void {
    const o = this.objects[penId & 0xff];
    if (o?.kind !== 'pen') return;
    const setup = this.brushOps(o.brush, true);
    if (!setup) return;
    this.syncClip();
    const m = this.ctm();
    const scale = scaleOf(m);
    const device = scaleOf(this.toPicture);
    // A width of zero is the thinnest line the device can show. Others follow the pen's unit.
    let width: number;
    if (!o.width) width = device;
    else if (o.unit === 0 || o.unit === 1) width = o.width * scale;
    else width = o.width * this.unitToPixels(o.unit, 0) * scaleOf(this.world) * device;
    const cap = o.endCap === 2 ? 1 : o.endCap === 1 ? 2 : 0;
    const join = o.join === 2 ? 1 : o.join === 1 ? 2 : 0;
    let dash = '';
    const unit = o.width ? width : device;
    const named: Record<number, number[]> = { 1: [3, 1], 2: [1, 1], 3: [3, 1, 1, 1], 4: [3, 1, 1, 1, 1, 1], 5: o.dashes };
    const pattern = named[o.style];
    if (pattern?.length) dash = `[${pattern.map((v) => fmt(v * unit)).join(' ')}] ${fmt(o.dashOffset * unit)} d `;
    const miter = join === 0 ? `${fmt(Math.max(1, o.miter))} M ` : '';
    const device_path = transformPath(path, m);
    this.canvas.push(`q ${setup}${fmt(width)} w ${cap} J ${join} j ${miter}${dash}${pathOps(device_path)}S Q`);
    this.anchors(device_path, o, setup, width);
  }

  /** The named line ends that draw a shape of their own, such as an arrow. */
  private anchors(path: PathCommand[], pen: PlusPen, setup: string, width: number): void {
    const points = flatten(path);
    if (points.length < 2) return;
    const fillSetup = setup.replace(/\bRG\b/, 'rg').replace(/\/Pattern CS/, '/Pattern cs').replace(/\bSCN\b/, 'scn');
    const end = (cap: number, tip: [number, number], back: [number, number]): void => {
      if (cap < 0x10 || cap > 0x14) return;
      const dir = Math.atan2(tip[1] - back[1], tip[0] - back[0]);
      const [ux, uy] = [Math.cos(dir), Math.sin(dir)];
      const size = Math.max(width * 2, 1);
      let shape: PathCommand[];
      if (cap === 0x14) {
        shape = [['M', tip[0] + ux * size, tip[1] + uy * size], ['L', tip[0] - uy * size, tip[1] + ux * size], ['L', tip[0] + uy * size, tip[1] - ux * size], ['Z']];
      } else if (cap === 0x13) {
        shape = [['M', tip[0] + ux * size, tip[1] + uy * size], ['L', tip[0] - uy * size, tip[1] + ux * size], ['L', tip[0] - ux * size, tip[1] - uy * size], ['L', tip[0] + uy * size, tip[1] - ux * size], ['Z']];
      } else if (cap === 0x12) {
        shape = ellipsePath(tip[0], tip[1], size, size);
      } else {
        shape = [['M', tip[0] - size, tip[1] - size], ['L', tip[0] + size, tip[1] - size], ['L', tip[0] + size, tip[1] + size], ['L', tip[0] - size, tip[1] + size], ['Z']];
      }
      this.canvas.push(`q ${fillSetup}${pathOps(shape)}f Q`);
    };
    end(pen.startCap, points[0], points[1]);
    end(pen.endCap, points[points.length - 1], points[points.length - 2]);
  }

  private combine(ops: string, mode: number): void {
    if (mode === 0) this.clip = [ops];
    else if (mode === 1) this.clip = [...this.clip, ops];
    else if (mode === 4 || mode === 5) {
      // Taking a shape away is the same as clipping to everything else, by the even-odd rule.
      const outer = '-100000 -100000 200000 200000 re ';
      this.clip = [...this.clip, `${outer}${ops.replace(/W\*? n$/, 'W* n')}`];
    } else {
      this.gdi.notes.add('A clip made by adding shapes together was simplified.');
      this.clip = [ops];
    }
  }

  private regionOps(node: RegionNode): string | null {
    const m = this.ctm();
    switch (node.op) {
      case 'rect': {
        const [x, y, w, h] = node.rect;
        return `${pathOps(transformPath([['M', x, y], ['L', x + w, y], ['L', x + w, y + h], ['L', x, y + h], ['Z']], m))}W n`;
      }
      case 'path':
        return `${pathOps(transformPath(node.path, m))}W n`;
      case 'empty':
        return '0 0 0 0 re W n';
      case 'infinite':
        return null;
      case 'and': {
        const [a, b] = [this.regionOps(node.left), this.regionOps(node.right)];
        return [a, b].filter(Boolean).join(' ') || null;
      }
      case 'or': {
        const [a, b] = [this.regionOps(node.left), this.regionOps(node.right)];
        if (a === null || b === null) return null;
        return `${a.replace(/W n$/, '')}${b}`;
      }
      case 'exclude':
      case 'complement': {
        const [keep, cut] = node.op === 'exclude' ? [node.left, node.right] : [node.right, node.left];
        const [a, b] = [this.regionOps(keep), this.regionOps(cut)];
        if (b === null) return '0 0 0 0 re W n';
        const removed = `-100000 -100000 200000 200000 re ${b.replace(/W n$/, 'W* n')}`;
        return a ? `${a} ${removed}` : removed;
      }
      default:
        return this.regionOps(node.left);
    }
  }

  private pathOfRegion(node: RegionNode): PathCommand[] {
    switch (node.op) {
      case 'rect': {
        const [x, y, w, h] = node.rect;
        return [['M', x, y], ['L', x + w, y], ['L', x + w, y + h], ['L', x, y + h], ['Z']];
      }
      case 'path':
        return node.path;
      case 'empty':
      case 'infinite':
        return [];
      default:
        return [...this.pathOfRegion(node.left), ...this.pathOfRegion(node.right)];
    }
  }

  private fontOf(font: PlusFont, text: string): FontHandle {
    const opts = { bold: !!(font.style & 1), italic: !!(font.style & 2) };
    const key = `${font.family}|${opts.bold}|${opts.italic}`;
    const known = this.fonts.get(key);
    if (known && known.canDisplay(text)) return known;
    const f = fontsOf(this.canvas.doc).forFamily(font.family || 'Arial', text, opts);
    this.fonts.set(key, f);
    return f;
  }

  /** Size of a font's em, in the world's own units. */
  private emWorld(font: PlusFont): number {
    if (font.unit === 0) return font.em;
    const page = this.pageMatrix();
    return (font.em * this.unitToPixels(font.unit, 1)) / (Math.abs(page[3]) || 1);
  }

  private drawString(font: PlusFont, brush: PlusBrush, text: string, rect: [number, number, number, number], format: PlusFormat | undefined): void {
    const setup = this.brushOps(brush, false);
    if (!setup || !text) return;
    const handle = this.fontOf(font, text);
    const em = this.emWorld(font);
    const metrics = handle.lineMetrics ?? { ascent: handle.ascent, descent: Math.abs(handle.descent), gap: 0 };
    const [asc, desc, gap] = [metrics.ascent / 1000, Math.abs(metrics.descent) / 1000, metrics.gap / 1000];
    const lineHeight = (asc + desc + gap) * em;
    const [x, y, w, h] = rect;
    const leading = (format ? format.leading : 1 / 6) * em;
    const trailing = (format ? format.trailing : 1 / 6) * em;
    const noWrap = !!((format?.flags ?? 0) & 0x1000) || w <= 0;
    const avail = w - leading - trailing;
    const lines: string[] = [];
    for (const para of text.split(/\r\n|\r|\n/)) {
      if (noWrap) {
        lines.push(para);
        continue;
      }
      let line = '';
      for (const word of para.split(/(?<=\s)/)) {
        if (line && handle.widthOf((line + word).trimEnd(), em) > avail) {
          lines.push(line.trimEnd());
          line = word;
        } else line += word;
      }
      lines.push(line.trimEnd());
    }
    const block = lines.length * lineHeight;
    const align = format?.align ?? 0;
    const lineAlign = format?.lineAlign ?? 0;
    let top = y;
    if (h > 0 && lineAlign === 1) top = y + (h - block) / 2;
    else if (h > 0 && lineAlign === 2) top = y + h - block;
    const m = this.ctm();
    this.syncClip();
    const name = this.canvas.font(handle);
    const ops: string[] = [];
    // A layout rectangle clips what falls outside it, unless the format says not to.
    const clip = w > 0 && h > 0 && !((format?.flags ?? 0) & 0x4000) ? `${pathOps(transformPath(this.rectPath(rect), m))}W n ` : '';
    lines.forEach((line, i) => {
      if (!line) return;
      const width = handle.widthOf(line, em);
      let start = x + leading;
      if (w > 0) {
        if (align === 1) start = x + leading + (avail - width) / 2;
        else if (align === 2) start = x + w - trailing - width;
      } else if (align === 1) start = x - width / 2;
      else if (align === 2) start = x - width;
      const base = top + i * lineHeight + asc * em;
      const tm: Mat = [m[0] * em, m[1] * em, -m[2] * em, -m[3] * em, ...apply(m, start, base)];
      ops.push(`BT /${name} 1 Tf ${tm.map(fmt).join(' ')} Tm ${hexString(handle.encodeString(line))} Tj ET`);
    });
    this.canvas.push(`q ${clip}${setup}${ops.join(' ')} Q`);
  }

  private drawDriverString(font: PlusFont, brush: PlusBrush, glyphs: number[], positions: Array<[number, number]>, options: number, transform: Mat | null): void {
    const setup = this.brushOps(brush, false);
    if (!setup || !glyphs.length) return;
    let text: string;
    if (options & 1) text = String.fromCharCode(...glyphs);
    else {
      const handle = fontsOf(this.canvas.doc).forFamily(font.family || 'Arial', 'A', { bold: !!(font.style & 1), italic: !!(font.style & 2) });
      const found = handle.textForGlyphs?.(glyphs);
      if (found === null || found === undefined) {
        this.gdi.notes.add('Some text in a metafile picture is stored as glyph numbers for a font that is not here.');
        return;
      }
      text = found;
    }
    const handle = this.fontOf(font, text);
    const em = this.emWorld(font);
    const base = transform ? multiply(transform, this.ctm()) : this.ctm();
    this.syncClip();
    const name = this.canvas.font(handle);
    const chars = [...text];
    let ops = '';
    if (options & 4) {
      const tm: Mat = [base[0] * em, base[1] * em, -base[2] * em, -base[3] * em, ...apply(base, positions[0][0], positions[0][1])];
      ops = `BT /${name} 1 Tf ${tm.map(fmt).join(' ')} Tm ${hexString(handle.encodeString(text))} Tj ET`;
    } else {
      chars.forEach((c, i) => {
        const p = positions[i];
        if (!p) return;
        const tm: Mat = [base[0] * em, base[1] * em, -base[2] * em, -base[3] * em, ...apply(base, p[0], p[1])];
        ops += `BT /${name} 1 Tf ${tm.map(fmt).join(' ')} Tm ${hexString(handle.encodeString(c))} Tj ET `;
      });
    }
    this.canvas.push(`q ${setup}${ops} Q`);
  }

  private drawImage(image: PlusImage, src: [number, number, number, number], tl: [number, number], tr: [number, number], bl: [number, number]): void {
    const m = this.ctm();
    const [ax, ay] = apply(m, tl[0], tl[1]);
    const [bx, by] = apply(m, tr[0], tr[1]);
    const [cx, cy] = apply(m, bl[0], bl[1]);
    this.syncClip();
    let ref: PdfRef;
    if (image.metafile) ref = image.metafile.ref;
    else if (image.raster) {
      const crop = cropRaster(image.raster, Math.round(src[0]), Math.round(src[1]), Math.round(src[2]), Math.round(src[3]));
      ref = imageXObjectFromRaster(this.canvas.doc, crop);
    } else return;
    const name = this.canvas.xobject(ref);
    this.canvas.push(`q ${fmt(bx - ax)} ${fmt(by - ay)} ${fmt(ax - cx)} ${fmt(ay - cy)} ${fmt(cx)} ${fmt(cy)} cm /${name} Do Q`);
  }

  private addObject(id: number, type: number, data: Uint8Array): void {
    const r = new Bytes(data, 0);
    switch (type) {
      case 1:
        this.objects[id] = { kind: 'brush', brush: readBrush(r) };
        break;
      case 2:
        this.objects[id] = readPen(r);
        break;
      case 3:
        this.objects[id] = { kind: 'path', commands: readPath(r) };
        break;
      case 4: {
        r.u32();
        r.u32();
        this.objects[id] = { kind: 'region', node: readRegionNode(r) };
        break;
      }
      case 5: {
        const image = readImage(r, this.canvas);
        this.objects[id] = image ?? undefined;
        if (!image) this.gdi.notes.add('A picture inside a metafile could not be read.');
        break;
      }
      case 6: {
        r.u32();
        const em = r.f32();
        const unit = r.u32();
        const style = r.i32();
        r.u32();
        const len = r.u32();
        const family = new TextDecoder('utf-16le').decode(data.subarray(r.at, r.at + len * 2));
        this.objects[id] = { kind: 'font', em, unit, style, family };
        break;
      }
      case 7: {
        r.u32();
        const flags = r.u32();
        r.u32();
        const align = r.u32();
        const lineAlign = r.u32();
        r.u32();
        r.u32();
        r.f32();
        r.i32();
        const leading = r.f32();
        const trailing = r.f32();
        this.objects[id] = { kind: 'format', flags, align, lineAlign, leading, trailing };
        break;
      }
      default:
        break;
    }
  }

  private rectPath(r: [number, number, number, number]): PathCommand[] {
    const [x, y, w, h] = r;
    return [['M', x, y], ['L', x + w, y], ['L', x + w, y + h], ['L', x, y + h], ['Z']];
  }

  private piePath(rect: [number, number, number, number], start: number, sweep: number, pie: boolean): PathCommand[] {
    const [x, y, w, h] = rect;
    const [cx, cy, rx, ry] = [x + w / 2, y + h / 2, w / 2, h / 2];
    // Angles measure along the circle's own stretch, as ellipse parameters do not.
    const param = (deg: number): number => (Math.atan2(rx * Math.sin((deg * Math.PI) / 180), ry * Math.cos((deg * Math.PI) / 180)) * 180) / Math.PI;
    const a = param(start);
    let span = param(start + sweep) - a;
    if (sweep > 0 && span <= 0) span += 360;
    if (sweep < 0 && span >= 0) span -= 360;
    if (Math.abs(sweep) >= 360) span = sweep > 0 ? 360 : -360;
    const startPoint: [number, number] = [cx + rx * Math.cos((a * Math.PI) / 180), cy + ry * Math.sin((a * Math.PI) / 180)];
    const arc = arcTo(cx, cy, rx, ry, a, span);
    if (pie) return [['M', cx, cy], ['L', startPoint[0], startPoint[1]], ...arc, ['Z']];
    return [['M', startPoint[0], startPoint[1]], ...arc];
  }

  private curve(points: Array<[number, number]>, tension: number, closed: boolean): PathCommand[] {
    if (points.length < 2) return [];
    const t = tension / 3;
    const at = (i: number): [number, number] => (closed ? points[(i + points.length) % points.length] : points[Math.max(0, Math.min(points.length - 1, i))]);
    const out: PathCommand[] = [['M', points[0][0], points[0][1]]];
    const last = closed ? points.length : points.length - 1;
    for (let i = 0; i < last; i++) {
      const [p0, p1, p2, p3] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
      out.push(['C', p1[0] + (p2[0] - p0[0]) * t, p1[1] + (p2[1] - p0[1]) * t, p2[0] - (p3[0] - p1[0]) * t, p2[1] - (p3[1] - p1[1]) * t, p2[0], p2[1]]);
    }
    if (closed) out.push(['Z']);
    return out;
  }

  /** Plays one comment's worth of records. True when the ordinary records after it are only a second copy. */
  play(data: Uint8Array): boolean {
    let at = 0;
    let useGdi = false;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    while (at + 12 <= data.length && !this.ended) {
      const type = view.getUint16(at, true);
      const flags = view.getUint16(at + 2, true);
      const size = view.getUint32(at + 4, true);
      const dataSize = view.getUint32(at + 8, true);
      if (size < 12 || at + size > data.length) break;
      useGdi = type === 0x4004;
      try {
        this.record(type, flags, data.subarray(at + 12, at + 12 + dataSize));
      } catch {
        this.gdi.notes.add('Parts of a metafile picture could not be read.');
      }
      at += size;
    }
    return !useGdi;
  }

  private record(type: number, flags: number, data: Uint8Array): void {
    const r = new Bytes(data, 0);
    const id = flags & 0xff;
    const compressed = !!(flags & 0x4000);
    const relative = !!(flags & 0x0800);
    switch (type) {
      case 0x4001: {
        r.u32();
        r.u32();
        this.setDpi(r.u32(), r.u32());
        break;
      }
      case 0x4002:
        this.ended = true;
        break;
      case 0x4008: {
        const objectType = (flags >> 8) & 0x7f;
        if (flags & 0x8000) {
          const total = r.u32();
          const part = data.subarray(4);
          let p = this.pending.get(id);
          if (!p) {
            p = { type: objectType, total, parts: [] };
            this.pending.set(id, p);
          }
          p.parts.push(part);
          const have = p.parts.reduce((a, b) => a + b.length, 0);
          if (have >= total) {
            const whole = new Uint8Array(have);
            let q = 0;
            for (const piece of p.parts) {
              whole.set(piece, q);
              q += piece.length;
            }
            this.pending.delete(id);
            this.addObject(id, objectType, whole);
          }
        } else {
          const p = this.pending.get(id);
          if (p) {
            // The last piece of an object in parts comes without the continue flag.
            p.parts.push(data);
            const have = p.parts.reduce((a, b) => a + b.length, 0);
            const whole = new Uint8Array(have);
            let q = 0;
            for (const piece of p.parts) {
              whole.set(piece, q);
              q += piece.length;
            }
            this.pending.delete(id);
            this.addObject(id, objectType, whole);
          } else this.addObject(id, objectType, data);
        }
        break;
      }
      case 0x4009: {
        const color = argb(r.u32());
        this.canvas.setClip('');
        const [w, h] = [this.canvas.width, this.canvas.height];
        this.canvas.push(`q ${this.solidOps(color, false)}0 0 ${fmt(w)} ${fmt(h)} re f Q`);
        break;
      }
      case 0x400a: {
        const brush = this.brushFrom(flags, r.u32());
        const count = r.u32();
        const path: PathCommand[] = [];
        for (let i = 0; i < count; i++) path.push(...this.rectPath(r.rectAny(compressed)));
        this.fill(path, brush, 'f');
        break;
      }
      case 0x400b: {
        const count = r.u32();
        const path: PathCommand[] = [];
        for (let i = 0; i < count; i++) path.push(...this.rectPath(r.rectAny(compressed)));
        this.stroke(path, id);
        break;
      }
      case 0x400c: {
        const brush = this.brushFrom(flags, r.u32());
        const count = r.u32();
        const pts = r.points(count, { relative, compressed });
        this.fill([...pts.map(([x, y], i): PathCommand => [i ? 'L' : 'M', x, y]), ['Z']], brush);
        break;
      }
      case 0x400d: {
        const count = r.u32();
        const pts = r.points(count, { relative, compressed });
        const path: PathCommand[] = pts.map(([x, y], i): PathCommand => [i ? 'L' : 'M', x, y]);
        if (flags & 0x2000) path.push(['Z']);
        this.stroke(path, id);
        break;
      }
      case 0x400e: {
        const brush = this.brushFrom(flags, r.u32());
        const [x, y, w, h] = r.rectAny(compressed);
        this.fill(ellipsePath(x + w / 2, y + h / 2, w / 2, h / 2), brush);
        break;
      }
      case 0x400f: {
        const [x, y, w, h] = r.rectAny(compressed);
        this.stroke(ellipsePath(x + w / 2, y + h / 2, w / 2, h / 2), id);
        break;
      }
      case 0x4010: {
        const brush = this.brushFrom(flags, r.u32());
        const [start, sweep] = [r.f32(), r.f32()];
        this.fill(this.piePath(r.rectAny(compressed), start, sweep, true), brush);
        break;
      }
      case 0x4011:
      case 0x4012: {
        const [start, sweep] = [r.f32(), r.f32()];
        this.stroke(this.piePath(r.rectAny(compressed), start, sweep, type === 0x4011), id);
        break;
      }
      case 0x4013: {
        const o = this.objects[id];
        const brush = this.brushFrom(flags, r.u32());
        if (o?.kind === 'region') this.fill(this.pathOfRegion(o.node), brush, 'f');
        break;
      }
      case 0x4014: {
        const o = this.objects[id];
        const brush = this.brushFrom(flags, r.u32());
        if (o?.kind === 'path') this.fill(o.commands, brush);
        break;
      }
      case 0x4015: {
        const o = this.objects[id];
        const pen = r.u32();
        if (o?.kind === 'path') this.stroke(o.commands, pen);
        break;
      }
      case 0x4016: {
        const brush = this.brushFrom(flags, r.u32());
        const tension = r.f32();
        const count = r.u32();
        this.fill(this.curve(r.points(count, { relative, compressed }), tension, true), brush, flags & 0x2000 ? 'f' : 'f*');
        break;
      }
      case 0x4017: {
        const tension = r.f32();
        const count = r.u32();
        this.stroke(this.curve(r.points(count, { relative, compressed }), tension, true), id);
        break;
      }
      case 0x4018: {
        const tension = r.f32();
        const offset = r.u32();
        const segments = r.u32();
        const count = r.u32();
        const pts = r.points(count, { relative: false, compressed });
        this.stroke(this.curve(pts.slice(offset, offset + segments + 1), tension, false), id);
        break;
      }
      case 0x4019: {
        const count = r.u32();
        const pts = r.points(count, { relative, compressed });
        const path: PathCommand[] = [];
        if (pts.length) path.push(['M', pts[0][0], pts[0][1]]);
        for (let i = 1; i + 2 < pts.length; i += 3) path.push(['C', pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], pts[i + 2][0], pts[i + 2][1]]);
        this.stroke(path, id);
        break;
      }
      case 0x401a: {
        const o = this.objects[id];
        r.u32();
        r.i32();
        const src = r.rectF();
        const [x, y, w, h] = r.rectAny(compressed);
        if (o?.kind === 'image') this.drawImage(o, src, [x, y], [x + w, y], [x, y + h]);
        break;
      }
      case 0x401b: {
        const o = this.objects[id];
        r.u32();
        r.i32();
        const src = r.rectF();
        const count = r.u32();
        const pts = r.points(count, { relative, compressed });
        if (o?.kind === 'image' && pts.length >= 3) this.drawImage(o, src, pts[0], pts[1], pts[2]);
        break;
      }
      case 0x401c: {
        const brush = this.brushFrom(flags, r.u32());
        const format = this.objects[r.u32() & 0xff];
        const len = r.u32();
        const rect = r.rectF();
        const text = new TextDecoder('utf-16le').decode(data.subarray(r.at, r.at + len * 2));
        const font = this.objects[id];
        if (font?.kind === 'font' && brush) this.drawString(font, brush, text, rect, format?.kind === 'format' ? format : undefined);
        break;
      }
      case 0x4025:
        this.saved.set(r.u32(), this.state());
        break;
      case 0x4026: {
        const s = this.saved.get(r.u32());
        if (s) this.restore(s);
        break;
      }
      case 0x4027: {
        const dest = r.rectF();
        const src = r.rectF();
        const index = r.u32();
        this.saved.set(index, this.state());
        const unit = flags & 0xff;
        const u = this.unitToPixels(unit, 0) / (this.unitToPixels(this.pageUnit, 0) * this.pageScale || 1);
        const [sx, sy] = [src[2] ? (dest[2] / src[2]) * u : 1, src[3] ? (dest[3] / src[3]) * u : 1];
        this.world = multiply([sx, 0, 0, sy, dest[0] - src[0] * sx, dest[1] - src[1] * sy], this.world);
        break;
      }
      case 0x4028:
        this.saved.set(r.u32(), this.state());
        break;
      case 0x4029: {
        const s = this.saved.get(r.u32());
        if (s) this.restore(s);
        break;
      }
      case 0x402a:
        this.world = r.matrix();
        break;
      case 0x402b:
        this.world = IDENTITY;
        break;
      case 0x402c:
        this.transform(r.matrix(), flags);
        break;
      case 0x402d: {
        const [x, y] = [r.f32(), r.f32()];
        this.transform([1, 0, 0, 1, x, y], flags);
        break;
      }
      case 0x402e: {
        const [x, y] = [r.f32(), r.f32()];
        this.transform([x, 0, 0, y, 0, 0], flags);
        break;
      }
      case 0x402f: {
        const a = (r.f32() * Math.PI) / 180;
        this.transform([Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0], flags);
        break;
      }
      case 0x4030:
        this.pageUnit = flags & 0xff;
        this.pageScale = r.f32() || 1;
        break;
      case 0x4031:
        this.clip = [];
        break;
      case 0x4032: {
        const rect = r.rectF();
        this.combine(`${pathOps(transformPath(this.rectPath(rect), this.ctm()))}W n`, (flags >> 8) & 15);
        break;
      }
      case 0x4033: {
        const o = this.objects[id];
        if (o?.kind === 'path') this.combine(`${pathOps(transformPath(o.commands, this.ctm()))}W n`, (flags >> 8) & 15);
        break;
      }
      case 0x4034: {
        const o = this.objects[id];
        if (o?.kind === 'region') {
          const ops = this.regionOps(o.node);
          const mode = (flags >> 8) & 15;
          if (ops) this.combine(ops, mode);
          else if (mode === 0) this.clip = [];
        }
        break;
      }
      case 0x4036: {
        const brush = this.brushFrom(flags, r.u32());
        const options = r.u32();
        const hasMatrix = r.u32();
        const count = r.u32();
        const glyphs: number[] = [];
        for (let i = 0; i < count; i++) glyphs.push(r.u16());
        const positions = r.points(options & 4 ? 1 : count, { relative: false, compressed: false });
        const matrix = hasMatrix ? r.matrix() : null;
        const font = this.objects[id];
        if (font?.kind === 'font' && brush) this.drawDriverString(font, brush, glyphs, positions, options, matrix);
        break;
      }
      case 0x4037: {
        const o = this.objects[id];
        const brush = this.brushFrom(flags, r.u32());
        const pen = r.u32();
        if (o?.kind === 'path') {
          this.fill(o.commands, brush);
          this.stroke(o.commands, pen);
        }
        break;
      }
      default:
        break;
    }
  }

  private transform(m: Mat, flags: number): void {
    this.world = flags & 0x2000 ? multiply(this.world, m) : multiply(m, this.world);
  }

  private state(): SavedState {
    return { world: this.world, pageUnit: this.pageUnit, pageScale: this.pageScale, clip: this.clip };
  }

  private restore(s: SavedState): void {
    this.world = s.world;
    this.pageUnit = s.pageUnit;
    this.pageScale = s.pageScale;
    this.clip = s.clip;
  }
}

/** How much of a hatch's cell its foreground covers, by its number in GDI+'s list. */
function hatchShare(style: number): number {
  const percents: Record<number, number> = { 6: 0.05, 7: 0.1, 8: 0.2, 9: 0.25, 10: 0.3, 11: 0.4, 12: 0.5, 13: 0.6, 14: 0.7, 15: 0.75, 16: 0.8, 17: 0.9 };
  return percents[style] ?? 0.4;
}

const players = new WeakMap<GdiPlayer, PlusPlayer>();

/** Plays records from an EMF comment. True when the ordinary records that follow should be skipped. */
export function playEmfPlus(bytes: Uint8Array, at: number, size: number, gdi: GdiPlayer, _canvas: FormCanvas): boolean {
  let p = players.get(gdi);
  if (!p) {
    p = new PlusPlayer(gdi);
    players.set(gdi, p);
  }
  return p.play(bytes.subarray(at, at + size));
}

void invert;
