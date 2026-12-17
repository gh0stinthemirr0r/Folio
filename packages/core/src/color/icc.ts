/**
 * Reads ICC profiles and converts colors through them, from the published ICC specification. Every profile
 * form in use is here: lookup tables of 8 and 16 bits, the newer A-to-B and B-to-A pipelines, and matrices with
 * curves, for gray, RGB, CMYK and Lab. Results are checked against LittleCMS by tools/icc_check.py.
 */

export type RenderingIntent = 'perceptual' | 'relative' | 'saturation' | 'absolute';

type Xyz = [number, number, number];
type Stage = (v: number[]) => number[];

const D50: Xyz = [0.9642, 1, 0.8249];
const PERCEPTUAL_BLACK: Xyz = [0.00336, 0.0034731, 0.00287];

const delta = 6 / 29;
const labF = (t: number): number => (t > delta ** 3 ? Math.cbrt(t) : t / (3 * delta * delta) + 4 / 29);
const labFInverse = (t: number): number => (t > delta ? t * t * t : 3 * delta * delta * (t - 4 / 29));

export function xyzToLab([x, y, z]: Xyz): Xyz {
  const fx = labF(x / D50[0]);
  const fy = labF(y / D50[1]);
  const fz = labF(z / D50[2]);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function labToXyz([L, a, b]: Xyz): Xyz {
  const fy = (L + 16) / 116;
  return [D50[0] * labFInverse(fy + a / 500), D50[1] * labFInverse(fy), D50[2] * labFInverse(fy - b / 200)];
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

const fourCC = (b: Uint8Array, at: number): string => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);

class Reader {
  readonly view: DataView;

  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  u8 = (at: number): number => this.view.getUint8(at);
  u16 = (at: number): number => this.view.getUint16(at);
  u32 = (at: number): number => this.view.getUint32(at);
  s15 = (at: number): number => this.view.getInt32(at) / 65536;
}

/** A one-dimensional curve that can also be read backward. */
interface Curve {
  at(x: number): number;
  size: number;
}

const IDENTITY_CURVE: Curve = { at: (x) => x, size: 0 };

function tableCurve(table: ArrayLike<number>, top: number): Curve {
  const n = table.length;
  const last = n - 1;
  return {
    size: n,
    at(x) {
      const p = clamp01(x) * last;
      const i = Math.min(last - 1, Math.floor(p));
      if (last === 0) return table[0] / top;
      return (table[i] + (table[i + 1] - table[i]) * (p - i)) / top;
    },
  };
}

/** Reads a curve, returning it with the bytes it took up. */
function readCurve(r: Reader, at: number): { curve: Curve; size: number } {
  const type = fourCC(r.bytes, at);
  if (type === 'curv') {
    const count = r.u32(at + 8);
    const size = 12 + count * 2;
    if (count === 0) return { curve: IDENTITY_CURVE, size };
    if (count === 1) {
      const gamma = r.u16(at + 12) / 256;
      return { curve: { at: (x) => Math.max(0, x) ** gamma, size: 0 }, size };
    }
    const table = new Uint16Array(count);
    for (let i = 0; i < count; i++) table[i] = r.u16(at + 12 + i * 2);
    return { curve: tableCurve(table, 65535), size };
  }
  if (type === 'para') {
    const kind = r.u16(at + 8);
    const counts = [1, 3, 4, 5, 7];
    const count = counts[kind];
    if (count === undefined) throw new Error('This profile has a curve of an unknown kind');
    const p = Array.from({ length: count }, (_, i) => r.s15(at + 12 + i * 4));
    const [g, a = 1, b = 0, c = 0, d = 0, e = 0, f = 0] = p;
    const power = (x: number): number => Math.max(0, a * x + b) ** g;
    const funcs: Array<(x: number) => number> = [
      (x) => Math.max(0, x) ** g,
      (x) => (a * x + b >= 0 ? power(x) : 0),
      (x) => (a * x + b >= 0 ? power(x) + c : c),
      (x) => (x >= d ? power(x) : c * x),
      (x) => (x >= d ? power(x) + e : c * x + f),
    ];
    return { curve: { at: funcs[kind], size: 0 }, size: 12 + count * 4 };
  }
  throw new Error('This profile has a curve of an unknown kind');
}

function readCurves(r: Reader, at: number, count: number): Curve[] {
  const out: Curve[] = [];
  let pos = at;
  for (let i = 0; i < count; i++) {
    const { curve, size } = readCurve(r, pos);
    out.push(curve);
    pos += (size + 3) & ~3;
  }
  return out;
}

/** The value of a curve's inverse, found by bisection since a curve need not have a closed inverse. */
function inverseOf(curve: Curve): (y: number) => number {
  if (curve === IDENTITY_CURVE) return (y) => y;
  // A table up front makes this quick, and finding a neighborhood first makes it exact.
  const samples = 1024;
  const table = new Float64Array(samples + 1);
  for (let i = 0; i <= samples; i++) table[i] = curve.at(i / samples);
  const rising = table[samples] >= table[0];
  return (target) => {
    const y = clamp01(target);
    let lo = 0;
    let hi = samples;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (rising ? table[mid] < y : table[mid] > y) lo = mid;
      else hi = mid;
    }
    const a = table[lo];
    const b = table[hi];
    const t = a === b ? 0 : (y - a) / (b - a);
    return clamp01((lo + clamp01(t)) / samples);
  };
}

/**
 * Looks up a grid of any number of inputs: tetrahedra over the last three, straight lines over any before them.
 * Lab does not sit evenly enough for tetrahedra, so a grid indexed by it takes straight lines all the way.
 */
export function clutStage(grid: number[], outputs: number, data: ArrayLike<number>, top: number, straight = false): Stage {
  const inputs = grid.length;
  const stride = new Array<number>(inputs);
  stride[inputs - 1] = outputs;
  for (let i = inputs - 2; i >= 0; i--) stride[i] = stride[i + 1] * grid[i + 1];
  const result = new Float64Array(outputs);
  const tetra = (base: number, v: number[], dim: number, out: Float64Array): void => {
    const coord = (d: number): [number, number, number] => {
      const size = grid[d];
      const p = clamp01(v[d]) * (size - 1);
      const i = Math.min(Math.max(0, size - 2), Math.floor(p));
      return [i * stride[d], size > 1 ? stride[d] : 0, size > 1 ? p - i : 0];
    };
    const [ax, sx, rx] = coord(dim);
    const [ay, sy, ry] = coord(dim + 1);
    const [az, sz, rz] = coord(dim + 2);
    const o = base + ax + ay + az;
    const d000 = o;
    const d111 = o + sx + sy + sz;
    let m1: number;
    let m2: number;
    let r1: number;
    let r2: number;
    let r3: number;
    if (rx >= ry) {
      if (ry >= rz) {
        [m1, m2, r1, r2, r3] = [o + sx, o + sx + sy, rx, ry, rz];
      } else if (rx >= rz) {
        [m1, m2, r1, r2, r3] = [o + sx, o + sx + sz, rx, rz, ry];
      } else {
        [m1, m2, r1, r2, r3] = [o + sz, o + sx + sz, rz, rx, ry];
      }
    } else if (rx >= rz) {
      [m1, m2, r1, r2, r3] = [o + sy, o + sx + sy, ry, rx, rz];
    } else if (ry >= rz) {
      [m1, m2, r1, r2, r3] = [o + sy, o + sy + sz, ry, rz, rx];
    } else {
      [m1, m2, r1, r2, r3] = [o + sz, o + sy + sz, rz, ry, rx];
    }
    for (let c = 0; c < outputs; c++) {
      const a = data[d000 + c];
      const b = data[m1 + c];
      const e = data[m2 + c];
      const f = data[d111 + c];
      out[c] = a + (b - a) * r1 + (e - b) * r2 + (f - e) * r3;
    }
  };
  const buffers = grid.map(() => new Float64Array(outputs));
  const walk = (dim: number, base: number, v: number[], out: Float64Array): void => {
    const left = inputs - dim;
    if (left === 3 && !straight) {
      tetra(base, v, dim, out);
      return;
    }
    const size = grid[dim];
    const p = clamp01(v[dim]) * (size - 1);
    const i = Math.min(Math.max(0, size - 2), Math.floor(p));
    const r = size > 1 ? p - i : 0;
    if (left === 1) {
      const at = base + i * stride[dim];
      for (let c = 0; c < outputs; c++) {
        const a = data[at + c];
        out[c] = size > 1 ? a + (data[at + stride[dim] + c] - a) * r : a;
      }
      return;
    }
    const below = buffers[dim];
    walk(dim + 1, base + i * stride[dim], v, below);
    if (r === 0) {
      out.set(below);
      return;
    }
    walk(dim + 1, base + (i + 1) * stride[dim], v, out);
    for (let c = 0; c < outputs; c++) out[c] = below[c] + (out[c] - below[c]) * r;
  };
  return (v) => {
    walk(0, 0, v, result);
    const out = new Array<number>(outputs);
    for (let c = 0; c < outputs; c++) out[c] = result[c] / top;
    return out;
  };
}

const curvesStage = (curves: Curve[]): Stage => (v) => v.map((x, i) => curves[i].at(x));

/** What a table gives as numbers from 0 to 1, into XYZ or Lab, as each kind of table encodes them. */
function pcsFromEncoded(pcs: string, kind: 'mft1' | 'mft2' | 'mAB'): (v: number[]) => Xyz {
  if (pcs === 'XYZ ') return ([x, y, z]) => [x * (65535 / 32768), y * (65535 / 32768), z * (65535 / 32768)];
  if (kind === 'mft2') return ([L, a, b]) => labToXyz([(L * 65535) / 652.8, (a * 65535) / 256 - 128, (b * 65535) / 256 - 128]);
  return ([L, a, b]) => labToXyz([L * 100, a * 255 - 128, b * 255 - 128]);
}

function pcsToEncoded(pcs: string, kind: 'mft1' | 'mft2' | 'mAB'): (v: Xyz) => number[] {
  if (pcs === 'XYZ ') return ([x, y, z]) => [clamp01(x * (32768 / 65535)), clamp01(y * (32768 / 65535)), clamp01(z * (32768 / 65535))];
  if (kind === 'mft2') {
    return (xyz) => {
      const [L, a, b] = xyzToLab(xyz);
      return [clamp01((L * 652.8) / 65535), clamp01(((a + 128) * 256) / 65535), clamp01(((b + 128) * 256) / 65535)];
    };
  }
  return (xyz) => {
    const [L, a, b] = xyzToLab(xyz);
    return [clamp01(L / 100), clamp01((a + 128) / 255), clamp01((b + 128) / 255)];
  };
}

/** Reads an 8-bit or 16-bit lookup table, for going either way. */
function readLegacyLut(r: Reader, at: number, type: 'mft1' | 'mft2', toPcs: boolean, pcs: string): { stage: Stage; inputs: number; outputs: number } {
  const inputs = r.u8(at + 8);
  const outputs = r.u8(at + 9);
  const gridSize = r.u8(at + 10);
  const matrix = Array.from({ length: 9 }, (_, i) => r.s15(at + 12 + i * 4));
  let inEntries = 256;
  let outEntries = 256;
  let pos = at + 48;
  if (type === 'mft2') {
    inEntries = r.u16(at + 48);
    outEntries = r.u16(at + 50);
    pos = at + 52;
  }
  const size = type === 'mft2' ? 2 : 1;
  const top = type === 'mft2' ? 65535 : 255;
  const read = (count: number): ArrayLike<number> => {
    const out = type === 'mft2' ? new Uint16Array(count) : new Uint8Array(count);
    if (type === 'mft2') for (let i = 0; i < count; i++) out[i] = r.u16(pos + i * 2);
    else out.set(r.bytes.subarray(pos, pos + count));
    pos += count * size;
    return out;
  };
  const inputCurves: Curve[] = [];
  for (let i = 0; i < inputs; i++) inputCurves.push(tableCurve(read(inEntries), top));
  const clutSize = gridSize ** inputs * outputs;
  const clut = clutStage(new Array<number>(inputs).fill(gridSize), outputs, read(clutSize), top, !toPcs && pcs === 'Lab ');
  const outputCurves: Curve[] = [];
  for (let i = 0; i < outputs; i++) outputCurves.push(tableCurve(read(outEntries), top));
  const usesMatrix = !toPcs && pcs === 'XYZ ' && inputs === 3;
  const stage: Stage = (v) => {
    let x = v;
    if (usesMatrix) x = [matrix[0] * x[0] + matrix[1] * x[1] + matrix[2] * x[2], matrix[3] * x[0] + matrix[4] * x[1] + matrix[5] * x[2], matrix[6] * x[0] + matrix[7] * x[1] + matrix[8] * x[2]];
    return curvesStage(outputCurves)(clut(curvesStage(inputCurves)(x)));
  };
  return { stage, inputs, outputs };
}

/** Reads the newer pipelines, which have curves, a matrix and a grid, each of them there or not. */
function readPipeline(r: Reader, at: number, toPcs: boolean, pcs: string): { stage: Stage; inputs: number; outputs: number } {
  const inputs = r.u8(at + 8);
  const outputs = r.u8(at + 9);
  const [bAt, matrixAt, mAt, clutAt, aAt] = [12, 16, 20, 24, 28].map((o) => r.u32(at + o));
  const stages: Stage[] = [];
  const b = bAt ? curvesStage(readCurves(r, at + bAt, toPcs ? outputs : inputs)) : null;
  const m = mAt ? curvesStage(readCurves(r, at + mAt, toPcs ? outputs : inputs)) : null;
  const a = aAt ? curvesStage(readCurves(r, at + aAt, toPcs ? inputs : outputs)) : null;
  let matrix: Stage | null = null;
  if (matrixAt) {
    const e = Array.from({ length: 12 }, (_, i) => r.s15(at + matrixAt + i * 4));
    matrix = ([x, y, z]) => [e[0] * x + e[1] * y + e[2] * z + e[9], e[3] * x + e[4] * y + e[5] * z + e[10], e[6] * x + e[7] * y + e[8] * z + e[11]];
  }
  let clut: Stage | null = null;
  if (clutAt) {
    const start = at + clutAt;
    const grid = Array.from({ length: inputs }, (_, i) => r.u8(start + i));
    const precision = r.u8(start + 16);
    const count = grid.reduce((n, g) => n * g, 1) * outputs;
    const data = precision === 1 ? r.bytes.subarray(start + 20, start + 20 + count) : (() => {
      const out = new Uint16Array(count);
      for (let i = 0; i < count; i++) out[i] = r.u16(start + 20 + i * 2);
      return out;
    })();
    clut = clutStage(grid, outputs, data, precision === 1 ? 255 : 65535, !toPcs && pcs === 'Lab ');
  }
  for (const s of toPcs ? [a, clut, m, matrix, b] : [b, matrix, m, clut, a]) if (s) stages.push(s);
  return { stage: (v) => stages.reduce((x, s) => s(x), v), inputs, outputs };
}

const INTENT_INDEX: Record<RenderingIntent, number> = { perceptual: 0, relative: 1, saturation: 2, absolute: 1 };

export class IccProfile {
  readonly colorSpace: string;
  readonly pcs: string;
  readonly deviceClass: string;
  readonly version: number;
  readonly components: number;
  /** The white of the medium, for absolute colorimetric. */
  readonly whitePoint: Xyz;
  private readonly tags = new Map<string, [number, number]>();
  private readonly reader: Reader;
  private readonly cacheTo = new Map<string, (v: number[]) => Xyz>();
  private readonly cacheFrom = new Map<string, (v: Xyz) => number[]>();

  constructor(bytes: Uint8Array) {
    if (bytes.length < 132 || fourCC(bytes, 36) !== 'acsp') throw new Error('This is not an ICC profile');
    const r = new Reader(bytes);
    this.reader = r;
    this.deviceClass = fourCC(bytes, 12);
    this.colorSpace = fourCC(bytes, 16);
    this.pcs = fourCC(bytes, 20);
    this.version = bytes[8];
    this.components = { 'GRAY': 1, 'RGB ': 3, 'CMYK': 4, 'Lab ': 3, 'XYZ ': 3, 'CMY ': 3 }[this.colorSpace] ?? 0;
    if (!this.components) throw new Error(`Profiles for ${this.colorSpace.trim()} colors are not handled`);
    if (this.pcs !== 'XYZ ' && this.pcs !== 'Lab ') throw new Error('This profile does not connect through XYZ or Lab');
    const count = r.u32(128);
    if (count > 1024) throw new Error('This ICC profile is damaged');
    for (let i = 0; i < count; i++) {
      const at = 132 + i * 12;
      const offset = r.u32(at + 4);
      const size = r.u32(at + 8);
      if (offset + size > bytes.length) throw new Error('This ICC profile is damaged');
      this.tags.set(fourCC(bytes, at), [offset, size]);
    }
    const wtpt = this.tags.get('wtpt');
    // Older display profiles record their white before adaptation, and it means D50 here.
    this.whitePoint = wtpt && !(this.version < 4 && this.deviceClass === 'mntr') ? [r.s15(wtpt[0] + 8), r.s15(wtpt[0] + 12), r.s15(wtpt[0] + 16)] : D50;
  }

  /** The profile's own name for itself. */
  get description(): string {
    const tag = this.tags.get('desc');
    if (!tag) return '';
    const [at, size] = tag;
    const b = this.reader.bytes;
    if (fourCC(b, at) === 'desc') {
      const length = Math.min(this.reader.u32(at + 8), size - 12);
      return String.fromCharCode(...b.subarray(at + 12, at + 12 + length)).replace(/\0+$/, '');
    }
    if (fourCC(b, at) === 'mluc' && this.reader.u32(at + 8) > 0) {
      const length = this.reader.u32(at + 20);
      const start = at + this.reader.u32(at + 24);
      let out = '';
      for (let i = 0; i + 1 < length; i += 2) out += String.fromCharCode(this.reader.u16(start + i));
      return out.replace(/\0+$/, '');
    }
    return '';
  }

  private tagFor(prefix: 'A2B' | 'B2A', intent: RenderingIntent): number | undefined {
    const wanted = this.tags.get(`${prefix}${INTENT_INDEX[intent]}`) ?? this.tags.get(`${prefix}0`);
    return wanted?.[0];
  }

  /** True when the profile holds tables for going from the connection space to the device, or can invert to it. */
  get canBeDestination(): boolean {
    return !!this.tags.get('B2A0') || !!this.tags.get('B2A1') || this.tags.has('rXYZ') || this.tags.has('kTRC');
  }

  private trc(tag: string): Curve {
    const t = this.tags.get(tag);
    if (!t) throw new Error(`This profile has no ${tag} curve`);
    return readCurve(this.reader, t[0]).curve;
  }

  private matrix(): number[] {
    return ['rXYZ', 'gXYZ', 'bXYZ'].flatMap((tag) => {
      const t = this.tags.get(tag);
      if (!t) throw new Error('This profile has no way to reach its connection space');
      return [this.reader.s15(t[0] + 8), this.reader.s15(t[0] + 12), this.reader.s15(t[0] + 16)];
    });
  }

  private lutStage(at: number, toPcs: boolean): { stage: Stage; kind: 'mft1' | 'mft2' | 'mAB' } {
    const type = fourCC(this.reader.bytes, at);
    if (type === 'mft1' || type === 'mft2') return { stage: readLegacyLut(this.reader, at, type, toPcs, this.pcs).stage, kind: type };
    if (type === 'mAB ' || type === 'mBA ') return { stage: readPipeline(this.reader, at, toPcs, this.pcs).stage, kind: 'mAB' };
    throw new Error('This profile has a table of an unknown kind');
  }

  /** What device values come to in D50 XYZ, with white at a Y of 1. */
  toXyz(comps: number[], intent: RenderingIntent = 'relative'): Xyz {
    let f = this.cacheTo.get(intent);
    if (!f) {
      f = this.buildToXyz(intent);
      this.cacheTo.set(intent, f);
    }
    return f(comps);
  }

  /** The device values for a color in D50 XYZ, with white at a Y of 1. */
  fromXyz(xyz: Xyz, intent: RenderingIntent = 'relative'): number[] {
    let f = this.cacheFrom.get(intent);
    if (!f) {
      f = this.buildFromXyz(intent);
      this.cacheFrom.set(intent, f);
    }
    return f(xyz);
  }

  /** Lab input in a profile runs on its own scale, of 0 to 1 here, as PDF hands these out. */
  private buildToXyz(intent: RenderingIntent): (v: number[]) => Xyz {
    const at = this.tagFor('A2B', intent);
    if (at !== undefined) {
      const { stage, kind } = this.lutStage(at, true);
      const out = pcsFromEncoded(this.pcs, kind);
      return (v) => out(stage(v));
    }
    if (this.colorSpace === 'GRAY') {
      const trc = this.trc('kTRC');
      if (this.pcs === 'Lab ') return ([g]) => labToXyz([trc.at(g) * 100, 0, 0]);
      return ([g]) => {
        const y = trc.at(g);
        return [D50[0] * y, y, D50[2] * y];
      };
    }
    const curves = [this.trc('rTRC'), this.trc('gTRC'), this.trc('bTRC')];
    const m = this.matrix();
    return ([a, b, c]) => {
      const [x, y, z] = [curves[0].at(a), curves[1].at(b), curves[2].at(c)];
      return [m[0] * x + m[3] * y + m[6] * z, m[1] * x + m[4] * y + m[7] * z, m[2] * x + m[5] * y + m[8] * z];
    };
  }

  private buildFromXyz(intent: RenderingIntent): (v: Xyz) => number[] {
    const at = this.tagFor('B2A', intent);
    if (at !== undefined) {
      const { stage, kind } = this.lutStage(at, false);
      const encode = pcsToEncoded(this.pcs, kind);
      return (v) => stage(encode(v)).map(clamp01);
    }
    if (this.colorSpace === 'GRAY') {
      const back = inverseOf(this.trc('kTRC'));
      if (this.pcs === 'Lab ') return (xyz) => [back(xyzToLab(xyz)[0] / 100)];
      return ([, y]) => [back(y)];
    }
    if (!this.tags.has('rXYZ')) throw new Error('This profile can only be converted from, not to');
    const back = ['rTRC', 'gTRC', 'bTRC'].map((t) => inverseOf(this.trc(t)));
    const m = invert3(this.matrix());
    return ([x, y, z]) => [back[0](m[0] * x + m[3] * y + m[6] * z), back[1](m[1] * x + m[4] * y + m[7] * z), back[2](m[2] * x + m[5] * y + m[8] * z)];
  }

  private get isMatrixShaper(): boolean {
    return this.tags.has('rXYZ') || this.tags.has('kTRC');
  }

  /** Whether the profile has a table for just this intent, not one it would fall back on. */
  private supports(prefix: 'A2B' | 'B2A', intent: RenderingIntent): boolean {
    return this.tags.has(`${prefix}${INTENT_INDEX[intent]}`);
  }

  /** The darkest colorant as it stands, tint and all, if it is dark enough to say anything about black. */
  private darkerColorant(intent: RenderingIntent): Xyz {
    if (!this.supports('A2B', intent) && !this.isMatrixShaper) return [0, 0, 0];
    const darkest = this.colorSpace === 'CMYK' ? [1, 1, 1, 1] : this.colorSpace === 'Lab ' ? [0, 0.5, 0.5] : new Array<number>(this.components).fill(0);
    const seen = this.toXyz(darkest, intent);
    const L = xyzToLab(seen)[0];
    return L <= 50 ? seen : labToXyz([50, 0, 0]);
  }

  /** The darkest this reaches as a source, for black point compensation. */
  blackPoint(intent: RenderingIntent): Xyz {
    if (this.version >= 4 && (intent === 'perceptual' || intent === 'saturation')) {
      // These intents have a black of their own in the newer profiles, which the specification sets.
      return this.isMatrixShaper ? this.darkerColorant('relative') : PERCEPTUAL_BLACK;
    }
    // Inks are limited at the press, and the darkest it asks for is where the profile sends black.
    if (this.colorSpace === 'CMYK' && this.deviceClass === 'prtr' && intent === 'relative') {
      if (!this.supports('A2B', 'perceptual')) return [0, 0, 0];
      const L = xyzToLab(this.toXyz(this.fromXyz([0, 0, 0], 'perceptual'), 'relative'))[0];
      return labToXyz([Math.min(L, 50), 0, 0]);
    }
    return this.darkerColorant(intent);
  }

  /** The darkest this reaches as a target, by the procedure of ISO 18619, which fits a curve to a round trip. */
  destinationBlackPoint(intent: RenderingIntent): Xyz {
    const newerPerceptual = this.version >= 4 && (intent === 'perceptual' || intent === 'saturation');
    if (newerPerceptual || !this.supports('B2A', intent) || !['GRAY', 'RGB ', 'CMYK'].includes(this.colorSpace)) return this.blackPoint(intent);
    const initial = xyzToLab(intent === 'relative' ? this.blackPoint(intent) : [0, 0, 0]);
    const a = Math.max(-50, Math.min(50, initial[1]));
    const b = Math.max(-50, Math.min(50, initial[2]));
    const given: number[] = [];
    const back: number[] = [];
    for (let i = 0; i < 256; i++) {
      const L = (i * 100) / 255;
      given.push(L);
      back.push(xyzToLab(this.toXyz(this.fromXyz(labToXyz([L, a, b]), intent), 'relative'))[0]);
    }
    for (let i = 254; i > 0; i--) back[i] = Math.min(back[i], back[i + 1]);
    const [low, high] = [back[0], back[255]];
    if (!(low < high)) return [0, 0, 0];
    if (intent === 'relative' && given.every((L, i) => L <= low + 0.2 * (high - low) || Math.abs(L - back[i]) < 4)) return labToXyz([initial[0], a, b]);
    const [from, to] = intent === 'relative' ? [0.1, 0.5] : [0.03, 0.25];
    const xs: number[] = [];
    const ys: number[] = [];
    back.forEach((v, i) => {
      const y = (v - low) / (high - low);
      if (y >= from && y < to) {
        xs.push(given[i]);
        ys.push(y);
      }
    });
    if (xs.length < 3) return [0, 0, 0];
    return labToXyz([Math.max(0, quadraticRoot(xs, ys)), a, b]);
  }
}

/** Where a parabola fitted to the points by least squares meets zero. */
function quadraticRoot(x: number[], y: number[]): number {
  const moment = (p: number, q: number): number => x.reduce((n, v, i) => n + v ** p * y[i] ** q, 0);
  const [s0, s1, s2, s3, s4] = [x.length, moment(1, 0), moment(2, 0), moment(3, 0), moment(4, 0)];
  const [t0, t1, t2] = [moment(0, 1), moment(1, 1), moment(2, 1)];
  const det = s4 * (s2 * s0 - s1 * s1) - s3 * (s3 * s0 - s1 * s2) + s2 * (s3 * s1 - s2 * s2);
  if (Math.abs(det) < 1e-12) return 0;
  const qa = (t2 * (s2 * s0 - s1 * s1) - s3 * (t1 * s0 - s1 * t0) + s2 * (t1 * s1 - s2 * t0)) / det;
  const qb = (s4 * (t1 * s0 - s1 * t0) - t2 * (s3 * s0 - s1 * s2) + s2 * (s3 * t0 - t1 * s2)) / det;
  const qc = (s4 * (s2 * t0 - t1 * s1) - s3 * (s3 * t0 - t1 * s2) + t2 * (s3 * s1 - s2 * s2)) / det;
  if (Math.abs(qa) < 1e-10) return Math.max(0, Math.min(50, -qc / qb));
  const d = qb * qb - 4 * qa * qc;
  if (d <= 0) return 0;
  return Math.max(0, Math.min(50, (-qb + Math.sqrt(d)) / (2 * qa)));
}

function invert3(m: number[]): number[] {
  // Columns, as the profile lists them.
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) throw new Error('This profile has a matrix that cannot be inverted');
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}

export interface IccTransformOptions {
  intent?: RenderingIntent;
  blackPointCompensation?: boolean;
}

/** A conversion from one profile's colors to another's, all values from 0 to 1. */
export function iccTransform(source: IccProfile, target: IccProfile, o: IccTransformOptions = {}): (comps: number[]) => number[] {
  const intent = o.intent ?? 'relative';
  if (!target.canBeDestination) throw new Error('That profile can only be converted from, not to');
  if (intent === 'absolute') {
    const scale = [0, 1, 2].map((i) => source.whitePoint[i] / target.whitePoint[i]);
    return (comps) => {
      const [x, y, z] = source.toXyz(comps, intent);
      return target.fromXyz([x * scale[0], y * scale[1], z * scale[2]], intent);
    };
  }
  // A target of the newer profile format defines a black for these intents, and colors are to reach it.
  if (o.blackPointCompensation || ((intent === 'perceptual' || intent === 'saturation') && target.version >= 4)) {
    const a = source.blackPoint(intent);
    const b = target.destinationBlackPoint(intent);
    const gain = [0, 1, 2].map((i) => (b[i] - D50[i]) / (a[i] - D50[i]));
    const shift = [0, 1, 2].map((i) => (-D50[i] * (b[i] - a[i])) / (a[i] - D50[i]));
    return (comps) => {
      const [x, y, z] = source.toXyz(comps, intent);
      return target.fromXyz([x * gain[0] + shift[0], y * gain[1] + shift[1], z * gain[2] + shift[2]], intent);
    };
  }
  return (comps) => target.fromXyz(source.toXyz(comps, intent), intent);
}

/** The same conversion on a grid, quick enough for every pixel of a picture. */
export function iccDeviceLink(source: IccProfile, target: IccProfile, o: IccTransformOptions = {}): (comps: number[]) => number[] {
  const transform = iccTransform(source, target, o);
  const inputs = source.components;
  const outputs = target.components;
  if (inputs === 1) {
    const table = Array.from({ length: 256 }, (_, i) => transform([i / 255]));
    return ([g]) => table[Math.round(clamp01(g) * 255)];
  }
  const size = inputs === 4 ? 17 : 33;
  const data = new Float64Array(size ** inputs * outputs);
  const v = new Array<number>(inputs).fill(0);
  let at = 0;
  const fill = (dim: number): void => {
    if (dim === inputs) {
      for (const x of transform(v)) data[at++] = x;
      return;
    }
    for (let i = 0; i < size; i++) {
      v[dim] = i / (size - 1);
      fill(dim + 1);
    }
  };
  fill(0);
  return clutStage(new Array<number>(inputs).fill(size), outputs, data, 1);
}
