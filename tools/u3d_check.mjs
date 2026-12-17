// Holds Folio's U3D reading to the truth tools/u3d_samples.py writes beside each sample: every position on a true vertex, every face a
// true face with its winding, every corner's color the color of its vertex, and the size, area and volume MeshLab measured. Needs a
// build of core. Usage: node tools/u3d_check.mjs <samples folder> [name...]
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const core = await import(new URL('../packages/core/dist/index.js', import.meta.url).href);
const [folder, ...only] = process.argv.slice(2);
const truth = JSON.parse(readFileSync(join(folder, 'truth.json'), 'utf8'));
const names = only.length ? only : readdirSync(folder).filter((f) => f.endsWith('.u3d')).map((f) => f.slice(0, -4)).sort();
let failed = 0;
const rows = [];

function readOff(path) {
  const w = readFileSync(path, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const head = w[0];
  const [nv, nf] = w[1].split(/\s+/).map(Number);
  const v = w.slice(2, 2 + nv).map((l) => l.split(/\s+/).map(Number));
  const faces = w.slice(2 + nv, 2 + nv + nf).map((l) => l.split(/\s+/).map(Number)).map((r) => r.slice(1, 1 + r[0]));
  return { vertices: v.map((r) => r.slice(0, 3)), colors: head.includes('C') ? v.map((r) => r.slice(3, 7)) : null, faces };
}

for (const name of names) {
  const t = truth.models[name];
  const off = readOff(join(folder, `${name}.off`));
  const started = Date.now();
  const scene = core.readU3d(new Uint8Array(readFileSync(join(folder, `${name}.u3d`))));
  const ms = Date.now() - started;
  const mesh = [...scene.meshes.values()][0];
  const n = mesh.positions.length / 3;
  // MeshLab turns the model as it writes it: (-x, z, y).
  const turned = off.vertices.map((p) => [-p[0], p[2], p[1]]);
  let size = 0;
  for (const p of turned) for (const x of p) size = Math.max(size, Math.abs(x));
  const tol = Math.max(1e-6, size) * 2e-3;
  const cell = (p) => p.map((x) => Math.floor(x / (tol * 2))).join(',');
  const grid = new Map();
  turned.forEach((p, i) => grid.set(cell(p), [...(grid.get(cell(p)) ?? []), i]));
  const near = (p) => {
    const [cx, cy, cz] = cell(p).split(',').map(Number);
    let best = -1;
    let bd = tol;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++)
      for (const i of grid.get(`${cx + dx},${cy + dy},${cz + dz}`) ?? []) {
        const d = Math.max(...turned[i].map((x, k) => Math.abs(x - p[k])));
        if (d <= bd) {
          bd = d;
          best = i;
        }
      }
    return best;
  };
  const toTrue = [];
  let off_ = 0;
  for (let i = 0; i < n; i++) {
    const j = near([mesh.positions[i * 3], mesh.positions[i * 3 + 1], mesh.positions[i * 3 + 2]]);
    toTrue.push(j);
    if (j < 0) off_++;
  }
  // Faces by where their corners are, turned to start at the least, so that a vertex the source repeats in one place matches either copy.
  const placeKey = (f) => {
    const pts = f.map((i) => turned[i].map((x) => Math.round(x / tol)).join(':'));
    const m = pts.indexOf([...pts].sort()[0]);
    return [pts[m], pts[(m + 1) % 3], pts[(m + 2) % 3]].join('|');
  };
  // A source face with more than three corners is a flat polygon; any fan of it is a true triangulation.
  const want = new Set();
  for (const f of off.faces) {
    if (f.length === 3) want.add(placeKey(f));
    else for (let a = 0; a < f.length; a++) for (let k = 1; k + 1 < f.length; k++) want.add(placeKey([f[a], f[(a + k) % f.length], f[(a + k + 1) % f.length]]));
  }
  let facesRight = 0;
  for (let i = 0; i < mesh.faces.length; i += 3) {
    const f = [toTrue[mesh.faces[i]], toTrue[mesh.faces[i + 1]], toTrue[mesh.faces[i + 2]]];
    if (f.every((x) => x >= 0) && want.has(placeKey(f))) facesRight++;
  }
  let colorsRight = null;
  if (off.colors) {
    colorsRight = 0;
    const cc = mesh.cornerColors;
    if (cc) for (let c = 0; c < mesh.faces.length; c++) {
      const j = toTrue[mesh.faces[c]];
      if (j >= 0 && [0, 1, 2, 3].every((k) => Math.abs(cc[c * 4 + k] * 255 - off.colors[j][k]) < 0.6)) colorsRight++;
    }
  }
  const s = core.summarize3d(core.modelGeometry(new Uint8Array(readFileSync(join(folder, `${name}.u3d`))), 'U3D'));
  const areaOff = t.area ? Math.abs(s.area - t.area) / t.area : 0;
  const volumeOff = t.volume ? Math.abs((s.volume ?? 0) - t.volume) / t.volume : 0;
  const ok = off_ === 0 && facesRight === mesh.faces.length / 3 && mesh.faces.length / 3 === t.faces && (colorsRight === null || colorsRight === mesh.faces.length) && !scene.problems.length && areaOff < 2e-3 && (t.volume === null || volumeOff < 3e-3);
  if (!ok) failed++;
  rows.push(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${n} positions (${off_} off the true vertices), ${facesRight} of ${t.faces} faces true${colorsRight === null ? '' : `, ${colorsRight} of ${mesh.faces.length} corner colors true`}, area ${s.area.toFixed(5)} against ${t.area.toFixed(5)}, volume ${s.volume === undefined ? '-' : s.volume.toFixed(5)} against ${t.volume === null ? '-' : t.volume.toFixed(5)}, ${ms} ms${scene.problems.length ? ` | ${scene.problems.join(' ')}` : ''}`);
}
console.log(rows.join('\n'));
console.log(`${names.length - failed} of ${names.length} models read exactly`);
process.exit(failed ? 1 : 0);
