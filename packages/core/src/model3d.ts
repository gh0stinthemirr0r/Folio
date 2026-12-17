// What Folio does with a 3D model: reads a U3D or PRC one into meshes (and lines and points) placed in the world, as the file gives them
// or as one of the PDF's views shows them, sums it up (size, surface area, volume), measures between points on it, writes it out as OBJ
// or STL for other tools, draws a still picture of it from any camera, and puts a model on a page as a 3D annotation (ISO 32000 13.6)
// with that picture as what readers without 3D see, and the picture's camera as its default view.
import type { PdfDocument } from './document';
import { N, PdfDict, PdfStream, Str, formatNumber as fmt, latin1Bytes } from './objects';
import { newStream, setStreamData } from './filters';
import { pagesOf } from './pages';
import type { Rect } from './geometry';
import { imageXObjectFromRaster } from './images/xobject';
import { placeU3d, readU3d } from './u3d';
import { isPrc, readPrc, type PrcFile } from './prc';
import { placePrc } from './prc-place';
import { depthRange, extentOf, matchViewNodes, projectPoint, turntableCamera, unmatchedNote, viewDict, type Camera3d, type NodeState, type View3d } from './view3d';

export interface Mesh3d {
  name: string;
  /** x, y, z of each position, placed in the world. */
  positions: Float32Array;
  /** Three position indices for each face. */
  faces: Uint32Array;
  /** r, g, b, a of each face corner, 0 to 1, where the model has colors at its corners. */
  cornerColors?: Float32Array;
  /** The color its material gives it, where the file says. */
  color?: [number, number, number, number];
  /** How opaque a view makes it, where it makes it less than fully. */
  opacity?: number;
}

/** Wires: lines with no faces, such as edges, axes and curves drawn thin; or, for points, each position on its own. */
export interface Lines3d {
  name: string;
  /** x, y, z of both ends of each segment (for points, of each point), placed in the world. */
  positions: Float32Array;
  color?: [number, number, number, number];
  opacity?: number;
}

/** How a model is to be shown, which the 3D view takes with its geometry: the PDF's views of it by name and the one it is read as, the
 * camera, and how that view draws and lights it. */
export interface Presentation3d {
  views: string[];
  view?: string;
  camera: Camera3d;
  background?: [number, number, number];
  renderMode?: string;
  crease?: number;
  lighting?: string;
}

export interface Geometry3d {
  format: string;
  meshes: Mesh3d[];
  lines?: Lines3d[];
  points?: Lines3d[];
  bounds: { min: [number, number, number]; max: [number, number, number] } | null;
  /** Metres per model unit, where the file says. */
  unitsScale?: number;
  /** What could not be read, or shown. A model with problems is drawn as far as it was read. */
  problems: string[];
  /** Whether the reading stopped before the end of some mesh. */
  partial: boolean;
  /** The configurations a model offers, where it is a product in several, and the one these meshes are of. */
  configurations?: string[];
  configuration?: string;
  /** The view of the PDF the model was read as, by name. */
  view?: string;
  /** Another view of the PDF, whose say on which parts show the configuration asked for was drawn with, the view hiding that one. */
  configurationView?: string;
  presentation?: Presentation3d;
}

export interface ModelOptions {
  /** Which configuration to read, where the model has several: else the one the view shows, else the model's default. */
  configuration?: string;
  /** A view to read the model as: which of its nodes show, how opaque they are and where, and the configuration it shows. */
  view?: View3d;
  /** The PDF's views of the model, in its order. A configuration asked for that `view` hides shows its parts as the first of the others
   * that shows it does (only which of them show), else as the file gives them. */
  views?: View3d[];
}

/** Whether some bytes are a U3D file. */
export function isU3d(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x55 && bytes[1] === 0x33 && bytes[2] === 0x44 && bytes[3] === 0x00;
}

export { isPrc };

/** The format of some model bytes, from how they start. */
export function modelFormat(bytes: Uint8Array): 'U3D' | 'PRC' | 'unknown' {
  return isU3d(bytes) ? 'U3D' : isPrc(bytes) ? 'PRC' : 'unknown';
}

/** Reads a model into meshes placed in the world, once for each place the scene puts them, as a view shows them where one is given. */
export function modelGeometry(bytes: Uint8Array, format: string = modelFormat(bytes), options: ModelOptions = {}): Geometry3d {
  const kind = isU3d(bytes) ? 'U3D' : isPrc(bytes) ? 'PRC' : format.toUpperCase();
  const view = options.view;
  if (kind === 'PRC') {
    if (!isPrc(bytes)) throw new Error('This is not a PRC model');
    return prcGeometry(readPrc(bytes), options);
  }
  if (kind !== 'U3D') throw new Error(`Folio does not read ${format} models`);
  const scene = readU3d(bytes);
  // U3D names its nodes uniquely, so a view's settings go to the node of that name.
  let states: Map<string, NodeState> | undefined;
  const notes: string[] = [...(view?.notes ?? [])];
  if (view?.nodes.length) {
    const matched = matchViewNodes(
      scene.nodes.map((n) => ({ name: n.name, parent: -1 })),
      view.nodes,
    );
    states = new Map([...matched.states].map(([i, s]) => [scene.nodes[i].name, s]));
    const note = unmatchedNote(matched.unmatched);
    if (note) notes.push(note);
  }
  const placed = placeU3d(scene, states);
  const meshes: Mesh3d[] = [];
  for (const p of placed) {
    const mesh: Mesh3d = { name: p.node, positions: transform(p.mesh.positions, p.matrix), faces: p.mesh.faces, cornerColors: p.mesh.cornerColors, color: p.color };
    if (p.opacity !== undefined && p.opacity < 1) mesh.opacity = p.opacity;
    meshes.push(mesh);
  }
  // A mesh no node draws is still part of the file: it is shown where it is.
  const used = new Set(scene.nodes.flatMap((n) => (n.kind === 'model' && n.resource ? [n.resource] : [])));
  for (const [name, m] of scene.meshes) if (!used.has(name) && m.faces.length) meshes.push({ name, positions: m.positions, faces: m.faces, cornerColors: m.cornerColors });
  const partial = [...scene.meshes.values()].some((m) => !!m.partial);
  const g: Geometry3d = { format: 'U3D', meshes, bounds: boundsOf(meshes), unitsScale: scene.unitsScale, problems: [...scene.problems, ...notes], partial };
  if (view) g.view = view.name;
  return g;
}

/** A PRC model, as read, placed in the world as `modelGeometry` places it. */
export function prcGeometry(file: PrcFile, options: ModelOptions = {}): Geometry3d {
  const view = options.view;
  const otherViews = (options.views ?? []).filter((v) => v !== view).map((v) => ({ name: v.name, nodes: v.nodes }));
  const placed = placePrc(file, { configuration: options.configuration, nodes: view?.nodes, otherViews });
  // Anything that may leave shapes out means the picture may be missing some of the model.
  const g: Geometry3d = { format: 'PRC', meshes: placed.meshes, problems: [...placed.problems, ...(view?.notes ?? [])], partial: !placed.complete, bounds: null };
  if (placed.lines.length) g.lines = placed.lines;
  if (placed.points.length) g.points = placed.points;
  if (placed.configurations.length) {
    g.configurations = placed.configurations;
    g.configuration = placed.configuration;
  }
  if (view) g.view = view.name;
  if (placed.configurationView !== undefined) g.configurationView = placed.configurationView;
  g.bounds = boundsOf(g.meshes, g.lines, g.points);
  if (file.unit) g.unitsScale = file.unit / 1000;
  return g;
}

function transform(positions: Float32Array, m: number[]): Float32Array {
  const identity = m.every((v, i) => v === (i % 5 === 0 ? 1 : 0));
  if (identity) return positions;
  const out = new Float32Array(positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i];
    const y = positions[i + 1];
    const z = positions[i + 2];
    // Column-major, as U3D writes it.
    out[i] = m[0] * x + m[4] * y + m[8] * z + m[12];
    out[i + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
    out[i + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
  }
  return out;
}

function boundsOf(meshes: Mesh3d[], lines: Lines3d[] = [], points: Lines3d[] = []): Geometry3d['bounds'] {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const add = (p: Float32Array, i: number): void => {
    for (let k = 0; k < 3; k++) {
      const v = p[i + k];
      if (!Number.isFinite(v)) continue;
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  };
  // Only positions that some face uses count, so that a mesh read only in part is not stretched by stray points.
  for (const m of meshes) for (let i = 0; i < m.faces.length; i++) add(m.positions, m.faces[i] * 3);
  for (const l of [...lines, ...points]) for (let i = 0; i < l.positions.length; i += 3) add(l.positions, i);
  return min[0] === Infinity ? null : { min, max };
}

export interface Summary3d {
  format: string;
  meshes: number;
  positions: number;
  faces: number;
  bounds: Geometry3d['bounds'];
  /** Width, height and depth along the axes. */
  size: [number, number, number] | null;
  /** Surface area, in square model units. */
  area: number;
  /** The volume inside, in cubic model units, for a model whose surface closes. */
  volume?: number;
  /** Whether every edge is shared by exactly two faces turned the same way, so that there is an inside. */
  closed: boolean;
  colors: boolean;
  /** Line segments and points drawn on their own, where the model has wires or point sets. */
  segments: number;
  points: number;
  unitsScale?: number;
  partial: boolean;
  problems: string[];
  /** The configurations the model offers and the one described, where it has several. */
  configurations?: string[];
  configuration?: string;
  /** The view of the PDF the model was read as. */
  view?: string;
  /** Another view of the PDF, whose say on which parts show the configuration was drawn with, the view hiding that one. */
  configurationView?: string;
}

export function summarize3d(g: Geometry3d): Summary3d {
  let positions = 0;
  let faces = 0;
  let area = 0;
  let volume = 0;
  // Meshes that are not closed on their own, by name: a body whose faces have several colors comes as a mesh for each.
  const open = new Map<string, Mesh3d[]>();
  for (const m of g.meshes) {
    positions += m.positions.length / 3;
    faces += m.faces.length / 3;
    const edges = new Map<string, number>();
    for (let f = 0; f < m.faces.length; f += 3) {
      const [a, b, c] = [m.faces[f], m.faces[f + 1], m.faces[f + 2]];
      area += triangleArea(m.positions, a, b, c);
      volume += signedVolume(m.positions, a, b, c);
      for (const [x, y] of [[a, b], [b, c], [c, a]]) edges.set(`${x},${y}`, (edges.get(`${x},${y}`) ?? 0) + 1);
    }
    if (!closedEdges(edges)) open.set(m.name, []);
  }
  // Those are closed when the meshes of their name are together, their edges matched by where their ends are.
  for (const m of g.meshes) open.get(m.name)?.push(m);
  const closed = g.meshes.length > 0 && [...open.values()].every((meshes) => {
    const edges = new Map<string, number>();
    const at = (m: Mesh3d, i: number): string => `${m.positions[i * 3]},${m.positions[i * 3 + 1]},${m.positions[i * 3 + 2]}`;
    for (const m of meshes) {
      for (let f = 0; f < m.faces.length; f += 3) {
        const [a, b, c] = [at(m, m.faces[f]), at(m, m.faces[f + 1]), at(m, m.faces[f + 2])];
        for (const [x, y] of [[a, b], [b, c], [c, a]]) edges.set(`${x}|${y}`, (edges.get(`${x}|${y}`) ?? 0) + 1);
      }
    }
    return closedEdges(edges, '|');
  });
  const b = g.bounds;
  return {
    format: g.format,
    meshes: g.meshes.length,
    positions,
    faces,
    bounds: b,
    size: b ? [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]] : null,
    area,
    volume: closed ? Math.abs(volume) : undefined,
    closed,
    colors: g.meshes.some((m) => !!m.cornerColors),
    segments: (g.lines ?? []).reduce((n, l) => n + l.positions.length / 6, 0),
    points: (g.points ?? []).reduce((n, l) => n + l.positions.length / 3, 0),
    unitsScale: g.unitsScale,
    partial: g.partial,
    problems: g.problems,
    ...(g.configurations ? { configurations: g.configurations, configuration: g.configuration } : {}),
    ...(g.view !== undefined ? { view: g.view } : {}),
    ...(g.configurationView !== undefined ? { configurationView: g.configurationView } : {}),
  };
}

/** Whether every edge is used once each way, which is a surface with an inside: edges keyed by their two ends, joined by a separator. */
function closedEdges(edges: Map<string, number>, separator = ','): boolean {
  for (const [k, n] of edges) {
    const cut = k.indexOf(separator);
    if (n !== 1 || edges.get(`${k.slice(cut + 1)}${separator}${k.slice(0, cut)}`) !== 1) return false;
  }
  return true;
}

function triangleArea(p: Float32Array, a: number, b: number, c: number): number {
  const ux = p[b * 3] - p[a * 3];
  const uy = p[b * 3 + 1] - p[a * 3 + 1];
  const uz = p[b * 3 + 2] - p[a * 3 + 2];
  const vx = p[c * 3] - p[a * 3];
  const vy = p[c * 3 + 1] - p[a * 3 + 1];
  const vz = p[c * 3 + 2] - p[a * 3 + 2];
  return Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
}

function signedVolume(p: Float32Array, a: number, b: number, c: number): number {
  const [ax, ay, az] = [p[a * 3], p[a * 3 + 1], p[a * 3 + 2]];
  const [bx, by, bz] = [p[b * 3], p[b * 3 + 1], p[b * 3 + 2]];
  const [cx, cy, cz] = [p[c * 3], p[c * 3 + 1], p[c * 3 + 2]];
  return (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
}

/** Where a ray from a point along a direction first meets the model, if it does: the point, how far along, and which face. */
export function hitModel(g: Geometry3d, from: [number, number, number], dir: [number, number, number]): { point: [number, number, number]; distance: number; mesh: number; face: number } | null {
  let best: { point: [number, number, number]; distance: number; mesh: number; face: number } | null = null;
  g.meshes.forEach((m, mi) => {
    const p = m.positions;
    for (let f = 0; f < m.faces.length; f += 3) {
      const a = m.faces[f] * 3;
      const b = m.faces[f + 1] * 3;
      const c = m.faces[f + 2] * 3;
      // Moller and Trumbore.
      const e1 = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
      const e2 = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
      const h = [dir[1] * e2[2] - dir[2] * e2[1], dir[2] * e2[0] - dir[0] * e2[2], dir[0] * e2[1] - dir[1] * e2[0]];
      const det = e1[0] * h[0] + e1[1] * h[1] + e1[2] * h[2];
      if (Math.abs(det) < 1e-12) continue;
      const inv = 1 / det;
      const s = [from[0] - p[a], from[1] - p[a + 1], from[2] - p[a + 2]];
      const u = inv * (s[0] * h[0] + s[1] * h[1] + s[2] * h[2]);
      if (u < 0 || u > 1) continue;
      const q = [s[1] * e1[2] - s[2] * e1[1], s[2] * e1[0] - s[0] * e1[2], s[0] * e1[1] - s[1] * e1[0]];
      const v = inv * (dir[0] * q[0] + dir[1] * q[1] + dir[2] * q[2]);
      if (v < 0 || u + v > 1) continue;
      const t = inv * (e2[0] * q[0] + e2[1] * q[1] + e2[2] * q[2]);
      if (t <= 1e-9 || (best && t >= best.distance)) continue;
      best = { point: [from[0] + dir[0] * t, from[1] + dir[1] * t, from[2] + dir[2] * t], distance: t, mesh: mi, face: f / 3 };
    }
  });
  return best;
}

/** The straight distance between two points, in model units and, where the file says what a unit is, in metres. */
export function distance3d(a: [number, number, number], b: [number, number, number], unitsScale?: number): { units: number; metres?: number } {
  const units = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  return { units, metres: unitsScale ? units * unitsScale : undefined };
}

// ---------------------------------------------------------------- writing it out

/** Wavefront OBJ, the positions placed in the world, with colors where the model has them. OBJ gives each vertex one color (the usual
 * extension: v x y z r g b), so a position whose corners carry different colors is written once for each of them. */
export function toObj(g: Geometry3d): string {
  const lines = ['# Written by Folio'];
  let base = 1;
  for (const m of g.meshes) {
    lines.push(`o ${m.name.replace(/\s+/g, '_') || 'mesh'}`);
    const p = m.positions;
    const cc = m.cornerColors;
    const xyz = (v: number): string => `${num(p[v * 3])} ${num(p[v * 3 + 1])} ${num(p[v * 3 + 2])}`;
    // The OBJ vertex of each corner, counted from 0 within this mesh: the position alone, or the position with that corner's color.
    const cornerVertex = new Uint32Array(m.faces.length);
    let written = 0;
    if (!cc) {
      for (let v = 0; v < p.length / 3; v++) lines.push(`v ${xyz(v)}`);
      for (let c = 0; c < m.faces.length; c++) cornerVertex[c] = m.faces[c];
      written = p.length / 3;
    } else {
      // Colors read back from U3D differ in their last digits from corner to corner, so those within a thousandth are one color.
      const atPosition = new Map<number, Array<{ rgb: number[]; vertex: number }>>();
      for (let c = 0; c < m.faces.length; c++) {
        const v = m.faces[c];
        const rgb = [cc[c * 4], cc[c * 4 + 1], cc[c * 4 + 2]];
        const known = atPosition.get(v) ?? [];
        let found = known.find((k) => Math.max(...k.rgb.map((x, i) => Math.abs(x - rgb[i]))) < 1e-3);
        if (!found) {
          found = { rgb, vertex: written++ };
          known.push(found);
          atPosition.set(v, known);
          // Written with their decimals: some readers take a bare 1 as a color counted to 255.
          lines.push(`v ${xyz(v)} ${rgb.map((x) => Math.min(1, Math.max(0, x)).toFixed(6)).join(' ')}`);
        }
        cornerVertex[c] = found.vertex;
      }
    }
    for (let f = 0; f < m.faces.length; f += 3) lines.push(`f ${cornerVertex[f] + base} ${cornerVertex[f + 1] + base} ${cornerVertex[f + 2] + base}`);
    base += written;
  }
  // Wires as OBJ lines, and points as OBJ points, each end once.
  for (const [kind, list] of [
    ['l', g.lines ?? []],
    ['p', g.points ?? []],
  ] as const) {
    for (const l of list) {
      lines.push(`o ${l.name.replace(/\s+/g, '_') || (kind === 'l' ? 'lines' : 'points')}`);
      const p = l.positions;
      const seen = new Map<string, number>();
      const vertex = (i: number): number => {
        const key = `${p[i]},${p[i + 1]},${p[i + 2]}`;
        let v = seen.get(key);
        if (v === undefined) {
          v = base++;
          seen.set(key, v);
          lines.push(`v ${num(p[i])} ${num(p[i + 1])} ${num(p[i + 2])}`);
        }
        return v;
      };
      if (kind === 'l') for (let i = 0; i < p.length; i += 6) lines.push(`l ${vertex(i)} ${vertex(i + 3)}`);
      else for (let i = 0; i < p.length; i += 3) lines.push(`p ${vertex(i)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

const num = (v: number): string => (Number.isInteger(v) ? String(v) : String(+v.toPrecision(9)));

/** Binary STL: every face as a triangle with its normal, the positions placed in the world. */
export function toStl(g: Geometry3d): Uint8Array {
  const count = g.meshes.reduce((n, m) => n + m.faces.length / 3, 0);
  const out = new Uint8Array(84 + count * 50);
  const view = new DataView(out.buffer);
  out.set(latin1Bytes('Folio STL'.padEnd(80, ' ')).subarray(0, 80));
  view.setUint32(80, count, true);
  let at = 84;
  for (const m of g.meshes) {
    const p = m.positions;
    for (let f = 0; f < m.faces.length; f += 3) {
      const a = m.faces[f] * 3;
      const b = m.faces[f + 1] * 3;
      const c = m.faces[f + 2] * 3;
      const ux = p[b] - p[a];
      const uy = p[b + 1] - p[a + 1];
      const uz = p[b + 2] - p[a + 2];
      const vx = p[c] - p[a];
      const vy = p[c + 1] - p[a + 1];
      const vz = p[c + 2] - p[a + 2];
      const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
      const len = Math.hypot(n[0], n[1], n[2]) || 1;
      for (const v of [n[0] / len, n[1] / len, n[2] / len, p[a], p[a + 1], p[a + 2], p[b], p[b + 1], p[b + 2], p[c], p[c + 1], p[c + 2]]) {
        view.setFloat32(at, v, true);
        at += 4;
      }
      view.setUint16(at, 0, true);
      at += 2;
    }
  }
  return out;
}

// ---------------------------------------------------------------- a still picture

/** Faces shaded (solid), edges alone (wire), faces with every edge (both), or faces with their outlines (outline). */
export type DrawMode = 'solid' | 'wire' | 'both' | 'outline';

/** The way Folio draws a view's render mode, as near as its modes come: bounding boxes and vertices are drawn as wire frames, and
 * transparency and illustration as the solid or outlined mode they are closest to. */
export function drawModeOf(renderMode: string | undefined): DrawMode {
  switch (renderMode) {
    case 'Wireframe':
    case 'HiddenWireframe':
    case 'BoundingBox':
    case 'TransparentBoundingBox':
    case 'TransparentBoundingBoxOutline':
    case 'Vertices':
      return 'wire';
    case 'SolidWireframe':
    case 'TransparentWireframe':
    case 'ShadedWireframe':
      return 'both';
    case 'SolidOutline':
    case 'Illustration':
    case 'ShadedIllustration':
      return 'outline';
    default:
      return 'solid';
  }
}

/** Whether a view's lighting scheme lights the model: every scheme does, as a white light from the camera, but None. */
export const litBy = (lighting: string | undefined): boolean => lighting !== 'None';

export interface DrawOptions {
  background?: [number, number, number];
  mode?: DrawMode;
  /** Whether faces are lit: unlit, each shows its own color. */
  lit?: boolean;
  /** The angle between faces, in degrees, beyond which an outline is drawn. */
  crease?: number;
}

const DEFAULT_COLOR: [number, number, number] = [0.72, 0.75, 0.8];
const EDGE_INK: [number, number, number] = [0.12, 0.15, 0.2];

/** Where faces meet at more than an angle, and where a surface ends: the lines an outline drawing draws, as segment ends. Positions
 * are matched where they are, so faces that share a place but not a position still meet. */
export function featureEdges(g: Pick<Geometry3d, 'meshes'>, degrees = 45): Float32Array {
  const out: number[] = [];
  const limit = Math.cos((Math.max(0, Math.min(180, degrees)) * Math.PI) / 180);
  for (const m of g.meshes) {
    const p = m.positions;
    const ids = new Map<string, number>();
    const first: number[] = [];
    const id = (i: number): number => {
      const key = `${p[i * 3]},${p[i * 3 + 1]},${p[i * 3 + 2]}`;
      let v = ids.get(key);
      if (v === undefined) {
        v = first.length;
        ids.set(key, v);
        first.push(i);
      }
      return v;
    };
    const normals: number[] = [];
    const edges = new Map<string, number[]>();
    for (let f = 0; f < m.faces.length; f += 3) {
      const [a, b, c] = [m.faces[f], m.faces[f + 1], m.faces[f + 2]];
      const u = [p[b * 3] - p[a * 3], p[b * 3 + 1] - p[a * 3 + 1], p[b * 3 + 2] - p[a * 3 + 2]];
      const v = [p[c * 3] - p[a * 3], p[c * 3 + 1] - p[a * 3 + 1], p[c * 3 + 2] - p[a * 3 + 2]];
      const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const len = Math.hypot(n[0], n[1], n[2]);
      normals.push(...(len > 0 ? n.map((x) => x / len) : [0, 0, 0]));
      const corners = [id(a), id(b), id(c)];
      for (let k = 0; k < 3; k++) {
        const x = corners[k];
        const y = corners[(k + 1) % 3];
        if (x === y) continue;
        const key = x < y ? `${x},${y}` : `${y},${x}`;
        const list = edges.get(key);
        if (list) list.push(f / 3);
        else edges.set(key, [f / 3]);
      }
    }
    for (const [key, faces] of edges) {
      let draw = faces.length === 1;
      for (let i = 0; i < faces.length && !draw; i++) {
        for (let j = i + 1; j < faces.length && !draw; j++) {
          const [a, b] = [faces[i] * 3, faces[j] * 3];
          const cos = normals[a] * normals[b] + normals[a + 1] * normals[b + 1] + normals[a + 2] * normals[b + 2];
          // Faces of no size have no say.
          if (normals[a] || normals[a + 1] || normals[a + 2]) if (normals[b] || normals[b + 1] || normals[b + 2]) draw = cos < limit;
        }
      }
      if (!draw) continue;
      const [x, y] = key.split(',').map(Number);
      out.push(p[first[x] * 3], p[first[x] * 3 + 1], p[first[x] * 3 + 2], p[first[y] * 3], p[first[y] * 3 + 1], p[first[y] * 3 + 2]);
    }
  }
  return Float32Array.from(out);
}

/** Every edge of every face, once, as segment ends: a wire frame. */
function allEdges(g: Pick<Geometry3d, 'meshes'>): Float32Array {
  const out: number[] = [];
  for (const m of g.meshes) {
    const p = m.positions;
    const seen = new Set<string>();
    for (let f = 0; f < m.faces.length; f += 3) {
      for (let k = 0; k < 3; k++) {
        const i = m.faces[f + k];
        const j = m.faces[f + ((k + 1) % 3)];
        const key = i < j ? `${i},${j}` : `${j},${i}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(p[i * 3], p[i * 3 + 1], p[i * 3 + 2], p[j * 3], p[j * 3 + 1], p[j * 3 + 2]);
      }
    }
  }
  return Float32Array.from(out);
}

/** Draws the model, shaded, from a camera: by default the turntable camera, the whole model filling most of the picture. Faces less than
 * opaque are laid over the others. Returns RGB pixels. */
export function drawModel(g: Geometry3d, width: number, height: number, camera: Camera3d = turntableCamera(g), options: DrawOptions = {}): { width: number; height: number; data: Uint8Array } {
  const scale = 2;
  const W = width * scale;
  const H = height * scale;
  const background = options.background ?? [1, 1, 1];
  const mode = options.mode ?? 'solid';
  const lit = options.lit ?? true;
  const color = new Float32Array(W * H * 3);
  for (let i = 0; i < W * H; i++) color.set(background, i * 3);
  // How far along the line of sight what each pixel shows is: the nearest wins.
  const depth = new Float32Array(W * H).fill(Infinity);
  const perspective = camera.projection.kind === 'perspective';
  const { near, far } = depthRange(camera, g);
  const { radius } = extentOf(g);
  const f = camera.forward;
  const project = (p: Float32Array, i: number): [number, number, number] | null => {
    const q = projectPoint(camera, W, H, [p[i], p[i + 1], p[i + 2]]);
    return q && q.depth >= near && q.depth <= far ? [q.x, q.y, q.depth] : null;
  };
  // Depth across a triangle or a line in the picture: straight in a parallel projection, and through its reciprocal from a point.
  const blend3 = (w0: number, w1: number, w2: number, a: number, b: number, c: number): number => (perspective ? 1 / (w0 / a + w1 / b + w2 / c) : w0 * a + w1 * b + w2 * c);
  const drawFaces = (m: Mesh3d, alpha: number): void => {
    const base = m.color ? [m.color[0], m.color[1], m.color[2]] : DEFAULT_COLOR;
    const pts: Array<[number, number, number] | null> = [];
    for (let i = 0; i < m.positions.length; i += 3) pts.push(project(m.positions, i));
    for (let t = 0; t < m.faces.length; t += 3) {
      const ia = m.faces[t];
      const ib = m.faces[t + 1];
      const ic = m.faces[t + 2];
      const A = pts[ia];
      const B = pts[ib];
      const C = pts[ic];
      if (!A || !B || !C) continue;
      // Lit from the camera, both sides alike, with some light everywhere.
      const p = m.positions;
      const ux = p[ib * 3] - p[ia * 3];
      const uy = p[ib * 3 + 1] - p[ia * 3 + 1];
      const uz = p[ib * 3 + 2] - p[ia * 3 + 2];
      const vx = p[ic * 3] - p[ia * 3];
      const vy = p[ic * 3 + 1] - p[ia * 3 + 1];
      const vz = p[ic * 3 + 2] - p[ia * 3 + 2];
      const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
      const len = Math.hypot(n[0], n[1], n[2]) || 1;
      const light = lit ? 0.3 + 0.7 * Math.abs((n[0] * f[0] + n[1] * f[1] + n[2] * f[2]) / len) : 1;
      const cc = m.cornerColors;
      const ca = cc ? [cc[t * 4], cc[t * 4 + 1], cc[t * 4 + 2]] : base;
      const cb = cc ? [cc[(t + 1) * 4], cc[(t + 1) * 4 + 1], cc[(t + 1) * 4 + 2]] : base;
      const cc3 = cc ? [cc[(t + 2) * 4], cc[(t + 2) * 4 + 1], cc[(t + 2) * 4 + 2]] : base;
      const x0 = Math.max(0, Math.floor(Math.min(A[0], B[0], C[0])));
      const x1 = Math.min(W - 1, Math.ceil(Math.max(A[0], B[0], C[0])));
      const y0 = Math.max(0, Math.floor(Math.min(A[1], B[1], C[1])));
      const y1 = Math.min(H - 1, Math.ceil(Math.max(A[1], B[1], C[1])));
      const area = (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0]);
      if (Math.abs(area) < 1e-12) continue;
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const px = x + 0.5;
          const py = y + 0.5;
          const w0 = ((B[0] - px) * (C[1] - py) - (B[1] - py) * (C[0] - px)) / area;
          const w1 = ((C[0] - px) * (A[1] - py) - (C[1] - py) * (A[0] - px)) / area;
          const w2 = 1 - w0 - w1;
          if (w0 < 0 || w1 < 0 || w2 < 0) continue;
          const z = blend3(w0, w1, w2, A[2], B[2], C[2]);
          const k = y * W + x;
          if (z >= depth[k]) continue;
          if (alpha >= 1) depth[k] = z;
          for (let ch = 0; ch < 3; ch++) {
            const v = Math.min(1, (w0 * ca[ch] + w1 * cb[ch] + w2 * cc3[ch]) * light);
            color[k * 3 + ch] = alpha >= 1 ? v : v * alpha + color[k * 3 + ch] * (1 - alpha);
          }
        }
      }
    }
  };
  const alphaOf = (m: Mesh3d): number => (m.opacity ?? 1) * (m.color?.[3] ?? 1);
  if (mode !== 'wire') {
    // Opaque faces first, then those that are not, over them.
    for (const m of g.meshes) if (alphaOf(m) >= 1) drawFaces(m, 1);
    for (const m of g.meshes) if (alphaOf(m) < 1) drawFaces(m, Math.max(0, alphaOf(m)));
  }
  // Lines over the faces, where they are nearer, a little more than a pixel wide.
  const plot = (x: number, y: number, z: number, rgb: readonly number[]): void => {
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const px = Math.round(x) + dx;
        const py = Math.round(y) + dy;
        if (px < 0 || py < 0 || px >= W || py >= H) continue;
        const k = py * W + px;
        // A little toward the camera, so that a wire on a face shows.
        if (z - radius * 2e-3 > depth[k]) continue;
        depth[k] = Math.min(depth[k], z);
        color.set(rgb, k * 3);
      }
  };
  const segments = (positions: Float32Array, rgb: readonly number[]): void => {
    for (let i = 0; i + 5 < positions.length; i += 6) {
      const A = project(positions, i);
      const B = project(positions, i + 3);
      if (!A || !B) continue;
      const steps = Math.max(1, Math.ceil(Math.hypot(B[0] - A[0], B[1] - A[1])));
      for (let k = 0; k <= steps; k++) {
        const t = k / steps;
        const z = perspective ? 1 / ((1 - t) / A[2] + t / B[2]) : A[2] + (B[2] - A[2]) * t;
        plot(A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t, z, rgb);
      }
    }
  };
  if (mode === 'wire' || mode === 'both') segments(allEdges(g), EDGE_INK);
  else if (mode === 'outline') segments(featureEdges(g, options.crease), EDGE_INK);
  const ink = (l: Lines3d): number[] => (l.color ? [l.color[0], l.color[1], l.color[2]] : [0.2, 0.2, 0.25]);
  for (const l of g.lines ?? []) segments(l.positions, ink(l));
  for (const l of g.points ?? []) {
    const rgb = ink(l);
    for (let i = 0; i + 2 < l.positions.length; i += 3) {
      const A = project(l.positions, i);
      if (!A) continue;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) plot(A[0] + dx, A[1] + dy, A[2], rgb);
    }
  }
  // Down to the asked size, averaging, which smooths the edges.
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let ch = 0; ch < 3; ch++) {
        let sum = 0;
        for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) sum += color[((y * scale + dy) * W + x * scale + dx) * 3 + ch];
        data[(y * width + x) * 3 + ch] = Math.round((sum / (scale * scale)) * 255);
      }
    }
  }
  return { width, height, data };
}

/** What a presentation asks of a picture: its background, mode, light and outline angle. */
export function drawOptionsOf(p: Pick<Presentation3d, 'background' | 'renderMode' | 'lighting' | 'crease'> | undefined): DrawOptions {
  const o: DrawOptions = { mode: drawModeOf(p?.renderMode), lit: litBy(p?.lighting) };
  if (p?.background) o.background = p.background;
  if (p?.crease !== undefined) o.crease = p.crease;
  return o;
}

// ---------------------------------------------------------------- putting a model on a page

/** Puts a U3D or PRC model on a page as a 3D annotation, with a picture of it for readers that do not show 3D, and that picture's camera
 * as the view it opens with, listed among the model's views as "Default". Returns the annotation's id. */
export function add3dModel(doc: PdfDocument, pageIndex: number, rect: Rect, bytes: Uint8Array, o: { title?: string; camera?: Camera3d; yaw?: number; pitch?: number } = {}): string {
  const format = modelFormat(bytes);
  if (format === 'unknown') throw new Error('Folio puts U3D and PRC models on pages; this is neither');
  const g = modelGeometry(bytes, format);
  if (!g.bounds) throw new Error('The model has nothing to show');
  const page = pagesOf(doc).page(pageIndex);
  const w = rect.x1 - rect.x0;
  const h = rect.y1 - rect.y0;
  if (!(w > 0 && h > 0)) throw new Error('The place for the model needs a width and a height');
  // The picture at about two pixels a point, within reason.
  const px = Math.max(64, Math.min(1600, Math.round(w * 2)));
  const py = Math.max(64, Math.min(1600, Math.round((px * h) / w)));
  const camera = o.camera ?? turntableCamera(g, o.yaw, o.pitch);
  const picture = drawModel(g, px, py, camera);
  const image = imageXObjectFromRaster(doc, { width: px, height: py, components: 3, bpc: 8, data: picture.data });
  const poster = new PdfStream(new PdfDict({ Type: N('XObject'), Subtype: N('Form'), BBox: [0, 0, w, h], Resources: new PdfDict({ XObject: new PdfDict({ Im0: image }) }) }), new Uint8Array(0));
  setStreamData(poster, latin1Bytes(`q ${fmt(w)} 0 0 ${fmt(h)} 0 0 cm /Im0 Do Q\n`));
  // The view the annotation opens with is the picture's own camera, its projection bound to the smaller side as the picture is.
  const view3d = doc.alloc(viewDict('Default', camera));
  const data = newStream(bytes, new PdfDict({ Type: N('3D'), Subtype: N(format), VA: [view3d], DV: 0 }));
  const id = `model-${Math.random().toString(36).slice(2, 10)}`;
  const annot = new PdfDict({
    Type: N('Annot'),
    Subtype: N('3D'),
    Rect: [rect.x0, rect.y0, rect.x1, rect.y1],
    P: page.ref,
    F: 4,
    NM: Str(id),
    Contents: Str(o.title ?? '3D model'),
    '3DD': doc.alloc(data),
    '3DV': view3d,
    AP: new PdfDict({ N: doc.alloc(poster) }),
  });
  const ref = doc.alloc(annot);
  const annots = doc.arrayOf(page.dict.get('Annots')) ?? [];
  annots.push(ref);
  page.dict.set('Annots', annots);
  return id;
}

// ---------------------------------------------------------------- handing geometry to a viewer

const PACK_MAGIC = 0x31443346; // "F3D1"

/** The geometry as one block of bytes: a header in JSON, then each mesh's positions, faces and corner colors as they are in memory, then
 * each set of lines' and points' positions. */
export function packGeometry(g: Geometry3d): Uint8Array {
  const wires = (list: Lines3d[] | undefined): Array<{ name: string; positions: number; color?: Lines3d['color']; opacity?: number }> | undefined => list?.map((l) => ({ name: l.name, positions: l.positions.length, color: l.color, opacity: l.opacity }));
  const header = new TextEncoder().encode(
    JSON.stringify({
      format: g.format,
      unitsScale: g.unitsScale,
      problems: g.problems,
      partial: g.partial,
      bounds: g.bounds,
      configurations: g.configurations,
      configuration: g.configuration,
      view: g.view,
      configurationView: g.configurationView,
      presentation: g.presentation,
      meshes: g.meshes.map((m) => ({ name: m.name, positions: m.positions.length, faces: m.faces.length, colors: !!m.cornerColors, color: m.color, opacity: m.opacity })),
      lines: wires(g.lines),
      points: wires(g.points),
    }),
  );
  const pad = (n: number): number => Math.ceil(n / 4) * 4;
  let size = 8 + pad(header.length);
  for (const m of g.meshes) size += m.positions.length * 4 + m.faces.length * 4 + (m.cornerColors ? m.cornerColors.length * 4 : 0);
  for (const l of [...(g.lines ?? []), ...(g.points ?? [])]) size += l.positions.length * 4;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, PACK_MAGIC, true);
  view.setUint32(4, header.length, true);
  out.set(header, 8);
  let at = 8 + pad(header.length);
  const put = (part: Float32Array | Uint32Array | undefined): void => {
    if (!part) return;
    out.set(new Uint8Array(part.buffer, part.byteOffset, part.byteLength), at);
    at += part.byteLength;
  };
  for (const m of g.meshes) for (const part of [m.positions, m.faces, m.cornerColors]) put(part);
  for (const l of [...(g.lines ?? []), ...(g.points ?? [])]) put(l.positions);
  return out;
}

export function unpackGeometry(bytes: Uint8Array): Geometry3d {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 8 || view.getUint32(0, true) !== PACK_MAGIC) throw new Error('These are not packed 3D geometry');
  const length = view.getUint32(4, true);
  type Wires = Array<{ name: string; positions: number; color?: Lines3d['color']; opacity?: number }>;
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + length))) as Omit<Geometry3d, 'meshes' | 'lines' | 'points'> & {
    meshes: Array<{ name: string; positions: number; faces: number; colors: boolean; color?: Mesh3d['color']; opacity?: number }>;
    lines?: Wires;
    points?: Wires;
  };
  // Copied out, so that the arrays are aligned whatever the bytes' own offset.
  const copy = bytes.slice(8 + Math.ceil(length / 4) * 4);
  let at = 0;
  const take = <T>(n: number, make: (b: ArrayBuffer, o: number, n: number) => T): T => {
    const v = make(copy.buffer, at, n);
    at += n * 4;
    return v;
  };
  const meshes: Mesh3d[] = header.meshes.map((m) => {
    const mesh: Mesh3d = {
      name: m.name,
      positions: take(m.positions, (b, o, n) => new Float32Array(b, o, n)),
      faces: take(m.faces, (b, o, n) => new Uint32Array(b, o, n)),
      cornerColors: m.colors ? take(m.faces * 4, (b, o, n) => new Float32Array(b, o, n)) : undefined,
      color: m.color,
    };
    if (m.opacity !== undefined && m.opacity !== null) mesh.opacity = m.opacity;
    return mesh;
  });
  const wires = (list: Wires | undefined): Lines3d[] | undefined =>
    list?.map((l) => {
      const out: Lines3d = { name: l.name, positions: take(l.positions, (b, o, n) => new Float32Array(b, o, n)), color: l.color };
      if (l.opacity !== undefined && l.opacity !== null) out.opacity = l.opacity;
      return out;
    });
  const g: Geometry3d = { format: header.format, unitsScale: header.unitsScale, problems: header.problems, partial: header.partial, bounds: header.bounds, meshes };
  if (header.configurations) {
    g.configurations = header.configurations;
    g.configuration = header.configuration;
  }
  if (header.view !== undefined && header.view !== null) g.view = header.view;
  if (header.configurationView !== undefined && header.configurationView !== null) g.configurationView = header.configurationView;
  if (header.presentation) g.presentation = header.presentation;
  const lines = wires(header.lines);
  const points = wires(header.points);
  if (lines) g.lines = lines;
  if (points) g.points = points;
  return g;
}
