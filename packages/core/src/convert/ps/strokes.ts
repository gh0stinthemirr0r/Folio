// Geometry a PDF has no operator for: flattening, dashing, and what strokepath leaves behind.
import { Mat, Seg, apply, invert } from './values';

/** Curves become lines, within the given distance on the device. */
export function flatten(segs: Seg[], tolerance: number): Seg[] {
  const out: Seg[] = [];
  let x = 0;
  let y = 0;
  let sx = 0;
  let sy = 0;
  for (const s of segs) {
    const p = s.pts;
    if (s.op === 'm') {
      x = sx = p[0];
      y = sy = p[1];
      out.push(s);
    } else if (s.op === 'l') {
      x = p[0];
      y = p[1];
      out.push(s);
    } else if (s.op === 'h') {
      x = sx;
      y = sy;
      out.push(s);
    } else {
      const d1 = Math.hypot(x - 2 * p[0] + p[2], y - 2 * p[1] + p[3]);
      const d2 = Math.hypot(p[0] - 2 * p[2] + p[4], p[1] - 2 * p[3] + p[5]);
      const n = Math.min(128, Math.max(1, Math.ceil(Math.sqrt((0.75 * Math.max(d1, d2)) / Math.max(tolerance, 1e-6)))));
      for (let i = 1; i <= n; i++) {
        const t = i / n;
        const u = 1 - t;
        const a = u * u * u;
        const b = 3 * u * u * t;
        const c = 3 * u * t * t;
        const d = t * t * t;
        out.push({ op: 'l', pts: [a * x + b * p[0] + c * p[2] + d * p[4], a * y + b * p[1] + c * p[3] + d * p[5]] });
      }
      x = p[4];
      y = p[5];
    }
  }
  return out;
}

/** The subpaths of a path made only of lines, each as a list of points. */
function subpaths(segs: Seg[]): Array<{ points: Array<[number, number]>; closed: boolean }> {
  const out: Array<{ points: Array<[number, number]>; closed: boolean }> = [];
  let cur: { points: Array<[number, number]>; closed: boolean } | null = null;
  for (const s of segs) {
    if (s.op === 'm') {
      cur = { points: [[s.pts[0], s.pts[1]]], closed: false };
      out.push(cur);
    } else if (s.op === 'l') {
      if (!cur) {
        cur = { points: [], closed: false };
        out.push(cur);
      }
      cur.points.push([s.pts[0], s.pts[1]]);
    } else if (s.op === 'h' && cur) {
      cur.closed = true;
      const first: [number, number] = cur.points[0];
      cur = { points: [[first[0], first[1]]], closed: false };
      out.push(cur);
    }
  }
  return out.filter((p) => p.points.length > 1 || p.closed);
}

function applyDash(path: { points: Array<[number, number]>; closed: boolean }, dash: number[], phase: number): Array<{ points: Array<[number, number]>; closed: boolean }> {
  const total = dash.reduce((a, b) => a + b, 0);
  if (!dash.length || total <= 0) return [path];
  const pts = path.closed ? [...path.points, path.points[0]] : path.points;
  const out: Array<{ points: Array<[number, number]>; closed: boolean }> = [];
  let index = 0;
  let left = phase % (dash.length % 2 ? total * 2 : total);
  while (left >= dash[index % dash.length]) {
    left -= dash[index % dash.length];
    index++;
  }
  let remaining = dash[index % dash.length] - left;
  let on = index % 2 === 0;
  let current: Array<[number, number]> = on ? [pts[0]] : [];
  for (let i = 0; i + 1 < pts.length; i++) {
    let [x0, y0] = pts[i];
    const [x1, y1] = pts[i + 1];
    let len = Math.hypot(x1 - x0, y1 - y0);
    while (len > remaining) {
      const t = remaining / len;
      const x = x0 + (x1 - x0) * t;
      const y = y0 + (y1 - y0) * t;
      if (on) {
        current.push([x, y]);
        out.push({ points: current, closed: false });
        current = [];
      } else current = [[x, y]];
      on = !on;
      len -= remaining;
      x0 = x;
      y0 = y;
      index++;
      remaining = dash[index % dash.length];
      if (remaining <= 0) remaining = 1e-9;
    }
    remaining -= len;
    if (on) current.push([x1, y1]);
  }
  if (on && current.length > 1) out.push({ points: current, closed: false });
  return out;
}

export interface Pen {
  width: number;
  cap: number;
  join: number;
  miter: number;
  dash: number[];
  phase: number;
}

/** The outline of a stroke, on the device. Its parts overlap, and go with the nonzero rule. */
export function strokeOutline(device: Seg[], ctm: Mat, pen: Pen, tolerance: number): Seg[] {
  let inverse: Mat;
  try {
    inverse = invert(ctm);
  } catch {
    return [];
  }
  const toUser = (x: number, y: number): [number, number] => apply(inverse, x, y);
  const scale = Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2])) || 1;
  const flat = flatten(device, tolerance);
  const user: Seg[] = flat.map((s) => (s.op === 'h' ? s : { op: s.op, pts: toUser(s.pts[0], s.pts[1]) }));
  const half = Math.max(pen.width, 1 / scale) / 2;
  const out: Seg[] = [];
  const steps = Math.max(8, Math.min(64, Math.ceil(Math.PI * Math.sqrt((half * scale) / Math.max(tolerance, 1e-3)))));
  const polygon = (points: Array<[number, number]>): void => {
    if (points.length < 3) return;
    // All turning the same way, so that the overlaps fill.
    let area = 0;
    for (let i = 0; i < points.length; i++) {
      const [ax, ay] = points[i];
      const [bx, by] = points[(i + 1) % points.length];
      area += ax * by - bx * ay;
    }
    const list = area < 0 ? [...points].reverse() : points;
    list.forEach(([x, y], i) => out.push({ op: i ? 'l' : 'm', pts: apply(ctm, x, y) }));
    out.push({ op: 'h', pts: [] });
  };
  const disc = (x: number, y: number): void => {
    const points: Array<[number, number]> = [];
    for (let i = 0; i < steps; i++) {
      const a = (2 * Math.PI * i) / steps;
      points.push([x + half * Math.cos(a), y + half * Math.sin(a)]);
    }
    polygon(points);
  };
  for (const path of subpaths(user)) {
    for (const part of applyDash(path, pen.dash, pen.phase)) {
      const pts = part.points.filter((p, i) => i === 0 || p[0] !== part.points[i - 1][0] || p[1] !== part.points[i - 1][1]);
      if (pts.length === 1) {
        if (pen.cap === 1) disc(pts[0][0], pts[0][1]);
        else if (pen.cap === 2) polygon([[pts[0][0] - half, pts[0][1] - half], [pts[0][0] + half, pts[0][1] - half], [pts[0][0] + half, pts[0][1] + half], [pts[0][0] - half, pts[0][1] + half]]);
        continue;
      }
      const closed = part.closed && pts.length > 2;
      const n = pts.length;
      const segments = closed ? n : n - 1;
      for (let i = 0; i < segments; i++) {
        const [x0, y0] = pts[i];
        const [x1, y1] = pts[(i + 1) % n];
        const len = Math.hypot(x1 - x0, y1 - y0);
        if (!len) continue;
        const nx = (-(y1 - y0) / len) * half;
        const ny = ((x1 - x0) / len) * half;
        let ax = x0;
        let ay = y0;
        let bx = x1;
        let by = y1;
        if (!closed && pen.cap === 2) {
          if (i === 0) {
            ax -= ny;
            ay += nx;
          }
          if (i === segments - 1) {
            bx += ny;
            by -= nx;
          }
        }
        polygon([[ax + nx, ay + ny], [bx + nx, by + ny], [bx - nx, by - ny], [ax - nx, ay - ny]]);
      }
      const joins = closed ? n : n - 2;
      for (let j = 0; j < joins; j++) {
        const at = closed ? j : j + 1;
        const [px, py] = pts[(at - 1 + n) % n];
        const [x, y] = pts[at];
        const [qx, qy] = pts[(at + 1) % n];
        if (pen.join === 1) {
          disc(x, y);
          continue;
        }
        const l1 = Math.hypot(x - px, y - py);
        const l2 = Math.hypot(qx - x, qy - y);
        if (!l1 || !l2) continue;
        const ux = (x - px) / l1;
        const uy = (y - py) / l1;
        const vx = (qx - x) / l2;
        const vy = (qy - y) / l2;
        const cross = ux * vy - uy * vx;
        if (Math.abs(cross) < 1e-9) continue;
        const side = cross > 0 ? -1 : 1;
        const a: [number, number] = [x + side * -uy * half, y + side * ux * half];
        const b: [number, number] = [x + side * -vy * half, y + side * vx * half];
        const cosAngle = ux * vx + uy * vy;
        // The miter limit goes by the angle between the two lines: a straight line on is an angle of 180 degrees, with a ratio of 1.
        const miterRatio = 1 / Math.sqrt(Math.max(1e-12, (1 + cosAngle) / 2));
        if (pen.join === 0 && miterRatio <= pen.miter) {
          const mx = -uy + -vy;
          const my = ux + vx;
          const ml = Math.hypot(mx, my) || 1;
          const reach = half * miterRatio;
          polygon([[x, y], a, [x + (side * mx * reach) / ml, y + (side * my * reach) / ml], b]);
        } else polygon([[x, y], a, b]);
      }
      if (!closed && pen.cap === 1) {
        disc(pts[0][0], pts[0][1]);
        disc(pts[n - 1][0], pts[n - 1][1]);
      }
    }
  }
  return out;
}

/** Whether a point on the device is inside a path of lines, by one rule or the other. */
export function pointInside(segs: Seg[], x: number, y: number, evenOdd: boolean, tolerance: number): boolean {
  const flat = flatten(segs, tolerance);
  let winding = 0;
  let sx = 0;
  let sy = 0;
  let cx = 0;
  let cy = 0;
  const edge = (ax: number, ay: number, bx: number, by: number): void => {
    if (ay <= y) {
      if (by > y && (bx - ax) * (y - ay) - (x - ax) * (by - ay) > 0) winding++;
    } else if (by <= y && (bx - ax) * (y - ay) - (x - ax) * (by - ay) < 0) winding--;
  };
  for (const s of flat) {
    if (s.op === 'm') {
      if (cx !== sx || cy !== sy) edge(cx, cy, sx, sy);
      sx = cx = s.pts[0];
      sy = cy = s.pts[1];
    } else if (s.op === 'l') {
      edge(cx, cy, s.pts[0], s.pts[1]);
      cx = s.pts[0];
      cy = s.pts[1];
    } else if (s.op === 'h') {
      edge(cx, cy, sx, sy);
      cx = sx;
      cy = sy;
    }
  }
  if (cx !== sx || cy !== sy) edge(cx, cy, sx, sy);
  return evenOdd ? winding % 2 !== 0 : winding !== 0;
}
