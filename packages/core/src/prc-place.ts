// Turns a PRC model as read into what can be drawn and measured: walks the tree of product occurrences from the model's roots, places
// each part with the locations above it and its own coordinate system, gives it the color its style or an inherited one names, and
// makes triangles of it: from the writer's own tessellation where there is one, and otherwise by evaluating the exact surfaces (NURBS,
// planes, spheres, cylinders, cones, tori, ruled and swept surfaces) over their faces' domains or trimming loops. Wires become lines.
import { PRC, applyMatrix, multiply } from './prc';
import type { PrcCurve, PrcFace, PrcFile, PrcFileStructure, PrcItem, PrcMatrix, PrcSurface, PrcTess, PrcTessFace } from './prc';
import { matchViewNodes, unmatchedNote, type Node3dState, type NodeState, type ViewTreeNode } from './view3d';

export interface PrcMesh {
  name: string;
  positions: Float32Array;
  faces: Uint32Array;
  cornerColors?: Float32Array;
  color?: [number, number, number, number];
  /** How opaque a view makes it, where less than fully. */
  opacity?: number;
}

export interface PrcLines {
  name: string;
  /** x, y, z of both ends of each segment. */
  positions: Float32Array;
  color?: [number, number, number, number];
  opacity?: number;
}

export interface PrcPlaced {
  meshes: PrcMesh[];
  lines: PrcLines[];
  points: PrcLines[];
  problems: string[];
  /** The configurations the model offers, where it is a product in several (a container of configurations), and the one drawn. */
  configurations: string[];
  configuration?: string;
  /** The other view whose say on which parts show the configuration was drawn with: one asked for, that the view hides. */
  configurationView?: string;
  /** Whether everything the model's shapes need was read and drawn; problems that only concern colors, markup or exact geometry that
   * the file's own triangles stand in for leave it complete. */
  complete: boolean;
}

export interface PrcPlaceOptions {
  /** Which configuration to draw, by name, where the model has several: else the one a view shows, else the file's default. */
  configuration?: string;
  /** A view's settings for the model's nodes (ISO 32000 3D node dictionaries), by the names views give them: product occurrences,
   * parts and representation items. */
  nodes?: Node3dState[];
  /** The PDF's other views of the model, in its order. A configuration asked for that the view hides is drawn as the first of these
   * that shows it shows its parts: only which of them show, not where they are or how opaque. With none that shows it, it is drawn as
   * the file gives it. */
  otherViews?: Array<{ name: string; nodes: Node3dState[] }>;
}

type Vec = [number, number, number];

// ---------------------------------------------------------------- NURBS

/** The knot span holding t, among those with length, for n control points of degree p. */
function findSpan(knots: number[], p: number, n: number, t: number): number {
  if (t >= knots[n]) {
    let k = n - 1;
    while (k > p && knots[k] >= knots[k + 1]) k--;
    return k;
  }
  if (t <= knots[p]) {
    let k = p;
    while (k < n - 1 && knots[k + 1] <= knots[k]) k++;
    return k;
  }
  let lo = p;
  let hi = n;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (t < knots[mid]) hi = mid;
    else lo = mid;
  }
  return lo;
}

/** The p + 1 basis functions that are not zero at t, for the span holding it (Cox and de Boor). */
function basis(knots: number[], span: number, p: number, t: number): number[] {
  const N = new Array<number>(p + 1).fill(0);
  const left = new Array<number>(p + 1).fill(0);
  const right = new Array<number>(p + 1).fill(0);
  N[0] = 1;
  for (let j = 1; j <= p; j++) {
    left[j] = t - knots[span + 1 - j];
    right[j] = knots[span + j] - t;
    let saved = 0;
    for (let r = 0; r < j; r++) {
      const d = right[r + 1] + left[j - r];
      const temp = d === 0 ? 0 : N[r] / d;
      N[r] = saved + right[r + 1] * temp;
      saved = left[j - r] * temp;
    }
    N[j] = saved;
  }
  return N;
}

/** A point on a NURBS curve; the control points are x, y, z, w with x, y, z already multiplied by w. */
function nurbsCurvePoint(c: PrcCurve, t: number): Vec {
  const p = c.degree ?? 1;
  const pts = c.points ?? [];
  const knots = c.knots ?? [];
  const n = pts.length / 4;
  const span = findSpan(knots, p, n, t);
  const N = basis(knots, span, p, t);
  const out = [0, 0, 0, 0];
  for (let i = 0; i <= p; i++) {
    const k = (span - p + i) * 4;
    if (k < 0 || k + 3 >= pts.length) continue;
    for (let d = 0; d < 4; d++) out[d] += N[i] * pts[k + d];
  }
  const w = out[3] || 1;
  return [out[0] / w, out[1] / w, out[2] / w];
}

function nurbsSurfacePoint(s: PrcSurface, u: number, v: number): Vec {
  const pu = s.degreeU ?? 1;
  const pv = s.degreeV ?? 1;
  const nu = s.countU ?? 1;
  const nv = s.countV ?? 1;
  const pts = s.points ?? [];
  const su = findSpan(s.knotsU ?? [], pu, nu, u);
  const sv = findSpan(s.knotsV ?? [], pv, nv, v);
  const Nu = basis(s.knotsU ?? [], su, pu, u);
  const Nv = basis(s.knotsV ?? [], sv, pv, v);
  const out = [0, 0, 0, 0];
  for (let i = 0; i <= pu; i++) {
    const row = su - pu + i;
    if (row < 0 || row >= nu) continue;
    for (let j = 0; j <= pv; j++) {
      const col = sv - pv + j;
      if (col < 0 || col >= nv) continue;
      const k = (row * nv + col) * 4;
      const w = Nu[i] * Nv[j];
      for (let d = 0; d < 4; d++) out[d] += w * pts[k + d];
    }
  }
  const w = out[3] || 1;
  return [out[0] / w, out[1] / w, out[2] / w];
}

/** The parameters at which knot spans of length start, within [a, b]. */
function spanBreaks(knots: number[], p: number, n: number, a: number, b: number): number[] {
  const out = [a];
  for (let k = p + 1; k < n; k++) if (knots[k] > a && knots[k] < b && knots[k] > out[out.length - 1]) out.push(knots[k]);
  out.push(b);
  return out;
}

// ---------------------------------------------------------------- curves

/** The interval a curve is drawn over, and the parameters to evaluate it at. */
function curveSamples(c: PrcCurve, interval?: [number, number], maxAngle = Math.PI / 18): number[] {
  const [a, b] = interval ?? c.interval;
  if (!(Number.isFinite(a) && Number.isFinite(b))) return [];
  switch (c.type) {
    case PRC.CRV_NURBS: {
      const n = (c.points?.length ?? 0) / 4;
      const breaks = spanBreaks(c.knots ?? [], c.degree ?? 1, n, Math.min(a, b), Math.max(a, b));
      const per = (c.degree ?? 1) <= 1 ? 1 : 8;
      const out: number[] = [];
      for (let i = 0; i + 1 < breaks.length; i++) for (let k = 0; k < per; k++) out.push(breaks[i] + ((breaks[i + 1] - breaks[i]) * k) / per);
      out.push(breaks[breaks.length - 1]);
      return a <= b ? out : out.reverse();
    }
    case PRC.CRV_Circle: {
      const n = Math.max(2, Math.ceil(Math.abs(c.a * (b - a)) / maxAngle));
      return Array.from({ length: n + 1 }, (_, i) => a + ((b - a) * i) / n);
    }
    case PRC.CRV_PolyLine: {
      const out: number[] = [];
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      out.push(lo);
      for (let k = Math.floor(lo) + 1; k < hi; k++) out.push(k);
      out.push(hi);
      return a <= b ? out : out.reverse();
    }
    default:
      return [a, b];
  }
}

function curvePoint(c: PrcCurve, t: number): Vec {
  const tt = c.type === PRC.CRV_NURBS ? t : c.a * t + c.b;
  let p: Vec;
  switch (c.type) {
    case PRC.CRV_NURBS:
      return nurbsCurvePoint(c, tt);
    case PRC.CRV_Circle:
      p = [(c.radius ?? 0) * Math.cos(tt), (c.radius ?? 0) * Math.sin(tt), 0];
      break;
    case PRC.CRV_Line:
      p = [tt, 0, 0];
      break;
    case PRC.CRV_PolyLine: {
      const pts = c.points ?? [];
      const n = pts.length / 3;
      if (!n) return [0, 0, 0];
      const x = Math.max(0, Math.min(n - 1, tt));
      const i = Math.min(n - 2, Math.floor(x));
      if (i < 0) return applyMatrix(c.transform, pts.slice(0, 3));
      const f = x - i;
      p = [0, 1, 2].map((k) => pts[i * 3 + k] * (1 - f) + pts[(i + 1) * 3 + k] * f) as Vec;
      break;
    }
    case PRC.CRV_Composite: {
      const parts = c.parts ?? [];
      if (!parts.length) return [0, 0, 0];
      const [a, b] = c.interval;
      const x = b > a ? (tt - a) / (b - a) : 0;
      const k = Math.max(0, Math.min(parts.length - 1, Math.floor(x * parts.length)));
      const part = parts[k];
      const [pa, pb] = part.curve.interval;
      let f = x * parts.length - k;
      if (!part.sense) f = 1 - f;
      p = curvePoint(part.curve, pa + (pb - pa) * f);
      break;
    }
    default:
      return [0, 0, 0];
  }
  return applyMatrix(c.transform, p);
}

/** The points along a curve, in its parent's space. */
export function sampleCurve(c: PrcCurve, interval?: [number, number]): Vec[] {
  if (c.type === PRC.CRV_Composite) {
    const out: Vec[] = [];
    for (const part of c.parts ?? []) {
      const pts = sampleCurve(part.curve);
      if (!part.sense) pts.reverse();
      for (const p of pts) out.push(applyMatrix(c.transform, p));
    }
    return out;
  }
  return curveSamples(c, interval).map((t) => curvePoint(c, t));
}

// ---------------------------------------------------------------- surfaces

const SUPPORTED_SURFACES = new Set<number>([PRC.SURF_NURBS, PRC.SURF_Plane, PRC.SURF_Cylinder, PRC.SURF_Cone, PRC.SURF_Sphere, PRC.SURF_Torus, PRC.SURF_Ruled, PRC.SURF_Blend01]);

function tangentAt(c: PrcCurve, t: number): Vec {
  const [a, b] = c.interval;
  const h = Math.max(1e-9, Math.abs(b - a) * 1e-5);
  const t0 = Math.max(Math.min(a, b), t - h);
  const t1 = Math.min(Math.max(a, b), t + h);
  const p0 = curvePoint(c, t0);
  const p1 = curvePoint(c, t1);
  const d: Vec = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
  const l = Math.hypot(...d) || 1;
  return [d[0] / l, d[1] / l, d[2] / l];
}

/** A point on a surface at the face's parameters (u, v), in the surface's parent space. */
export function surfacePoint(s: PrcSurface, u: number, v: number): Vec {
  if (s.type === PRC.SURF_NURBS) return nurbsSurfacePoint(s, u, v);
  let uu = s.ua * u + s.ub;
  let vv = s.va * v + s.vb;
  if (s.swap) [uu, vv] = [vv, uu];
  let p: Vec;
  switch (s.type) {
    case PRC.SURF_Plane:
      p = [uu, vv, 0];
      break;
    case PRC.SURF_Cylinder: {
      const r = s.radius ?? 0;
      p = [r * Math.cos(uu), r * Math.sin(uu), vv];
      break;
    }
    case PRC.SURF_Cone: {
      const r = (s.radius ?? 0) + vv * Math.tan(s.angle ?? 0);
      p = [r * Math.cos(uu), r * Math.sin(uu), vv];
      break;
    }
    case PRC.SURF_Sphere: {
      const r = s.radius ?? 0;
      p = [r * Math.cos(vv) * Math.cos(uu), r * Math.cos(vv) * Math.sin(uu), r * Math.sin(vv)];
      break;
    }
    case PRC.SURF_Torus: {
      const R = s.radius ?? 0;
      const r = s.radius2 ?? 0;
      p = [(R + r * Math.cos(vv)) * Math.cos(uu), (R + r * Math.cos(vv)) * Math.sin(uu), r * Math.sin(vv)];
      break;
    }
    case PRC.SURF_Ruled: {
      const [c1, c2] = s.curves ?? [];
      const a = c1 ? curvePoint(c1, vv) : ([0, 0, 0] as Vec);
      const b = c2 ? curvePoint(c2, vv) : ([0, 0, 0] as Vec);
      p = [a[0] * (1 - uu) + b[0] * uu, a[1] * (1 - uu) + b[1] * uu, a[2] * (1 - uu) + b[2] * uu];
      break;
    }
    case PRC.SURF_Blend01: {
      const [center, origin] = s.curves ?? [];
      if (!center || !origin) return [0, 0, 0];
      const c = curvePoint(center, vv);
      const o = curvePoint(origin, vv);
      const radial: Vec = [o[0] - c[0], o[1] - c[1], o[2] - c[2]];
      const t = tangentAt(center, vv);
      const side: Vec = [t[1] * radial[2] - t[2] * radial[1], t[2] * radial[0] - t[0] * radial[2], t[0] * radial[1] - t[1] * radial[0]];
      const cu = Math.cos(uu);
      const su = Math.sin(uu);
      p = [c[0] + cu * radial[0] + su * side[0], c[1] + cu * radial[1] + su * side[1], c[2] + cu * radial[2] + su * side[2]];
      break;
    }
    default:
      return [0, 0, 0];
  }
  return applyMatrix(s.transform, p);
}

/** How finely to divide a surface's domain in u and v: by knot spans for NURBS, by angle where the parameter is an angle. */
function divisions(s: PrcSurface, domain: [number, number, number, number], maxAngle: number, chord = 0): [number[], number[]] {
  const [u0, v0, u1, v1] = domain;
  const even = (a: number, b: number, n: number): number[] => Array.from({ length: n + 1 }, (_, i) => a + ((b - a) * i) / n);
  const angular = (a: number, b: number, scale: number): number[] => even(a, b, Math.max(1, Math.min(360, Math.ceil(Math.abs((b - a) * scale) / maxAngle))));
  const curveCount = (c: PrcCurve | null | undefined, a: number, b: number): number => {
    if (!c) return 1;
    if (c.type === PRC.CRV_Circle) return Math.max(1, Math.ceil(Math.abs(c.a * (b - a)) / maxAngle));
    if (c.type === PRC.CRV_NURBS || c.type === PRC.CRV_PolyLine || c.type === PRC.CRV_Composite) return Math.max(1, curveSamples(c, [a, b]).length - 1);
    return 1;
  };
  switch (s.type) {
    case PRC.SURF_NURBS: {
      // As many divisions in each knot span as keep each piece turning no more than about 7.5 degrees, judged from how far the
      // control polygon turns along each row of the net, which bounds how far the surface turns: a flat patch takes one, a quarter
      // circle twelve, and no span more than 24. This does not depend on the patch's size, so many small patches stay light.
      const nu = s.countU ?? 1;
      const nv = s.countV ?? 1;
      const pts = s.points ?? [];
      const at = (i: number, j: number): number[] => {
        const k = (i * nv + j) * 4;
        const w = pts[k + 3] || 1;
        return [pts[k] / w, pts[k + 1] / w, pts[k + 2] / w];
      };
      const turning = (alongU: boolean): number => {
        let worst = 0;
        const [n, m] = alongU ? [nu, nv] : [nv, nu];
        for (let line = 0; line < m; line++) {
          let sum = 0;
          let previous: number[] | null = null;
          for (let i = 1; i < n; i++) {
            const a = alongU ? at(i - 1, line) : at(line, i - 1);
            const b = alongU ? at(i, line) : at(line, i);
            const e = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
            const l = Math.hypot(e[0], e[1], e[2]);
            if (!(l > 0)) continue;
            if (previous) {
              const c = (previous[0] * e[0] + previous[1] * e[1] + previous[2] * e[2]) / l;
              sum += Math.acos(Math.max(-1, Math.min(1, c)));
            }
            previous = [e[0] / l, e[1] / l, e[2] / l];
          }
          worst = Math.max(worst, sum);
        }
        return worst;
      };
      // How much the net bends, for the chord it would leave against the model's size, so that a small patch of a large model,
      // however much it turns, is not divided more finely than anyone could see.
      const bend = (alongU: boolean): number => {
        let worst = 0;
        const [n, m] = alongU ? [nu, nv] : [nv, nu];
        for (let line = 0; line < m; line++)
          for (let i = 1; i + 1 < n; i++) {
            const a = alongU ? at(i - 1, line) : at(line, i - 1);
            const b = alongU ? at(i, line) : at(line, i);
            const c = alongU ? at(i + 1, line) : at(line, i + 1);
            worst = Math.max(worst, Math.hypot(a[0] - 2 * b[0] + c[0], a[1] - 2 * b[1] + c[1], a[2] - 2 * b[2] + c[2]));
          }
        return worst;
      };
      const along = (knots: number[], p: number, n: number, a: number, b: number, turn: number, bent: number): number[] => {
        const breaks = spanBreaks(knots, p, n, Math.min(a, b), Math.max(a, b));
        const spans = Math.max(1, breaks.length - 1);
        const byAngle = Math.ceil(turn / spans / ((7.5 * Math.PI) / 180));
        const byChord = chord > 0 ? Math.ceil(Math.sqrt((p * (p - 1) * bent * (s.rational ? 2 : 1)) / (8 * chord))) : Infinity;
        const per = p <= 1 ? 1 : Math.max(1, Math.min(24, byAngle, byChord));
        const total = spans * per;
        const k = total > 96 ? Math.max(1, Math.floor(96 / spans)) : per;
        const out: number[] = [];
        for (let i = 0; i + 1 < breaks.length; i++) for (let j = 0; j < k; j++) out.push(breaks[i] + ((breaks[i + 1] - breaks[i]) * j) / k);
        out.push(breaks[breaks.length - 1]);
        return out;
      };
      return [along(s.knotsU ?? [], s.degreeU ?? 1, nu, u0, u1, turning(true), bend(true)), along(s.knotsV ?? [], s.degreeV ?? 1, nv, v0, v1, turning(false), bend(false))];
    }
    case PRC.SURF_Plane:
      return [even(u0, u1, 1), even(v0, v1, 1)];
    case PRC.SURF_Cylinder:
    case PRC.SURF_Cone:
      return s.swap ? [even(u0, u1, 1), angular(v0, v1, s.va)] : [angular(u0, u1, s.ua), even(v0, v1, 1)];
    case PRC.SURF_Sphere:
    case PRC.SURF_Torus:
      return [angular(u0, u1, s.ua), angular(v0, v1, s.va)];
    case PRC.SURF_Ruled: {
      const [c1, c2] = s.curves ?? [];
      const a = s.va * v0 + s.vb;
      const b = s.va * v1 + s.vb;
      return [even(u0, u1, 1), even(v0, v1, Math.min(360, Math.max(curveCount(c1, a, b), curveCount(c2, a, b))))];
    }
    case PRC.SURF_Blend01: {
      const [center] = s.curves ?? [];
      const a = s.va * v0 + s.vb;
      const b = s.va * v1 + s.vb;
      return [angular(u0, u1, s.ua), even(v0, v1, Math.min(360, curveCount(center, a, b)))];
    }
    default:
      return [even(u0, u1, 1), even(v0, v1, 1)];
  }
}

// ---------------------------------------------------------------- faces

interface Triangles {
  positions: number[];
  triangles: number[];
}

/** Merges equal positions and drops the triangles that collapse, so that poles and seams close up. */
function weld(t: Triangles): Triangles {
  const map = new Map<string, number>();
  const positions: number[] = [];
  const index: number[] = [];
  let scale = 0;
  for (const v of t.positions) scale = Math.max(scale, Math.abs(v));
  const q = scale > 0 ? 1e9 / scale : 1;
  for (let i = 0; i < t.positions.length; i += 3) {
    const key = `${Math.round(t.positions[i] * q)},${Math.round(t.positions[i + 1] * q)},${Math.round(t.positions[i + 2] * q)}`;
    let k = map.get(key);
    if (k === undefined) {
      k = positions.length / 3;
      map.set(key, k);
      positions.push(t.positions[i], t.positions[i + 1], t.positions[i + 2]);
    }
    index.push(k);
  }
  const triangles: number[] = [];
  for (let f = 0; f < t.triangles.length; f += 3) {
    const a = index[t.triangles[f]];
    const b = index[t.triangles[f + 1]];
    const c = index[t.triangles[f + 2]];
    if (a !== b && b !== c && a !== c) triangles.push(a, b, c);
  }
  return { positions, triangles };
}

/** Twice the signed area of a polygon in the plane. */
function area2(poly: number[][]): number {
  let s = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x0, y0] = poly[i];
    const [x1, y1] = poly[(i + 1) % poly.length];
    s += x0 * y1 - x1 * y0;
  }
  return s;
}

function pointInTriangle(p: number[], a: number[], b: number[], c: number[]): boolean {
  const d1 = (p[0] - b[0]) * (a[1] - b[1]) - (a[0] - b[0]) * (p[1] - b[1]);
  const d2 = (p[0] - c[0]) * (b[1] - c[1]) - (b[0] - c[0]) * (p[1] - c[1]);
  const d3 = (p[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (p[1] - a[1]);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

/** Triangles covering a polygon with holes in the plane, by joining each hole to the outside and clipping ears. */
export function triangulatePolygon(outer: number[][], holes: number[][][]): number[][][] {
  let poly = outer.slice();
  if (area2(poly) < 0) poly.reverse();
  // Holes go the other way round, joined from their rightmost point to the nearest visible point outside.
  const sortedHoles = holes
    .map((h) => (area2(h) > 0 ? h.slice().reverse() : h.slice()))
    .filter((h) => h.length >= 3)
    .sort((a, b) => Math.max(...b.map((p) => p[0])) - Math.max(...a.map((p) => p[0])));
  for (const hole of sortedHoles) {
    let hi = 0;
    for (let i = 1; i < hole.length; i++) if (hole[i][0] > hole[hi][0]) hi = i;
    const h = hole[hi];
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i];
      if (p[0] < h[0]) continue;
      const d = Math.hypot(p[0] - h[0], p[1] - h[1]);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    if (best < 0) best = 0;
    const ring = [...hole.slice(hi), ...hole.slice(0, hi + 1)];
    poly = [...poly.slice(0, best + 1), ...ring, poly[best], ...poly.slice(best + 1)];
  }
  const out: number[][][] = [];
  const idx = poly.map((_, i) => i);
  let guard = idx.length * idx.length + 10;
  while (idx.length > 3 && guard-- > 0) {
    let clipped = false;
    for (let i = 0; i < idx.length; i++) {
      const a = poly[idx[(i + idx.length - 1) % idx.length]];
      const b = poly[idx[i]];
      const c = poly[idx[(i + 1) % idx.length]];
      const cross2 = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      if (cross2 <= 0) continue;
      let inside = false;
      for (const j of idx) {
        const p = poly[j];
        if (p === a || p === b || p === c) continue;
        if ((p[0] === a[0] && p[1] === a[1]) || (p[0] === b[0] && p[1] === b[1]) || (p[0] === c[0] && p[1] === c[1])) continue;
        if (pointInTriangle(p, a, b, c)) {
          inside = true;
          break;
        }
      }
      if (inside) continue;
      out.push([a, b, c]);
      idx.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) {
      // Nothing clips cleanly (a self-touching outline): take the next corner anyway rather than lose the rest.
      const a = poly[idx[idx.length - 1]];
      out.push([a, poly[idx[0]], poly[idx[1]]]);
      idx.splice(0, 1);
    }
  }
  if (idx.length === 3) out.push([poly[idx[0]], poly[idx[1]], poly[idx[2]]]);
  return out;
}

/** The face's trimming loops in its (u, v) space, from the coedges' UV curves, or for a plane from its edges' 3D curves. */
function uvLoops(face: PrcFace): number[][][] | string {
  const s = face.surface!;
  const out: number[][][] = [];
  let inverse: PrcMatrix | null = null;
  for (const loop of face.loops) {
    const pts: number[][] = [];
    for (const coedge of loop) {
      let segment: number[][] = [];
      if (coedge.uv) {
        segment = sampleCurve(coedge.uv).map((p) => [p[0], p[1]]);
        if (coedge.uvSense === 0) segment.reverse();
      } else if (s.type === PRC.SURF_Plane && coedge.edge?.curve) {
        inverse ??= invert(s.transform);
        segment = sampleCurve(coedge.edge.curve, coedge.edge.interval).map((p) => {
          const l = applyMatrix(inverse, p);
          let u = l[0];
          let v = l[1];
          if (s.swap) [u, v] = [v, u];
          return [(u - s.ub) / (s.ua || 1), (v - s.vb) / (s.va || 1)];
        });
        if (coedge.sense === 0) segment.reverse();
      } else {
        return 'a trimmed face without curves in its parameter space';
      }
      for (const p of segment) {
        const last = pts[pts.length - 1];
        if (!last || Math.hypot(last[0] - p[0], last[1] - p[1]) > 1e-12) pts.push(p);
      }
    }
    if (pts.length > 1 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 1e-9) pts.pop();
    if (pts.length >= 3) out.push(pts);
  }
  return out;
}

function invert(m: PrcMatrix | null): PrcMatrix | null {
  if (!m) return null;
  // Affine: the upper 3x3 by its adjugate, and the translation back through it.
  const [a, b, c, , d, e, f, , g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!det) return null;
  const inv = [
    A / det,
    -(b * i - c * h) / det,
    (b * f - c * e) / det,
    0,
    B / det,
    (a * i - c * g) / det,
    -(a * f - c * d) / det,
    0,
    C / det,
    -(a * h - b * g) / det,
    (a * e - b * d) / det,
    0,
    0,
    0,
    0,
    1,
  ];
  const t = applyMatrix(inv, [m[12], m[13], m[14]]);
  inv[12] = -t[0];
  inv[13] = -t[1];
  inv[14] = -t[2];
  return inv;
}

/** Triangles for a face: a grid over its domain, or its trimming loops filled and divided as finely as the grid would be. */
export function tessellateFace(face: PrcFace, maxAngle = Math.PI / 18, chord = 0): Triangles | string {
  const s = face.surface;
  if (!s) return { positions: [], triangles: [] };
  if (!SUPPORTED_SURFACES.has(s.type)) return `a surface of type ${s.type}`;
  const domain = face.domain ?? s.domain;
  if (!domain.every(Number.isFinite)) return 'a face over an unbounded domain';
  const [us, vs] = divisions(s, domain, maxAngle, chord);
  const flip = face.orientation === 0;
  const positions: number[] = [];
  const triangles: number[] = [];
  const explicitOuter = face.outer >= 0 && face.outer < face.loops.length;
  if (face.loops.length && (explicitOuter || face.outer === -1)) {
    const loops = uvLoops(face);
    if (typeof loops === 'string') return loops;
    if (!loops.length) return { positions: [], triangles: [] };
    let outerIndex = face.outer >= 0 && face.outer < loops.length ? face.outer : 0;
    if (face.outer === -1) loops.forEach((l, i) => Math.abs(area2(l)) > Math.abs(area2(loops[outerIndex])) && (outerIndex = i));
    const pieces = triangulatePolygon(
      loops[outerIndex],
      loops.filter((_, i) => i !== outerIndex),
    );
    // Divide each piece as finely as the grid over the domain would be, so curved surfaces keep their shape.
    const du = Math.abs(domain[2] - domain[0]) / Math.max(1, us.length - 1) || 1;
    const dv = Math.abs(domain[3] - domain[1]) / Math.max(1, vs.length - 1) || 1;
    for (const [a, b, c] of pieces) {
      let worst = 0;
      for (const [p, q] of [
        [a, b],
        [b, c],
        [c, a],
      ])
        worst = Math.max(worst, Math.abs(p[0] - q[0]) / du, Math.abs(p[1] - q[1]) / dv);
      const n = Math.max(1, Math.min(32, Math.ceil(worst)));
      const base = positions.length / 3;
      const at = (i: number, j: number): number => base + (i * (2 * n - i + 3)) / 2 + j;
      for (let i = 0; i <= n; i++)
        for (let j = 0; j <= n - i; j++) {
          const wa = (n - i - j) / n;
          const wb = i / n;
          const wc = j / n;
          positions.push(...surfacePoint(s, wa * a[0] + wb * b[0] + wc * c[0], wa * a[1] + wb * b[1] + wc * c[1]));
        }
      for (let i = 0; i < n; i++)
        for (let j = 0; j < n - i; j++) {
          triangles.push(at(i, j), at(i + 1, j), at(i, j + 1));
          if (j < n - i - 1) triangles.push(at(i + 1, j), at(i + 1, j + 1), at(i, j + 1));
        }
    }
    if (flip) for (let f = 0; f < triangles.length; f += 3) [triangles[f + 1], triangles[f + 2]] = [triangles[f + 2], triangles[f + 1]];
    return weld({ positions, triangles });
  }
  for (const u of us) for (const v of vs) positions.push(...surfacePoint(s, u, v));
  const nv = vs.length;
  for (let i = 0; i + 1 < us.length; i++)
    for (let j = 0; j + 1 < nv; j++) {
      const a = i * nv + j;
      const b = (i + 1) * nv + j;
      const c = (i + 1) * nv + j + 1;
      const d = i * nv + j + 1;
      if (flip) triangles.push(a, c, b, a, d, c);
      else triangles.push(a, b, c, a, c, d);
    }
  return weld({ positions, triangles });
}

// ---------------------------------------------------------------- tessellations

/** The triangles of one tessellated face, with the style of each and the colors at their corners. */
function tessFaceTriangles(t: Extract<PrcTess, { kind: '3d' }>, face: PrcTessFace, problems: Set<string>): Array<{ a: number; b: number; c: number; style: number; colors?: number[] }> {
  const out: Array<{ a: number; b: number; c: number; style: number; colors?: number[] }> = [];
  const idx = t.indices;
  let at = face.start;
  let sizeAt = 0;
  let point = 0;
  const nPoints = t.coords.length / 3;
  const take = (normal: boolean, textured: boolean): number => {
    if (normal && t.hasNormals) at++;
    if (textured) at += Math.max(1, face.texIndexes);
    const v = idx[at++];
    point++;
    return v === undefined ? -1 : v / 3;
  };
  const colorAt = (k: number): number[] | undefined => (face.colors ? Array.from(face.colors.subarray(k * 4, k * 4 + 4), (c) => c / 255) : undefined);
  const push = (a: number, b: number, c: number, pa: number, pb: number, pc: number): void => {
    if (![a, b, c].every((x) => Number.isInteger(x) && x >= 0 && x < nPoints)) {
      problems.add('A tessellation names a point it does not have');
      return;
    }
    const n = out.length;
    const style = face.styles.length > 1 ? (face.styles[n] ?? face.styles[0]) : (face.styles[0] ?? -1);
    const colors = face.colors ? [...(colorAt(pa) ?? []), ...(colorAt(pb) ?? []), ...(colorAt(pc) ?? [])] : undefined;
    out.push({ a, b, c, style, colors });
  };
  const flags = [
    0x2, 0x4, 0x8, 0x20, 0x40, 0x80, 0x200, 0x400, 0x800, 0x2000, 0x4000, 0x8000, 0x1, 0x10, 0x100, 0x1000,
  ].sort((a, b) => a - b);
  for (const flag of flags) {
    if (!(face.flags & flag)) continue;
    const textured = flag >= 0x100;
    const base = textured ? flag >> 8 : flag;
    const oneNormal = base >= 0x10;
    const shape = base & 0xf || base >> 4;
    if (shape === 1) {
      problems.add('A tessellated face uses polyfaces, which Folio does not draw');
      return out;
    }
    const n = face.sizes[sizeAt++] ?? 0;
    if (shape === 2) {
      for (let k = 0; k < n; k++) {
        if (oneNormal && t.hasNormals) at++;
        const p0 = point;
        const a = take(!oneNormal, textured);
        const b = take(!oneNormal, textured);
        const c = take(!oneNormal, textured);
        push(a, b, c, p0, p0 + 1, p0 + 2);
      }
    } else {
      for (let e = 0; e < n; e++) {
        const size = face.sizes[sizeAt++] ?? 0;
        const count = size & 0x3fffffff;
        const single = oneNormal || (size & 0x40000000) !== 0;
        if (single && t.hasNormals) at++;
        const first = point;
        const vs: number[] = [];
        for (let k = 0; k < count; k++) vs.push(take(!single, textured));
        for (let k = 2; k < count; k++) {
          if (shape === 4) push(vs[0], vs[k - 1], vs[k], first, first + k - 1, first + k);
          else if (k % 2 === 0) push(vs[k - 2], vs[k - 1], vs[k], first + k - 2, first + k - 1, first + k);
          else push(vs[k - 1], vs[k - 2], vs[k], first + k - 1, first + k - 2, first + k);
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- the tree

interface Look {
  style: number;
  /** The file structure whose globals hold the style: an assembly colors parts that live in file structures of their own. */
  styleFs: number;
  shown: boolean;
  /** Whether a parent's color is given to everything under it, over their own (PRC_GRAPHICS_FatherHeritColor). */
  forced?: boolean;
  /** Whether a parent's being shown is given to everything under it (PRC_GRAPHICS_FatherHeritShow). */
  imposes?: boolean;
  /** Whether an entity above gives its sons its own show state, so that it decides for everything under it (PRC_GRAPHICS_SonHeritShow). */
  decides?: boolean;
  /** How opaque a view makes it, with what is above it. */
  opacity?: number;
  /** Graphics occurrences above give single entities, by the entity's file structure and identifier; the higher occurrence's win. */
  overrides?: Map<string, { style: number; styleFs: number }>;
}

/** What an entity looks like from its own graphics, in file structure s, and those it inherits. An entity shows as its own flag says,
 * or a view says in its place, under a parent that shows; but under one that gives its sons its show state (SonHeritShow), as that one
 * does, whatever theirs say. SolidWorks' own views of its PDFs list every node's state as just this reading of its flags gives it.
 * A model's root is drawn whatever its flag says, as readers do, since writers leave it unset; `own` is a view's say, and `opacity`
 * how opaque a view makes it. */
function lookOf(outer: Look, g: { style: number; behaviour: number }, s: number, root = false, own?: boolean, opacity = 1): Look {
  const ownStyle = g.style >= 0 && !(outer.forced && outer.style >= 0);
  const removed = (g.behaviour & 0x2000) !== 0;
  const itself = own ?? (root || (g.behaviour & 1) === 1);
  const shown = !removed && (outer.decides ? outer.shown : outer.shown && (itself || !!outer.imposes));
  return {
    style: ownStyle ? g.style : outer.style,
    styleFs: ownStyle ? s : outer.styleFs,
    shown,
    forced: !!outer.forced || (ownStyle && (g.behaviour & 0x10) !== 0),
    imposes: !!outer.imposes || (shown && (g.behaviour & 4) !== 0),
    decides: !!outer.decides || (g.behaviour & 2) !== 0,
    opacity: (outer.opacity ?? 1) * opacity,
    overrides: outer.overrides,
  };
}

/** A view's 12-number matrix (three columns, then the translation) as PRC's 4 by 4, column by column. */
const fourOf = (m: number[]): PrcMatrix => [m[0], m[1], m[2], 0, m[3], m[4], m[5], 0, m[6], m[7], m[8], 0, m[9], m[10], m[11], 1] as PrcMatrix;

/** The model's tree as a view names it, in tree order: from each root, every product occurrence (one that is an instance of another
 * takes what that one holds as its own, as views name them), its part, and the part's representation items, through every
 * configuration. Each node's key is the one placing gives it. */
function viewTreeOf(file: PrcFile, roots: Array<{ structure: number; occurrence: number }>): { nodes: ViewTreeNode[]; keys: string[] } {
  const nodes: ViewTreeNode[] = [];
  const keys: string[] = [];
  const visiting = new Set<string>();
  const structureOf = (current: number, uuid?: string): number => (uuid ? file.structures.findIndex((x) => x.uuid === uuid) : current);
  const add = (name: string, parent: number, key: string): number => {
    nodes.push({ name, parent });
    keys.push(key);
    return nodes.length - 1;
  };
  const items = (list: PrcItem[], parent: number, key: string, depth: number): void =>
    list.forEach((item, i) => {
      const at = add(item.name, parent, `${key}/${i}`);
      if (item.kind === 'set' && depth < 64) items(item.items, at, `${key}/${i}`, depth + 1);
    });
  const content = (s: number, o: number, at: number, key: string, depth: number): void => {
    const fs = file.structures[s];
    const occ = fs?.occurrences[o];
    const here = `${s}:${o}`;
    if (!occ || depth > 64 || visiting.has(here)) return;
    visiting.add(here);
    if (occ.prototype >= 0) {
      const ps = structureOf(s, occ.prototypeIn);
      if (ps >= 0) content(ps, occ.prototype, at, key, depth + 1);
    }
    if (occ.external >= 0) {
      const es = structureOf(s, occ.externalIn);
      if (es >= 0) content(es, occ.external, at, key, depth + 1);
    }
    const part = occ.part >= 0 ? fs.parts[occ.part] : undefined;
    if (part) {
      const pk = `${key}/p${s}:${occ.part}`;
      items(part.items, add(part.name, at, pk), pk, depth + 1);
    }
    for (const son of occ.sons) {
      const so = fs.occurrences[son];
      if (!so) continue;
      const sk = `${key}/${s}:${son}`;
      content(s, son, add(so.name, at, sk), sk, depth + 1);
    }
    visiting.delete(here);
  };
  for (const r of roots) {
    const occ = file.structures[r.structure]?.occurrences[r.occurrence];
    if (!occ) continue;
    const key = `${r.structure}:${r.occurrence}`;
    content(r.structure, r.occurrence, add(occ.name, -1, key), key, 0);
  }
  return { nodes, keys };
}

/** Product information flags: the default configuration, a container of configurations, a configuration. */
const PRODUCT_DEFAULT = 0x1;
const PRODUCT_CONTAINER = 0x4;
const PRODUCT_CONFIG = 0x8;

function colorOf(fs: PrcFileStructure, style: number): [number, number, number, number] | undefined {
  const s = fs.styles[style];
  if (!s) return undefined;
  let rgb: [number, number, number] | undefined;
  if (s.isMaterial) {
    let m = fs.materials[s.index];
    if (m?.kind === 'texture') m = fs.materials[m.material ?? -1];
    if (m) {
      // What a lit surface shows: its diffuse color with any light it gives off itself (lines are often written all emissive).
      const d = fs.colors[m.diffuse] ?? fs.colors[m.ambient];
      const e = fs.colors[m.emissive];
      if (d || e) rgb = [0, 1, 2].map((k) => Math.min(1, (d?.[k] ?? 0) + (e?.[k] ?? 0))) as [number, number, number];
    }
  } else rgb = fs.colors[s.index];
  if (!rgb) return undefined;
  // How see-through it is comes from the style's transparency alone. A material's alphas are not used: Asymptote writes them the same
  // as the style's, but a CAD exporter (SolidWorks) was seen to write 0 for every material of an assembly meant to be seen solid.
  const alpha = s.transparency !== undefined ? s.transparency / 255 : 1;
  return [rgb[0], rgb[1], rgb[2], Math.max(0, Math.min(1, alpha))];
}

/** The settings a view gives the model's nodes, by the key placing gives each node; null where none apply. */
type Settings = Map<string, NodeState> | null;

/** Places every part of the model in the world, from the model's roots, and makes triangles and lines of what each holds. */
export function placePrc(file: PrcFile, options: PrcPlaceOptions = {}): PrcPlaced {
  const placed: PrcPlaced = { meshes: [], lines: [], points: [], problems: [], configurations: [], complete: true };
  // The chord a curved surface may leave: a small part of the model's size, judged before placing from what the faces and
  // tessellations hold.
  const chord = modelSize(file) * 4e-4;
  // What placing finds: what may leave shapes out, and what only changes colors or leaves markup out.
  const notes = new Set<string>();
  const colorNotes = new Set<string>();
  const faceCache = new Map<PrcFace, Triangles | string>();
  const visiting = new Set<string>();
  /** Product occurrences reached from the roots that lead somewhere: a part, another occurrence, or sons. */
  let followed = 0;
  /** The color a look's style gives, from the file structure that holds it. */
  const lookColor = (look: Look): [number, number, number, number] | undefined => {
    const fs = file.structures[look.styleFs];
    return look.style >= 0 && fs ? colorOf(fs, look.style) : undefined;
  };
  const roots = file.roots.length
    ? file.roots
    : file.structures.flatMap((fs, s) => {
        if (fs.root >= 0) return [{ structure: s, occurrence: fs.root }];
        // No root said: every occurrence that is no other's son.
        const sons = new Set(fs.occurrences.flatMap((o) => o.sons));
        return fs.occurrences.map((_, o) => ({ structure: s, occurrence: o })).filter((r) => !sons.has(r.occurrence));
      });
  // A view's settings, by the key placing gives each node.
  let tree: ReturnType<typeof viewTreeOf> | undefined;
  const treeOf = (): ReturnType<typeof viewTreeOf> => (tree ??= viewTreeOf(file, roots));
  const states = new Map<string, NodeState>();
  if (options.nodes?.length) {
    const matched = matchViewNodes(treeOf().nodes, options.nodes);
    for (const [i, s] of matched.states) states.set(treeOf().keys[i], s);
    const note = unmatchedNote(matched.unmatched);
    if (note) colorNotes.add(note);
  }
  // The other views, with only their say on which nodes show, matched to the tree when one is first needed; and the first that shows a
  // node.
  let others: Array<{ name: string; states: Map<string, NodeState> }> | undefined;
  const otherShowing = (key: string): { name: string; states: Map<string, NodeState> } | undefined => {
    others ??= (options.otherViews ?? []).map((v) => {
      const shows = new Map<string, NodeState>();
      if (v.nodes.length) for (const [i, s] of matchViewNodes(treeOf().nodes, v.nodes).states) if (s.visible !== undefined) shows.set(treeOf().keys[i], { visible: s.visible });
      return { name: v.name, states: shows };
    });
    return others.find((o) => o.states.get(key)?.visible === true);
  };

  const meshFrom = (name: string, positions: number[], faces: number[], m: PrcMatrix, color?: [number, number, number, number], cornerColors?: number[], opacity = 1): void => {
    if (!faces.length) return;
    const out = new Float32Array(positions.length);
    for (let i = 0; i < positions.length; i += 3) {
      const p = applyMatrix(m, [positions[i], positions[i + 1], positions[i + 2]]);
      out[i] = p[0];
      out[i + 1] = p[1];
      out[i + 2] = p[2];
    }
    const mesh: PrcMesh = { name, positions: out, faces: Uint32Array.from(faces) };
    if (color) mesh.color = color;
    if (cornerColors) mesh.cornerColors = Float32Array.from(cornerColors);
    if (opacity < 1) mesh.opacity = opacity;
    placed.meshes.push(mesh);
  };

  const linesFrom = (name: string, segments: number[], m: PrcMatrix, color?: [number, number, number, number], points = false, opacity = 1): void => {
    if (!segments.length) return;
    const out = new Float32Array(segments.length);
    for (let i = 0; i < segments.length; i += 3) {
      const p = applyMatrix(m, [segments[i], segments[i + 1], segments[i + 2]]);
      out.set(p, i);
    }
    const l: PrcLines = { name, positions: out, color };
    if (opacity < 1) l.opacity = opacity;
    (points ? placed.points : placed.lines).push(l);
  };

  const drawTess = (fs: PrcFileStructure, tess: PrcTess | undefined, name: string, m: PrcMatrix, look: Look): void => {
    // A face's own style is in the tessellation's file structure; one it inherits, in the look's.
    const color = (style: number): [number, number, number, number] | undefined => (style >= 0 ? colorOf(fs, style) : lookColor(look));
    if (!tess) {
      notes.add('A part names a tessellation the file does not have');
      return;
    }
    if (tess.kind === '3d') {
      // Split by style, so that each mesh has one color, with corner colors where the faces have them.
      const groups = new Map<number, { points: number[]; colors: number[] | null }>();
      for (const face of tess.faces) {
        for (const tri of tessFaceTriangles(tess, face, notes)) {
          const style = tri.style >= 0 ? tri.style : -1;
          let g = groups.get(style);
          if (!g) {
            g = { points: [], colors: tri.colors ? [] : null };
            groups.set(style, g);
          }
          g.points.push(tri.a, tri.b, tri.c);
          if (g.colors && tri.colors) g.colors.push(...tri.colors);
          else g.colors = null;
        }
      }
      for (const [style, g] of groups) {
        // Only the positions the triangles use, renumbered.
        const remap = new Map<number, number>();
        const positions: number[] = [];
        const faces = g.points.map((p) => {
          let k = remap.get(p);
          if (k === undefined) {
            k = positions.length / 3;
            remap.set(p, k);
            positions.push(tess.coords[p * 3], tess.coords[p * 3 + 1], tess.coords[p * 3 + 2]);
          }
          return k;
        });
        meshFrom(name, positions, faces, m, color(style), g.colors ?? undefined, look.opacity);
      }
    } else if (tess.kind === 'wire') {
      const segments: number[] = [];
      const point = (i: number): number[] => [tess.coords[i], tess.coords[i + 1], tess.coords[i + 2]];
      let previous: number[] | null = null;
      for (let k = 0; k < tess.wires.length; ) {
        const head = tess.wires[k];
        const count = head & 0x0fffffff;
        const pts = tess.wires.slice(k + 1, k + 1 + count).map(point);
        if (head & 0x20000000 && previous && pts.length) segments.push(...previous, ...pts[0]);
        for (let i = 1; i < pts.length; i++) segments.push(...pts[i - 1], ...pts[i]);
        if (head & 0x10000000 && pts.length > 2) segments.push(...pts[pts.length - 1], ...pts[0]);
        previous = pts[pts.length - 1] ?? previous;
        k += count + 1;
      }
      linesFrom(name, segments, m, lookColor(look), false, look.opacity);
    }
  };

  const drawBody = (fs: PrcFileStructure, context: number, body: number, name: string, m: PrcMatrix, look: Look): void => {
    const ctx = fs.contexts[context];
    const b = ctx?.bodies[body];
    if (!b) {
      notes.add(ctx ? 'A part names a body the file does not have, or one Folio could not read' : 'A part names geometry the file does not have, or Folio could not read');
      return;
    }
    const scaled = ctx.scale !== 1 ? multiply(m, [ctx.scale, 0, 0, 0, 0, ctx.scale, 0, 0, 0, 0, ctx.scale, 0, 0, 0, 0, 1]) : m;
    // Faces of one style become one mesh.
    const groups = new Map<number, { positions: number[]; faces: number[] }>();
    for (const face of b.faces) {
      let t = faceCache.get(face);
      if (t === undefined) {
        t = tessellateFace(face, Math.PI / 18, chord);
        faceCache.set(face, t);
      }
      if (typeof t === 'string') {
        notes.add(`Folio does not draw ${t}`);
        continue;
      }
      const style = face.graphics && face.graphics.style >= 0 ? face.graphics.style : -1;
      let g = groups.get(style);
      if (!g) {
        g = { positions: [], faces: [] };
        groups.set(style, g);
      }
      const base = g.positions.length / 3;
      g.positions.push(...t.positions);
      for (const i of t.triangles) g.faces.push(base + i);
    }
    // Faces that meet exactly share their positions, so that a closed body measures as closed.
    for (const [style, g] of groups) {
      const w = weld({ positions: g.positions, triangles: g.faces });
      meshFrom(name, w.positions, w.triangles, scaled, style >= 0 ? colorOf(fs, style) : lookColor(look), undefined, look.opacity);
    }
    const segments: number[] = [];
    for (const w of b.wires) {
      if (!w.curve) continue;
      const pts = sampleCurve(w.curve, w.interval);
      for (let i = 1; i < pts.length; i++) segments.push(...pts[i - 1], ...pts[i]);
    }
    linesFrom(name, segments, scaled, lookColor(look), false, look.opacity);
  };

  /** An item of a part, with the key of its node in the model's tree, and whether a view's settings apply where it is. */
  const drawItem = (s: number, item: PrcItem, m: PrcMatrix, outer: Look, path: string, key: string, view: Settings = states): void => {
    const fs = file.structures[s];
    const state = view?.get(key);
    // An occurrence above may give this item graphics of its own (an entity reference).
    const override = outer.overrides?.get(`${fs.uuid}:${item.uid}`);
    const look = override
      ? lookOf(outer, { style: override.style, behaviour: item.graphics.behaviour }, override.styleFs, false, state?.visible, state?.opacity)
      : lookOf(outer, item.graphics, s, false, state?.visible, state?.opacity);
    if (!look.shown) return;
    const cs = item.localCs >= 0 ? fs.coordinateSystems[item.localCs] : null;
    if (item.localCs >= 0 && !cs) notes.add('A part names a coordinate system the file does not have');
    // A view's matrix places the item relative to its part, in place of its own coordinate system.
    const mm = state?.matrix ? multiply(m, fourOf(state.matrix)) : cs ? multiply(m, cs) : m;
    // Named by where it is in the assembly, then by its own name.
    const name = item.name ? (path ? `${path}/${item.name}` : item.name) : path;
    switch (item.kind) {
      case 'poly':
        drawTess(fs, fs.tessellations[item.tess], name, mm, look);
        break;
      case 'brep':
        // The writer's own triangles, where it gave them, are what readers draw.
        if (item.tess >= 0 && fs.tessellations[item.tess]?.kind === '3d') drawTess(fs, fs.tessellations[item.tess], name, mm, look);
        else if (item.context >= 0) drawBody(fs, item.context, item.body, name, mm, look);
        break;
      case 'curve':
        if (item.tess >= 0 && fs.tessellations[item.tess]?.kind === 'wire') drawTess(fs, fs.tessellations[item.tess], name, mm, look);
        else if (item.context >= 0) drawBody(fs, item.context, item.body, name, mm, look);
        break;
      case 'polywire':
        drawTess(fs, fs.tessellations[item.tess], name, mm, look);
        break;
      case 'points':
        linesFrom(name, item.points, mm, lookColor(look), true, look.opacity);
        break;
      case 'set':
        item.items.forEach((child, i) => drawItem(s, child, mm, look, name, `${key}/${i}`, view));
        break;
      default:
        break;
    }
  };

  const structureOf = (current: number, uuid?: string): number => (uuid ? file.structures.findIndex((s) => s.uuid === uuid) : current);

  /** The configuration of a container to draw: the one asked for, else the one a view shows, else the one the file makes the default,
   * else the first. Every configuration's name is kept, for the choice. */
  const configurationOf = (fs: PrcFileStructure, s: number, sons: number[], key: string, view: Settings): number => {
    const named = (k: number): string => fs.occurrences[k].name;
    for (const k of sons) if (!placed.configurations.includes(named(k))) placed.configurations.push(named(k));
    const chosen =
      sons.find((k) => options.configuration !== undefined && named(k) === options.configuration) ??
      sons.find((k) => view?.get(`${key}/${s}:${k}`)?.visible === true) ??
      sons.find((k) => (fs.occurrences[k].flags & PRODUCT_DEFAULT) !== 0) ??
      sons[0];
    placed.configuration ??= named(chosen);
    return chosen;
  };

  /** The settings a configuration that is drawn is shown with: those above it; but one asked for that the view hides, as the first of the
   * PDF's other views that shows it shows it (only which of its nodes show), and with none, as the file gives it. A CAD exporter may
   * hide parts in every configuration by their flags, and show each configuration's in a view of its own (SolidWorks does). */
  const settingsOf = (fs: PrcFileStructure, son: number, key: string, view: Settings): Settings => {
    if (view?.get(key)?.visible !== false) return view;
    if (options.configuration === undefined || fs.occurrences[son]?.name !== options.configuration) return null;
    const other = otherShowing(key);
    if (other) placed.configurationView ??= other.name;
    return other?.states ?? null;
  };

  /** A product occurrence and all under it, with the key of its node in the model's tree. One drawn as what an instance holds (`merged`)
   * is part of the instance's node. `view` holds the settings that apply here: the view's, but within a configuration asked for that the
   * view hides, another view's that shows it, or none. */
  const drawOccurrence = (s: number, o: number, m: PrcMatrix, outer: Look, path: string, depth: number, applyLocation = true, chosen = false, key = `${s}:${o}`, merged = false, view: Settings = states): void => {
    const fs = file.structures[s];
    const occ = fs?.occurrences[o];
    const here = `${s}:${o}`;
    if (!occ) {
      notes.add('The model names a product occurrence the file does not have, or Folio could not read');
      return;
    }
    if (visiting.has(here) || depth > 64) {
      notes.add('The model’s assembly refers back into itself');
      return;
    }
    visiting.add(here);
    if (occ.part >= 0 || occ.prototype >= 0 || occ.external >= 0 || occ.sons.length) followed++;
    const state = view?.get(key);
    // A configuration that is drawn is shown whatever its own flag says: writers show only the default one. A view's opacity and place
    // for the node are given once, at the instance, and its say on showing to the instance and to what it holds alike.
    const look = lookOf(outer, occ.graphics, s, depth === 0 || chosen, state?.visible, merged ? 1 : state?.opacity);
    // Graphics this occurrence gives entities within it; those of occurrences above it stand over them.
    if (occ.overrides.length) {
      const own = new Map<string, { style: number; styleFs: number }>();
      for (const ov of occ.overrides) {
        if (ov.target) own.set(`${ov.target.in ?? fs.uuid}:${ov.target.uid}`, { style: ov.style, styleFs: s });
        else if (ov.topology) colorNotes.add('Colors an assembly gives single faces or edges of a part are not shown; the part shows its own');
      }
      look.overrides = new Map([...own, ...(outer.overrides ?? [])]);
    }
    if (look.shown) {
      // A view's matrix places the instance relative to its parent, in place of its own location.
      const location = !merged && state?.matrix ? fourOf(state.matrix) : occ.location;
      const mm = applyLocation && location ? multiply(m, location) : m;
      const name = occ.name ? (path ? `${path}/${occ.name}` : occ.name) : path;
      if (occ.prototype >= 0) {
        const ps = structureOf(s, occ.prototypeIn);
        // The instance's location stands for the prototype's; with none of its own, it takes the prototype's.
        if (ps >= 0) drawOccurrence(ps, occ.prototype, mm, look, name, depth + 1, !(applyLocation && location), false, key, true, view);
        else notes.add('A product occurrence is an instance of one in a file structure the file does not have');
      }
      if (occ.external >= 0) {
        const es = structureOf(s, occ.externalIn);
        if (es >= 0) drawOccurrence(es, occ.external, mm, look, name, depth + 1, !(applyLocation && location), false, key, true, view);
      }
      if (occ.part >= 0) {
        const part = fs.parts[occ.part];
        if (!part) notes.add('A product occurrence names a part definition the file does not have, or Folio could not read');
        else {
          const partKey = `${key}/p${s}:${occ.part}`;
          const partState = view?.get(partKey);
          const partLook = lookOf(look, part.graphics, s, false, partState?.visible, partState?.opacity);
          const pm = partState?.matrix ? multiply(mm, fourOf(partState.matrix)) : mm;
          if (partLook.shown) part.items.forEach((item, i) => drawItem(s, item, pm, partLook, name || part.name, `${partKey}/${i}`, view));
        }
      }
      // A container of configurations draws one of them, and any other sons it has. One asked for that a view hides is shown as another
      // of the PDF's views shows it, or as the file gives it.
      const configurations = occ.flags & PRODUCT_CONTAINER ? occ.sons.filter((k) => ((fs.occurrences[k]?.flags ?? 0) & PRODUCT_CONFIG) !== 0) : [];
      const drawn = configurations.length ? configurationOf(fs, s, configurations, key, view) : -1;
      for (const son of occ.sons) {
        if (configurations.includes(son) && son !== drawn) continue;
        const sonKey = `${key}/${s}:${son}`;
        drawOccurrence(s, son, mm, look, name, depth + 1, true, son === drawn, sonKey, false, son === drawn ? settingsOf(fs, son, sonKey, view) : view);
      }
    }
    visiting.delete(here);
  };

  const start: Look = { style: -1, styleFs: 0, shown: true };
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (const r of roots) drawOccurrence(r.structure, r.occurrence, identity, start, '', 0);
  // When the model's tree could not be followed, each file structure is drawn from its own root, or failing that its parts or its
  // tessellations, where they lie, without the places the assembly would have given them. A tree that was followed and shows nothing,
  // as a view may ask, is drawn as nothing.
  const anything = (): number => placed.meshes.length + placed.lines.length + placed.points.length;
  if (!anything() && !followed) {
    let drawn = false;
    file.structures.forEach((fs, s) => {
      const before = anything();
      if (fs.root >= 0 && fs.occurrences[fs.root]) drawOccurrence(s, fs.root, identity, start, '', 0);
      else if (fs.parts.length) fs.parts.forEach((part, p) => part.items.forEach((item, i) => drawItem(s, item, identity, start, part.name, `p${s}:${p}/${i}`)));
      else fs.tessellations.forEach((t, i) => t.kind !== 'markup' && drawTess(fs, t, `tessellation ${i + 1}`, identity, start));
      drawn ||= anything() > before;
    });
    if (drawn) notes.add('The model’s assembly could not be read, so its parts are drawn without their places in it');
  }
  // What may leave shapes out comes first; exact geometry that could not be read is said once, for all the file structures.
  const minor = new Set(file.minor);
  const major = file.problems.filter((p) => !minor.has(p));
  const exact = file.structures.flatMap((fs) => (fs.exactUnread ? [fs.exactUnread] : []));
  placed.complete = major.length === 0 && notes.size === 0;
  placed.problems = [...major, ...notes, ...colorNotes, ...file.minor.filter((p) => !exact.includes(p))];
  if (exact.length) {
    const which = exact.length === 1 ? `of a file structure could not be read (${exact[0]})` : `of ${exact.length} file structures could not be read (the first: ${exact[0]})`;
    placed.problems.push(`The exact geometry ${which}${placed.complete ? '; the parts are drawn from the triangles the file gives them' : ''}`);
  }
  placed.meshes = mergeMeshes(placed.meshes);
  placed.lines = mergeLines(placed.lines);
  placed.points = mergeLines(placed.points);
  return placed;
}

/** About how large the model is, from its NURBS nets, its other surfaces' sizes and its tessellations, before any placing. */
function modelSize(file: PrcFile): number {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  let biggest = 0;
  const add = (x: number, y: number, z: number): void => {
    if (!(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z))) return;
    lo[0] = Math.min(lo[0], x);
    lo[1] = Math.min(lo[1], y);
    lo[2] = Math.min(lo[2], z);
    hi[0] = Math.max(hi[0], x);
    hi[1] = Math.max(hi[1], y);
    hi[2] = Math.max(hi[2], z);
  };
  for (const fs of file.structures) {
    for (const c of fs.contexts)
      for (const b of c.bodies)
        for (const f of b?.faces ?? []) {
          const s = f.surface;
          if (!s) continue;
          if (s.points) for (let i = 0; i + 3 < s.points.length; i += 4) add(s.points[i] / (s.points[i + 3] || 1), s.points[i + 1] / (s.points[i + 3] || 1), s.points[i + 2] / (s.points[i + 3] || 1));
          else biggest = Math.max(biggest, 2 * ((s.radius ?? 0) + (s.radius2 ?? 0)));
        }
    for (const t of fs.tessellations) if ('coords' in t) for (let i = 0; i + 2 < t.coords.length; i += 3) add(t.coords[i], t.coords[i + 1], t.coords[i + 2]);
  }
  const span = lo[0] === Infinity ? 0 : Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  return Math.max(span, biggest);
}

/** Meshes of one name and one color as one, since writers often give every patch a body of its own. */
function mergeMeshes(meshes: PrcMesh[]): PrcMesh[] {
  const groups = new Map<string, PrcMesh[]>();
  for (const m of meshes) {
    const key = `${m.name}\u0000${m.color?.join(',') ?? ''}\u0000${m.cornerColors ? 1 : 0}\u0000${m.opacity ?? 1}`;
    const g = groups.get(key);
    if (g) g.push(m);
    else groups.set(key, [m]);
  }
  return [...groups.values()].map((g) => {
    if (g.length === 1) return g[0];
    const positions = new Float32Array(g.reduce((n, m) => n + m.positions.length, 0));
    const faces = new Uint32Array(g.reduce((n, m) => n + m.faces.length, 0));
    const colors = g[0].cornerColors ? new Float32Array(g.reduce((n, m) => n + (m.cornerColors?.length ?? 0), 0)) : undefined;
    let p = 0;
    let f = 0;
    let c = 0;
    for (const m of g) {
      positions.set(m.positions, p);
      for (let i = 0; i < m.faces.length; i++) faces[f + i] = m.faces[i] + p / 3;
      if (colors && m.cornerColors) colors.set(m.cornerColors, c);
      p += m.positions.length;
      f += m.faces.length;
      c += m.cornerColors?.length ?? 0;
    }
    const opacity = g[0].opacity !== undefined ? { opacity: g[0].opacity } : {};
    if (colors) return { name: g[0].name, positions, faces, cornerColors: colors, ...(g[0].color ? { color: g[0].color } : {}), ...opacity };
    // Patches that meet exactly share their positions once merged, so that a body made of patches can be closed.
    const w = weld({ positions: Array.from(positions), triangles: Array.from(faces) });
    const merged: PrcMesh = { name: g[0].name, positions: Float32Array.from(w.positions), faces: Uint32Array.from(w.triangles), ...opacity };
    if (g[0].color) merged.color = g[0].color;
    return merged;
  });
}

function mergeLines(lines: PrcLines[]): PrcLines[] {
  const groups = new Map<string, PrcLines[]>();
  for (const l of lines) {
    const key = `${l.name}\u0000${l.color?.join(',') ?? ''}\u0000${l.opacity ?? 1}`;
    const g = groups.get(key);
    if (g) g.push(l);
    else groups.set(key, [l]);
  }
  return [...groups.values()].map((g) => {
    if (g.length === 1) return g[0];
    const positions = new Float32Array(g.reduce((n, l) => n + l.positions.length, 0));
    let at = 0;
    for (const l of g) {
      positions.set(l.positions, at);
      at += l.positions.length;
    }
    return { name: g[0].name, positions, color: g[0].color, ...(g[0].opacity !== undefined ? { opacity: g[0].opacity } : {}) };
  });
}
