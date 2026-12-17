// Puts each PRC sample on a page of a new PDF the way the Add 3D model command does, and writes each model out as OBJ and STL and as a
// picture, with Folio's own measures of what it drew, for tools/prc_exports_check.py (MeshLab) and tools/prc_pdf_check.py (qpdf, pypdf,
// pdfminer) to read back. Needs a build of core. Usage: node tools/prc_flow.mjs <samples folder> <out folder> [name...]
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const core = await import(new URL('../packages/core/dist/index.js', import.meta.url).href);
const [folder, out, ...only] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const names = only.length ? only : readdirSync(folder).filter((f) => f.endsWith('.prc')).map((f) => f.slice(0, -4)).sort();
const doc = core.PdfDocument.create();
const tree = core.pagesOf(doc);
names.forEach(() => tree.addPage());
const measures = {};
names.forEach((name, i) => {
  const bytes = new Uint8Array(readFileSync(join(folder, `${name}.prc`)));
  core.add3dModel(doc, i, { x0: 72, y0: 300, x1: 540, y1: 700 }, bytes, { title: `${name}.prc` });
  const g = core.modelGeometry(bytes, 'PRC');
  const s = core.summarize3d(g);
  writeFileSync(join(out, `${name}.obj`), core.toObj(g));
  if (s.faces) writeFileSync(join(out, `${name}.stl`), core.toStl(g));
  const p = core.drawModel(g, 400, 300);
  writeFileSync(join(out, `${name}.png`), core.encodePng({ width: 400, height: 300, components: 3, data: p.data }));
  // The size of the faces alone too, which is all an STL holds; and every color the model shows, its meshes' and its corners'.
  const faces = core.summarize3d({ ...g, lines: undefined, points: undefined, bounds: null });
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const m of g.meshes)
    for (const i of m.faces)
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], m.positions[i * 3 + k]);
        hi[k] = Math.max(hi[k], m.positions[i * 3 + k]);
      }
  const colors = new Set(g.meshes.filter((m) => m.color && !m.cornerColors).map((m) => m.color.slice(0, 3).join()));
  for (const m of g.meshes) if (m.cornerColors) for (let c = 0; c < m.cornerColors.length; c += 4) colors.add([...m.cornerColors.subarray(c, c + 3)].join());
  measures[name] = {
    faces: s.faces,
    positions: s.positions,
    area: s.area,
    size: s.size,
    faceSize: faces.faces ? hi.map((v, k) => v - lo[k]) : null,
    volume: s.volume ?? null,
    closed: s.closed,
    segments: s.segments,
    points: s.points,
    colors: [...colors].map((c) => c.split(',').map(Number)),
  };
});
writeFileSync(join(out, 'models.pdf'), core.saveDocument(doc));
writeFileSync(join(out, 'order.json'), JSON.stringify(names));
writeFileSync(join(out, 'folio.json'), JSON.stringify(measures, null, 1));
console.log(`${names.length} models put on pages and written out in ${out}`);
