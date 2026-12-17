// Writes PRC samples of known shapes with Asymptote (an independent PRC writer), and the truth each is held to: the meshes, patches,
// spheres, cylinders, discs, lines, tubes, groups, materials and points as the Asymptote source gives them, with any Bezier control
// points Asymptote computes printed by Asymptote itself. tools/prc_check.mjs then holds Folio's reading to it.
// Usage: node tools/prc_samples.mjs <folder holding asy.exe or asy> <output folder>
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [asyDir, outArg] = process.argv.slice(2);
if (!asyDir || !outArg) {
  console.log('Usage: node tools/prc_samples.mjs <folder holding asy> <output folder>');
  process.exit(2);
}
const out = resolve(outArg);
mkdirSync(out, { recursive: true });
const asy = [join(asyDir, 'asy.exe'), join(asyDir, 'asy')].find((p) => existsSync(p));
if (!asy) throw new Error(`No asy in ${asyDir}`);

const head = 'settings.outformat="prc";\nsettings.render=0;\nimport three;\n';
const octahedron = 'triple[] v={c+(1,0,0),c+(-1,0,0),c+(0,1,0),c+(0,-1,0),c+(0,0,1),c+(0,0,-1)};\nint[][] vi={{0,2,4},{2,1,4},{1,3,4},{3,0,4},{2,0,5},{1,2,5},{3,1,5},{0,3,5}};\n';
const octaFaces = [
  [0, 2, 4],
  [2, 1, 4],
  [1, 3, 4],
  [3, 0, 4],
  [2, 0, 5],
  [1, 2, 5],
  [3, 1, 5],
  [0, 3, 5],
];
const octa = (c) => [
  [c[0] + 1, c[1], c[2]],
  [c[0] - 1, c[1], c[2]],
  [c[0], c[1] + 1, c[2]],
  [c[0], c[1] - 1, c[2]],
  [c[0], c[1], c[2] + 1],
  [c[0], c[1], c[2] - 1],
];
const P = [
  [
    [0, 0, 0],
    [1, 0, 1],
    [2, 0, -1],
    [3, 0, 0],
  ],
  [
    [0, 1, 1],
    [1, 1, 2],
    [2, 1, 0],
    [3, 1, 1],
  ],
  [
    [0, 2, -1],
    [1, 2, 0],
    [2, 2, 1],
    [3, 2, -1],
  ],
  [
    [0, 3, 0],
    [1, 3, 1],
    [2, 3, -1],
    [3, 3, 0],
  ],
];
const asyPatch = `triple[][] P={${P.map((row) => `{${row.map((p) => `(${p.join(',')})`).join(',')}}`).join(',\n')}};\n`;
// Prints a path's Bezier segments, so that the truth is Asymptote's own curve.
const printPath = (name) => `for(int i=0; i < length(${name}); ++i) write("TRUTH ${name} "+format("%.17g",point(${name},i).x)+" "+format("%.17g",point(${name},i).y)+" "+format("%.17g",point(${name},i).z)+" "+format("%.17g",postcontrol(${name},i).x)+" "+format("%.17g",postcontrol(${name},i).y)+" "+format("%.17g",postcontrol(${name},i).z)+" "+format("%.17g",precontrol(${name},i+1).x)+" "+format("%.17g",precontrol(${name},i+1).y)+" "+format("%.17g",precontrol(${name},i+1).z)+" "+format("%.17g",point(${name},i+1).x)+" "+format("%.17g",point(${name},i+1).y)+" "+format("%.17g",point(${name},i+1).z));\n`;
const tetra = 'triple[] v={(0,0,0),(1,0,0),(0,1,0),(0,0,1)};\nint[][] vi={{0,2,1},{0,1,3},{0,3,2},{1,2,3}};\n';
const tetraPoints = [
  [0, 0, 0],
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];
const tetraFaces = [
  [0, 2, 1],
  [0, 1, 3],
  [0, 3, 2],
  [1, 2, 3],
];

const samples = {
  mesh: {
    asy: `${head}// An octahedron around (1,2,3), in one color.\ntriple c=(1,2,3);\n${octahedron}draw(v,vi,blue);\n`,
    truth: { kind: 'mesh', positions: octa([1, 2, 3]), faces: octaFaces, color: [0, 0, 1, 1], area: 4 * Math.sqrt(3), volume: 4 / 3 },
  },
  mesh_colors: {
    asy: `${head}// The octahedron at the origin, a color at each vertex.\ntriple c=(0,0,0);\n${octahedron}pen[] p={red,green,blue,yellow,cyan,magenta};\ndraw(v,vi,p=p,pi=vi);\n`,
    truth: {
      kind: 'mesh',
      positions: octa([0, 0, 0]),
      faces: octaFaces,
      vertexColors: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
        [1, 1, 0],
        [0, 1, 1],
        [1, 0, 1],
      ],
      area: 4 * Math.sqrt(3),
      volume: 4 / 3,
    },
  },
  mesh_normals: {
    asy: `${head}// A square of two triangles with a normal given at each corner.\ntriple[] v={(0,0,0),(2,0,0),(2,2,0),(0,2,0)};\nint[][] vi={{0,1,2},{0,2,3}};\ntriple[] n={(0,0,1),(0,0,1),(0,0,1),(0,0,1)};\ndraw(v,vi,n,vi,green);\n`,
    truth: {
      kind: 'mesh',
      positions: [
        [0, 0, 0],
        [2, 0, 0],
        [2, 2, 0],
        [0, 2, 0],
      ],
      faces: [
        [0, 1, 2],
        [0, 2, 3],
      ],
      color: [0, 1, 0, 1],
      area: 4,
    },
  },
  patch: {
    asy: `${head}// One bicubic Bezier patch, written compressed (Asymptote's default).\n${asyPatch}draw(surface(patch(P)),red);\n`,
    truth: { kind: 'patch', compressed: true, control: P, color: [1, 0, 0, 1] },
  },
  patch_exact: {
    asy: `${head}// The same patch, written as an exact NURBS surface.\n${asyPatch}draw(surface(patch(P)),red,render(compression=0));\n`,
    truth: { kind: 'patch', compressed: false, control: P, color: [1, 0, 0, 1] },
  },
  spheres: {
    asy: `${head}// Spheres written as PRC spheres.\ndraw(unitsphere,red,render(sphere=PRCsphere));\ndraw(shift(3,0,0)*scale3(0.5)*unitsphere,green,render(sphere=PRCsphere));\n`,
    truth: {
      kind: 'spheres',
      surfaceType: 88,
      spheres: [
        { center: [0, 0, 0], radius: 1, color: [1, 0, 0, 1] },
        { center: [3, 0, 0], radius: 0.5, color: [0, 1, 0, 1] },
      ],
    },
  },
  nurbs_spheres: {
    asy: `${head}// The same spheres written as rational NURBS patches (Asymptote's default).\ndraw(unitsphere,red,render(compression=0));\ndraw(shift(3,0,0)*scale3(0.5)*unitsphere,green,render(compression=0));\n`,
    truth: {
      kind: 'spheres',
      surfaceType: 80,
      spheres: [
        { center: [0, 0, 0], radius: 1, color: [1, 0, 0, 1] },
        { center: [3, 0, 0], radius: 0.5, color: [0, 1, 0, 1] },
      ],
    },
  },
  cylinder_disc: {
    asy: `${head}// A cylinder and a disc, placed by coordinate systems.\ndraw(shift(0,3,0)*unitcylinder,blue);\ndraw(shift(-3,0,0)*unitdisk,magenta);\n`,
    truth: { kind: 'cylinder_disc', cylinder: { axis: [0, 3], radius: 1, height: 1, color: [0, 0, 1, 1] }, disc: { center: [-3, 0, 0], radius: 1, color: [1, 0, 1, 1] } },
  },
  wires: {
    asy: `${head}// Thin lines: a polyline, written as polyline wires, and a curve, written as NURBS wires.\npath3 a=(0,0,0)--(1,0,0)--(1,1,0)--(1,1,1);\npath3 b=(0,0,0)..(1,2,0)..(2,0,1);\ndraw(a,red+linewidth(0));\ndraw(b,blue+linewidth(0));\n${printPath('a')}${printPath('b')}`,
    truth: { kind: 'wires', paths: { a: null, b: null }, colors: { a: [1, 0, 0, 1], b: [0, 0, 1, 1] } },
  },
  tubes: {
    asy: `${head}// Thick lines, which Asymptote draws as tubes 10bp across: a straight one as a cylinder, a curved one as patches.\nunitsize(1cm);\ncurrentprojection=orthographic(1,1,1);\npath3 a=(0,0,0)--(4,0,0);\npath3 b=(0,2,0)..(2,4,0)..(4,2,0);\ndraw(a,linewidth(10)+red);\ndraw(b,linewidth(10)+blue);\na=scale3(28.346456692913386)*a;\nb=scale3(28.346456692913386)*b;\n${printPath('a')}${printPath('b')}`,
    truth: { kind: 'tubes', radius: 5, paths: { a: null, b: null }, colors: { a: [1, 0, 0, 1], b: [0, 0, 1, 1] } },
  },
  groups: {
    asy: `${head}// Groups with names, and a patch drawn through a transform.\nbegingroup3("first");\n${tetra}draw(v,vi,red);\nendgroup3();\nbegingroup3("second");\ndraw(shift(5,0,0)*rotate(90,Z)*scale(2,1,1)*surface(patch(new triple[][] {{(0,0,0),(0,1,0),(0,2,0),(0,3,0)},{(1,0,0),(1,1,1),(1,2,1),(1,3,0)},{(2,0,0),(2,1,1),(2,2,1),(2,3,0)},{(3,0,0),(3,1,0),(3,2,0),(3,3,0)}})),blue,render(compression=0));\nendgroup3();\n`,
    truth: {
      kind: 'groups',
      first: { positions: tetraPoints, faces: tetraFaces, color: [1, 0, 0, 1] },
      second: {
        // The patch's control points, through scale(2,1,1), then rotate(90,Z), then shift(5,0,0): (x, y, z) -> (5 - y, 2x, z).
        control: [
          [
            [0, 0, 0],
            [0, 1, 0],
            [0, 2, 0],
            [0, 3, 0],
          ],
          [
            [1, 0, 0],
            [1, 1, 1],
            [1, 2, 1],
            [1, 3, 0],
          ],
          [
            [2, 0, 0],
            [2, 1, 1],
            [2, 2, 1],
            [2, 3, 0],
          ],
          [
            [3, 0, 0],
            [3, 1, 0],
            [3, 2, 0],
            [3, 3, 0],
          ],
        ].map((row) => row.map(([x, y, z]) => [5 - y, 2 * x, z])),
        color: [0, 0, 1, 1],
      },
    },
  },
  material: {
    asy: `${head}// A material with its colors set, and a sphere half see-through.\n${tetra}draw(v,vi,material(diffusepen=rgb(0.2,0.4,0.6),emissivepen=rgb(0.1,0,0),specularpen=white,shininess=0.5));\ndraw(shift(2,0,0)*unitsphere,rgb(0,1,0)+opacity(0.5),render(sphere=PRCsphere));\n`,
    // The color shown is the diffuse and emissive together; the opacity is the style's, 128 of 255.
    truth: { kind: 'material', colors: [[0.3, 0.4, 0.6, 1], [0, 1, 0, 128 / 255]] },
  },
  points: {
    asy: `${head}// Two points.\npixel((1,2,3),red);\npixel((4,5,6),blue);\n`,
    truth: {
      kind: 'points',
      points: [
        [1, 2, 3],
        [4, 5, 6],
      ],
    },
  },
  tessellated: {
    asy: `${head}// A flat surface and a line written as tessellations rather than exact geometry.\ndraw(surface((0,0,0)--(2,0,0)--(2,1,0)--(0,1,0)--cycle),red,render(tessellate=true));\ndraw((0,0,0)--(1,1,1),blue+linewidth(0),render(tessellate=true));\n`,
    truth: {
      kind: 'tessellated',
      rectangle: [
        [0, 0, 0],
        [2, 0, 0],
        [2, 1, 0],
        [0, 1, 0],
      ],
      area: 2,
      segment: [
        [0, 0, 0],
        [1, 1, 1],
      ],
    },
  },
};

const truth = { writer: '', models: {} };
for (const f of readdirSync(out)) if (/\.(asy|prc|log)$/.test(f)) rmSync(join(out, f));
for (const [name, s] of Object.entries(samples)) {
  writeFileSync(join(out, `${name}.asy`), s.asy);
  const printed = execFileSync(asy, ['-dir', asyDir, '-f', 'prc', `${name}.asy`], { cwd: out, encoding: 'utf8' });
  const t = structuredClone(s.truth);
  for (const line of printed.split(/\r?\n/)) {
    const m = /^TRUTH (\w+) (.*)$/.exec(line.trim());
    if (!m) continue;
    const v = m[2].split(/\s+/).map(Number);
    t.paths[m[1]] ??= [];
    t.paths[m[1]].push([v.slice(0, 3), v.slice(3, 6), v.slice(6, 9), v.slice(9, 12)]);
  }
  truth.models[name] = t;
  console.log(`${name}: ${existsSync(join(out, `${name}.prc`)) ? 'written' : 'NOT WRITTEN'}`);
}
const version = spawnSync(asy, ['-dir', asyDir, '-version'], { encoding: 'utf8' });
truth.writer = (`${version.stdout}\n${version.stderr}`.split(/\r?\n/).find((l) => /version/i.test(l)) ?? 'Asymptote').replace(/\s*\[.*$/, '').trim();
writeFileSync(join(out, 'truth.json'), JSON.stringify(truth, null, 1));
console.log(`${Object.keys(samples).length} samples and their truth in ${out}, written by ${truth.writer}`);
