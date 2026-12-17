// PRC (ISO 14739-1; Adobe's PRC Format Specification 8137), the format Acrobat and CAD exporters use for 3D models in PDF, read far
// enough to draw a model and measure it: the container and its compressed sections, the globals (colors, materials, styles and
// coordinate systems), the tree of product occurrences and part definitions with their representation items, the tessellations
// (triangles, fans and strips, with styles per triangle and colors per corner, and wires), and the exact geometry: B-rep bodies of faces
// on NURBS, planes, spheres, cylinders, cones, tori, ruled and swept surfaces, with their loops, edges and vertices, the highly
// compressed Bezier faces Asymptote writes, and wire bodies. Everything is written bit by bit with its own codes for numbers, so an
// entity Folio does not know stops the section it is in; what was read before it is kept, and the problem is said.
//
// The reading follows the parts of the specification that are published, and Asymptote's PRC writer and reader (LGPL-3.0) where the
// published text is silent; it was held to models of known shape written by Asymptote (see docs/verification.md).
import { Inflate } from 'fflate';
import { PRC_EXPONENT_RUNS, PRC_FREQUENT_DOUBLES } from './prc-doubles';

// ---------------------------------------------------------------- entity types (the specification's numbering)

export const PRC = {
  CRV_NURBS: 13,
  CRV_Circle: 14,
  CRV_Composite: 15,
  CRV_OnSurf: 16,
  CRV_Line: 22,
  CRV_PolyLine: 25,
  SURF_Blend01: 77,
  SURF_NURBS: 80,
  SURF_Cone: 81,
  SURF_Cylinder: 82,
  SURF_Plane: 86,
  SURF_Ruled: 87,
  SURF_Sphere: 88,
  SURF_Torus: 92,
  TOPO_Context: 141,
  TOPO_MultipleVertex: 143,
  TOPO_UniqueVertex: 144,
  TOPO_WireEdge: 145,
  TOPO_Edge: 146,
  TOPO_CoEdge: 147,
  TOPO_Loop: 148,
  TOPO_Face: 149,
  TOPO_Shell: 150,
  TOPO_Connex: 151,
  TOPO_SingleWireBody: 153,
  TOPO_BrepData: 154,
  TOPO_SingleWireBodyCompress: 155,
  TOPO_BrepDataCompress: 156,
  TESS_3D: 172,
  TESS_3D_Compressed: 173,
  TESS_Face: 174,
  TESS_3D_Wire: 175,
  TESS_Markup: 176,
  MISC_Attribute: 201,
  MISC_CartesianTransformation: 202,
  MISC_EntityReference: 203,
  MISC_ReferenceOnPRCBase: 205,
  MISC_ReferenceOnTopology: 206,
  MISC_GeneralTransformation: 207,
  RI_BrepModel: 232,
  RI_Curve: 233,
  RI_PointSet: 236,
  RI_PolyBrepModel: 237,
  RI_PolyWire: 238,
  RI_Set: 239,
  RI_CoordinateSystem: 240,
  ASM_ModelFile: 301,
  ASM_FileStructure: 302,
  ASM_FileStructureGlobals: 303,
  ASM_FileStructureTree: 304,
  ASM_FileStructureTessellation: 305,
  ASM_FileStructureGeometry: 306,
  ASM_FileStructureExtraGeometry: 307,
  ASM_ProductOccurence: 310,
  ASM_PartDefinition: 311,
  MKP_View: 501,
  MKP_Markup: 502,
  MKP_AnnotationItem: 504,
  GRAPH_Style: 701,
  GRAPH_Material: 702,
  GRAPH_Picture: 703,
  GRAPH_TextureApplication: 711,
  GRAPH_TextureDefinition: 712,
  GRAPH_LinePattern: 721,
  GRAPH_AmbientLight: 731,
  GRAPH_SceneDisplayParameters: 741,
  GRAPH_Camera: 742,
} as const;

/** Types whose base data carries identifiers, so that other entities and PDF can refer to them. */
const ELIGIBLE = new Set([
  203, 204, 232, 233, 234, 235, 236, 237, 238, 239, 240, 310, 311, 320, 501, 502, 503, 504, 505, 506, 701, 702, 711, 712, 721, 723, 724, 725, 726, 731,
  732, 733, 734, 741, 742,
]);

// ---------------------------------------------------------------- what is read

/** A 4x4 matrix, column by column, that takes points from an entity's own space into its parent's. */
export type PrcMatrix = number[];

export interface PrcGraphics {
  /** The layer, or -1. */
  layer: number;
  /** The style in the globals' list, or -1 where the entity has none of its own. */
  style: number;
  /** PRC_GRAPHICS_* bits: shown, and how color and other settings pass between parents and children. */
  behaviour: number;
}

export interface PrcStyle {
  name: string;
  lineWidth: number;
  /** Whether the index is of a material rather than of a color. */
  isMaterial: boolean;
  /** Into the colors or the materials, or -1. */
  index: number;
  /** 0 to 255 where the style has one; 255 is opaque. */
  transparency?: number;
}

export interface PrcMaterial {
  kind: 'generic' | 'texture';
  /** Indices into the colors, or -1. */
  ambient: number;
  diffuse: number;
  emissive: number;
  specular: number;
  shininess: number;
  diffuseAlpha: number;
  /** Ambient, diffuse, emissive and specular alphas, as written. */
  alphas?: number[];
  /** For a texture application: the generic material it is applied over, the texture it applies. */
  material?: number;
  texture?: number;
}

/** What every representation item has: its name, graphics, coordinate system, tessellation, and the identifier others refer to it by. */
interface PrcItemBase {
  name: string;
  graphics: PrcGraphics;
  localCs: number;
  tess: number;
  uid: number;
}

export type PrcItem =
  | (PrcItemBase & { kind: 'brep'; context: number; body: number; closed: boolean })
  | (PrcItemBase & { kind: 'poly'; closed: boolean })
  | (PrcItemBase & { kind: 'curve'; context: number; body: number })
  | (PrcItemBase & { kind: 'polywire' })
  | (PrcItemBase & { kind: 'points'; points: number[] })
  | (PrcItemBase & { kind: 'set'; items: PrcItem[] })
  | (PrcItemBase & { kind: 'coordinates'; matrix: PrcMatrix });

/** Graphics an occurrence gives one entity within it, such as another color for a part or for faces of it (an entity reference). */
export interface PrcOverride {
  style: number;
  behaviour: number;
  /** A whole entity: its type, its file structure where that is another, and its identifier. */
  target?: { type: number; in?: string; uid: number };
  /** Topology within a body: its type (a face, an edge), the body's model, and the indices that find it. */
  topology?: { type: number; in?: string; uid: number; indices: number[] };
}

export interface PrcPart {
  name: string;
  graphics: PrcGraphics;
  bounds: [number, number, number, number, number, number];
  items: PrcItem[];
}

export interface PrcOccurrence {
  name: string;
  graphics: PrcGraphics;
  /** The part definition, or -1. */
  part: number;
  /** The occurrence this one is an instance of, or -1, and the file structure it is in where it is another. */
  prototype: number;
  prototypeIn?: string;
  /** An occurrence holding more of this one's content, or -1. */
  external: number;
  externalIn?: string;
  sons: number[];
  location: PrcMatrix | null;
  /** Millimetres per unit, where the occurrence says. */
  unit?: number;
  /** What it is (product information flags): the default configuration (1), internal (2), a container of configurations (4), a
   * configuration (8), a view (0x10). */
  flags: number;
  /** Graphics it gives entities within it. */
  overrides: PrcOverride[];
  /** Whether data after its place in the assembly (markup, views and the like) could not be read and was stepped over. */
  partial?: boolean;
}

export interface PrcTessFace {
  /** Styles, one for the face or one per triangle, or -1. */
  styles: number[];
  flags: number;
  start: number;
  sizes: number[];
  texIndexes: number;
  /** r, g, b, a of each point of the face's entities, 0 to 255, where the face has colors. */
  colors?: Uint8Array;
}

export type PrcTess =
  | {
      kind: '3d';
      coords: Float64Array;
      normals: Float64Array;
      texCoords: Float64Array;
      indices: Uint32Array;
      faces: PrcTessFace[];
      /** Whether the triangles carry indices of normals of their own. */
      hasNormals: boolean;
    }
  | { kind: 'wire'; coords: Float64Array; wires: number[]; colors?: Uint8Array; segmentColors: boolean }
  | { kind: 'markup'; coords: Float64Array; texts: string[] }
  | { kind: 'unread'; type: number };

export interface PrcCurve {
  type: number;
  is3d: boolean;
  transform: PrcMatrix | null;
  /** The interval the curve is used on, and the parameter's scale and shift. */
  interval: [number, number];
  a: number;
  b: number;
  /** Per type: radius; NURBS degree, control points (x, y, z, w with x, y, z already weighted), knots; polyline points; composite parts. */
  radius?: number;
  degree?: number;
  rational?: boolean;
  points?: number[];
  knots?: number[];
  parts?: Array<{ curve: PrcCurve; sense: boolean }>;
}

export interface PrcSurface {
  type: number;
  transform: PrcMatrix | null;
  /** The parameter domain [u0, v0, u1, v1], the swap, and each parameter's scale and shift. */
  domain: [number, number, number, number];
  swap: boolean;
  ua: number;
  va: number;
  ub: number;
  vb: number;
  radius?: number;
  radius2?: number;
  angle?: number;
  degreeU?: number;
  degreeV?: number;
  countU?: number;
  countV?: number;
  rational?: boolean;
  points?: number[];
  knotsU?: number[];
  knotsV?: number[];
  curves?: Array<PrcCurve | null>;
  /** For a highly compressed face, the step its control points were rounded to. */
  step?: number;
}

export interface PrcCoEdge {
  edge: { curve: PrcCurve | null; interval?: [number, number]; start?: number[]; end?: number[] } | null;
  uv: PrcCurve | null;
  /** 0 opposite, 1 same, 2 unknown. */
  sense: number;
  uvSense: number;
}

export interface PrcFace {
  surface: PrcSurface | null;
  domain?: [number, number, number, number];
  loops: PrcCoEdge[][];
  outer: number;
  /** How the surface's normal points against the shell's: 0 opposite, 1 same, 2 unknown. */
  orientation: number;
  graphics?: PrcGraphics;
}

export interface PrcBody {
  kind: 'brep' | 'wire';
  faces: PrcFace[];
  wires: Array<{ curve: PrcCurve | null; interval?: [number, number] }>;
}

export interface PrcContext {
  scale: number;
  bodies: Array<PrcBody | null>;
}

export interface PrcFileStructure {
  uuid: string;
  colors: Array<[number, number, number]>;
  materials: PrcMaterial[];
  styles: PrcStyle[];
  coordinateSystems: Array<PrcMatrix | null>;
  pictures: number;
  textures: number;
  parts: PrcPart[];
  occurrences: PrcOccurrence[];
  /** The occurrence the file structure's tree starts at, where it says, or -1. */
  root: number;
  tessellations: PrcTess[];
  contexts: PrcContext[];
  /** The hints the writer gives for tessellating exact geometry. */
  chordHeightRatio?: number;
  angleDegrees?: number;
  /** Descriptions of data added to entity types after the oldest version that may read the file. */
  schemas?: Array<{ type: number; tokens: number[] }>;
  /** Why its exact geometry could not be read, where it could not. */
  exactUnread?: string;
}

export interface PrcFile {
  version: { read: number; authoring: number };
  structures: PrcFileStructure[];
  /** The occurrences the model starts at. */
  roots: Array<{ structure: number; occurrence: number }>;
  /** Millimetres per unit of the model, where it says. */
  unit?: number;
  schemas?: Array<{ type: number; tokens: number[] }>;
  problems: string[];
  /** Those of the problems that cannot change the shapes drawn: data after an occurrence's place in the assembly (markup, views and
   * the like), and exact geometry and its colors, which placing reports again where a part needed them. */
  minor: string[];
}

// ---------------------------------------------------------------- reading bits

class PrcEnd extends Error {
  constructor(where: string) {
    super(`The data ends early, in ${where}`);
  }
}

/** A problem with what is written, as against the data ending. */
class PrcBad extends Error {}

const SCRATCH = new DataView(new ArrayBuffer(8));
const BYTES = new Uint8Array(SCRATCH.buffer);
const UTF8 = new TextDecoder('utf-8');

interface DoubleTrie {
  zero: Int32Array;
  one: Int32Array;
}
let trie: DoubleTrie | null = null;

/** The prefix code of PRC's doubles as a tree: a child of -1-n is entry n (exponents 0 to 2047, then the frequent values). */
function doubleTrie(): DoubleTrie {
  if (trie) return trie;
  const zero: number[] = [0];
  const one: number[] = [0];
  const add = (length: number, code: number, leaf: number): void => {
    let node = 0;
    for (let i = length - 1; i >= 0; i--) {
      const side = (code >>> i) & 1 ? one : zero;
      if (i === 0) {
        if (side[node] !== 0) throw new Error('The PRC double table has two codes alike');
        side[node] = -1 - leaf;
        return;
      }
      let next = side[node];
      if (next < 0) throw new Error('The PRC double table has a code inside another');
      if (next === 0) {
        next = zero.length;
        zero.push(0);
        one.push(0);
        side[node] = next;
      }
      node = next;
    }
  };
  let exponent = 0;
  for (let r = 0; r < PRC_EXPONENT_RUNS.length; r += 3) for (let k = 0; k < PRC_EXPONENT_RUNS[r]; k++) add(PRC_EXPONENT_RUNS[r + 1], PRC_EXPONENT_RUNS[r + 2] + k, exponent++);
  for (let f = 0; f < PRC_FREQUENT_DOUBLES.length; f += 4) add(PRC_FREQUENT_DOUBLES[f], PRC_FREQUENT_DOUBLES[f + 1], 2048 + f / 4);
  trie = { zero: Int32Array.from(zero), one: Int32Array.from(one) };
  return trie;
}

/** PRC's compressed values (the specification's basic compressed types), read highest bit first. */
export class PrcBits {
  private pos = 0;
  private readonly end: number;
  /** The name and graphics last written in full, which later entities may repeat with a single bit. */
  private currentName = '';
  private current: PrcGraphics = { layer: -1, style: -1, behaviour: 1 };

  constructor(
    private readonly data: Uint8Array,
    private readonly where: string,
  ) {
    this.end = data.length * 8;
  }

  get position(): number {
    return this.pos;
  }

  /** The PRC unique identifier of the last entity whose base was read, or -1. */
  lastUid = -1;

  /** Where the reading is, with the name and graphics later entities may repeat, to go back to. */
  save(): { pos: number; name: string; graphics: PrcGraphics; uid: number } {
    return { pos: this.pos, name: this.currentName, graphics: { ...this.current }, uid: this.lastUid };
  }

  restore(s: { pos: number; name: string; graphics: PrcGraphics; uid: number }): void {
    this.pos = s.pos;
    this.currentName = s.name;
    this.current = { ...s.graphics };
    this.lastUid = s.uid;
  }

  /** Where a run of bits next starts, from a position, or -1. */
  find(bits: string, from: number): number {
    const last = this.end - bits.length;
    outer: for (let p = Math.max(0, from); p <= last; p++) {
      for (let k = 0; k < bits.length; k++) {
        const b = (this.data[(p + k) >>> 3] >>> (7 - ((p + k) & 7))) & 1;
        if (b !== (bits.charCodeAt(k) - 48)) continue outer;
      }
      return p;
    }
    return -1;
  }

  get left(): number {
    return this.end - this.pos;
  }

  bit(): number {
    if (this.pos >= this.end) throw new PrcEnd(this.where);
    const v = (this.data[this.pos >>> 3] >>> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return v;
  }

  bool(): boolean {
    return this.bit() === 1;
  }

  /** n bits, highest first, as an unsigned number (up to 32). */
  bits(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 2 + this.bit();
    return v;
  }

  byte(): number {
    if (this.pos + 8 > this.end) throw new PrcEnd(this.where);
    const i = this.pos >>> 3;
    const s = this.pos & 7;
    this.pos += 8;
    return s === 0 ? this.data[i] : ((this.data[i] << s) | (this.data[i + 1] >>> (8 - s))) & 0xff;
  }

  skip(n: number): void {
    if (n > this.left) throw new PrcEnd(this.where);
    this.pos += n;
  }

  /** WriteUnsignedInteger: each byte, lowest first, after a 1 bit; a 0 bit ends it. */
  uint(): number {
    let v = 0;
    let n = 0;
    while (this.bit()) {
      if (n === 4) throw new PrcBad(`A number in ${this.where} runs past 32 bits, which says the reading has lost its place`);
      v += this.byte() * 2 ** (8 * n);
      n++;
    }
    return v;
  }

  /** WriteInteger: as the unsigned form, with the last byte's top bit the sign. */
  int(): number {
    let v = 0;
    let n = 0;
    while (this.bit()) {
      if (n === 4) throw new PrcBad(`A number in ${this.where} runs past 32 bits, which says the reading has lost its place`);
      v += this.byte() * 2 ** (8 * n);
      n++;
    }
    if (n > 0 && v >= 2 ** (8 * n - 1)) v -= 2 ** (8 * n);
    return v;
  }

  /** A count of things to follow, each taking at least the given number of bits, so that a damaged count is caught before it is used. */
  count(minBits = 1, what = 'a list'): number {
    const n = this.uint();
    if (n * minBits > this.left) throw new PrcBad(`${what} in ${this.where} says it has ${n} entries, more than the data could hold`);
    return n;
  }

  string(): string {
    if (!this.bit()) return '';
    const n = this.count(8, 'A string');
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = this.byte();
    return UTF8.decode(out);
  }

  /** WriteDouble: a code for the exponent or for a frequent value, the sign, then the mantissa with repeated bytes written short. */
  double(): number {
    const t = doubleTrie();
    let node = 0;
    let leaf = -1;
    for (let i = 0; i < 22; i++) {
      const next = this.bit() ? t.one[node] : t.zero[node];
      if (next < 0) {
        leaf = -1 - next;
        break;
      }
      node = next;
    }
    if (leaf < 0) throw new PrcBad(`A number in ${this.where} has a code PRC does not have, which says the reading has lost its place`);
    if (leaf >= 2048) {
      const f = (leaf - 2048) * 4;
      const hi = PRC_FREQUENT_DOUBLES[f + 2];
      const lo = PRC_FREQUENT_DOUBLES[f + 3];
      // Zero is written alone, without a sign.
      if (hi === 0 && lo === 0) return 0;
      const negative = this.bit();
      SCRATCH.setUint32(0, hi);
      SCRATCH.setUint32(4, lo);
      const v = SCRATCH.getFloat64(0);
      return negative ? -v : v;
    }
    const exponent = leaf;
    const negative = this.bit();
    // The value's bytes, lowest first.
    BYTES.fill(0);
    BYTES[7] = (negative << 7) | (exponent >>> 4);
    BYTES[6] = ((exponent & 15) << 4) | (exponent === 2047 ? 8 : 0);
    if (this.bit()) {
      BYTES[6] |= this.bits(4);
      for (let k = 5; k >= 0; k--) {
        if (this.bit()) {
          BYTES[k] = this.byte();
          continue;
        }
        const back = this.bits(3);
        if (back === 0) {
          // The rest repeat the byte before.
          const b = BYTES[k + 1];
          for (let j = k; j >= 0; j--) BYTES[j] = b;
          break;
        }
        if (back === 6) {
          // The rest repeat the byte before, except the last, which follows.
          const b = BYTES[k + 1];
          for (let j = k; j >= 1; j--) BYTES[j] = b;
          BYTES[0] = this.byte();
          break;
        }
        if (k + back > 7) throw new PrcBad(`A number in ${this.where} repeats a byte it does not have`);
        BYTES[k] = BYTES[k + back];
      }
    }
    return SCRATCH.getFloat64(0, true);
  }

  vec3(): [number, number, number] {
    return [this.double(), this.double(), this.double()];
  }

  /** SerializeName: a bit for the same name as the last one written, else the name. */
  name(): string {
    if (this.bool()) return this.currentName;
    this.currentName = this.string();
    return this.currentName;
  }

  /** SerializeGraphics: a bit for the same graphics as the last written, else the layer, style and behaviour. For an entity with
   * graphics, what newer versions added to such entities follows. */
  graphics(ofEntity = true): PrcGraphics {
    if (!this.bool()) {
      const layer = this.uint() - 1;
      const style = this.uint() - 1;
      const behaviour = this.byte() | (this.byte() << 8);
      this.current = { layer, style, behaviour };
    }
    const g = { ...this.current };
    if (ofEntity) this.added(2);
    return g;
  }

  // What a file's schema says newer versions of PRC added to entity types, and the skipping of it. The schema is a list of tokens for
  // each type that grew: a block holding a block for each version, with the data that version added. Folio reads the 8137 layout, so
  // it skips the data of later versions, following the tokens. The tokens' meanings are not in the published pages; these are the ones
  // real files were seen to use, read as their data bears out: values (0 a bit, 1 a double, 2 a character, 3 an integer, 4 an
  // unsigned integer, 5 a string), 16 an array of the block after it, 17 37 a condition read as a bit, the rest of the block being there
  // only when it is set, 19 and 21 a block's start and end, 20 a version. Others stop the reading, with the reason said.
  private additions = new Map<number, number[][]>();
  private unknownSchemas = new Set<number>();

  useSchemas(schemas: Array<{ type: number; tokens: number[] }> | undefined): void {
    for (const s of schemas ?? []) {
      const blocks = versionBlocks(s.tokens);
      if (!blocks) this.unknownSchemas.add(s.type);
      else {
        const newer = blocks.filter((b) => b.version > READ_VERSION).map((b) => b.body);
        if (newer.length) this.additions.set(s.type, newer);
      }
    }
  }

  /** Skips what newer versions added to an entity of a type, at the end of the entity's own data. */
  added(type: number): void {
    if (this.unknownSchemas.has(type)) this.unsupported(`data a newer PRC adds to entities of type ${type}`);
    for (const tokens of this.additions.get(type) ?? []) this.runTokens(tokens, 0, tokens.length, type);
  }

  private runTokens(tokens: number[], start: number, end: number, type: number): void {
    let i = start;
    while (i < end) {
      const t = tokens[i++];
      switch (t) {
        case 0:
          this.bit();
          break;
        case 1:
          this.double();
          break;
        case 2:
          this.byte();
          break;
        case 3:
          this.int();
          break;
        case 4:
          this.uint();
          break;
        case 5:
          this.string();
          break;
        case 16: {
          if (tokens[i] !== 19) return this.unsupported(`an array a newer PRC adds to entities of type ${type}`);
          const close = blockEnd(tokens, i + 1);
          const n = this.count(1, 'Data a newer PRC adds');
          for (let k = 0; k < n; k++) this.runTokens(tokens, i + 1, close, type);
          i = close + 1;
          break;
        }
        case 17:
          if (tokens[i] !== 37) return this.unsupported(`a condition a newer PRC puts on entities of type ${type}`);
          i++;
          if (!this.bool()) return;
          break;
        case 19: {
          const close = blockEnd(tokens, i);
          this.runTokens(tokens, i, close, type);
          i = close + 1;
          break;
        }
        default:
          return this.unsupported(`data a newer PRC adds to entities of type ${type} (schema token ${t})`);
      }
    }
  }

  resetGraphics(): void {
    this.current = { layer: -1, style: -1, behaviour: 1 };
  }

  attributes(): void {
    const n = this.count(2, 'The attributes');
    for (let i = 0; i < n; i++) {
      this.expect(PRC.MISC_Attribute, 'an attribute');
      this.attributeTitle();
      const keys = this.count(2, 'An attribute');
      for (let k = 0; k < keys; k++) {
        this.attributeTitle();
        const type = this.uint();
        if (type === 1) this.int();
        else if (type === 2) this.double();
        else if (type === 3) this.uint();
        else if (type === 4) this.string();
      }
    }
  }

  private attributeTitle(): void {
    if (this.bool()) this.uint();
    else this.string();
  }

  /** SerializeContentPRCBase: attributes, name, and for entities others can refer to, their identifiers. */
  base(type: number): string {
    this.attributes();
    const name = this.name();
    this.lastUid = -1;
    if (ELIGIBLE.has(type)) {
      this.uint();
      this.uint();
      this.lastUid = this.uint();
    }
    this.added(1);
    return name;
  }

  /** SerializeBaseTopology and SerializeBaseGeometry: optional attributes, name and identifier. */
  baseTopology(): string {
    if (!this.bool()) return '';
    this.attributes();
    const name = this.name();
    this.uint();
    return name;
  }

  userData(): void {
    this.skip(this.uint());
  }

  uuid(): string {
    return [this.uint(), this.uint(), this.uint(), this.uint()].map((v) => v.toString(16).padStart(8, '0')).join('-');
  }

  expect(type: number, what: string): void {
    const t = this.uint();
    if (t !== type) throw new PrcBad(`Expected ${what} (type ${type}) in ${this.where}, found type ${t}`);
  }

  unsupported(what: string): never {
    throw new PrcBad(`${what[0].toUpperCase()}${what.slice(1)} in ${this.where} is a part of PRC Folio does not read`);
  }
}

/** The version whose layout Folio reads: Adobe's PRC Format Specification 8137. */
const READ_VERSION = 8137;

/** Tokens that take a value after them, so that a scan for a block's end steps over it. */
const TOKEN_WITH_VALUE = new Set([6, 20, 24, 25, 26, 39]);

/** Where the block whose body starts at i ends: its closing token. */
function blockEnd(tokens: number[], i: number): number {
  let depth = 0;
  for (; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === 19) depth++;
    else if (t === 21) {
      if (depth === 0) return i;
      depth--;
    } else if (TOKEN_WITH_VALUE.has(t)) i++;
  }
  return tokens.length;
}

/** A schema's blocks of data, by the version that added them: [19, (39 n), (20 version ... 21)*, 21]. */
function versionBlocks(tokens: number[]): Array<{ version: number; body: number[] }> | null {
  if (tokens[0] !== 19) return null;
  const out: Array<{ version: number; body: number[] }> = [];
  for (let i = 1; i < tokens.length; ) {
    const t = tokens[i++];
    if (t === 21) return out;
    if (t === 39) i++;
    else if (t === 20) {
      const version = tokens[i++];
      const end = blockEnd(tokens, i);
      if (end >= tokens.length) return null;
      out.push({ version, body: tokens.slice(i, end) });
      i = end + 1;
    } else return null;
  }
  return null;
}

// ---------------------------------------------------------------- transformations

const IDENTITY: PrcMatrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function cross(a: number[], b: number[]): number[] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

/** A matrix from axes, an origin and scales along each axis. */
function frame(x: number[], y: number[], z: number[], origin: number[], s: number[] = [1, 1, 1]): PrcMatrix {
  return [x[0] * s[0], x[1] * s[0], x[2] * s[0], 0, y[0] * s[1], y[1] * s[1], y[2] * s[1], 0, z[0] * s[2], z[1] * s[2], z[2] * s[2], 0, origin[0], origin[1], origin[2], 1];
}

/** SerializeTransformation3d: a Cartesian transformation (origin, axes, scales) or a general 4x4 one. */
function readTransformation3d(r: PrcBits): PrcMatrix {
  const type = r.uint();
  if (type === PRC.MISC_GeneralTransformation) {
    const m: number[] = [];
    // Written column by column, as Fortran would.
    for (let i = 0; i < 16; i++) m.push(r.double());
    return m;
  }
  if (type !== PRC.MISC_CartesianTransformation) throw new PrcBad(`Expected a transformation, found type ${type}`);
  const behaviour = r.byte();
  let origin = [0, 0, 0];
  let x = [1, 0, 0];
  let y = [0, 1, 0];
  let z = [0, 0, 1];
  let scale = [1, 1, 1];
  if (behaviour & 0x01) origin = r.vec3();
  if (behaviour & 0x20) {
    x = r.vec3();
    y = r.vec3();
    z = r.vec3();
  } else if (behaviour & 0x02) {
    x = r.vec3();
    y = r.vec3();
    z = cross(x, y);
  }
  if (behaviour & 0x04 && !(behaviour & 0x20)) z = z.map((v) => -v);
  if (behaviour & 0x10) scale = r.vec3();
  else if (behaviour & 0x08) {
    const s = r.double();
    scale = [s, s, s];
  }
  if (behaviour & 0x40) for (let i = 0; i < 4; i++) r.double();
  return frame(x, y, z, origin, scale);
}

/** SerializeTransformation, on curves and surfaces: optional origin, x and y axes and a uniform scale. */
function readGeometryTransform(r: PrcBits, is3d: boolean): PrcMatrix | null {
  if (!r.bool()) return null;
  const behaviour = r.byte();
  const v = (): number[] => (is3d ? r.vec3() : [r.double(), r.double(), 0]);
  let origin = [0, 0, 0];
  let x = [1, 0, 0];
  let y = [0, 1, 0];
  let s = 1;
  if (behaviour & 0x01) origin = v();
  if (behaviour & 0x02) {
    x = v();
    y = v();
  }
  if (behaviour & 0x08) s = r.double();
  return frame(x, y, cross(x, y), origin, [s, s, s]);
}

export function multiply(a: PrcMatrix, b: PrcMatrix): PrcMatrix {
  const out = new Array<number>(16);
  for (let c = 0; c < 4; c++)
    for (let row = 0; row < 4; row++) out[c * 4 + row] = a[row] * b[c * 4] + a[4 + row] * b[c * 4 + 1] + a[8 + row] * b[c * 4 + 2] + a[12 + row] * b[c * 4 + 3];
  return out;
}

export function applyMatrix(m: PrcMatrix | null, p: number[]): [number, number, number] {
  if (!m) return [p[0], p[1], p[2]];
  return [m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]];
}

export { IDENTITY as PRC_IDENTITY };

// ---------------------------------------------------------------- the container

const MAX_SECTION = 512 * 1024 * 1024;

/** A phrase made the start of a sentence. */
const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

function inflateSection(data: Uint8Array, where: string): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let failed: unknown = null;
  try {
    const inf = new Inflate((chunk) => {
      total += chunk.length;
      if (total > MAX_SECTION) throw new PrcBad(`${capital(where)} would take more than ${MAX_SECTION / 1024 / 1024} MB once decompressed`);
      chunks.push(chunk);
    });
    // Without the 2-byte zlib header, which fflate's Inflate does not take.
    inf.push(data.subarray(2), true);
  } catch (e) {
    if (e instanceof PrcBad) throw e;
    failed = e;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  if (failed && !out.length) throw new PrcBad(`${capital(where)} could not be decompressed`);
  return out;
}

/** Whether some bytes are a PRC file. */
export function isPrc(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0x50 && bytes[1] === 0x52 && bytes[2] === 0x43;
}

export function readPrc(bytes: Uint8Array): PrcFile {
  if (!isPrc(bytes) || bytes.length < 51) throw new Error('This is not a PRC file');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (at: number): number => {
    if (at + 4 > bytes.length) throw new Error('The PRC file ends inside its header');
    return view.getUint32(at, true);
  };
  const problems: string[] = [];
  const minor: string[] = [];
  const version = { read: u32(3), authoring: u32(7) };
  let at = 43;
  const nStructures = u32(at);
  at += 4;
  if (nStructures > (bytes.length - at) / 24) throw new Error('The PRC header says it has more file structures than it could hold');
  const infos: Array<{ uuid: string; offsets: number[] }> = [];
  for (let i = 0; i < nStructures; i++) {
    const uuid = [u32(at), u32(at + 4), u32(at + 8), u32(at + 12)].map((v) => v.toString(16).padStart(8, '0')).join('-');
    const nOffsets = u32(at + 20);
    at += 24;
    if (nOffsets > 64) throw new Error('The PRC header has a file structure with more sections than PRC has');
    const offsets: number[] = [];
    for (let k = 0; k < nOffsets; k++, at += 4) offsets.push(u32(at));
    infos.push({ uuid, offsets });
  }
  const modelOffset = u32(at);
  at += 4;
  // The end of the file as the header gives it; only used as a boundary.
  u32(at);
  const boundaries = new Set<number>([bytes.length, modelOffset]);
  for (const info of infos) for (const o of info.offsets) if (o < bytes.length) boundaries.add(o);
  const sorted = [...boundaries].sort((a, b) => a - b);
  const section = (start: number, where: string): Uint8Array => {
    if (start <= 0 || start >= bytes.length) throw new PrcBad(`${capital(where)} starts outside the file`);
    const end = sorted.find((b) => b > start) ?? bytes.length;
    return inflateSection(bytes.subarray(start, end), where);
  };

  const structures: PrcFileStructure[] = [];
  infos.forEach((info, i) => {
    const fs: PrcFileStructure = {
      uuid: info.uuid,
      colors: [],
      materials: [],
      styles: [],
      coordinateSystems: [],
      pictures: 0,
      textures: 0,
      parts: [],
      occurrences: [],
      root: -1,
      tessellations: [],
      contexts: [],
    };
    structures.push(fs);
    const label = infos.length > 1 ? ` of file structure ${i + 1}` : '';
    const sections: Array<[string, (r: PrcBits) => void]> = [
      ['globals', (r) => readGlobals(r, fs)],
      ['tree', (r) => readTree(r, fs, problems, minor, `the tree${label}`)],
      ['tessellation', (r) => readTessellation(r, fs)],
      ['geometry', (r) => readGeometry(r, fs)],
      ['extra geometry', (r) => readExtraGeometry(r, fs)],
    ];
    sections.forEach(([name, read], k) => {
      const where = `the ${name}${label}`;
      const offset = info.offsets[k + 1];
      if (offset === undefined) {
        problems.push(`The file has no ${name} section${label}`);
        return;
      }
      try {
        const r = new PrcBits(section(offset, where), where);
        r.useSchemas(fs.schemas);
        read(r);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        problems.push(message);
        // Exact geometry is drawn only where a part has no triangles of its own, which placing says.
        if (name === 'geometry') fs.exactUnread = message;
        if (name === 'geometry' || name === 'extra geometry') minor.push(message);
      }
    });
  });

  const file: PrcFile = { version, structures, roots: [], problems, minor };
  try {
    const r = new PrcBits(section(modelOffset, 'the model file data'), 'the model file data');
    file.schemas = readSchema(r);
    r.useSchemas(file.schemas);
    r.expect(PRC.ASM_ModelFile, 'the model file');
    r.base(PRC.ASM_ModelFile);
    r.bool();
    const unit = r.double();
    if (unit > 0 && Number.isFinite(unit)) file.unit = unit;
    const n = r.count(6, 'The model file');
    for (let i = 0; i < n; i++) {
      const uuid = r.uuid();
      const index = r.uint() - 1;
      r.bool();
      const s = structures.findIndex((x) => x.uuid === uuid);
      if (s >= 0 && index >= 0) file.roots.push({ structure: s, occurrence: index });
      else problems.push('The model file names a product occurrence in a file structure the file does not have');
    }
  } catch (e) {
    problems.push(e instanceof Error ? e.message : String(e));
  }
  return file;
}

/** Serialize Schema: for entity types whose data grew after the oldest version that may read the file, tokens describing the data. */
function readSchema(r: PrcBits): Array<{ type: number; tokens: number[] }> {
  const n = r.count(2, 'The schema');
  const out: Array<{ type: number; tokens: number[] }> = [];
  for (let i = 0; i < n; i++) {
    const type = r.uint();
    const count = r.count(1, 'A schema');
    const tokens: number[] = [];
    for (let k = 0; k < count; k++) tokens.push(r.uint());
    out.push({ type, tokens });
  }
  return out;
}

// ---------------------------------------------------------------- globals

function readGlobals(r: PrcBits, fs: PrcFileStructure): void {
  fs.schemas = readSchema(r);
  r.useSchemas(fs.schemas);
  r.expect(PRC.ASM_FileStructureGlobals, 'the globals');
  r.base(PRC.ASM_FileStructureGlobals);
  const referenced = r.count(4, 'The referenced file structures');
  for (let i = 0; i < referenced; i++) r.uuid();
  fs.chordHeightRatio = r.double();
  fs.angleDegrees = r.double();
  r.string();
  const fonts = r.count(3, 'The fonts');
  for (let i = 0; i < fonts; i++) {
    r.string();
    r.uint();
    const keys = r.count(9, 'A font');
    for (let k = 0; k < keys; k++) {
      r.uint();
      r.byte();
    }
  }
  const colors = r.count(6, 'The colors');
  for (let i = 0; i < colors; i++) fs.colors.push([r.double(), r.double(), r.double()]);
  const pictures = r.count(8, 'The pictures');
  for (let i = 0; i < pictures; i++) {
    r.expect(PRC.GRAPH_Picture, 'a picture');
    r.base(PRC.GRAPH_Picture);
    r.int();
    r.uint();
    r.uint();
    r.uint();
    r.added(PRC.GRAPH_Picture);
    fs.pictures++;
  }
  const textures = r.count(8, 'The textures');
  for (let i = 0; i < textures; i++) {
    readTextureDefinition(r);
    fs.textures++;
  }
  const materials = r.count(8, 'The materials');
  for (let i = 0; i < materials; i++) fs.materials.push(readMaterial(r));
  const patterns = r.count(8, 'The line patterns');
  for (let i = 0; i < patterns; i++) {
    r.expect(PRC.GRAPH_LinePattern, 'a line pattern');
    r.base(PRC.GRAPH_LinePattern);
    const lengths = r.count(2, 'A line pattern');
    for (let k = 0; k < lengths; k++) r.double();
    r.double();
    r.bool();
    r.added(PRC.GRAPH_LinePattern);
  }
  const styles = r.count(8, 'The styles');
  for (let i = 0; i < styles; i++) {
    r.expect(PRC.GRAPH_Style, 'a style');
    const name = r.base(PRC.GRAPH_Style);
    const lineWidth = r.double();
    r.bool();
    r.uint();
    const isMaterial = r.bool();
    const index = isMaterial ? r.uint() - 1 : colorIndex(r);
    const style: PrcStyle = { name, lineWidth, isMaterial, index };
    if (r.bool()) style.transparency = r.byte();
    for (let k = 0; k < 3; k++) if (r.bool()) r.byte();
    r.added(PRC.GRAPH_Style);
    fs.styles.push(style);
  }
  const fills = r.count(8, 'The fill patterns');
  if (fills) r.unsupported('a fill pattern');
  const systems = r.count(8, 'The coordinate systems');
  for (let i = 0; i < systems; i++) {
    const item = readItem(r);
    fs.coordinateSystems.push(item.kind === 'coordinates' ? item.matrix : null);
  }
  r.added(PRC.ASM_FileStructureGlobals);
  r.userData();
}

function readTextureDefinition(r: PrcBits): void {
  r.expect(PRC.GRAPH_TextureDefinition, 'a texture');
  r.base(PRC.GRAPH_TextureDefinition);
  r.uint();
  const dimension = r.byte();
  const mapping = r.int();
  if (mapping === 3) {
    r.int();
    if (r.int()) readTransformation3d(r);
  }
  r.uint();
  const intensities = r.count(2, 'A texture');
  for (let k = 0; k < intensities; k++) r.double();
  const components = r.count(8, 'A texture');
  for (let k = 0; k < components; k++) r.byte();
  const fn = r.int();
  if (fn === 3) for (let k = 0; k < 4; k++) r.double();
  if (r.int()) r.int();
  if (r.int()) r.int();
  const applying = r.byte();
  if (applying & 2) {
    r.int();
    r.double();
  }
  r.int();
  if (dimension > 1) r.int();
  if (dimension > 2) r.int();
  if (r.bit()) r.unsupported('a texture transformation');
  r.added(PRC.GRAPH_TextureDefinition);
}

/** A color reference, which counts in the colors' red, green and blue values rather than in colors. */
function colorIndex(r: PrcBits): number {
  const v = r.uint() - 1;
  return v < 0 ? -1 : Math.floor(v / 3);
}

function readMaterial(r: PrcBits): PrcMaterial {
  const type = r.uint();
  if (type === PRC.GRAPH_Material) {
    r.base(type);
    const ambient = colorIndex(r);
    const diffuse = colorIndex(r);
    const emissive = colorIndex(r);
    const specular = colorIndex(r);
    const shininess = r.double();
    const alphas = [r.double(), r.double(), r.double(), r.double()];
    r.added(PRC.GRAPH_Material);
    return { kind: 'generic', ambient, diffuse, emissive, specular, shininess, diffuseAlpha: alphas[1], alphas };
  }
  if (type === PRC.GRAPH_TextureApplication) {
    r.base(type);
    const material = r.uint() - 1;
    const texture = r.uint() - 1;
    r.uint();
    r.uint();
    r.added(PRC.GRAPH_TextureApplication);
    return { kind: 'texture', ambient: -1, diffuse: -1, emissive: -1, specular: -1, shininess: 0, diffuseAlpha: 1, material, texture };
  }
  throw new PrcBad(`Expected a material, found type ${type}`);
}

// ---------------------------------------------------------------- the tree

function readItemContent(r: PrcBits, type: number): PrcItemBase {
  const name = r.base(type);
  const uid = r.lastUid;
  const graphics = r.graphics();
  const localCs = r.uint() - 1;
  const tess = r.uint() - 1;
  return { name, graphics, localCs, tess, uid };
}

function readItem(r: PrcBits): PrcItem {
  const type = r.uint();
  switch (type) {
    case PRC.RI_BrepModel: {
      const c = readItemContent(r, type);
      let context = -1;
      let body = -1;
      if (r.bit()) {
        context = r.uint() - 1;
        body = r.uint() - 1;
      }
      const closed = r.bool();
      r.added(type);
      r.userData();
      return { kind: 'brep', ...c, context, body, closed };
    }
    case PRC.RI_Curve: {
      const c = readItemContent(r, type);
      let context = -1;
      let body = -1;
      if (r.bit()) {
        context = r.uint() - 1;
        body = r.uint() - 1;
      }
      r.added(type);
      r.userData();
      return { kind: 'curve', ...c, context, body };
    }
    case PRC.RI_PointSet: {
      const c = readItemContent(r, type);
      const n = r.count(6, 'A point set');
      const points: number[] = [];
      for (let i = 0; i < n; i++) points.push(...r.vec3());
      r.added(type);
      r.userData();
      return { kind: 'points', ...c, points };
    }
    case PRC.RI_PolyBrepModel: {
      const c = readItemContent(r, type);
      const closed = r.bool();
      r.added(type);
      r.userData();
      return { kind: 'poly', ...c, closed };
    }
    case PRC.RI_PolyWire: {
      const c = readItemContent(r, type);
      r.added(type);
      r.userData();
      return { kind: 'polywire', ...c };
    }
    case PRC.RI_Set: {
      const c = readItemContent(r, type);
      const n = r.count(4, 'A set');
      const items: PrcItem[] = [];
      for (let i = 0; i < n; i++) items.push(readItem(r));
      r.added(type);
      r.userData();
      return { kind: 'set', ...c, items };
    }
    case PRC.RI_CoordinateSystem: {
      const c = readItemContent(r, type);
      const matrix = readTransformation3d(r);
      r.added(type);
      r.userData();
      return { kind: 'coordinates', ...c, matrix };
    }
    default:
      return r.unsupported(`a representation item of type ${type}`);
  }
}

function readReference(r: PrcBits): void {
  r.expect(PRC.MISC_ReferenceOnPRCBase, 'a reference');
  r.uint();
  if (!r.bool()) r.uuid();
  r.uint();
}

function readMarkups(r: PrcBits): void {
  if (r.count(1, 'The markups')) r.unsupported('a markup linked item');
  if (r.count(1, 'The markups')) r.unsupported('a markup leader');
  const markups = r.count(8, 'The markups');
  for (let i = 0; i < markups; i++) {
    r.expect(PRC.MKP_Markup, 'a markup');
    r.base(PRC.MKP_Markup);
    r.graphics();
    r.uint();
    r.uint();
    const linked = r.count(8, 'A markup');
    for (let k = 0; k < linked; k++) readReference(r);
    const leaders = r.count(8, 'A markup');
    for (let k = 0; k < leaders; k++) readReference(r);
    r.uint();
    r.added(PRC.MKP_Markup);
    r.userData();
  }
  const entities = r.count(8, 'The annotations');
  for (let i = 0; i < entities; i++) {
    const type = r.uint();
    if (type !== PRC.MKP_AnnotationItem) r.unsupported(`an annotation of type ${type}`);
    r.base(type);
    r.graphics();
    readReference(r);
    r.added(type);
    r.userData();
  }
}

function readPartHead(r: PrcBits): PrcPart {
  r.expect(PRC.ASM_PartDefinition, 'a part definition');
  const name = r.base(PRC.ASM_PartDefinition);
  const graphics = r.graphics();
  const bounds = [r.double(), r.double(), r.double(), r.double(), r.double(), r.double()] as PrcPart['bounds'];
  return { name, graphics, bounds, items: [] };
}

function readPartTail(r: PrcBits, part: PrcPart): void {
  const n = r.count(4, 'A part definition');
  // Kept as they are read, so that a part whose later data Folio cannot read still has these.
  for (let i = 0; i < n; i++) part.items.push(readItem(r));
  readMarkups(r);
  if (r.count(8, 'A part definition')) r.unsupported('a view');
  r.added(PRC.ASM_PartDefinition);
  r.userData();
}

/** What an occurrence needs for its place in the assembly: up to and including its location. */
function readOccurrenceHead(r: PrcBits): PrcOccurrence {
  r.expect(PRC.ASM_ProductOccurence, 'a product occurrence');
  const name = r.base(PRC.ASM_ProductOccurence);
  const graphics = r.graphics();
  const part = r.uint() - 1;
  const prototype = r.uint() - 1;
  const o: PrcOccurrence = { name, graphics, part, prototype, external: -1, sons: [], location: null, flags: 0, overrides: [] };
  if (prototype >= 0 && !r.bool()) o.prototypeIn = r.uuid();
  o.external = r.uint() - 1;
  if (o.external >= 0 && !r.bool()) o.externalIn = r.uuid();
  const sons = r.count(1, 'A product occurrence');
  for (let i = 0; i < sons; i++) o.sons.push(r.uint());
  r.byte();
  r.bool();
  const unit = r.double();
  if (unit > 0 && Number.isFinite(unit)) o.unit = unit;
  o.flags = r.byte();
  r.int();
  if (r.bit()) o.location = readTransformation3d(r);
  return o;
}

function readOccurrenceTail(r: PrcBits, o: PrcOccurrence): void {
  const references = r.count(8, 'A product occurrence');
  for (let i = 0; i < references; i++) o.overrides.push(readEntityReference(r));
  readMarkups(r);
  if (r.count(8, 'A product occurrence')) r.unsupported('a view');
  if (r.bit()) r.unsupported('an entity filter');
  if (r.count(8, 'A product occurrence')) r.unsupported('a display filter');
  const scenes = r.count(8, 'A product occurrence');
  for (let i = 0; i < scenes; i++) readSceneDisplay(r);
  r.added(PRC.ASM_ProductOccurence);
  r.userData();
}

/** An entity reference (203): graphics an occurrence gives one entity within it, a whole one or a face or edge of one. Its layout after
 * the graphics is not in the published pages; this is how files written by CAD exporters were seen to lay it out: two bits, the second
 * saying a reference follows, the reference, then an unsigned integer and the user data. */
function readEntityReference(r: PrcBits): PrcOverride {
  r.expect(PRC.MISC_EntityReference, 'an entity reference');
  r.base(PRC.MISC_EntityReference);
  const g = r.graphics();
  const o: PrcOverride = { style: g.style, behaviour: g.behaviour };
  r.bit();
  if (r.bit()) {
    const kind = r.uint();
    if (kind === PRC.MISC_ReferenceOnPRCBase) {
      const type = r.uint();
      const inFs = r.bool() ? undefined : r.uuid();
      o.target = { type, in: inFs, uid: r.uint() };
    } else if (kind === PRC.MISC_ReferenceOnTopology) {
      const type = r.uint();
      r.bit();
      const inFs = r.bool() ? undefined : r.uuid();
      const uid = r.uint();
      r.uint();
      const n = r.count(1, 'A reference on topology');
      const indices: number[] = [];
      for (let i = 0; i < n; i++) indices.push(r.uint());
      o.topology = { type, in: inFs, uid, indices };
    } else r.unsupported(`a reference of type ${kind}`);
  }
  r.uint();
  r.added(PRC.MISC_EntityReference);
  r.userData();
  return o;
}

function readSceneDisplay(r: PrcBits): void {
  r.expect(PRC.GRAPH_SceneDisplayParameters, 'scene display parameters');
  r.base(PRC.GRAPH_SceneDisplayParameters);
  r.bool();
  if (r.count(8, 'Scene display parameters')) r.unsupported('a light');
  if (r.bool()) {
    r.expect(PRC.GRAPH_Camera, 'a camera');
    r.base(PRC.GRAPH_Camera);
    r.bool();
    for (let i = 0; i < 3; i++) r.vec3();
    for (let i = 0; i < 6; i++) r.double();
    r.added(PRC.GRAPH_Camera);
  }
  if (r.bool()) r.vec3();
  if (r.count(8, 'Scene display parameters')) r.unsupported('a clipping plane');
  r.uint();
  r.uint();
  const defaults = r.count(2, 'Scene display parameters');
  for (let i = 0; i < defaults; i++) {
    r.uint();
    r.uint();
  }
  r.added(PRC.GRAPH_SceneDisplayParameters);
}

/** The bits WriteUnsignedInteger writes for a number, to find an entity by its type in data Folio could not follow. */
function uintBits(v: number): string {
  let s = '';
  for (let x = v; x > 0; x = Math.floor(x / 256)) s += `1${(x & 0xff).toString(2).padStart(8, '0')}`;
  return `${s}0`;
}

const PART_BITS = uintBits(PRC.ASM_PartDefinition);
const OCCURRENCE_BITS = uintBits(PRC.ASM_ProductOccurence);

const isReadingError = (e: unknown): e is Error => e instanceof PrcBad || e instanceof PrcEnd;

/** A name as writers give them: not run into control characters, which is what reading from the wrong place gives. */
const plausibleName = (s: string): boolean => s.length < 4096 && !/[\u0000-\u0008\u000e-\u001f\ufffd]/.test(s);

const plausibleGraphics = (g: PrcGraphics): boolean => g.layer < 1e6 && g.style < 1e6;

/** Whether a part definition starts here, judged from its head and the representation item after it. */
function partStartsHere(r: PrcBits): boolean {
  const s = r.save();
  try {
    const part = readPartHead(r);
    if (!plausibleName(part.name) || !plausibleGraphics(part.graphics) || !part.bounds.every((v) => Number.isFinite(v) && Math.abs(v) < 1e12)) return false;
    const n = r.uint();
    if (n > 1e6) return false;
    if (!n) return true;
    const type = r.uint();
    return type >= PRC.RI_BrepModel && type <= PRC.RI_CoordinateSystem;
  } catch {
    return false;
  } finally {
    r.restore(s);
  }
}

/** Whether a product occurrence starts here, judged from its head: a sound name, parts and sons that exist, a finite location. */
function occurrenceStartsHere(r: PrcBits, parts: number, occurrences: number): boolean {
  const s = r.save();
  try {
    const o = readOccurrenceHead(r);
    return (
      plausibleName(o.name) &&
      plausibleGraphics(o.graphics) &&
      o.part < Math.max(parts, 1) &&
      o.prototype < 1e6 &&
      o.external < 1e6 &&
      o.sons.every((x) => x < occurrences) &&
      (!o.location || o.location.every((v) => Number.isFinite(v) && Math.abs(v) < 1e12)) &&
      r.uint() < 1e6
    );
  } catch {
    return false;
  } finally {
    r.restore(s);
  }
}

/** Steps to the next place, from a position on, where an entity of the given type starts and reads soundly; false when there is none. */
function stepTo(r: PrcBits, bits: string, from: number, startsHere: () => boolean): boolean {
  const s = r.save();
  for (let p = r.find(bits, from); p >= 0; p = r.find(bits, p + 1)) {
    r.restore({ ...s, pos: p });
    if (startsHere()) return true;
  }
  r.restore(s);
  return false;
}

function readTree(r: PrcBits, fs: PrcFileStructure, problems: string[], minor: string[], label: string): void {
  r.expect(PRC.ASM_FileStructureTree, 'the tree');
  r.base(PRC.ASM_FileStructureTree);
  // Each part and occurrence is read as far as Folio can; what it cannot read is stepped over by finding where the next one starts,
  // so that one entity with data Folio does not know costs only that data, not the rest of the assembly. What was lost is counted
  // apart: parts (some of their items), whole occurrences, and what follows an occurrence's place in the assembly.
  const lost = { parts: 0, occurrences: 0, tails: 0 };
  const reasons = { parts: '', occurrences: '', tails: '' };
  const failed = (e: unknown, kind: keyof typeof lost): void => {
    if (!isReadingError(e)) throw e;
    lost[kind]++;
    reasons[kind] ||= e.message;
  };
  const parts = r.count(8, 'The part definitions');
  let lastLost = false;
  for (let i = 0; i < parts && !lastLost; i++) {
    const start = r.position;
    let part: PrcPart | null = null;
    try {
      part = readPartHead(r);
      fs.parts.push(part);
      readPartTail(r, part);
    } catch (e) {
      failed(e, 'parts');
      if (!part) fs.parts.push({ name: '', graphics: { layer: -1, style: -1, behaviour: 1 }, bounds: [0, 0, 0, 0, 0, 0], items: [] });
      if (i + 1 < parts) {
        if (!stepTo(r, PART_BITS, start + 1, () => partStartsHere(r))) throw e;
      } else lastLost = true;
    }
  }
  // When the last part could not be read to its end, the count of occurrences was not reached: they are read from the first one found
  // for as long as another follows.
  let occurrences = Infinity;
  if (lastLost) {
    if (!stepTo(r, OCCURRENCE_BITS, r.position, () => occurrenceStartsHere(r, fs.parts.length, 1e6))) throw new PrcBad(reasons.parts);
  } else occurrences = r.count(8, 'The product occurrences');
  let complete = !lastLost;
  let gaveUp = false;
  for (let i = 0; i < occurrences; i++) {
    if (occurrences === Infinity) {
      const s = r.save();
      let next = -1;
      try {
        next = r.uint();
      } catch {
        /* the end */
      }
      r.restore(s);
      if (next !== PRC.ASM_ProductOccurence) break;
    }
    const start = r.position;
    let head: PrcOccurrence | null = null;
    let headEnd = start + 1;
    try {
      head = readOccurrenceHead(r);
      headEnd = r.position;
      fs.occurrences.push(head);
      readOccurrenceTail(r, head);
    } catch (e) {
      failed(e, head ? 'tails' : 'occurrences');
      if (head) head.partial = true;
      else fs.occurrences.push({ name: '', graphics: { layer: -1, style: -1, behaviour: 1 }, part: -1, prototype: -1, external: -1, sons: [], location: null, flags: 0, overrides: [], partial: true });
      const more = i + 1 < occurrences;
      if (!more || !stepTo(r, OCCURRENCE_BITS, headEnd, () => occurrenceStartsHere(r, fs.parts.length, occurrences === Infinity ? 1e6 : occurrences))) {
        complete = false;
        gaveUp = more;
        break;
      }
    }
  }
  if (lost.parts) problems.push(`${lost.parts} part definitions in ${label} have data Folio does not read, which was stepped over; what was read of them is kept (the first: ${reasons.parts})`);
  if (lost.occurrences) problems.push(`${lost.occurrences} product occurrences in ${label} could not be read and were stepped over (the first: ${reasons.occurrences})`);
  if (gaveUp) problems.push(`The product occurrences of ${label} after the ${fs.occurrences.length}th could not be found again, so the assembly is drawn without them`);
  if (lost.tails) {
    const message = `${lost.tails} product occurrences in ${label} have data after their place in the assembly (markup, views and the like) that Folio does not read, which was stepped over (the first: ${reasons.tails})`;
    problems.push(message);
    minor.push(message);
  }
  if (!complete) return;
  r.expect(PRC.ASM_FileStructure, 'the file structure data');
  r.base(PRC.ASM_FileStructure);
  r.uint();
  fs.root = r.uint() - 1;
  r.added(PRC.ASM_FileStructure);
  r.added(PRC.ASM_FileStructureTree);
  r.userData();
}

// ---------------------------------------------------------------- tessellation

/** The kinds of entity a tessellated face can hold, in the order their sizes are given. */
const ENTITY_KINDS: Array<{ flag: number; shape: 'triangles' | 'fan' | 'strip' | 'polyface'; oneNormal: boolean; textured: boolean }> = [];
for (const [i, shape] of (['polyface', 'triangles', 'fan', 'strip'] as const).entries())
  for (const [j, oneNormal] of [false, true].entries())
    for (const [k, textured] of [false, true].entries()) ENTITY_KINDS.push({ flag: 1 << (i + 4 * j + 8 * k), shape, oneNormal, textured });
ENTITY_KINDS.sort((a, b) => a.flag - b.flag);

/** How many points the entities of a tessellated face list, which is how many colors it carries. */
function facePoints(flags: number, sizes: number[]): number {
  let at = 0;
  let points = 0;
  for (const kind of ENTITY_KINDS) {
    if (!(flags & kind.flag)) continue;
    if (kind.shape === 'polyface') throw new PrcBad('A tessellated face uses polyfaces, a part of PRC Folio does not read');
    const n = sizes[at++] ?? 0;
    if (kind.shape === 'triangles') points += 3 * n;
    else for (let i = 0; i < n; i++) points += (sizes[at++] ?? 0) & 0x3fffffff;
  }
  return points;
}

function readColors(r: PrcBits, n: number, rgba: boolean): Uint8Array {
  const out = new Uint8Array(n * 4);
  const per = rgba ? 4 : 3;
  for (let i = 0; i < n; i++) {
    if (i === 0 || !r.bool()) for (let c = 0; c < per; c++) out[i * 4 + c] = r.byte();
    else for (let c = 0; c < per; c++) out[i * 4 + c] = out[(i - 1) * 4 + c];
    if (!rgba) out[i * 4 + 3] = 255;
  }
  return out;
}

function doubles(r: PrcBits, what: string): Float64Array {
  const n = r.count(2, what);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = r.double();
  return out;
}

function readTessFace(r: PrcBits): PrcTessFace {
  r.expect(PRC.TESS_Face, 'a tessellated face');
  const nStyles = r.count(1, 'A tessellated face');
  const styles: number[] = [];
  for (let i = 0; i < nStyles; i++) styles.push(r.uint() - 1);
  r.uint();
  const wires = r.count(1, 'A tessellated face');
  for (let i = 0; i < wires; i++) r.uint();
  const flags = r.uint();
  const start = r.uint();
  const nSizes = r.count(1, 'A tessellated face');
  const sizes: number[] = [];
  for (let i = 0; i < nSizes; i++) sizes.push(r.uint());
  const texIndexes = r.uint();
  const face: PrcTessFace = { styles, flags, start, sizes, texIndexes };
  if (r.bool()) {
    const rgba = r.bool();
    if (r.bool()) r.unsupported('optimised colors on a tessellated face');
    face.colors = readColors(r, facePoints(flags, sizes), rgba);
  }
  if (nStyles) r.uint();
  r.added(PRC.TESS_Face);
  return face;
}

function readTessellation(r: PrcBits, fs: PrcFileStructure): void {
  r.expect(PRC.ASM_FileStructureTessellation, 'the tessellations');
  r.base(PRC.ASM_FileStructureTessellation);
  const n = r.count(4, 'The tessellations');
  for (let i = 0; i < n; i++) {
    const type = r.uint();
    if (type === PRC.TESS_3D) {
      r.bool();
      const coords = doubles(r, 'A tessellation');
      r.bool();
      r.bool();
      const recalculate = r.bool();
      if (recalculate) {
        r.byte();
        r.double();
      }
      const normals = doubles(r, 'A tessellation');
      const wires = r.count(1, 'A tessellation');
      for (let k = 0; k < wires; k++) r.uint();
      const nIndices = r.count(1, 'A tessellation');
      const indices = new Uint32Array(nIndices);
      for (let k = 0; k < nIndices; k++) indices[k] = r.uint();
      const nFaces = r.count(8, 'A tessellation');
      const faces: PrcTessFace[] = [];
      for (let k = 0; k < nFaces; k++) faces.push(readTessFace(r));
      const texCoords = doubles(r, 'A tessellation');
      r.added(type);
      fs.tessellations.push({ kind: '3d', coords, normals, texCoords, indices, faces, hasNormals: !recalculate && normals.length > 0 });
    } else if (type === PRC.TESS_3D_Wire) {
      r.bool();
      const coords = doubles(r, 'A wire tessellation');
      const nWires = r.count(1, 'A wire tessellation');
      const wires: number[] = [];
      for (let k = 0; k < nWires; k++) wires.push(r.uint());
      const t: PrcTess = { kind: 'wire', coords, wires, segmentColors: false };
      if (r.bool()) {
        const rgba = r.bool();
        t.segmentColors = r.bool();
        if (r.bool()) r.unsupported('optimised colors on a wire tessellation');
        let count = 0;
        for (let k = 0; k < wires.length; ) {
          const points = wires[k] & 0x0fffffff;
          count += t.segmentColors ? Math.max(0, points - 1) + (wires[k] & 0x10000000 ? 1 : 0) : points;
          k += points + 1;
        }
        t.colors = readColors(r, count, rgba);
      }
      r.added(type);
      fs.tessellations.push(t);
    } else if (type === PRC.TESS_Markup) {
      r.bool();
      const coords = doubles(r, 'A markup tessellation');
      const codes = r.count(1, 'A markup tessellation');
      for (let k = 0; k < codes; k++) r.uint();
      const nTexts = r.count(1, 'A markup tessellation');
      const texts: string[] = [];
      for (let k = 0; k < nTexts; k++) texts.push(r.string());
      r.string();
      r.byte();
      r.added(type);
      fs.tessellations.push({ kind: 'markup', coords, texts });
    } else if (type === PRC.TESS_3D_Compressed) {
      r.unsupported('a highly compressed tessellation');
    } else {
      r.unsupported(`a tessellation of type ${type}`);
    }
  }
  r.added(PRC.ASM_FileStructureTessellation);
  r.userData();
}

// ---------------------------------------------------------------- exact geometry

function readCurve(r: PrcBits, type: number, stored: unknown[]): PrcCurve {
  r.baseTopology();
  r.uint();
  const is3d = r.bool();
  const c: PrcCurve = { type, is3d, transform: null, interval: [0, 1], a: 1, b: 0 };
  const parameterization = (): void => {
    c.interval = [r.double(), r.double()];
    c.a = r.double();
    c.b = r.double();
  };
  switch (type) {
    case PRC.CRV_NURBS: {
      c.rational = r.bool();
      c.degree = r.uint();
      const points = r.uint() + 1;
      const knots = r.uint() + 1;
      if (points * (is3d ? 6 : 4) > r.left || knots * 2 > r.left) throw new PrcBad('A NURBS curve says it has more points than the data could hold');
      c.points = [];
      for (let i = 0; i < points; i++) {
        const x = r.double();
        const y = r.double();
        const z = is3d ? r.double() : 0;
        const w = c.rational ? r.double() : 1;
        c.points.push(x, y, z, w);
      }
      c.knots = [];
      for (let i = 0; i < knots; i++) c.knots.push(r.double());
      r.uint();
      r.uint();
      c.interval = [c.knots[c.degree] ?? 0, c.knots[points] ?? 1];
      return c;
    }
    case PRC.CRV_Circle:
      c.transform = readGeometryTransform(r, is3d);
      parameterization();
      c.radius = r.double();
      return c;
    case PRC.CRV_Line:
      c.transform = readGeometryTransform(r, is3d);
      parameterization();
      return c;
    case PRC.CRV_PolyLine: {
      c.transform = readGeometryTransform(r, is3d);
      parameterization();
      const n = r.count(is3d ? 6 : 4, 'A polyline');
      c.points = [];
      for (let i = 0; i < n; i++) c.points.push(r.double(), r.double(), is3d ? r.double() : 0);
      return c;
    }
    case PRC.CRV_Composite: {
      c.transform = readGeometryTransform(r, is3d);
      parameterization();
      const n = r.count(2, 'A composite curve');
      c.parts = [];
      for (let i = 0; i < n; i++) {
        const curve = readPtr(r, stored) as PrcCurve | null;
        const sense = r.bool();
        if (curve) c.parts.push({ curve, sense });
      }
      r.bool();
      return c;
    }
    default:
      return r.unsupported(`a curve of type ${type}`);
  }
}

function readSurface(r: PrcBits, type: number, stored: unknown[]): PrcSurface {
  r.baseTopology();
  r.uint();
  const s: PrcSurface = { type, transform: null, domain: [0, 0, 1, 1], swap: false, ua: 1, va: 1, ub: 0, vb: 0 };
  if (type === PRC.SURF_NURBS) {
    s.rational = r.bool();
    s.degreeU = r.uint();
    s.degreeV = r.uint();
    s.countU = r.uint() + 1;
    s.countV = r.uint() + 1;
    const ku = r.uint() + 1;
    const kv = r.uint() + 1;
    if (s.countU * s.countV * 6 > r.left || (ku + kv) * 2 > r.left) throw new PrcBad('A NURBS surface says it has more points than the data could hold');
    s.points = [];
    for (let i = 0; i < s.countU * s.countV; i++) s.points.push(r.double(), r.double(), r.double(), s.rational ? r.double() : 1);
    s.knotsU = [];
    for (let i = 0; i < ku; i++) s.knotsU.push(r.double());
    s.knotsV = [];
    for (let i = 0; i < kv; i++) s.knotsV.push(r.double());
    r.uint();
    r.uint();
    s.domain = [s.knotsU[s.degreeU] ?? 0, s.knotsV[s.degreeV] ?? 0, s.knotsU[s.countU] ?? 1, s.knotsV[s.countV] ?? 1];
    return s;
  }
  s.transform = readGeometryTransform(r, true);
  s.swap = r.bool();
  s.domain = [r.double(), r.double(), r.double(), r.double()];
  s.ua = r.double();
  s.va = r.double();
  s.ub = r.double();
  s.vb = r.double();
  switch (type) {
    case PRC.SURF_Sphere:
    case PRC.SURF_Cylinder:
      s.radius = r.double();
      return s;
    case PRC.SURF_Cone:
      s.radius = r.double();
      s.angle = r.double();
      return s;
    case PRC.SURF_Torus:
      s.radius = r.double();
      s.radius2 = r.double();
      return s;
    case PRC.SURF_Plane:
      return s;
    case PRC.SURF_Ruled:
      s.curves = [readPtr(r, stored) as PrcCurve | null, readPtr(r, stored) as PrcCurve | null];
      return s;
    case PRC.SURF_Blend01:
      s.curves = [readPtr(r, stored) as PrcCurve | null, readPtr(r, stored) as PrcCurve | null, readPtr(r, stored) as PrcCurve | null];
      return s;
    default:
      return r.unsupported(`a surface of type ${type}`);
  }
}

interface Vertex {
  points: number[];
}

/** SerializePtr*: a bit for an object stored before (then its place among them), else the object, which is then stored. */
function readPtr(r: PrcBits, stored: unknown[]): unknown {
  if (r.bool()) {
    const i = r.uint();
    if (i >= stored.length) throw new PrcBad(`A shape refers to object ${i} of ${stored.length} stored before it`);
    return stored[i];
  }
  const type = r.uint();
  if (type === 0) return null;
  // Stored as it is begun, so that its parts come after it.
  const slot = stored.length;
  stored.push(null);
  const obj = readObject(r, type, stored);
  r.added(type);
  stored[slot] = obj;
  return obj;
}

type Topo =
  | { t: 'connex'; shells: Topo[] }
  | { t: 'shell'; faces: Array<{ face: Topo; orientation: number }> }
  | { t: 'face'; face: PrcFace }
  | { t: 'loop'; coedges: PrcCoEdge[] }
  | { t: 'coedge'; coedge: PrcCoEdge }
  | { t: 'edge'; curve: PrcCurve | null; interval?: [number, number]; start?: number[]; end?: number[] }
  | { t: 'vertex'; vertex: Vertex };

function readContentWireEdge(r: PrcBits, stored: unknown[]): { curve: PrcCurve | null; interval?: [number, number] } {
  r.baseTopology();
  const curve = readPtr(r, stored) as PrcCurve | null;
  const interval: [number, number] | undefined = r.bit() ? [r.double(), r.double()] : undefined;
  return { curve, interval };
}

function readObject(r: PrcBits, type: number, stored: unknown[]): unknown {
  if (type >= 10 && type < 75) return readCurve(r, type, stored);
  if (type >= 75 && type < 140) return readSurface(r, type, stored);
  switch (type) {
    case PRC.TOPO_Connex: {
      r.baseTopology();
      const n = r.count(1, 'A connex');
      const shells: Topo[] = [];
      for (let i = 0; i < n; i++) {
        const s = readPtr(r, stored) as Topo | null;
        if (s) shells.push(s);
      }
      return { t: 'connex', shells } satisfies Topo;
    }
    case PRC.TOPO_Shell: {
      r.baseTopology();
      r.bool();
      const n = r.count(9, 'A shell');
      const faces: Array<{ face: Topo; orientation: number }> = [];
      for (let i = 0; i < n; i++) {
        const face = readPtr(r, stored) as Topo | null;
        const orientation = r.byte();
        if (face) faces.push({ face, orientation });
      }
      return { t: 'shell', faces } satisfies Topo;
    }
    case PRC.TOPO_Face: {
      r.baseTopology();
      const surface = readPtr(r, stored) as PrcSurface | null;
      const face: PrcFace = { surface, loops: [], outer: -1, orientation: 2 };
      if (r.bit()) face.domain = [r.double(), r.double(), r.double(), r.double()];
      if (r.bit()) r.double();
      const loops = r.count(2, 'A face');
      face.outer = r.int();
      for (let i = 0; i < loops; i++) {
        const loop = readPtr(r, stored) as Topo | null;
        if (loop && loop.t === 'loop') face.loops.push(loop.coedges);
      }
      return { t: 'face', face } satisfies Topo;
    }
    case PRC.TOPO_Loop: {
      r.baseTopology();
      r.byte();
      const n = r.count(2, 'A loop');
      const coedges: PrcCoEdge[] = [];
      for (let i = 0; i < n; i++) {
        const c = readPtr(r, stored) as Topo | null;
        r.uint();
        if (c && c.t === 'coedge') coedges.push(c.coedge);
      }
      return { t: 'loop', coedges } satisfies Topo;
    }
    case PRC.TOPO_CoEdge: {
      r.baseTopology();
      const edge = readPtr(r, stored) as Topo | null;
      const uv = readPtr(r, stored) as PrcCurve | null;
      const sense = r.byte();
      const uvSense = r.byte();
      const e = edge && edge.t === 'edge' ? { curve: edge.curve, interval: edge.interval, start: edge.start, end: edge.end } : null;
      return { t: 'coedge', coedge: { edge: e, uv, sense, uvSense } } satisfies Topo;
    }
    case PRC.TOPO_Edge: {
      const content = readContentWireEdge(r, stored);
      const start = readPtr(r, stored) as Topo | null;
      const end = readPtr(r, stored) as Topo | null;
      if (r.bit()) r.double();
      return {
        t: 'edge',
        ...content,
        start: start && start.t === 'vertex' ? start.vertex.points : undefined,
        end: end && end.t === 'vertex' ? end.vertex.points : undefined,
      } satisfies Topo;
    }
    case PRC.TOPO_WireEdge:
      return { t: 'edge', ...readContentWireEdge(r, stored) } satisfies Topo;
    case PRC.TOPO_UniqueVertex: {
      r.baseTopology();
      const points = r.vec3();
      if (r.bit()) r.double();
      return { t: 'vertex', vertex: { points } } satisfies Topo;
    }
    case PRC.TOPO_MultipleVertex: {
      r.baseTopology();
      const n = r.count(6, 'A vertex');
      const sum = [0, 0, 0];
      for (let i = 0; i < n; i++) {
        const p = r.vec3();
        for (let k = 0; k < 3; k++) sum[k] += p[k] / n;
      }
      return { t: 'vertex', vertex: { points: sum } } satisfies Topo;
    }
    default:
      return r.unsupported(`a shape of type ${type}`);
  }
}

/** The faces of a B-rep body, in the order the extra geometry gives their graphics. */
function bodyFaces(connexes: Topo[]): PrcFace[] {
  const out: PrcFace[] = [];
  for (const c of connexes) {
    if (c.t !== 'connex') continue;
    for (const s of c.shells) {
      if (s.t !== 'shell') continue;
      for (const { face, orientation } of s.faces) if (face.t === 'face') out.push({ ...face.face, orientation });
    }
  }
  return out;
}

// The highly compressed B-rep, as far as Asymptote writes it: faces on Bezier patches, their control points written as differences
// from what a parallelogram would predict, in steps of a tolerance.

function readVariableUnsigned(r: PrcBits, bits: number): number {
  return r.bits(bits);
}

function readVariableInteger(r: PrcBits, bits: number): number {
  const negative = r.bit();
  const v = r.bits(bits - 1);
  return negative ? -v : v;
}

function readBitsThenUnsigned(r: PrcBits): number {
  return r.bits(r.bits(5));
}

function readCompressedBrep(r: PrcBits): PrcBody {
  const tolerance = r.double();
  const refBits = readBitsThenUnsigned(r);
  readVariableUnsigned(r, refBits);
  readVariableUnsigned(r, refBits);
  if (!r.bool()) r.unsupported('a compressed body of more than one shell');
  const single = r.bool();
  const n = single ? 1 : readBitsThenUnsigned(r);
  if (n > r.left) throw new PrcBad('A compressed body says it has more faces than the data could hold');
  const faces: PrcFace[] = [];
  for (let i = 0; i < n; i++) faces.push(readCompressedFace(r, tolerance));
  for (let i = 0; i < n; i++) if (r.bool()) r.unsupported('an iso face in a compressed body');
  for (let i = 0; i < n; i++) r.baseTopology();
  return { kind: 'brep', faces, wires: [] };
}

function readCompressedKnots(r: PrcBits, degree: number): number[] {
  const count = r.bits(16);
  const bits = degree ? Math.ceil(Math.log2(degree + 2)) : 2;
  const knots: number[] = [];
  let multiplicity = 0;
  for (let k = 0; k < count; k++) {
    if (!r.bool()) multiplicity = r.bits(bits);
    for (let m = 0; m < multiplicity; m++) knots.push(k);
  }
  return knots;
}

function readCompressedFace(r: PrcBits, tolerance: number): PrcFace {
  if (r.bool()) r.unsupported('a curve among compressed faces');
  const kind = r.bits(4);
  if (kind !== 13) r.unsupported(`a compressed face of kind ${kind}`);
  const orientation = r.bool() ? 1 : 0;
  if (r.bool()) r.unsupported('a trimmed compressed face');
  const degreeU = r.bits(5);
  const degreeV = r.bits(5);
  const knotsU = readCompressedKnots(r, degreeU);
  const knotsV = readCompressedKnots(r, degreeV);
  r.bool();
  r.bool();
  const nu = knotsU.length - degreeU - 1;
  const nv = knotsV.length - degreeV - 1;
  if (nu < 1 || nv < 1 || nu * nv > 1e6) throw new PrcBad('A compressed face has knots that leave it no control points');
  const isomin = r.bits(20) + 1;
  const rest = r.bits(20) + 1;
  if (isomin > 33 || rest > 33) throw new PrcBad('A compressed face says its control points take more than 32 bits');
  const step = 0.2 * tolerance;
  const P: number[][][] = [];
  for (let i = 0; i < nu; i++) P.push(new Array(nv));
  P[0][0] = r.vec3();
  for (let j = 1; j < nv; j++) {
    const d = [readVariableInteger(r, isomin), readVariableInteger(r, isomin), readVariableInteger(r, isomin)];
    P[0][j] = P[0][j - 1].map((v, k) => v + d[k] * step);
  }
  for (let i = 1; i < nu; i++) {
    const d = [readVariableInteger(r, isomin), readVariableInteger(r, isomin), readVariableInteger(r, isomin)];
    P[i][0] = P[i - 1][0].map((v, k) => v + d[k] * step);
  }
  for (let i = 1; i < nu; i++)
    for (let j = 1; j < nv; j++) {
      const type = r.bits(2);
      const V = P[i - 1][j].map((v, k) => v - P[i - 1][j - 1][k]);
      const U = P[i][j - 1].map((v, k) => v - P[i - 1][j - 1][k]);
      const predicted = P[i - 1][j - 1].map((v, k) => v + U[k] + V[k]);
      if (type === 0) {
        P[i][j] = predicted;
        continue;
      }
      if (type === 3) {
        const d = [readVariableInteger(r, rest), readVariableInteger(r, rest), readVariableInteger(r, rest)];
        P[i][j] = predicted.map((v, k) => v + d[k] * step);
        continue;
      }
      const N = cross(U, V);
      const unit = (a: number[]): number[] => {
        const l = Math.hypot(a[0], a[1], a[2]);
        return l ? a.map((v) => v / l) : a;
      };
      const Ue = unit(U);
      const Ne = unit(N);
      const NUe = cross(Ne, Ue);
      if (type === 1) {
        const z = readVariableInteger(r, rest) * step;
        P[i][j] = predicted.map((v, k) => v + z * Ne[k]);
      } else {
        const x = readVariableInteger(r, rest) * step;
        const y = readVariableInteger(r, rest) * step;
        P[i][j] = predicted.map((v, k) => v + x * Ue[k] + y * NUe[k]);
      }
    }
  r.bool();
  r.bool();
  if (r.bool()) r.unsupported('a rational compressed face');
  const points: number[] = [];
  for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) points.push(P[i][j][0], P[i][j][1], P[i][j][2], 1);
  const surface: PrcSurface = {
    type: PRC.SURF_NURBS,
    transform: null,
    domain: [knotsU[degreeU], knotsV[degreeV], knotsU[nu], knotsV[nv]],
    swap: false,
    ua: 1,
    va: 1,
    ub: 0,
    vb: 0,
    rational: false,
    degreeU,
    degreeV,
    countU: nu,
    countV: nv,
    points,
    knotsU,
    knotsV,
    step,
  };
  return { surface, loops: [], outer: -1, orientation };
}

function readGeometry(r: PrcBits, fs: PrcFileStructure): void {
  r.expect(PRC.ASM_FileStructureGeometry, 'the exact geometry');
  r.base(PRC.ASM_FileStructureGeometry);
  const n = r.count(8, 'The topological contexts');
  for (let i = 0; i < n; i++) {
    r.expect(PRC.TOPO_Context, 'a topological context');
    r.base(PRC.TOPO_Context);
    r.byte();
    r.double();
    r.double();
    if (r.bool()) r.double();
    let scale = 1;
    if (r.bool()) scale = r.double();
    r.added(PRC.TOPO_Context);
    const context: PrcContext = { scale: scale > 0 && Number.isFinite(scale) ? scale : 1, bodies: [] };
    fs.contexts.push(context);
    const bodies = r.count(8, 'A topological context');
    // Objects stored once and referred to after, within the context.
    const stored: unknown[] = [];
    for (let b = 0; b < bodies; b++) {
      const type = r.uint();
      r.baseTopology();
      const behaviour = r.byte();
      if (type === PRC.TOPO_BrepData) {
        const nConnex = r.count(2, 'A body');
        const connexes: Topo[] = [];
        for (let k = 0; k < nConnex; k++) {
          const c = readPtr(r, stored) as Topo | null;
          if (c) connexes.push(c);
        }
        if (behaviour !== 0) for (let k = 0; k < 6; k++) r.double();
        context.bodies.push({ kind: 'brep', faces: bodyFaces(connexes), wires: [] });
      } else if (type === PRC.TOPO_SingleWireBody) {
        const edge = readPtr(r, stored) as Topo | null;
        context.bodies.push({ kind: 'wire', faces: [], wires: edge && edge.t === 'edge' ? [{ curve: edge.curve, interval: edge.interval }] : [] });
      } else if (type === PRC.TOPO_BrepDataCompress) {
        context.bodies.push(readCompressedBrep(r));
      } else {
        r.unsupported(`a body of type ${type}`);
      }
      r.added(type);
    }
  }
  r.added(PRC.ASM_FileStructureGeometry);
  r.userData();
}

function readExtraGeometry(r: PrcBits, fs: PrcFileStructure): void {
  r.expect(PRC.ASM_FileStructureExtraGeometry, 'the extra geometry');
  r.base(PRC.ASM_FileStructureExtraGeometry);
  const n = r.count(2, 'The extra geometry');
  for (let i = 0; i < n; i++) {
    const bodies = r.count(1, 'A geometry summary');
    for (let b = 0; b < bodies; b++) {
      const type = r.uint();
      if (type === PRC.TOPO_BrepDataCompress || type === PRC.TOPO_SingleWireBodyCompress || type === PRC.TESS_3D_Compressed) r.double();
    }
    r.resetGraphics();
    const kinds = r.count(2, 'The graphics of a context');
    const context = fs.contexts[i];
    for (let k = 0; k < kinds; k++) {
      const element = r.uint();
      const elements = r.count(1, 'The graphics of a context');
      const faces = element === PRC.TOPO_Face && context ? context.bodies.flatMap((body) => body?.faces ?? []) : [];
      for (let e = 0; e < elements; e++) {
        if (!r.bool()) continue;
        const g = r.graphics(false);
        if (faces[e]) faces[e].graphics = g;
      }
    }
  }
  r.added(PRC.ASM_FileStructureExtraGeometry);
  r.userData();
}
