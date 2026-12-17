// U3D, the 3D format of ECMA-363, read far enough to draw a model and measure it: the blocks, the scene's nodes and where they put each
// model, the materials, and each mesh from its declaration, its base mesh and its progressive updates, with the colors and texture
// coordinates at each face corner. Mesh data is written with an adaptive arithmetic coder, so every field has to be read exactly as the
// standard lays it out, in the contexts it names, or everything after it is lost. The reading was held to meshes of known shape and color
// written by an independent exporter (see docs/verification.md).

export interface U3dMesh {
  name: string;
  /** x, y, z of each position. */
  positions: Float32Array;
  /** Three position indices for each face. */
  faces: Uint32Array;
  /** r, g, b, a of each face corner, where the mesh has diffuse colors. */
  cornerColors?: Float32Array;
  /** u, v of each face corner in the first texture layer, where the mesh has texture coordinates. */
  cornerTexCoords?: Float32Array;
  /** How far the reading got, when it could not finish: the positions read, out of those declared. */
  partial?: { read: number; declared: number };
}

export interface U3dNode {
  name: string;
  kind: 'group' | 'model' | 'light' | 'view';
  /** For a model, the mesh it draws. */
  resource?: string;
  parents: Array<{ name: string; matrix: number[] }>;
  /** For a model, the color its material gives it, where the file says. */
  color?: [number, number, number, number];
}

export interface U3dScene {
  version: string;
  nodes: U3dNode[];
  meshes: Map<string, U3dMesh>;
  /** What could not be read, by block, so that a partial picture says so. */
  problems: string[];
  /** Multiplied into the model's lengths to give metres, where the file says. */
  unitsScale?: number;
}

/** A mesh placed in the world, once per parent it hangs from. */
export interface U3dPlaced {
  node: string;
  mesh: U3dMesh;
  matrix: number[];
  color?: [number, number, number, number];
  /** How opaque a view makes it, where less than fully. */
  opacity?: number;
}

// ---------------------------------------------------------------- the bit reader and arithmetic decoder (ECMA-363 clause 10)

const HALF = 0x8000;
const QUARTER = 0x4000;
const NOT_HALF = 0x7fff;
const NOT_THREE_QUARTER = 0x3fff;
const STATIC_FULL = 0x400;
/** Ranges wider than the coder takes are written as plain values (10.4: the widest range is 0x3FFE). */
const MAX_RANGE = STATIC_FULL + 0x3fff;
/** When a context has counted this many symbols, its counts are halved (10.4.9). */
const ELEPHANT = 0x1fff;
/** Symbols from here up are not counted in a context (Annex A). */
const MAX_SYMBOL = 0xffff;
const SWAP4 = [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15];

/** An adaptive histogram. Symbol 0 is the escape, which says a value follows written out in full. */
class Histogram {
  freq: number[] = [1];
  total = 1;

  cumulative(symbol: number): number {
    let c = 0;
    for (let i = 0; i < symbol && i < this.freq.length; i++) c += this.freq[i];
    return c;
  }

  symbolAt(target: number): number {
    let c = 0;
    for (let i = 0; i < this.freq.length; i++) {
      c += this.freq[i];
      if (target < c) return i;
    }
    return this.freq.length - 1;
  }

  add(symbol: number): void {
    if (symbol >= MAX_SYMBOL) return;
    // As the reference coder does it: a full context is halved, rounding down, before the next symbol is counted, and the escape is
    // given one back so that it never falls to nothing.
    if (this.total >= ELEPHANT) {
      this.total = 0;
      for (let i = 0; i < this.freq.length; i++) {
        this.freq[i] >>= 1;
        this.total += this.freq[i];
      }
      this.freq[0]++;
      this.total++;
    }
    while (this.freq.length <= symbol) this.freq.push(0);
    this.freq[symbol]++;
    this.total++;
  }
}

export class U3dBitReader {
  private readonly words: Uint32Array;
  private bit = 0;
  private low = 0;
  private high = 0xffff;
  private underflow = 0;
  private readonly contexts = new Map<string, Histogram>();

  constructor(data: Uint8Array) {
    const padded = new Uint8Array(Math.ceil((data.length + 8) / 4) * 4);
    padded.set(data);
    this.words = new Uint32Array(padded.buffer, padded.byteOffset, padded.length / 4);
  }

  /** How far into the data, in bits. */
  get position(): number {
    return this.bit;
  }

  private rawBit(): number {
    const w = this.words[this.bit >>> 5] ?? 0;
    const v = (w >>> (this.bit & 31)) & 1;
    this.bit++;
    return v;
  }

  private raw15(): number {
    let v = 0;
    for (let i = 0; i < 15; i++) {
      const w = this.words[(this.bit + i) >>> 5] ?? 0;
      v |= ((w >>> ((this.bit + i) & 31)) & 1) << i;
    }
    this.bit += 15;
    // The coder takes its bits highest first, from a stream written lowest first.
    v <<= 1;
    return SWAP4[(v >>> 12) & 15] | (SWAP4[(v >>> 8) & 15] << 4) | (SWAP4[(v >>> 4) & 15] << 8) | (SWAP4[v & 15] << 12);
  }

  private histogram(name: string): Histogram {
    let h = this.contexts.get(name);
    if (!h) {
      h = new Histogram();
      this.contexts.set(name, h);
    }
    return h;
  }

  /** One symbol, in a context that is either named and adaptive, or a fixed range of equally likely values. */
  private symbol(context: string | number): number {
    const start = this.bit;
    let code = this.rawBit();
    this.bit += this.underflow;
    code = (code << 15) | this.raw15();
    this.bit = start;
    let total: number;
    let value: number;
    let cumulative: number;
    let frequency: number;
    const range = this.high + 1 - this.low;
    const h = typeof context === 'string' ? this.histogram(context) : null;
    if (h) {
      total = h.total;
      const target = Math.floor((total * (1 + code - this.low) - 1) / range);
      value = h.symbolAt(target);
      cumulative = h.cumulative(value);
      frequency = h.freq[value];
    } else {
      total = (context as number) - STATIC_FULL;
      const target = Math.floor((total * (1 + code - this.low) - 1) / range);
      value = target + 1;
      cumulative = value - 1;
      frequency = 1;
    }
    let high = this.low - 1 + Math.floor((range * (cumulative + frequency)) / total);
    let low = this.low + Math.floor((range * cumulative) / total);
    if (h) h.add(value);
    let bits = 0;
    while ((low & HALF) === (high & HALF)) {
      low = (low & NOT_HALF) << 1;
      high = ((high & NOT_HALF) << 1) | 1;
      bits++;
    }
    if (bits > 0) {
      bits += this.underflow;
      this.underflow = 0;
    }
    while ((low & QUARTER) && !(high & QUARTER)) {
      low = (low & NOT_THREE_QUARTER) << 1;
      high = (((high | QUARTER) << 1) | 1) & 0xffff;
      this.underflow++;
    }
    this.low = low;
    this.high = high;
    this.bit += bits;
    return value;
  }

  u8(): number {
    const v = this.symbol(STATIC_FULL + 256) - 1;
    let r = 0;
    for (let i = 0; i < 8; i++) if (v & (1 << i)) r |= 1 << (7 - i);
    return r;
  }

  u16(): number {
    return this.u8() | (this.u8() << 8);
  }

  u32(): number {
    return (this.u16() | (this.u16() << 16)) >>> 0;
  }

  f32(): number {
    const b = new DataView(new ArrayBuffer(4));
    b.setUint32(0, this.u32(), true);
    return b.getFloat32(0, true);
  }

  f64(): number {
    const b = new DataView(new ArrayBuffer(8));
    b.setUint32(0, this.u32(), true);
    b.setUint32(4, this.u32(), true);
    return b.getFloat64(0, true);
  }

  string(): string {
    const n = this.u16();
    const bytes = new Uint8Array(n);
    for (let i = 0; i < n; i++) bytes[i] = this.u8();
    return new TextDecoder().decode(bytes);
  }

  /** Told each value read in a context, for finding out where a file goes wrong. */
  trace?: (context: string, value: number) => void;

  /** A value in a context: named contexts adapt and can escape to a value written in full; ranges are read as they are. */
  private compressed(context: string | number, full: () => number): number {
    const v = this.compressedValue(context, full);
    this.trace?.(typeof context === 'number' ? `range ${context - STATIC_FULL}` : context, v);
    return v;
  }

  private compressedValue(context: string | number, full: () => number): number {
    if (typeof context === 'number') {
      // A range of nothing, or wider than the coder takes, is written in full.
      if (context <= STATIC_FULL || context >= MAX_RANGE) return full();
      return this.symbol(context) - 1;
    }
    const s = this.symbol(context);
    if (s !== 0) return s - 1;
    const v = full();
    this.histogram(context).add(v + 1);
    return v;
  }

  cu8(context: string | number): number {
    return this.compressed(context, () => this.u8());
  }

  cu16(context: string | number): number {
    return this.compressed(context, () => this.u16());
  }

  cu32(context: string | number): number {
    return this.compressed(context, () => this.u32());
  }

  /** A range of n equally likely values, for an index into something of that size. */
  static range(n: number): number {
    return STATIC_FULL + n;
  }
}

// ---------------------------------------------------------------- blocks

interface Block {
  type: number;
  data: Uint8Array;
  meta: Uint8Array;
  /** The modifier chain a block was found in. */
  chain?: string;
}

function readBlocks(bytes: Uint8Array, start: number, end: number, out: Block[], problems: string[], depth = 0, chain?: string): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = start;
  while (at + 12 <= end) {
    const type = view.getUint32(at, true);
    const size = view.getUint32(at + 4, true);
    const metaSize = view.getUint32(at + 8, true);
    const dataAt = at + 12;
    const metaAt = dataAt + Math.ceil(size / 4) * 4;
    const next = metaAt + Math.ceil(metaSize / 4) * 4;
    // A file cut short keeps what it has: the block that runs past the end is read as far as it goes, and nothing after it.
    const cut = next > end || size > end - dataAt;
    if (cut) problems.push(`The file ends inside a block at ${at}, so what follows it is missing`);
    const block: Block = { type, data: bytes.subarray(dataAt, Math.min(end, dataAt + size)), meta: cut ? new Uint8Array(0) : bytes.subarray(metaAt, metaAt + metaSize), chain };
    if (type === 0xffffff14 && depth < 8) {
      // A chain holds the blocks of its modifiers within its own data.
      out.push(block);
      try {
        const r = new U3dBitReader(block.data);
        const name = r.string();
        r.u32();
        const attributes = r.u32();
        if (attributes & 1) for (let i = 0; i < 4; i++) r.f32();
        if (attributes & 2) for (let i = 0; i < 6; i++) r.f32();
        const pos = Math.ceil(r.position / 8 / 4) * 4;
        const count = new DataView(block.data.buffer, block.data.byteOffset + pos, 4).getUint32(0, true);
        const inner: Block[] = [];
        readBlocks(block.data, pos + 4, block.data.length, inner, problems, depth + 1, name);
        if (inner.filter((b) => b.chain === name).length < count) problems.push(`The modifier chain ${name} holds fewer blocks than it says`);
        out.push(...inner);
      } catch {
        problems.push(`A modifier chain at ${at} could not be read`);
      }
    } else out.push(block);
    if (cut) break;
    at = next;
  }
}

// ---------------------------------------------------------------- meshes

interface Shading {
  attributes: number;
  /** Dimensions of each texture layer. */
  layers: number[];
}

interface Declaration {
  name: string;
  excludeNormals: boolean;
  faces: number;
  positions: number;
  normals: number;
  diffuse: number;
  specular: number;
  texCoords: number;
  shadings: Shading[];
  minResolution: number;
  maxResolution: number;
  positionIQ: number;
  normalIQ: number;
  texCoordIQ: number;
  diffuseIQ: number;
  specularIQ: number;
}

function readDeclaration(data: Uint8Array): Declaration {
  const r = new U3dBitReader(data);
  const name = r.string();
  r.u32();
  const attributes = r.u32();
  const d: Declaration = {
    name,
    excludeNormals: (attributes & 1) !== 0,
    faces: r.u32(),
    positions: r.u32(),
    normals: r.u32(),
    diffuse: r.u32(),
    specular: r.u32(),
    texCoords: r.u32(),
    shadings: [],
    minResolution: 0,
    maxResolution: 0,
    positionIQ: 1,
    normalIQ: 1,
    texCoordIQ: 1,
    diffuseIQ: 1,
    specularIQ: 1,
  };
  const shadingCount = count(r.u32(), data, 12, 'shading descriptions');
  for (let i = 0; i < shadingCount; i++) {
    const a = r.u32();
    const layerCount = count(r.u32(), data, 4, 'texture layers');
    const layers: number[] = [];
    for (let j = 0; j < layerCount; j++) layers.push(r.u32());
    r.u32();
    d.shadings.push({ attributes: a, layers });
  }
  d.minResolution = r.u32();
  d.maxResolution = r.u32();
  // Quality factors, which a reader does not need.
  r.u32();
  r.u32();
  r.u32();
  d.positionIQ = r.f32();
  d.normalIQ = r.f32();
  d.texCoordIQ = r.f32();
  d.diffuseIQ = r.f32();
  d.specularIQ = r.f32();
  return d;
}

/** A mesh as it is being built, one resolution at a time. Corners are numbered face * 3 + corner. */
class Building {
  positions: number[] = [];
  normals: number[] = [];
  diffuse: number[] = [];
  specular: number[] = [];
  texCoords: number[] = [];
  faces: number[] = [];
  shading: number[] = [];
  cornerDiffuse: number[] = [];
  cornerSpecular: number[] = [];
  cornerTex: number[][] = [];
  /** The colors and texture coordinates last given to a new face's split, new and third corners, which a new face can take again. */
  lastDiffuse = [0, 0, 0];
  lastSpecular = [0, 0, 0];
  lastTex: number[][] = [];
  /** For each position, the corners that use it. */
  cornersOf: number[][] = [];
  failed?: string;
  constructor(readonly d: Declaration) {
    const layers = Math.max(0, ...d.shadings.map((s) => s.layers.length));
    for (let l = 0; l < layers; l++) {
      this.cornerTex.push([]);
      this.lastTex.push([0, 0, 0]);
    }
  }

  get positionCount(): number {
    return this.positions.length / 3;
  }

  get faceCount(): number {
    return this.faces.length / 3;
  }

  /** Adds a position, with no corners on it yet. */
  addPosition(x: number, y: number, z: number): void {
    this.positions.push(x, y, z);
    this.slot(this.positionCount - 1);
  }

  /** Makes room to record the corners on a position, which an update needs for its new position before it has been read. */
  slot(position: number): void {
    while (this.cornersOf.length <= position) this.cornersOf.push([]);
  }

  /** Moves a corner to another position. */
  moveCorner(corner: number, to: number): void {
    const from = this.faces[corner];
    const list = this.cornersOf[from];
    const at = list.indexOf(corner);
    if (at >= 0) list.splice(at, 1);
    this.faces[corner] = to;
    this.cornersOf[to].push(corner);
  }

  /** Adds a face, with no attributes at its corners yet. */
  addFace(corners: number[], shading: number): number {
    const f = this.faceCount;
    for (let k = 0; k < 3; k++) (this.cornersOf[corners[k]] ??= []).push(f * 3 + k);
    this.faces.push(...corners);
    this.shading.push(shading);
    this.cornerDiffuse.push(-1, -1, -1);
    this.cornerSpecular.push(-1, -1, -1);
    for (const layer of this.cornerTex) layer.push(-1, -1, -1);
    return f;
  }
}

const usesDiffuse = (s: Shading | undefined): boolean => !!s && (s.attributes & 1) !== 0;
const usesSpecular = (s: Shading | undefined): boolean => !!s && (s.attributes & 2) !== 0;

/** Says that the data has gone wrong, which is the only way a reading that has lost its place shows itself. */
function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`${what}, which says the reading has lost its place`);
}

/** A count read from a block, held to how many things of at least some size the block could hold. */
function count(n: number, data: Uint8Array, bytesEach: number, what: string): number {
  if (n > data.length / bytesEach + 1) throw new Error(`${n} ${what} in a block of ${data.length} bytes, which cannot hold them`);
  return n;
}

function readBaseMesh(data: Uint8Array, meshes: Map<string, Building>): void {
  const r = new U3dBitReader(data);
  const name = r.string();
  r.u32();
  const m = meshes.get(name);
  if (!m) throw new Error(`Base mesh data for ${name}, which was not declared`);
  const faceCount = count(r.u32(), data, 1, 'base faces');
  const positionCount = count(r.u32(), data, 12, 'base positions');
  const normalCount = count(r.u32(), data, 12, 'base normals');
  const diffuseCount = count(r.u32(), data, 16, 'base colors');
  const specularCount = count(r.u32(), data, 16, 'base specular colors');
  const texCount = count(r.u32(), data, 16, 'base texture coordinates');
  for (let i = 0; i < positionCount; i++) m.addPosition(r.f32(), r.f32(), r.f32());
  for (let i = 0; i < normalCount * 3; i++) m.normals.push(r.f32());
  for (let i = 0; i < diffuseCount * 4; i++) m.diffuse.push(r.f32());
  for (let i = 0; i < specularCount * 4; i++) m.specular.push(r.f32());
  for (let i = 0; i < texCount * 4; i++) m.texCoords.push(r.f32());
  for (let f = 0; f < faceCount; f++) {
    const shadingId = r.cu32('cShading');
    check(shadingId < Math.max(1, m.d.shadings.length), `A base face uses shading ${shadingId}`);
    const shading = m.d.shadings[shadingId];
    const corners: number[] = [];
    const diffuse: number[] = [];
    const specular: number[] = [];
    const tex: number[][] = m.cornerTex.map(() => []);
    for (let c = 0; c < 3; c++) {
      corners.push(r.cu32(U3dBitReader.range(positionCount)));
      if (!m.d.excludeNormals) r.cu32(U3dBitReader.range(normalCount));
      diffuse.push(usesDiffuse(shading) ? r.cu32(U3dBitReader.range(diffuseCount)) : -1);
      specular.push(usesSpecular(shading) ? r.cu32(U3dBitReader.range(specularCount)) : -1);
      for (let l = 0; l < (shading?.layers.length ?? 0); l++) tex[l].push(r.cu32(U3dBitReader.range(texCount)));
    }
    const face = m.addFace(corners, shadingId);
    for (let c = 0; c < 3; c++) {
      m.cornerDiffuse[face * 3 + c] = diffuse[c];
      m.cornerSpecular[face * 3 + c] = specular[c];
      for (let l = 0; l < tex.length; l++) if (tex[l].length) m.cornerTex[l][face * 3 + c] = tex[l][c];
    }
  }
}

/** The corners where a position is used, by every face. */
function cornersAt(m: Building, position: number): number[] {
  return [...(m.cornersOf[position] ?? [])];
}

/** The faces that use a position, each once. */
function facesAt(m: Building, position: number): number[] {
  return [...new Set((m.cornersOf[position] ?? []).map((c) => Math.floor(c / 3)))];
}

/** The different attribute indices used at some corners, larger first, which is the list a local index counts in. */
function localList(indices: number[], corners: number[]): number[] {
  const set = new Set<number>();
  for (const c of corners) if (indices[c] >= 0) set.add(indices[c]);
  return [...set].sort((a, b) => b - a);
}

/** The average of some attribute values, as the prediction for the new ones; nothing to go on predicts zero. */
function average(values: number[], width: number, indices: number[]): number[] {
  const out = new Array(width).fill(0);
  if (!indices.length) return out;
  for (const i of indices) for (let k = 0; k < width; k++) out[k] += values[i * width + k] ?? 0;
  return out.map((x) => x / indices.length);
}

/** New colors or texture coordinates: a count, then for each, signs and the differences from the prediction. */
function readNewValues(r: U3dBitReader, contexts: { count: string; sign: string; diffs: string[] }, prediction: number[], iq: number, out: number[]): number {
  const n = r.cu16(contexts.count);
  for (let i = 0; i < n; i++) {
    const sign = r.cu8(contexts.sign);
    check(sign < 16, `A sign of ${sign}`);
    for (let k = 0; k < 4; k++) {
      const d = r.cu32(contexts.diffs[k]);
      out.push(prediction[k] + (sign & (1 << k) ? -d : d) * iq);
    }
  }
  return n;
}

const COLOR_DIFFS = ['cColorDiffR', 'cColorDiffG', 'cColorDiffB', 'cColorDiffA'];
const TEX_DIFFS = ['cTexCDiffU', 'cTexCDiffV', 'cTexCDiffS', 'cTexCDiffT'];

/** Where a new face's corners are, by role: the split position, the new position, the third position. */
function roles(orientation: number): [number, number, number] {
  // Left: split, new, third. Right: new, split, third.
  return orientation === 1 ? [0, 1, 2] : [1, 0, 2];
}

/** What a moving face's corner takes, for one attribute: kept, or changed to a new, local or global index (9.6.1.3.4.8). */
function readChange(r: U3dBitReader, names: { keep: string; type: string; fresh: string; local: string; global: string }, current: number, firstNew: number, newCount: number, local: number[], poolSize: number): number {
  const keep = r.cu8(names.keep);
  check(keep === 1 || keep === 2, `A keep or change of ${keep}`);
  if (keep === 2) return current;
  const type = r.cu8(names.type);
  check(type >= 1 && type <= 3, `A change type of ${type}`);
  if (type === 1) {
    const i = r.cu32(names.fresh);
    check(i < newCount, `A new index ${i} of ${newCount}`);
    return firstNew + i;
  }
  if (type === 2) {
    const i = r.cu32(names.local);
    check(i < local.length, `A local index ${i} of ${local.length}`);
    return local[i];
  }
  const i = r.cu32(names.global);
  check(i < poolSize, `A global index ${i} of ${poolSize}`);
  return i;
}

/** A new face's attribute at one corner, when it is not the one last used there: a local or a global index (9.6.1.3.4.9.1.2.1). */
function readIndex(r: U3dBitReader, names: { type: string; local: string; global: string }, local: number[], poolSize: number): number {
  const type = r.cu8(names.type);
  check(type === 2 || type === 3, `An index type of ${type}`);
  if (type === 2) {
    const i = r.cu32(names.local);
    check(i < local.length, `A local index ${i} of ${local.length}`);
    return local[i];
  }
  const i = r.cu32(names.global);
  check(i < poolSize, `A global index ${i} of ${poolSize}`);
  return i;
}

/** Stay-or-move predictions, which pick the context each face's answer is read in (9.6.1.3.4.7). */
const enum Predict {
  None = 0,
  MoveByThird = 1,
  StayByThird = 2,
  MoveByNeighbor = 3,
  StayByNeighbor = 4,
}

function readProgressive(data: Uint8Array, meshes: Map<string, Building>, trace?: (s: string) => void): void {
  const r = new U3dBitReader(data);
  if (trace) r.trace = (context, value) => trace(`  ${context} = ${value}`);
  const name = r.string();
  r.u32();
  const m = meshes.get(name);
  if (!m) throw new Error(`Progressive mesh data for ${name}, which was not declared`);
  if (m.failed) return;
  const startResolution = r.u32();
  const endResolution = r.u32();
  check(startResolution === m.positionCount, `Updates from position ${startResolution}, with ${m.positionCount} read`);
  check(endResolution >= startResolution && endResolution <= Math.max(m.d.maxResolution, m.d.positions), `Updates up to position ${endResolution}, of ${m.d.positions} declared`);
  const shadings = m.d.shadings;
  for (let res = startResolution; res < endResolution; res++) {
    // Every update takes some of the block, so one that starts past its end has run out of data.
    check(r.position <= data.length * 8 + 64, 'The updates run on past the end of their block');
    const count = m.positionCount;
    const split = count === 0 ? r.cu32('cZero') : r.cu32(U3dBitReader.range(count));
    check(count === 0 || split < count, `A split position ${split} of ${count}`);
    const newIndex = count;
    const atSplit = cornersAt(m, split);
    trace?.(`update ${res}: split ${split}`);

    // New colors and texture coordinates, predicted from what the split position uses.
    const firstDiffuse = m.diffuse.length / 4;
    const newDiffuse = readNewValues(r, { count: 'cDiffuseCount', sign: 'cDiffuseColorSign', diffs: COLOR_DIFFS }, average(m.diffuse, 4, atSplit.map((c) => m.cornerDiffuse[c]).filter((x) => x >= 0)), m.d.diffuseIQ, m.diffuse);
    const firstSpecular = m.specular.length / 4;
    const newSpecular = readNewValues(r, { count: 'cSpecularCount', sign: 'cSpecularColorSign', diffs: COLOR_DIFFS }, average(m.specular, 4, atSplit.map((c) => m.cornerSpecular[c]).filter((x) => x >= 0)), m.d.specularIQ, m.specular);
    const firstTex = m.texCoords.length / 4;
    const newTex = readNewValues(r, { count: 'cTexCoordCount', sign: 'cTexCoordSign', diffs: TEX_DIFFS }, average(m.texCoords, 4, (m.cornerTex[0] ? atSplit.map((c) => m.cornerTex[0][c]) : []).filter((x) => x >= 0)), m.d.texCoordIQ, m.texCoords);

    // New faces: each has the split position, the new one, and a third, which is usually one the split position already shares a face with.
    const faceCount = r.cu32('cFaceCnt');
    check(faceCount <= 64, `${faceCount} new faces in one update`);
    const created: Array<{ face: number[]; shading: number; orientation: number; third: number }> = [];
    for (let f = 0; f < faceCount; f++) {
      const shading = r.cu32('cShading');
      check(shading < Math.max(1, shadings.length), `A new face uses shading ${shading}`);
      const orientation = r.cu8('cFaceOrnt');
      check(orientation === 1 || orientation === 2, `A face orientation of ${orientation}`);
      const thirdType = r.cu8('cThrdPosType');
      check(thirdType === 1 || thirdType === 2, `A third position type of ${thirdType}`);
      let third: number;
      if (thirdType === 1) {
        // The positions of every face that uses the split position, this update's new faces included, larger first.
        const around = new Set<number>();
        const scan = (face: number[]): void => {
          if (face.includes(split)) for (const x of face) if (x !== split && x !== newIndex) around.add(x);
        };
        for (const fi of facesAt(m, split)) scan([m.faces[fi * 3], m.faces[fi * 3 + 1], m.faces[fi * 3 + 2]]);
        for (const c of created) scan(c.face);
        const list = [...around].sort((a, b) => b - a);
        const local = r.cu32('cLocal3rdPos');
        check(local < list.length, `A local third position ${local} of ${list.length}`);
        third = list[local];
      } else {
        third = r.cu32(U3dBitReader.range(count));
        check(third < count, `A third position ${third} of ${count}`);
      }
      created.push({ face: orientation === 1 ? [split, newIndex, third] : [newIndex, split, third], shading, orientation, third });
    }

    // Each face that used the split position either keeps it or takes the new one, larger faces first.
    const using = facesAt(m, split).sort((a, b) => b - a);
    const edges = created.map((c) => [0, 1, 2].map((e) => [c.face[e], c.face[(e + 1) % 3]]));
    const hasEdge = (k: number, a: number, b: number): boolean => edges[k].some(([x, y]) => x === a && y === b);
    // New faces of the right orientation settle a face first, as the encoder was found to do.
    const order = created.map((_, k) => k).sort((x, y) => (created[x].orientation === 2 ? 0 : 1) - (created[y].orientation === 2 ? 0 : 1));
    const decided = new Map<number, number>();
    const moved: Array<{ face: number; corner: number }> = [];
    for (const fi of using) {
      const f = [m.faces[fi * 3], m.faces[fi * 3 + 1], m.faces[fi * 3 + 2]];
      const c = f.indexOf(split);
      const next = f[(c + 1) % 3];
      const prev = f[(c + 2) % 3];
      let predict = Predict.None;
      for (const k of order) {
        // A face that shares an edge of a new face in the same direction has to give that edge up, so it moves.
        const same = hasEdge(k, split, next) || hasEdge(k, prev, split);
        const opposite = hasEdge(k, next, split) || hasEdge(k, split, prev);
        if (same !== opposite) {
          predict = same ? Predict.MoveByThird : Predict.StayByThird;
          break;
        }
      }
      if (predict === Predict.None) {
        // Otherwise from a face beside it around the split position that has been settled already: a neighbor that moved wins.
        let stay = false;
        let move = false;
        for (const [g, v] of decided) {
          const h = [m.faces[g * 3], m.faces[g * 3 + 1], m.faces[g * 3 + 2]].map((x) => (x === newIndex ? split : x));
          if (h.includes(next) || h.includes(prev)) {
            if (v) move = true;
            else stay = true;
          }
        }
        predict = move ? Predict.MoveByNeighbor : stay ? Predict.StayByNeighbor : Predict.None;
      }
      const v = r.cu8(`cStayMove${predict}`);
      check(v <= 1, `A stay or move of ${v}`);
      decided.set(fi, v);
      if (v) {
        m.slot(newIndex);
        m.moveCorner(fi * 3 + c, newIndex);
        moved.push({ face: fi, corner: fi * 3 + c });
      }
    }

    // The faces that moved may change their attributes at that corner too.
    const diffuseAtSplit = localList(m.cornerDiffuse, atSplit);
    const specularAtSplit = localList(m.cornerSpecular, atSplit);
    const texAtSplit = m.cornerTex.map((layer) => localList(layer, atSplit));
    for (const mv of moved) {
      const shading = shadings[m.shading[mv.face]];
      if (usesDiffuse(shading)) m.cornerDiffuse[mv.corner] = readChange(r, { keep: 'cDiffuseKeepChange', type: 'cDiffuseChangeType', fresh: 'cDiffuseChangeIndexNew', local: 'cDiffuseChangeIndexLocal', global: 'cDiffuseChangeIndexGlobal' }, m.cornerDiffuse[mv.corner], firstDiffuse, newDiffuse, diffuseAtSplit, m.diffuse.length / 4);
      if (usesSpecular(shading)) m.cornerSpecular[mv.corner] = readChange(r, { keep: 'cSpecularKeepChange', type: 'cSpecularChangeType', fresh: 'cSpecularChangeIndexNew', local: 'cSpecularChangeIndexLocal', global: 'cSpecularChangeIndexGlobal' }, m.cornerSpecular[mv.corner], firstSpecular, newSpecular, specularAtSplit, m.specular.length / 4);
      for (let l = 0; l < (shading?.layers.length ?? 0); l++) m.cornerTex[l][mv.corner] = readChange(r, { keep: 'cTCKeepChange', type: 'cTCChangeType', fresh: 'cTCChangeIndexNew', local: 'cTCChangeIndexLocal', global: 'cTCChangeIndexGlobal' }, m.cornerTex[l][mv.corner], firstTex, newTex, texAtSplit[l], m.texCoords.length / 4);
    }

    // The new faces go in, and their corners' colors and texture coordinates follow.
    m.slot(newIndex);
    for (const c of created) {
      const face = m.addFace(c.face, c.shading);
      const shading = shadings[c.shading];
      const corners = roles(c.orientation).map((k) => face * 3 + k);
      // Local indices count in the attributes already used at the split position (for the split and new corners) or at the third.
      const lists = (indices: number[]): number[][] => {
        const pick = (pos: number): number[] => cornersAt(m, pos).filter((x) => !corners.includes(x));
        const atS = localList(indices, pick(split));
        return [atS, atS, localList(indices, pick(c.third))];
      };
      const readCorners = (dupContext: string, names: { type: string; local: string; global: string }, indices: number[], last: number[], poolSize: number): void => {
        const dup = r.cu8(dupContext);
        check(dup < 8, `A duplicate flag of ${dup}`);
        const local = lists(indices);
        for (let k = 0; k < 3; k++) {
          const value = dup & (1 << k) ? last[k] : readIndex(r, names, local[k], poolSize);
          indices[corners[k]] = value;
          last[k] = value;
        }
      };
      if (usesDiffuse(shading)) readCorners('cColorDup', { type: 'cColorIndexType', local: 'cColorIndexLocal', global: 'cColorIndexGlobal' }, m.cornerDiffuse, m.lastDiffuse, m.diffuse.length / 4);
      if (usesSpecular(shading)) readCorners('cColorDup', { type: 'cColorIndexType', local: 'cColorIndexLocal', global: 'cColorIndexGlobal' }, m.cornerSpecular, m.lastSpecular, m.specular.length / 4);
      for (let l = 0; l < (shading?.layers.length ?? 0); l++) readCorners('cTexCDup', { type: 'cTexCIndexType', local: 'cTextureIndexLocal', global: 'cTextureIndexGlobal' }, m.cornerTex[l], m.lastTex[l], m.texCoords.length / 4);
    }

    // The new position, as a difference from the split position.
    const sign = r.cu8('cPosDiffSign');
    check(sign < 8, `A position sign of ${sign}`);
    const dx = r.cu32('cPosDiffX');
    const dy = r.cu32('cPosDiffY');
    const dz = r.cu32('cPosDiffZ');
    const base = count > 0 ? [m.positions[split * 3], m.positions[split * 3 + 1], m.positions[split * 3 + 2]] : [0, 0, 0];
    const q = m.d.positionIQ;
    m.addPosition(base[0] + (sign & 1 ? -dx : dx) * q, base[1] + (sign & 2 ? -dy : dy) * q, base[2] + (sign & 4 ? -dz : dz) * q);

    if (!m.d.excludeNormals) {
      // Normals for each position around the new one, larger first, the new one included: they are read to keep the place, and drawing
      // makes its own from the faces.
      const around = new Set<number>([newIndex]);
      for (const fi of facesAt(m, newIndex)) for (let k = 0; k < 3; k++) around.add(m.faces[fi * 3 + k]);
      for (const p of [...around].sort((a, b) => b - a)) {
        const n = r.cu32('cNormlCnt');
        check(n <= 4096, `${n} new normals at one position`);
        for (let i = 0; i < n; i++) {
          r.cu8('cDiffNormalSign');
          r.cu32('cDiffNormalX');
          r.cu32('cDiffNormalY');
          r.cu32('cDiffNormalZ');
        }
        for (let i = facesAt(m, p).length; i > 0; i--) r.cu32('cNormlIdx');
      }
    }
  }
}

// ---------------------------------------------------------------- the scene's other blocks

interface Material {
  diffuse: [number, number, number];
  opacity: number;
}

function readMaterial(data: Uint8Array): { name: string; material: Material } {
  const r = new U3dBitReader(data);
  const name = r.string();
  r.u32();
  const color = (): [number, number, number] => [r.f32(), r.f32(), r.f32()];
  color();
  const diffuse = color();
  color();
  color();
  r.f32();
  const opacity = r.f32();
  return { name, material: { diffuse, opacity } };
}

/** A lit texture shader, for the name of the material it uses (9.8.2). */
function readShader(data: Uint8Array): { name: string; material: string } {
  const r = new U3dBitReader(data);
  const name = r.string();
  r.u32(); // attributes
  r.f32(); // alpha test reference
  r.u32(); // alpha test function
  r.u32(); // color blend function
  r.u32(); // render pass flags
  r.u32(); // shader channels
  r.u32(); // alpha texture channels
  return { name, material: r.string() };
}

/** A shading modifier, for the shaders it gives a model (9.7.2). */
function readShadingModifier(data: Uint8Array): { name: string; shaders: string[] } {
  const r = new U3dBitReader(data);
  const name = r.string();
  r.u32(); // chain index
  r.u32(); // attributes
  const lists = count(r.u32(), data, 4, 'shader lists');
  const shaders: string[] = [];
  for (let i = 0; i < lists; i++) {
    const n = count(r.u32(), data, 2, 'shaders');
    for (let j = 0; j < n; j++) shaders.push(r.string());
  }
  return { name, shaders };
}

// ---------------------------------------------------------------- the file

export function readU3d(bytes: Uint8Array, options: { trace?: (line: string) => void } = {}): U3dScene {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 32 || view.getUint32(0, true) !== 0x00443355) throw new Error('This is not a U3D file');
  const blocks: Block[] = [];
  const problems: string[] = [];
  readBlocks(bytes, 0, bytes.length, blocks, problems);
  if (!blocks.length || blocks[0].type !== 0x00443355) throw new Error('This is not a U3D file');
  const header = new U3dBitReader(blocks[0].data);
  const major = header.u16();
  const minor = header.u16();
  const profile = header.u32();
  header.u32();
  header.u32();
  header.u32();
  header.u32();
  const scene: U3dScene = { version: `${major}.${minor}`, nodes: [], meshes: new Map(), problems };
  if (profile & 8) scene.unitsScale = header.f64();
  const building = new Map<string, Building>();
  const materials = new Map<string, Material>();
  const shaders = new Map<string, string>();
  const shading = new Map<string, string[]>();
  for (const b of blocks.slice(1)) {
    try {
      switch (b.type) {
        case 0xffffff21:
        case 0xffffff22:
        case 0xffffff23:
        case 0xffffff24: {
          const r = new U3dBitReader(b.data);
          const name = r.string();
          const parents: U3dNode['parents'] = [];
          const n = count(r.u32(), b.data, 66, 'parents');
          for (let i = 0; i < n; i++) {
            const parent = r.string();
            const matrix: number[] = [];
            for (let k = 0; k < 16; k++) matrix.push(r.f32());
            parents.push({ name: parent, matrix });
          }
          const kind = b.type === 0xffffff21 ? 'group' : b.type === 0xffffff22 ? 'model' : b.type === 0xffffff23 ? 'light' : 'view';
          scene.nodes.push({ name, kind, parents, resource: kind === 'model' ? r.string() : undefined });
          break;
        }
        case 0xffffff31: {
          const d = readDeclaration(b.data);
          building.set(d.name, new Building(d));
          break;
        }
        case 0xffffff3b:
          readBaseMesh(b.data, building);
          break;
        case 0xffffff3c:
          readProgressive(b.data, building, options.trace);
          break;
        case 0xffffff45: {
          const s = readShadingModifier(b.data);
          shading.set(b.chain ?? s.name, s.shaders);
          break;
        }
        case 0xffffff53: {
          const s = readShader(b.data);
          shaders.set(s.name, s.material);
          break;
        }
        case 0xffffff54: {
          const mt = readMaterial(b.data);
          materials.set(mt.name, mt.material);
          break;
        }
        default:
          break;
      }
    } catch (e) {
      scene.problems.push(`${b.type.toString(16)}: ${(e as Error).message}`);
      // A mesh whose data went wrong keeps what was read before, and reads no further.
      if (b.type === 0xffffff3c || b.type === 0xffffff3b) {
        try {
          const m = building.get(new U3dBitReader(b.data).string());
          if (m) m.failed = (e as Error).message;
        } catch {
          /* a block too broken to name */
        }
      }
    }
  }
  for (const [name, m] of building) scene.meshes.set(name, finish(name, m));
  // Each model's color from its material, through the shading modifier in its chain and the shader that names the material.
  for (const n of scene.nodes) {
    if (n.kind !== 'model') continue;
    for (const s of shading.get(n.name) ?? []) {
      const mt = materials.get(shaders.get(s) ?? '');
      if (mt) {
        n.color = [mt.diffuse[0], mt.diffuse[1], mt.diffuse[2], mt.opacity];
        break;
      }
    }
    if (!n.color && materials.size === 1) {
      const mt = [...materials.values()][0];
      n.color = [mt.diffuse[0], mt.diffuse[1], mt.diffuse[2], mt.opacity];
    }
  }
  return scene;
}

/** The mesh as read, with its corner colors and texture coordinates, leaving out faces a reading that stopped short could not finish. */
function finish(name: string, m: Building): U3dMesh {
  const corners: number[] = [];
  for (let f = 0; f < m.faceCount; f++) {
    const c = [m.faces[f * 3], m.faces[f * 3 + 1], m.faces[f * 3 + 2]];
    if (c.every((x) => x < m.positionCount)) corners.push(f * 3, f * 3 + 1, f * 3 + 2);
  }
  const mesh: U3dMesh = { name, positions: Float32Array.from(m.positions), faces: Uint32Array.from(corners.map((c) => m.faces[c])) };
  if (m.failed || m.positionCount < m.d.positions) mesh.partial = { read: m.positionCount, declared: m.d.positions };
  if (corners.some((c) => m.cornerDiffuse[c] >= 0)) {
    // The reference encoder writes each color blue first, though the standard names red first: files it made were found to hold blue,
    // green, red, alpha in that order (docs/verification.md).
    const out = new Float32Array(corners.length * 4);
    const channel = [2, 1, 0, 3];
    corners.forEach((c, i) => {
      const k = m.cornerDiffuse[c];
      for (let j = 0; j < 4; j++) out[i * 4 + j] = k >= 0 ? m.diffuse[k * 4 + channel[j]] : 1;
    });
    mesh.cornerColors = out;
  }
  const layer = m.cornerTex[0];
  if (layer && corners.some((c) => layer[c] >= 0)) {
    const out = new Float32Array(corners.length * 2);
    corners.forEach((c, i) => {
      const k = layer[c];
      out[i * 2] = k >= 0 ? m.texCoords[k * 4] : 0;
      out[i * 2 + 1] = k >= 0 ? m.texCoords[k * 4 + 1] : 0;
    });
    mesh.cornerTexCoords = out;
  }
  return mesh;
}

/** What a view sets for a node: whether it shows, how opaque it is, and its place relative to its parent as 12 numbers. */
export interface U3dNodeState {
  visible?: boolean;
  opacity?: number;
  matrix?: number[];
}

/** Each mesh where its nodes put it, through every parent it hangs from. A view's settings, by node name, may hide a node and all that
 * hangs from it, make it less opaque (and what hangs from it with it), or put it elsewhere relative to its parents. */
export function placeU3d(scene: U3dScene, states?: Map<string, U3dNodeState>): U3dPlaced[] {
  const byName = new Map(scene.nodes.map((n) => [n.name, n]));
  const mul = (a: number[], b: number[]): number[] => {
    // Column-major 4 by 4, as the file writes them.
    const out = new Array(16).fill(0);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
    return out;
  };
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const four = (m: number[]): number[] => [m[0], m[1], m[2], 0, m[3], m[4], m[5], 0, m[6], m[7], m[8], 0, m[9], m[10], m[11], 1];
  const worlds = (name: string, depth: number): Array<{ matrix: number[]; opacity: number }> => {
    const node = byName.get(name);
    if (!node || depth > 32) return [{ matrix: identity, opacity: 1 }];
    const state = states?.get(name);
    if (state?.visible === false) return [];
    const own = state?.opacity ?? 1;
    if (!node.parents.length) return [{ matrix: state?.matrix ? four(state.matrix) : identity, opacity: own }];
    const out: Array<{ matrix: number[]; opacity: number }> = [];
    for (const p of node.parents) {
      const local = state?.matrix ? four(state.matrix) : p.matrix;
      for (const w of p.name && p.name !== name ? worlds(p.name, depth + 1) : [{ matrix: identity, opacity: 1 }]) out.push({ matrix: mul(w.matrix, local), opacity: w.opacity * own });
    }
    return out;
  };
  const placed: U3dPlaced[] = [];
  for (const n of scene.nodes) {
    if (n.kind !== 'model' || !n.resource) continue;
    const mesh = scene.meshes.get(n.resource);
    if (!mesh) continue;
    for (const w of worlds(n.name, 0)) placed.push(w.opacity < 1 ? { node: n.name, mesh, matrix: w.matrix, color: n.color, opacity: w.opacity } : { node: n.name, mesh, matrix: w.matrix, color: n.color });
  }
  return placed;
}
