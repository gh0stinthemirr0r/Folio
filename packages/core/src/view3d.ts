// A 3D model's views as a PDF gives them (ISO 32000-1 13.6.4): where the camera is, which way it looks and how it projects, how the
// model's nodes are shown, and how the model is drawn and lit. And the camera itself, turned any way at all, which every view comes
// to, the PDF's or one turned by hand: where a point of the model falls in a picture, the ray through a point of a picture, the
// matrix that draws it, and turning, moving and zooming it.
import type { PdfDocument } from './document';
import { N, PdfDict, PdfStream, PdfString, Str, isDict, isName, type PdfObject } from './objects';
import type { Geometry3d } from './model3d';

export type Vec3 = [number, number, number];

/** What a projection's size is measured against: the picture's width, its height, or the smaller or larger of the two (the OB and PS
 * entries of a projection). */
export type Binding = 'W' | 'H' | 'Min' | 'Max';

export type Projection3d =
  /** Parallel lines of sight: one model unit takes `scale` of the binding size (OS). */
  | { kind: 'orthographic'; scale: number; binding: Binding }
  /** From a point: `fov` degrees across the binding size (FOV). */
  | { kind: 'perspective'; fov: number; binding: Binding };

/** A camera: where it is, which way it looks, which ways are up and right in the picture (unit vectors at right angles, right being
 * forward × up), how far ahead of it lies the point it turns about, and how it projects. */
export interface Camera3d {
  eye: Vec3;
  forward: Vec3;
  up: Vec3;
  right: Vec3;
  orbit: number;
  projection: Projection3d;
}

/** What a view sets for one node of the model (a 3D node dictionary): whether it shows, how opaque it is, and where it is relative to
 * its parent, as 12 numbers (three columns, then the translation). Left out, each is as the model has it. */
export interface Node3dState {
  name: string;
  visible?: boolean;
  opacity?: number;
  matrix?: number[];
}

export interface View3d {
  /** What people are shown (XN), else its internal name (IN). */
  name: string;
  internalName?: string;
  /** Absent where the view leaves the camera to the model (a view node of a U3D file) or gives none. */
  camera?: Camera3d;
  background?: [number, number, number];
  /** The render mode's kind (Solid, Wireframe, SolidOutline and so on), and the crease angle it draws outlines at, in degrees. */
  renderMode?: string;
  crease?: number;
  /** The lighting scheme's kind (Artwork, None, White, CAD, Headlamp and so on). */
  lighting?: string;
  /** Node settings, in the order the view gives them: a later one for the same node stands over an earlier one. */
  nodes: Node3dState[];
  /** Whether nodes go back to the model's own state before these are applied (NR). */
  resetNodes: boolean;
  /** What of the view Folio does not apply, in plain words. */
  notes: string[];
}

// ---------------------------------------------------------------- reading views

const BINDINGS: Binding[] = ['W', 'H', 'Min', 'Max'];
const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));

function projectionOf(doc: PdfDocument, p: PdfDict | undefined, notes: string[]): Projection3d {
  const binding = (key: string): Binding => {
    const n = doc.nameOf(p?.get(key));
    return BINDINGS.includes(n as Binding) ? (n as Binding) : 'W';
  };
  if (p && doc.nameOf(p.get('Subtype')) === 'O') {
    const scale = doc.numberOf(p.get('OS'), 1);
    return { kind: 'orthographic', scale: scale > 0 && Number.isFinite(scale) ? scale : 1, binding: binding('OB') };
  }
  // A projection left out is taken as a perspective of 30 degrees across the width, which is what writers commonly give.
  const fov = doc.numberOf(p?.get('FOV'), 30);
  if (typeof doc.resolve(p?.get('PS')) === 'number') notes.push('The view scales its perspective by a number, which Folio takes as across the width');
  return { kind: 'perspective', fov: fov > 0 && fov < 180 ? fov : 30, binding: binding('PS') };
}

/** One view dictionary. */
export function readView3d(doc: PdfDocument, d: PdfDict, index = 0, fallbackName?: string): View3d {
  const internalName = doc.textOf(d.get('IN'));
  const view: View3d = { name: doc.textOf(d.get('XN')) || internalName || fallbackName || `View ${index + 1}`, nodes: [], resetNodes: doc.resolve(d.get('NR')) === true, notes: [] };
  if (internalName) view.internalName = internalName;
  const ms = doc.nameOf(d.get('MS'));
  const c2w = (doc.arrayOf(d.get('C2W')) ?? []).slice(0, 12).map((v) => doc.numberOf(v, NaN));
  if (ms !== 'U3D' && c2w.length === 12 && c2w.every(Number.isFinite)) {
    const camera = cameraFromMatrix(c2w, doc.numberOf(d.get('CO')), projectionOf(doc, doc.dictOf(d.get('P')), view.notes));
    if (camera) view.camera = camera;
    else view.notes.push('The view’s camera looks nowhere; it is drawn from a camera fitted to the model');
  } else if (ms === 'U3D') view.notes.push('The view takes its camera from a view in the U3D file, which Folio does not read; it is drawn from a camera fitted to the model');
  const bg = doc.dictOf(d.get('BG'));
  if (bg) {
    const c = (doc.arrayOf(bg.get('C')) ?? [1, 1, 1]).map((v) => doc.numberOf(v, NaN));
    const space = doc.nameOf(bg.get('CS')) ?? 'DeviceRGB';
    if (space === 'DeviceRGB' && c.length >= 3 && c.slice(0, 3).every(Number.isFinite)) view.background = [clamp01(c[0]), clamp01(c[1]), clamp01(c[2])];
  }
  const rm = doc.dictOf(d.get('RM'));
  if (rm) {
    view.renderMode = doc.nameOf(rm.get('Subtype'));
    const cv = doc.numberOf(rm.get('CV'));
    if (cv !== undefined && cv >= 0 && cv <= 360) view.crease = cv;
  }
  const ls = doc.dictOf(d.get('LS'));
  if (ls) view.lighting = doc.nameOf(ls.get('Subtype'));
  const sections = (doc.arrayOf(d.get('SA')) ?? []).length;
  if (sections) view.notes.push(`The view cuts the model with ${sections === 1 ? 'a cross section' : `${sections} cross sections`}, which Folio does not draw`);
  for (const n of doc.arrayOf(d.get('NA')) ?? []) {
    const nd = doc.dictOf(n);
    const name = doc.textOf(nd?.get('N'));
    if (!nd || name === undefined) continue;
    const s: Node3dState = { name };
    const v = doc.resolve(nd.get('V'));
    if (typeof v === 'boolean') s.visible = v;
    const o = doc.numberOf(nd.get('O'));
    if (o !== undefined && Number.isFinite(o)) s.opacity = clamp01(o);
    const m = (doc.arrayOf(nd.get('M')) ?? []).slice(0, 12).map((x) => doc.numberOf(x, NaN));
    if (m.length === 12 && m.every(Number.isFinite)) s.matrix = m;
    view.nodes.push(s);
  }
  return view;
}

/** The views a 3D annotation offers (its 3D stream's VA), and which of them it opens with: its own 3DV, else the stream's DV, else the
 * first. A default view that is none of the listed ones comes first. -1 where there is no view at all. */
export function views3dOf(doc: PdfDocument, annot: PdfDict, stream: PdfStream | undefined): { views: View3d[]; defaultView: number } {
  const listed = (stream ? (doc.arrayOf(stream.dict.get('VA')) ?? []) : []).map((v) => doc.dictOf(v));
  const dicts = listed.filter((d): d is PdfDict => !!d);
  const views = dicts.map((d, i) => readView3d(doc, d, i));
  // A view named by a dictionary, an index into VA, a view's internal name, or F, L or D (the stream's default).
  const pick = (spec: PdfObject | undefined, allowDefault: boolean): { index?: number; extra?: PdfDict } => {
    const r = doc.resolve(spec);
    if (r === undefined || r === null) return {};
    if (isDict(r) || r instanceof PdfStream) {
      const d = r instanceof PdfStream ? r.dict : r;
      const k = dicts.indexOf(d);
      return k >= 0 ? { index: k } : { extra: d };
    }
    if (typeof r === 'number') {
      const d = listed[Math.trunc(r)];
      return d ? { index: dicts.indexOf(d) } : {};
    }
    if (r instanceof PdfString) {
      const text = r.toText();
      const k = views.findIndex((v) => v.internalName === text);
      const j = k >= 0 ? k : views.findIndex((v) => v.name === text);
      return j >= 0 ? { index: j } : {};
    }
    if (isName(r)) {
      if (r.name === 'F' && views.length) return { index: 0 };
      if (r.name === 'L' && views.length) return { index: views.length - 1 };
      if (r.name === 'D' && allowDefault) return pick(stream?.dict.get('DV'), false);
    }
    return {};
  };
  let chosen = pick(annot.get('3DV'), true);
  if (chosen.index === undefined && !chosen.extra) chosen = pick(stream?.dict.get('DV'), false);
  if (chosen.extra) {
    views.unshift(readView3d(doc, chosen.extra, 0, 'Default view'));
    return { views, defaultView: 0 };
  }
  return { views, defaultView: chosen.index ?? (views.length ? 0 : -1) };
}

/** A view dictionary for a camera, laid out as SolidWorks writes them and as their pictures show readers take them: the camera to world
 * matrix's columns are left, up and forward, then where the camera is; then the distance to the point it turns about, and the
 * projection. */
export function viewDict(name: string, camera: Camera3d): PdfDict {
  const p = camera.projection;
  const projection = p.kind === 'orthographic' ? new PdfDict({ Subtype: N('O'), OS: num(p.scale), OB: N(p.binding) }) : new PdfDict({ Subtype: N('P'), FOV: num(p.fov), PS: N(p.binding) });
  return new PdfDict({ Type: N('3DView'), XN: Str(name), IN: Str(name), MS: N('M'), C2W: matrixOfCamera(camera).map(num), CO: num(camera.orbit), P: projection });
}

const num = (v: number): number => +v.toPrecision(9);

// ---------------------------------------------------------------- matching a view's nodes to a model's

/** A node of a model's tree as views name them, in tree order: its name and its parent's place in the list (-1 for none). */
export interface ViewTreeNode {
  name: string;
  parent: number;
}

/** What a view sets for a node, every setting of it gathered. */
export type NodeState = Omit<Node3dState, 'name'>;

/** A name a writer made unique with a long hexadecimal identifier after a dot, as SolidWorks' PDFs name a part's node "its name.its
 * identifier", and a feature's "its name.its identifier and its part's". */
export function splitNodeName(name: string): { base: string; id: string } {
  const m = /^([\s\S]*)\.([0-9a-fA-F]{16,})$/.exec(name);
  return m ? { base: m[1], id: m[2].toLowerCase() } : { base: name, id: '' };
}

/** Which node of the tree each of a view's node settings is for, and what each node is set to. A name matches a node of that name, or
 * of the name before its identifier. Where several nodes share it, as the same part does in each configuration of a product: the one
 * under the node whose identifier ends this one's, where there is one; else one not yet matched to another name; else the one nearest
 * in the tree to the node last matched, as views list a node's children after it. Settings for nodes the model does not have (markup,
 * for one, which Folio does not draw) are counted as unmatched. */
export function matchViewNodes(tree: ViewTreeNode[], entries: Node3dState[]): { states: Map<number, NodeState>; unmatched: string[] } {
  const depth = new Int32Array(tree.length);
  tree.forEach((n, i) => {
    depth[i] = n.parent >= 0 && n.parent < i ? depth[n.parent] + 1 : 0;
  });
  const byName = new Map<string, number[]>();
  tree.forEach((n, i) => {
    const list = byName.get(n.name);
    if (list) list.push(i);
    else byName.set(n.name, [i]);
  });
  const up = (i: number): number => (tree[i].parent >= 0 && tree[i].parent < i ? tree[i].parent : -1);
  const within = (i: number, owner: number): boolean => {
    for (let k = i; k >= 0; k = up(k)) if (k === owner) return true;
    return false;
  };
  const resolved = new Map<string, number>();
  const byId = new Map<string, number>();
  const taken = new Set<number>();
  const states = new Map<number, NodeState>();
  const unmatched: string[] = [];
  let context = -1;
  for (const e of entries) {
    let node = resolved.get(e.name);
    if (node === undefined) {
      const { base, id } = splitNodeName(e.name);
      let candidates = byName.get(e.name) ?? (id ? byName.get(base) : undefined) ?? [];
      if (candidates.length > 1 && id) {
        for (let k = 1; k < id.length - 1; k++) {
          const owner = byId.get(id.slice(k));
          if (owner === undefined) continue;
          const inside = candidates.filter((c) => within(c, owner));
          if (inside.length) candidates = inside;
          break;
        }
      }
      if (candidates.length > 1) {
        const free = candidates.filter((c) => !taken.has(c));
        if (free.length) candidates = free;
      }
      if (candidates.length > 1 && context >= 0) {
        const near = new Map<number, number>();
        for (let k = context; k >= 0; k = up(k)) near.set(k, depth[k]);
        const closeness = (c: number): number => {
          for (let k = c; k >= 0; k = up(k)) {
            const d = near.get(k);
            if (d !== undefined) return d;
          }
          return -1;
        };
        let best = candidates[0];
        let score = closeness(best);
        for (const c of candidates.slice(1)) {
          const s = closeness(c);
          if (s > score) {
            best = c;
            score = s;
          }
        }
        candidates = [best];
      }
      node = candidates[0];
      if (node === undefined) {
        unmatched.push(e.name);
        continue;
      }
      resolved.set(e.name, node);
      taken.add(node);
      if (id) byId.set(id, node);
    }
    context = node;
    const s = states.get(node) ?? {};
    if (e.visible !== undefined) s.visible = e.visible;
    if (e.opacity !== undefined) s.opacity = e.opacity;
    if (e.matrix) s.matrix = e.matrix;
    states.set(node, s);
  }
  return { states, unmatched };
}

/** A note for settings a view gives nodes the model does not have, or nothing. */
export function unmatchedNote(unmatched: string[]): string | undefined {
  if (!unmatched.length) return undefined;
  const shown = [...new Set(unmatched.map((n) => splitNodeName(n).base))].slice(0, 3).map((n) => `"${n}"`).join(', ');
  return `The view sets ${unmatched.length} ${unmatched.length === 1 ? 'node' : 'nodes'} Folio does not draw, such as markup (${shown})`;
}

// ---------------------------------------------------------------- the camera

const dot = (a: readonly number[], b: readonly number[]): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: readonly number[], b: readonly number[]): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const along = (a: readonly number[], b: readonly number[], s = 1): Vec3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
const unit = (a: readonly number[]): Vec3 | null => {
  const l = Math.hypot(a[0], a[1], a[2]);
  return l > 1e-300 && Number.isFinite(l) ? [a[0] / l, a[1] / l, a[2] / l] : null;
};

/** Axes at right angles from a way to look and a rough way up. */
function axesOf(forward0: readonly number[], up0: readonly number[]): { forward: Vec3; up: Vec3; right: Vec3 } | null {
  const forward = unit(forward0);
  if (!forward) return null;
  let up = unit(along(up0, forward, -dot(up0, forward)));
  if (!up) {
    const other = Math.abs(forward[2]) < 0.9 ? [0, 0, 1] : [0, 1, 0];
    up = unit(along(other, forward, -dot(other, forward)))!;
  }
  return { forward, up, right: cross(forward, up) };
}

/** A camera from a view's camera to world matrix, its distance to the point it turns about (0 or less: not said) and its projection.
 * The matrix's third column is the way the camera looks and its second the way up, which is how SolidWorks' views draw as its own
 * pictures of them do; its first, which is left, follows from those two. */
export function cameraFromMatrix(m: number[], orbit: number | undefined, projection: Projection3d): Camera3d | undefined {
  const a = axesOf([m[6], m[7], m[8]], [m[3], m[4], m[5]]);
  if (!a) return undefined;
  return { eye: [m[9], m[10], m[11]], ...a, orbit: orbit !== undefined && orbit > 0 && Number.isFinite(orbit) ? orbit : 0, projection };
}

/** The camera to world matrix of a camera: left, up and forward, then where it is. */
export function matrixOfCamera(c: Camera3d): number[] {
  return [-c.right[0], -c.right[1], -c.right[2], ...c.up, ...c.forward, ...c.eye];
}

/** The middle of a model and the radius of a ball that holds all of it. */
export function extentOf(g: Pick<Geometry3d, 'bounds'>): { center: Vec3; radius: number } {
  const b = g.bounds ?? { min: [0, 0, 0] as Vec3, max: [1, 1, 1] as Vec3 };
  const center: Vec3 = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
  const radius = Math.max(1e-9, Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) / 2);
  return { center, radius };
}

/** A camera that looks at the model's middle from the front (along +Y), turned `yaw` degrees about the Z axis and raised `pitch` degrees,
 * as Folio drew models before it read the PDF's own views, with the whole model filling most of the picture's smaller side. Models
 * without views of their own open this way. */
export function turntableCamera(g: Pick<Geometry3d, 'bounds'>, yaw = 35, pitch = 25): Camera3d {
  const { center, radius } = extentOf(g);
  const y = (yaw * Math.PI) / 180;
  const p = (pitch * Math.PI) / 180;
  const back: Vec3 = [Math.sin(y) * Math.cos(p), -Math.cos(y) * Math.cos(p), Math.sin(p)];
  const right: Vec3 = [Math.cos(y), Math.sin(y), 0];
  const orbit = radius * 3;
  return { eye: along(center, back, orbit), forward: [-back[0], -back[1], -back[2]], up: cross(back, right), right, orbit, projection: { kind: 'orthographic', scale: 0.46 / radius, binding: 'Min' } };
}

/** The camera a view gives, made whole for the model: the point it turns about, where the view does not say, is where its line of sight
 * passes the model's middle. A view with no camera, or none, gives the turntable camera. */
export function cameraFor(view: Pick<View3d, 'camera'> | undefined, g: Pick<Geometry3d, 'bounds'>): Camera3d {
  const c = view?.camera;
  if (!c) return turntableCamera(g);
  if (c.orbit > 0) return c;
  const { center, radius } = extentOf(g);
  const d = dot(along(center, c.eye, -1), c.forward);
  return { ...c, orbit: d > radius * 1e-6 ? d : radius * 3 };
}

const bindingSize = (b: Binding, w: number, h: number): number => (b === 'W' ? w : b === 'H' ? h : b === 'Min' ? Math.min(w, h) : Math.max(w, h));

/** Pixels per model unit in a parallel projection; from a point, the focal length in pixels. */
export function pixelScale(c: Camera3d, w: number, h: number): number {
  const size = bindingSize(c.projection.binding, w, h);
  return c.projection.kind === 'orthographic' ? c.projection.scale * size : size / 2 / Math.tan((c.projection.fov * Math.PI) / 360);
}

/** The depths along the line of sight between which the whole model lies, a little widened: in a parallel projection the whole model
 * is drawn wherever the camera is, and from a point, nothing behind the camera. */
export function depthRange(c: Camera3d, g: Pick<Geometry3d, 'bounds'>): { near: number; far: number } {
  const { center, radius } = extentOf(g);
  const d = dot(along(center, c.eye, -1), c.forward);
  const far = d + radius * 1.05;
  if (c.projection.kind === 'orthographic') return { near: d - radius * 1.05, far };
  const near = Math.max(d - radius * 1.05, Math.max(far, radius) * 1e-4);
  return { near, far: Math.max(far, near * 2) };
}

/** Where a point of the model falls in a picture of w by h pixels (y down), and how deep it is; null for a point behind a camera that
 * projects from a point. */
export function projectPoint(c: Camera3d, w: number, h: number, p: readonly number[]): { x: number; y: number; depth: number } | null {
  const d = [p[0] - c.eye[0], p[1] - c.eye[1], p[2] - c.eye[2]];
  const cx = dot(d, c.right);
  const cy = dot(d, c.up);
  const cz = dot(d, c.forward);
  const k = pixelScale(c, w, h);
  if (c.projection.kind === 'orthographic') return { x: w / 2 + cx * k, y: h / 2 - cy * k, depth: cz };
  if (cz <= 1e-12) return null;
  return { x: w / 2 + (k * cx) / cz, y: h / 2 - (k * cy) / cz, depth: cz };
}

/** The ray through a point of a picture of w by h pixels (y down): where it starts, at the nearest the picture draws, and which way it
 * goes. What it meets first is what that point of the picture shows. */
export function rayAt(g: Pick<Geometry3d, 'bounds'>, c: Camera3d, w: number, h: number, x: number, y: number): { from: Vec3; dir: Vec3 } {
  const k = pixelScale(c, w, h);
  const { near } = depthRange(c, g);
  const u = (x - w / 2) / k;
  const v = (h / 2 - y) / k;
  if (c.projection.kind === 'orthographic') return { from: along(along(along(c.eye, c.right, u), c.up, v), c.forward, near), dir: [c.forward[0], c.forward[1], c.forward[2]] };
  const dir = unit(along(along(c.forward, c.right, u), c.up, v)) ?? c.forward;
  return { from: along(c.eye, dir, near / dot(dir, c.forward)), dir };
}

/** The 4 by 4 matrix, column by column, that takes the model to WebGL's clip space for a picture of w by h pixels: the same places
 * projectPoint gives, with depth running from the nearest the picture draws to the farthest. */
export function clipMatrix(c: Camera3d, w: number, h: number, g: Pick<Geometry3d, 'bounds'>): Float32Array {
  const k = pixelScale(c, w, h);
  const { near, far } = depthRange(c, g);
  const sx = (2 * k) / w;
  const sy = (2 * k) / h;
  const [r, u, f] = [c.right, c.up, c.forward];
  const ex = dot(c.eye, r);
  const ey = dot(c.eye, u);
  const ez = dot(c.eye, f);
  if (c.projection.kind === 'orthographic') {
    const a = 2 / (far - near);
    const b = -(far + near) / (far - near);
    return new Float32Array([sx * r[0], sy * u[0], a * f[0], 0, sx * r[1], sy * u[1], a * f[1], 0, sx * r[2], sy * u[2], a * f[2], 0, -sx * ex, -sy * ey, -a * ez + b, 1]);
  }
  const A = (far + near) / (far - near);
  const B = (-2 * far * near) / (far - near);
  return new Float32Array([sx * r[0], sy * u[0], A * f[0], f[0], sx * r[1], sy * u[1], A * f[1], f[1], sx * r[2], sy * u[2], A * f[2], f[2], -sx * ex, -sy * ey, -A * ez + B, -ez]);
}

/** v turned by an angle about a unit axis. */
function turned(v: readonly number[], axis: readonly number[], angle: number): Vec3 {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const k = dot(axis, v) * (1 - c);
  const x = cross(axis, v);
  return [v[0] * c + x[0] * s + axis[0] * k, v[1] * c + x[1] * s + axis[1] * k, v[2] * c + x[2] * s + axis[2] * k];
}

/** The camera moved round the point it turns about so that the model turns `across` degrees to the right about the picture's up, and
 * `down` degrees toward the bottom of the picture about its right, as a drag across and down turns it. */
export function orbitCamera(c: Camera3d, across: number, down: number): Camera3d {
  const center = along(c.eye, c.forward, c.orbit);
  const a = (-across * Math.PI) / 180;
  let forward = turned(c.forward, c.up, a);
  const right = turned(c.right, c.up, a);
  let up: Vec3 = [c.up[0], c.up[1], c.up[2]];
  const b = (-down * Math.PI) / 180;
  forward = turned(forward, right, b);
  up = turned(up, right, b);
  const axes = axesOf(forward, up) ?? { forward: c.forward, up: c.up, right: c.right };
  return { ...c, ...axes, eye: along(center, axes.forward, -c.orbit) };
}

/** The camera moved sideways so that the model moves dx pixels right and dy pixels down in a picture of w by h pixels; from a point,
 * as it would at the point the camera turns about. */
export function panCamera(c: Camera3d, dx: number, dy: number, w: number, h: number): Camera3d {
  const k = pixelScale(c, w, h);
  const perPixel = c.projection.kind === 'orthographic' ? 1 / k : c.orbit / k;
  return { ...c, eye: along(along(c.eye, c.right, -dx * perPixel), c.up, dy * perPixel) };
}

/** The camera zoomed by a factor: a parallel projection scaled, a camera that projects from a point moved toward the point it turns
 * about. */
export function zoomCamera(c: Camera3d, factor: number): Camera3d {
  if (c.projection.kind === 'orthographic') return { ...c, projection: { ...c.projection, scale: c.projection.scale * factor } };
  const center = along(c.eye, c.forward, c.orbit);
  const orbit = c.orbit / factor;
  return { ...c, orbit, eye: along(center, c.forward, -orbit) };
}

/** How far a camera is zoomed from another, as a factor. */
export function zoomOf(c: Camera3d, from: Camera3d): number {
  if (c.projection.kind === 'orthographic' && from.projection.kind === 'orthographic') return c.projection.scale / from.projection.scale;
  return c.orbit > 0 ? from.orbit / c.orbit : 1;
}
