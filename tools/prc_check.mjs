// Holds Folio's PRC reading to the truth tools/prc_samples.mjs writes beside each Asymptote sample: meshes position by position and face
// by face with their winding and colors; patches by their control points (for compressed ones, the writer's rounding replayed from the
// true points) and every drawn position on the true surface; spheres, cylinders and discs by every position's distance from the true
// shape; lines and tubes against Asymptote's own curves; groups, materials, points and tessellations by what the source gives. Then
// damaged copies, which must be read as far as they go or refused plainly, never hang. Needs a build of core.
// Usage: node tools/prc_check.mjs <samples folder> [name...]
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const core = await import(new URL('../packages/core/dist/index.js', import.meta.url).href);
const [folder, ...only] = process.argv.slice(2);
const truth = JSON.parse(readFileSync(join(folder, 'truth.json'), 'utf8'));
const names = only.length ? only : Object.keys(truth.models);
const BP = 0.0254 / 72;
let failed = 0;
const rows = [];

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const dist = (a, b) => len(sub(a, b));
const pos = (m, i) => [m.positions[i * 3], m.positions[i * 3 + 1], m.positions[i * 3 + 2]];
const close = (a, b, tol) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= tol);

// An independent Bezier patch and curve, by de Casteljau.
function bezier(points, t) {
  let p = points.map((q) => q.slice());
  while (p.length > 1) p = p.slice(1).map((q, i) => add(mul(p[i], 1 - t), mul(q, t)));
  return p[0];
}
const patchPoint = (P, u, v) => bezier(P.map((row) => bezier(row, v)), u);

/** The distance from a point to a parametric surface or curve, by a coarse search and then ever finer ones around the best. */
function distanceTo(evaluate, p, dims) {
  let best = { d: Infinity, at: dims === 2 ? [0, 0] : [0] };
  const n = dims === 2 ? 48 : 400;
  if (dims === 2) {
    for (let i = 0; i <= n; i++)
      for (let j = 0; j <= n; j++) {
        const d = dist(evaluate(i / n, j / n), p);
        if (d < best.d) best = { d, at: [i / n, j / n] };
      }
  } else {
    for (let i = 0; i <= n; i++) {
      const d = dist(evaluate(i / n), p);
      if (d < best.d) best = { d, at: [i / n] };
    }
  }
  let step = 1 / n;
  for (let round = 0; round < 60 && best.d > 1e-13; round++) {
    let improved = false;
    const around = dims === 2 ? [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]] : [[-1], [1]];
    for (const o of around) {
      const at = best.at.map((x, k) => Math.min(1, Math.max(0, x + o[k] * step)));
      const d = dist(dims === 2 ? evaluate(at[0], at[1]) : evaluate(at[0]), p);
      if (d < best.d) {
        best = { d, at };
        improved = true;
      }
    }
    if (!improved) step /= 2;
  }
  return best.d;
}

/** The distance from a point to a path of Bezier segments. */
const pathDistance = (path, p) => Math.min(...path.map((seg) => distanceTo((t) => bezier(seg, t), p, 1)));

/** Asymptote's rounding of a compressed patch's control points, replayed from the true ones (its PRCCompressedFace). */
function quantize(P, tol) {
  const intdiv = (d) => {
    const ratio = Math.abs(d) / tol;
    let i = Math.trunc(ratio);
    if (ratio - i >= 0.5) i++;
    return d < 0 ? -i : i;
  };
  const roundto = (d) => intdiv(d) * tol;
  const rv = (v) => v.map(roundto);
  const unit = (v) => {
    const l = len(v);
    return l < 1.1920929e-7 ? null : mul(v, 1 / l);
  };
  const Q = P.map((row) => row.map((p) => p.slice()));
  const n = Q.length;
  const m = Q[0].length;
  for (let j = 1; j < m; j++) Q[0][j] = add(Q[0][j - 1], rv(sub(Q[0][j], Q[0][j - 1])));
  for (let i = 1; i < n; i++) Q[i][0] = add(Q[i - 1][0], rv(sub(Q[i][0], Q[i - 1][0])));
  for (let i = 1; i < n; i++)
    for (let j = 1; j < m; j++) {
      const V = sub(Q[i - 1][j], Q[i - 1][j - 1]);
      const U = sub(Q[i][j - 1], Q[i - 1][j - 1]);
      const predicted = add(Q[i - 1][j - 1], add(U, V));
      const Pc = sub(Q[i][j], predicted);
      if (len(Pc) < tol) {
        Q[i][j] = predicted;
        continue;
      }
      const Ue = unit(U);
      const Ne = unit(cross(U, V));
      if (len(V) < 1.1920929e-7 || !Ue || !Ne) {
        Q[i][j] = add(predicted, rv(Pc));
        continue;
      }
      const NUe = cross(Ne, Ue);
      const x = dot(Pc, Ue);
      const y = dot(Pc, NUe);
      const z = dot(Pc, Ne);
      if (x * x + y * y < tol * tol) Q[i][j] = add(predicted, mul(Ne, roundto(z)));
      else if (Math.abs(z) < tol / 2) Q[i][j] = add(add(predicted, mul(Ue, roundto(x))), mul(NUe, roundto(y)));
      else Q[i][j] = add(predicted, rv(Pc));
    }
  return Q;
}

/** The true area of a patch, from a fine grid. */
function patchArea(P) {
  const n = 300;
  let a = 0;
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) {
      const p00 = patchPoint(P, i / n, j / n);
      const p10 = patchPoint(P, (i + 1) / n, j / n);
      const p11 = patchPoint(P, (i + 1) / n, (j + 1) / n);
      const p01 = patchPoint(P, i / n, (j + 1) / n);
      a += len(cross(sub(p10, p00), sub(p11, p00))) / 2 + len(cross(sub(p11, p00), sub(p01, p00))) / 2;
    }
  return a;
}

const surfaces = (file) => file.structures.flatMap((fs) => fs.contexts.flatMap((c) => c.bodies.flatMap((b) => (b ? b.faces.map((f) => f.surface).filter(Boolean) : []))));

function checkMesh(t, mesh, notes, label = '') {
  if (!mesh) return notes.push(`${label}no mesh`);
  const index = [];
  for (let i = 0; i < mesh.positions.length / 3; i++) {
    const p = pos(mesh, i);
    const k = t.positions.findIndex((q) => dist(p, q) < 1e-9);
    if (k < 0) return notes.push(`${label}position ${i} (${p}) is no true vertex`);
    index.push(k);
  }
  if (new Set(index).size !== t.positions.length) notes.push(`${label}${new Set(index).size} of ${t.positions.length} true vertices drawn`);
  const norm = (f) => {
    const k = f.indexOf(Math.min(...f));
    return [...f.slice(k), ...f.slice(0, k)].join(',');
  };
  const want = t.faces.map(norm).sort();
  const got = [];
  for (let f = 0; f < mesh.faces.length; f += 3) got.push(norm([index[mesh.faces[f]], index[mesh.faces[f + 1]], index[mesh.faces[f + 2]]]));
  got.sort();
  if (want.join(';') !== got.join(';')) notes.push(`${label}faces or winding differ: ${got.join(';')} against ${want.join(';')}`);
  if (t.color && !(mesh.color && close(mesh.color, t.color, 1e-6))) notes.push(`${label}color ${mesh.color} against ${t.color}`);
  if (t.vertexColors) {
    if (!mesh.cornerColors) notes.push(`${label}no corner colors`);
    else
      for (let c = 0; c < mesh.faces.length; c++) {
        const want3 = t.vertexColors[index[mesh.faces[c]]];
        const got3 = [...mesh.cornerColors.subarray(c * 4, c * 4 + 3)];
        if (!close(got3, want3, 1 / 255)) {
          notes.push(`${label}corner ${c} color ${got3} against ${want3}`);
          break;
        }
      }
  }
  return index.length;
}

for (const name of names) {
  const t = truth.models[name];
  const bytes = new Uint8Array(readFileSync(join(folder, `${name}.prc`)));
  const started = Date.now();
  const file = core.readPrc(bytes);
  const g = core.modelGeometry(bytes);
  const ms = Date.now() - started;
  const s = core.summarize3d(g);
  const notes = [];
  if (file.problems.length || g.problems.length) notes.push(`problems: ${[...new Set([...file.problems, ...g.problems])].join(' | ')}`);
  if (Math.abs((g.unitsScale ?? 0) - BP) > 1e-12) notes.push(`unit ${g.unitsScale} against ${BP}`);
  let detail = '';
  switch (t.kind) {
    case 'mesh': {
      if (g.meshes.length !== 1) notes.push(`${g.meshes.length} meshes`);
      checkMesh(t, g.meshes[0], notes);
      if (Math.abs(s.area - t.area) > 1e-9 * t.area) notes.push(`area ${s.area} against ${t.area}`);
      if (t.volume !== undefined && !(s.closed && Math.abs(s.volume - t.volume) < 1e-9)) notes.push(`volume ${s.volume} (closed ${s.closed}) against ${t.volume}`);
      detail = `${t.positions.length} positions, ${t.faces.length} faces with their winding${t.vertexColors ? ', every corner color' : ''}, area ${s.area.toFixed(6)}${t.volume ? `, volume ${s.volume.toFixed(6)}` : ''}`;
      break;
    }
    case 'patch': {
      const surface = surfaces(file)[0];
      const got = [];
      for (let i = 0; i < 4; i++) got.push([0, 1, 2, 3].map((j) => surface.points.slice((i * 4 + j) * 4, (i * 4 + j) * 4 + 3)));
      const want = t.compressed ? quantize(t.control, surface.step) : t.control;
      let worst = 0;
      for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) worst = Math.max(worst, dist(got[i][j], want[i][j]));
      if (worst > 1e-9) notes.push(`control points ${worst} from ${t.compressed ? 'the writer’s rounding' : 'the true ones'}`);
      const mesh = g.meshes[0];
      let off = 0;
      let fromTrue = 0;
      for (let i = 0; i < mesh.positions.length / 3; i++) {
        off = Math.max(off, distanceTo((u, v) => patchPoint(want, u, v), pos(mesh, i), 2));
        if (t.compressed) fromTrue = Math.max(fromTrue, distanceTo((u, v) => patchPoint(t.control, u, v), pos(mesh, i), 2));
      }
      // Float32 positions: a few parts in ten million.
      if (off > 1e-6) notes.push(`a drawn position is ${off} off the surface`);
      if (t.compressed && fromTrue > 2 * surface.step) notes.push(`a drawn position is ${fromTrue} off the true surface, more than twice the rounding step ${surface.step}`);
      const area = patchArea(want);
      if (Math.abs(s.area - area) > 0.005 * area) notes.push(`area ${s.area} against ${area}`);
      if (!(mesh.color && close(mesh.color, t.color, 1e-6))) notes.push(`color ${mesh.color}`);
      detail = `control points ${t.compressed ? `as the writer rounds them (step ${surface.step.toPrecision(4)}), the furthest ${worst.toExponential(1)} off` : `exact (${worst.toExponential(1)})`}; every drawn position on the surface (${off.toExponential(1)})${t.compressed ? `, within ${fromTrue.toPrecision(3)} of the true one` : ''}; area ${s.area.toFixed(4)} of ${area.toFixed(4)}`;
      break;
    }
    case 'spheres': {
      const types = [...new Set(surfaces(file).map((x) => x.type))];
      if (types.length !== 1 || types[0] !== t.surfaceType) notes.push(`surface types ${types} against ${t.surfaceType}`);
      let worst = 0;
      const parts = [];
      for (const sp of t.spheres) {
        const mesh = g.meshes.find((m) => m.color && close(m.color, sp.color, 1e-6));
        if (!mesh) {
          notes.push(`no mesh colored ${sp.color}`);
          continue;
        }
        for (let i = 0; i < mesh.positions.length / 3; i++) worst = Math.max(worst, Math.abs(dist(pos(mesh, i), sp.center) - sp.radius) / sp.radius);
        const ms3 = core.summarize3d({ ...g, meshes: [mesh] });
        const area = 4 * Math.PI * sp.radius ** 2;
        const volume = (4 / 3) * Math.PI * sp.radius ** 3;
        if (Math.abs(ms3.area - area) > 0.01 * area) notes.push(`sphere area ${ms3.area} against ${area}`);
        if (!ms3.closed || Math.abs(ms3.volume - volume) > 0.02 * volume) notes.push(`sphere volume ${ms3.volume} (closed ${ms3.closed}) against ${volume}`);
        parts.push(`r ${sp.radius}: area ${ms3.area.toFixed(4)} of ${area.toFixed(4)}, closed, volume ${ms3.volume?.toFixed(4)} of ${volume.toFixed(4)}`);
      }
      if (worst > 1e-6) notes.push(`a position is ${worst} of the radius off its sphere`);
      detail = `${t.surfaceType === 88 ? 'PRC spheres' : 'rational NURBS'}; every position on its sphere (${worst.toExponential(1)} of the radius); ${parts.join('; ')}`;
      break;
    }
    case 'cylinder_disc': {
      const cyl = g.meshes.find((m) => m.color && close(m.color, t.cylinder.color, 1e-6));
      const disc = g.meshes.find((m) => m.color && close(m.color, t.disc.color, 1e-6));
      let worstC = 0;
      let worstD = 0;
      if (!cyl || !disc) notes.push('the cylinder or the disc is missing');
      else {
        for (let i = 0; i < cyl.positions.length / 3; i++) {
          const p = pos(cyl, i);
          worstC = Math.max(worstC, Math.abs(Math.hypot(p[0] - t.cylinder.axis[0], p[1] - t.cylinder.axis[1]) - t.cylinder.radius));
          if (p[2] < -1e-6 || p[2] > t.cylinder.height + 1e-6) notes.push(`a cylinder position at height ${p[2]}`);
        }
        let rim = 0;
        for (let i = 0; i < disc.positions.length / 3; i++) {
          const p = pos(disc, i);
          const r = Math.hypot(p[0] - t.disc.center[0], p[1] - t.disc.center[1]);
          worstD = Math.max(worstD, Math.abs(p[2] - t.disc.center[2]), Math.max(0, r - t.disc.radius));
          if (r > t.disc.radius * 0.999) rim++;
        }
        const a1 = core.summarize3d({ ...g, meshes: [cyl] }).area;
        const a2 = core.summarize3d({ ...g, meshes: [disc] }).area;
        if (Math.abs(a1 - 2 * Math.PI) > 0.01 * 2 * Math.PI) notes.push(`cylinder area ${a1}`);
        if (Math.abs(a2 - Math.PI) > 0.01 * Math.PI) notes.push(`disc area ${a2}`);
        if (worstC > 1e-6 || worstD > 1e-6) notes.push(`positions off the cylinder ${worstC} or the disc ${worstD}`);
        detail = `cylinder positions on it (${worstC.toExponential(1)}), area ${a1.toFixed(4)} of ${(2 * Math.PI).toFixed(4)}; disc positions on it (${worstD.toExponential(1)}), ${rim} on the rim, area ${a2.toFixed(4)} of ${Math.PI.toFixed(4)}`;
      }
      break;
    }
    case 'wires': {
      const parts = [];
      for (const [key, path] of Object.entries(t.paths)) {
        const lines = (g.lines ?? []).filter((l) => l.color && close(l.color, t.colors[key], 1e-6));
        const ends = lines.flatMap((l) => Array.from({ length: l.positions.length / 3 }, (_, i) => [l.positions[i * 3], l.positions[i * 3 + 1], l.positions[i * 3 + 2]]));
        if (!ends.length) {
          notes.push(`no lines for path ${key}`);
          continue;
        }
        const worst = Math.max(...ends.map((p) => pathDistance(path, p)));
        const knots = [path[0][0], ...path.map((seg) => seg[3])];
        const missing = knots.filter((k) => !ends.some((p) => dist(p, k) < 1e-6)).length;
        if (worst > 1e-6) notes.push(`a line end ${worst} off path ${key}`);
        if (missing) notes.push(`${missing} of the path's ${knots.length} points not reached on ${key}`);
        parts.push(`${key}: ${ends.length / 2} segments, every end on Asymptote's curve (${worst.toExponential(1)}), its ${knots.length} points reached`);
      }
      detail = parts.join('; ');
      break;
    }
    case 'tubes': {
      const parts = [];
      const steps = surfaces(file)
        .map((x) => x.step)
        .filter(Boolean);
      const tol = 2 * Math.max(0, ...steps) + 0.01 * t.radius;
      // A tube's side is at its radius from the curve. The round ends Asymptote adds are whole spheres about the curve's ends, partly
      // inside the tube, so everything is only held to be within the radius, and then the side on its own: for the straight tube, the
      // cylinder Asymptote writes (two rings of 36 positions exactly at the radius); for the curved one, the patches of its segments.
      for (const [key, path] of Object.entries(t.paths)) {
        const meshes = g.meshes.filter((m) => m.color && close(m.color, t.colors[key], 1e-6));
        if (!meshes.length) {
          notes.push(`no tube for path ${key}`);
          continue;
        }
        let side = 0;
        let sides = 0;
        let exact = 0;
        let outside = 0;
        for (const mesh of meshes) {
          const n = mesh.positions.length / 3;
          const every = Math.max(1, Math.floor(n / 300));
          const isSide = key === 'b' && /surface/.test(mesh.name);
          for (let i = 0; i < n; i += every) {
            const d = pathDistance(path, pos(mesh, i));
            outside = Math.max(outside, d - t.radius);
            if (Math.abs(d - t.radius) < 1e-4) exact++;
            if (isSide) {
              side = Math.max(side, Math.abs(d - t.radius));
              sides++;
            }
          }
        }
        if (key === 'a' && exact < 72) notes.push(`tube a: ${exact} positions at its radius, fewer than the cylinder's 72`);
        if (key === 'b' && (side > tol || !sides)) notes.push(`tube b: its side ${side} off its radius (allowed ${tol}), over ${sides} positions`);
        if (outside > tol) notes.push(`tube ${key}: a position ${outside} beyond its radius`);
        parts.push(key === 'a' ? `a: ${exact} positions exactly ${t.radius} from the line (the cylinder's rings)` : `b: the side ${t.radius} from Asymptote's curve within ${side.toPrecision(3)} over ${sides} positions`);
        parts[parts.length - 1] += `, nothing beyond the radius (${Math.max(0, outside).toPrecision(3)})`;
      }
      detail = `${parts.join('; ')} (allowed ${tol.toPrecision(3)}: twice the rounding step and a hundredth of the radius)`;
      break;
    }
    case 'groups': {
      const first = g.meshes.find((m) => /first/.test(m.name));
      const second = g.meshes.find((m) => /second/.test(m.name));
      if (!first || !second) notes.push(`meshes named ${g.meshes.map((m) => m.name).join(', ')}`);
      if (first) checkMesh(t.first, first, notes, 'first: ');
      if (second) {
        let off = 0;
        for (let i = 0; i < second.positions.length / 3; i++) off = Math.max(off, distanceTo((u, v) => patchPoint(t.second.control, u, v), pos(second, i), 2));
        if (off > 1e-6) notes.push(`second: a position ${off} off the transformed patch`);
        if (!(second.color && close(second.color, t.second.color, 1e-6))) notes.push(`second: color ${second.color}`);
        detail = `"first" exact with its winding; "second" through its transform, every position on the true patch (${off.toExponential(1)})`;
      }
      break;
    }
    case 'material': {
      const missing = t.colors.filter((c) => !g.meshes.some((m) => m.color && close(m.color, c, 1e-6)));
      if (missing.length) notes.push(`colors ${g.meshes.map((m) => m.color).join(' / ')} against ${t.colors.join(' / ')}`);
      detail = `colors ${t.colors.map((c) => c.map((x) => +x.toFixed(3)).join(',')).join(' and ')}`;
      break;
    }
    case 'points': {
      const got = (g.points ?? []).flatMap((l) => Array.from({ length: l.positions.length / 3 }, (_, i) => [l.positions[i * 3], l.positions[i * 3 + 1], l.positions[i * 3 + 2]]));
      if (got.length !== t.points.length || !t.points.every((p) => got.some((q) => dist(p, q) < 1e-9))) notes.push(`points ${JSON.stringify(got)}`);
      detail = `${got.length} points where they are`;
      break;
    }
    case 'tessellated': {
      const mesh = g.meshes[0];
      if (g.meshes.length !== 1 || mesh.faces.length !== 6) notes.push(`${g.meshes.length} meshes, ${mesh?.faces.length / 3} triangles`);
      for (let i = 0; mesh && i < mesh.positions.length / 3; i++) if (!t.rectangle.some((q) => dist(q, pos(mesh, i)) < 1e-9)) notes.push(`position ${pos(mesh, i)} no corner`);
      if (Math.abs(s.area - t.area) > 1e-9) notes.push(`area ${s.area}`);
      const segs = (g.lines ?? []).flatMap((l) => Array.from({ length: l.positions.length / 6 }, (_, i) => [[...l.positions.subarray(i * 6, i * 6 + 3)], [...l.positions.subarray(i * 6 + 3, i * 6 + 6)]])).filter(([a, b]) => dist(a, b) > 0);
      if (!segs.length || !segs.every(([a, b]) => (dist(a, t.segment[0]) < 1e-9 && dist(b, t.segment[1]) < 1e-9) || (dist(b, t.segment[0]) < 1e-9 && dist(a, t.segment[1]) < 1e-9))) notes.push(`segments ${JSON.stringify(segs)}`);
      detail = `the rectangle's two triangles, area ${s.area}; the line from ${t.segment[0]} to ${t.segment[1]}`;
      break;
    }
  }
  const ok = !notes.length;
  if (!ok) failed++;
  rows.push(`${ok ? 'PASS' : 'FAIL'} ${name} (${ms} ms): ${ok ? detail : notes.slice(0, 6).join('; ')}`);
}
for (const r of rows) console.log(r);

// Damaged copies: cut short anywhere, or with bytes changed anywhere. Each must give a model read as far as it went, or an Error that
// says why, quickly.
let seed = 12345;
const random = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
let read = 0;
let refused = 0;
let slowest = 0;
let wrong = 0;
for (const name of names) {
  const bytes = new Uint8Array(readFileSync(join(folder, `${name}.prc`)));
  for (let k = 0; k < 80; k++) {
    let copy;
    if (k % 2 === 0) copy = bytes.slice(0, Math.floor(random() * bytes.length));
    else {
      copy = bytes.slice();
      const n = 1 + Math.floor(random() * 6);
      for (let i = 0; i < n; i++) copy[Math.floor(random() * copy.length)] = Math.floor(random() * 256);
    }
    const started = Date.now();
    try {
      const g = core.modelGeometry(copy, 'PRC');
      core.summarize3d(g);
      read++;
    } catch (e) {
      if (e instanceof Error && e.message) refused++;
      else wrong++;
    }
    slowest = Math.max(slowest, Date.now() - started);
  }
}
console.log(`Damaged copies: ${read} read as far as they went, ${refused} refused with a reason, ${wrong} failed otherwise; slowest ${slowest} ms`);
if (wrong || slowest > 5000) failed++;
console.log(failed ? `${failed} FAILED` : `All ${names.length} samples match their truth (${truth.writer})`);
process.exit(failed ? 1 : 0);
