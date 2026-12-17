// Puts each U3D sample on a page of a new PDF the way the Add 3D model command does, and writes each model out as OBJ and STL and as a
// picture, for tools/u3d_exports_check.py (MeshLab) and tools/u3d_pdf_check.py (qpdf, pypdf, pdfminer) to read back. Needs a build of
// core. Usage: node tools/u3d_flow.mjs <samples folder> <out folder> [name...]
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const core = await import(new URL('../packages/core/dist/index.js', import.meta.url).href);
const [folder, out, ...only] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const names = only.length ? only : readdirSync(folder).filter((f) => f.endsWith('.u3d')).map((f) => f.slice(0, -4)).sort();
const doc = core.PdfDocument.create();
const tree = core.pagesOf(doc);
names.forEach(() => tree.addPage());
names.forEach((name, i) => {
  const bytes = new Uint8Array(readFileSync(join(folder, `${name}.u3d`)));
  core.add3dModel(doc, i, { x0: 72, y0: 300, x1: 540, y1: 700 }, bytes, { title: `${name}.u3d` });
  const g = core.modelGeometry(bytes, 'U3D');
  writeFileSync(join(out, `${name}.obj`), core.toObj(g));
  writeFileSync(join(out, `${name}.stl`), core.toStl(g));
  const p = core.drawModel(g, 400, 300);
  writeFileSync(join(out, `${name}.png`), core.encodePng({ width: 400, height: 300, components: 3, data: p.data }));
});
writeFileSync(join(out, 'models.pdf'), core.saveDocument(doc));
writeFileSync(join(out, 'order.json'), JSON.stringify(names));
console.log(`${names.length} models put on pages and written out in ${out}`);
