// A PRC model from a CAD exporter, in a real 3D PDF, held to what the PDF itself says about it: which configurations it offers and the parts each shows when chosen, the
// views it gives the model and the one it opens with, the parts its bill of materials lists, the colors its writer's own pictures show,
// and those pictures themselves: each view SolidWorks drew a thumbnail of, drawn by Folio from that view, laid over the thumbnail as
// Ghostscript draws the page. The file is not Folio's to ship; the expectations say where it came from, and its hash ties them to it.
// Needs a build. Usage: node tools/prc_real_check.mjs <file.pdf> <expectations.json> <gswin64c> [work folder]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const core = await import(new URL('../packages/core/dist/index.js', import.meta.url).href);
const [pdfPath, wantPath, gs, workArg] = process.argv.slice(2);
if (!pdfPath || !wantPath || !gs) throw new Error('Usage: node tools/prc_real_check.mjs <file.pdf> <expectations.json> <gswin64c> [work folder]');
const bytes = new Uint8Array(readFileSync(pdfPath));
const want = JSON.parse(readFileSync(wantPath, 'utf8'));
const work = workArg ?? mkdtempSync(join(tmpdir(), 'folio-prc-real-'));
mkdirSync(work, { recursive: true });

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `: ${String(detail).slice(0, 300)}` : ''}`);
};

const sha = createHash('sha256').update(bytes).digest('hex');
check('the file is the one the expectations are for', sha === want.source.sha256 && bytes.length === want.source.bytes, `${bytes.length} bytes, sha256 ${sha}`);

// The models, as Folio's PDF reading finds them on the pages, with their views.
const doc = core.PdfDocument.load(bytes);
const models = core.list3D(doc);
check('every 3D model on the pages is found, as PRC', models.length === want.models && models.every((m) => m.format === 'PRC'), models.map((m) => `${m.id} ${m.format} ${m.size} bytes`).join(', '));
const model = core.read3D(doc, models[0].id);
check('its views are found, and the one it opens with', JSON.stringify(models[0].views) === JSON.stringify(want.views) && models[0].defaultView === want.defaultView, `${JSON.stringify(models[0].views)}, opens with ${models[0].defaultView}`);
const viewOf = (name) => model.views.find((v) => v.name === name);

// Each configuration, read and placed with no view; the time is the whole of it, from the bytes.
const started = performance.now();
const first = core.modelGeometry(model.bytes, 'PRC');
const ms = performance.now() - started;
check('the configurations are offered, the default first drawn', JSON.stringify(first.configurations) === JSON.stringify(want.configurations) && first.configuration === want.default, `${JSON.stringify(first.configurations)}, ${first.configuration}`);
const byName = new Map(want.configurations.map((c) => [c, c === first.configuration ? first : core.modelGeometry(model.bytes, 'PRC', { configuration: c })]));
for (const [name, g] of byName) {
  const s = core.summarize3d(g);
  check(`"${name}" is drawn whole`, g.configuration === name && !g.partial && s.faces > 0, `${g.meshes.length} meshes, ${s.faces} faces, ${s.size.map((v) => v.toFixed(2)).join(' x ')}${s.volume ? `, closed, volume ${s.volume.toPrecision(5)}` : ''}`);
}

// Instances: the part of each mesh's name at the depth the expectations give, one per placed instance.
const instancesOf = (g) => [...new Set(g.meshes.map((m) => m.name.split('/')[want.instanceDepth]).filter(Boolean))];

// The model as it opens: the view it opens with shows the configuration the bill of materials is for, and every part of it.
const opened = core.modelGeometry(model.bytes, 'PRC', { view: viewOf(want.defaultView) });
check(`the view it opens with shows "${want.bom.configuration}"`, opened.configuration === want.bom.configuration, opened.configuration);
const instances = instancesOf(opened);
for (const item of want.bom.items) {
  const n = instances.filter((i) => i.startsWith(item.prc)).length;
  check(`the bill of materials' ${item.bom}: ${item.qty}`, n === item.qty, `${n} placed`);
}
const listed = instances.filter((i) => want.bom.items.some((item) => i.startsWith(item.prc))).length;
check('nothing is placed that the bill of materials does not list', listed === instances.length, `${instances.length} placed, ${listed} listed`);

// Colors, as the writer's own pictures show the parts.
const kinds = {
  teal: (c) => !!c && c[1] - c[0] > 0.15 && c[2] - c[0] > 0.15,
  green: (c) => !!c && c[1] - c[0] > 0.1 && c[1] - c[2] > 0.1,
  gray: (c) => !!c && Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]) < 0.1,
  none: (c) => !c,
};
for (const look of want.looks) {
  const meshes = opened.meshes.filter((m) => (m.name.split('/')[want.instanceDepth] ?? '').startsWith(look.prc));
  const ok = meshes.length > 0 && meshes.every((m) => kinds[look.color](m.color));
  check(`${look.why}`, ok, meshes.map((m) => (m.color ? m.color.map((v) => v.toFixed(2)).join(',') : 'none')).join(' '));
}

// A view that hides parts hides just those, and the configuration's own show flags, read with no view, hide the same.
const hiding = want.hidden;
const inView = instancesOf(core.modelGeometry(model.bytes, 'PRC', { view: viewOf(hiding.view) }));
const gone = (list) => hiding.parts.filter((p) => list.some((i) => i.startsWith(p)));
check(`"${hiding.view}" hides ${hiding.parts.join(', ')}, and shows the rest`, gone(inView).length === 0 && inView.length === hiding.shown, `${inView.length} parts shown: ${inView.join(', ')}`);
const bare = instancesOf(byName.get(hiding.view));
check(`read with no view, "${hiding.view}" shows the same parts, as its show flags give them`, JSON.stringify([...bare].sort()) === JSON.stringify([...inView].sort()), `${bare.length} parts`);

// Each configuration chosen while the view the PDF opens with applies, as Folio's 3D view and its commands choose one: drawn with the
// parts its own view shows (the first of the PDF's views that shows it), as many as the expectations say.
const facesOf = (g) => core.summarize3d(g).faces;
const asViewed = model.views.map((v) => [v, core.modelGeometry(model.bytes, 'PRC', { view: v })]);
for (const wanted of want.chosen.configurations) {
  const c = wanted.configuration;
  const chosen = core.modelGeometry(model.bytes, 'PRC', { view: viewOf(want.defaultView), configuration: c, views: model.views });
  const own = asViewed.find(([, g]) => g.configuration === c);
  const parts = instancesOf(chosen);
  const same = !!own && JSON.stringify([...parts].sort()) === JSON.stringify([...instancesOf(own[1])].sort()) && facesOf(chosen) === facesOf(own[1]);
  const from = chosen.configurationView ? `"${chosen.configurationView}"` : `"${want.defaultView}" itself`;
  check(`"${c}", chosen while "${want.defaultView}" applies, shows the parts its own view shows`, chosen.configuration === c && same && parts.length === wanted.parts && (chosen.configurationView ?? null) === (wanted.partsFrom ?? null), `${parts.length} parts, ${facesOf(chosen)} faces, which parts show from ${from}; its own view ${own ? `"${own[0].name}": ${instancesOf(own[1]).length} parts, ${facesOf(own[1])} faces` : 'none'}`);
}

// ---------------------------------------------------------------- the views against SolidWorks' own pictures of them
const t = want.thumbnails;
const pagePng = join(work, `page-${t.page}.png`);
execFileSync(gs, ['-dSAFER', '-dBATCH', '-dNOPAUSE', '-dQUIET', '-sDEVICE=png16m', `-r${t.dpi}`, `-dFirstPage=${t.page}`, `-dLastPage=${t.page}`, `-sOutputFile=${pagePng}`, pdfPath], { stdio: 'ignore' });
const page = core.decodePng(new Uint8Array(readFileSync(pagePng)));
const channels = page.data.length / (page.width * page.height);
const pageHeight = (page.height * 72) / t.dpi;
const n = Math.round((t.size * t.dpi) / 72);
const ink = (r, g, b) => Math.max(255 - r, 255 - g, 255 - b) > 28;
const tealAt = (r, g, b) => g > r + 30 && b > r + 30;
// Thin lines (markup, dimensions and outlines) are opened away, leaving what is drawn solid.
const morph = (m, size, r, all) => {
  const o = new Uint8Array(size * size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let v = all;
      for (let dy = -r; dy <= r && v === all; dy++)
        for (let dx = -r; dx <= r; dx++) {
          const yy = y + dy;
          const xx = x + dx;
          if ((yy >= 0 && yy < size && xx >= 0 && xx < size ? m[yy * size + xx] : 0) !== all) {
            v = 1 - all;
            break;
          }
        }
      o[y * size + x] = v;
    }
  return o;
};
const open = (m, size, r) => morph(morph(m, size, r, 1), size, r, 0);
const centroid = (m, size) => {
  let sx = 0;
  let sy = 0;
  let c = 0;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (m[y * size + x]) (sx += x), (sy += y), c++;
  return [sx / c, sy / c];
};
const iou = (a, b) => {
  let both = 0;
  let either = 0;
  for (let k = 0; k < a.length; k++) {
    if (a[k] && b[k]) both++;
    if (a[k] || b[k]) either++;
  }
  return either ? both / either : 1;
};
// Each thumbnail as Ghostscript draws it, and Folio's picture of its view at twice the size, opened.
const pictures = t.views.map((item) => {
  const left = Math.round((item.x * t.dpi) / 72);
  const top = Math.round(((pageHeight - item.y - t.size) * t.dpi) / 72);
  const at = (x, y) => {
    const k = ((top + y) * page.width + left + x) * channels;
    return [page.data[k], page.data[k + 1], page.data[k + 2]];
  };
  const thumb = new Uint8Array(n * n);
  let tealThumb = 0;
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      const [r, g, b] = at(x, y);
      thumb[y * n + x] = ink(r, g, b) ? 1 : 0;
      if (tealAt(r, g, b)) tealThumb++;
    }
  const view = viewOf(item.view);
  const g = core.modelGeometry(model.bytes, 'PRC', { view });
  const big = 2 * n;
  const picture = core.drawModel(g, big, big, core.cameraFor(view, g), core.drawOptionsOf(view)).data;
  const drawn = new Uint8Array(big * big);
  for (let k = 0; k < big * big; k++) drawn[k] = ink(picture[k * 3], picture[k * 3 + 1], picture[k * 3 + 2]) ? 1 : 0;
  return { item, view, thumb: open(thumb, n, 2), tealThumb: tealThumb / (n * n), picture, drawn: open(drawn, big, 4), at };
});
// Folio's picture laid over a thumbnail: scaled about the middle and moved, sampled at the thumbnail's pixels.
const laid = (p, s, dx, dy) => {
  const m = new Uint8Array(n * n);
  let teal = 0;
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      const u = Math.floor(2 * ((x + 0.5 - n / 2 - dx) / s + n / 2));
      const v = Math.floor(2 * ((y + 0.5 - n / 2 - dy) / s + n / 2));
      if (u < 0 || v < 0 || u >= 2 * n || v >= 2 * n) continue;
      m[y * n + x] = p.drawn[v * 2 * n + u];
      const k = (v * 2 * n + u) * 3;
      if (tealAt(p.picture[k], p.picture[k + 1], p.picture[k + 2])) teal++;
    }
  return { mask: m, teal: teal / (n * n) };
};
// SolidWorks framed its thumbnails at a scale and place of its own, which the PDF does not record: one scale and one shift are found on
// the thumbnail of the view the PDF opens with, and then hold for every other.
const base = pictures.find((p) => p.item.view === t.fitOn);
const [tx, ty] = centroid(base.thumb, n);
let best = { overlap: -1 };
for (let s = 1; s <= 1.5001; s += 0.005) {
  const m0 = laid(base, s, 0, 0).mask;
  const [fx, fy] = centroid(m0, n);
  for (let dx = Math.round(tx - fx) - 3; dx <= Math.round(tx - fx) + 3; dx++)
    for (let dy = Math.round(ty - fy) - 3; dy <= Math.round(ty - fy) + 3; dy++) {
      const o = iou(base.thumb, laid(base, s, dx, dy).mask);
      if (o > best.overlap) best = { overlap: o, s, dx, dy };
    }
}
console.log(`SolidWorks' framing of its thumbnails, found on "${t.fitOn}": scale ${best.s.toFixed(3)}, shift ${best.dx}, ${best.dy} pixels of ${n} (${((best.dx / n) * 100).toFixed(1)}% of the width)`);
for (const p of pictures) {
  const over = laid(p, best.s, best.dx, best.dy);
  const o = iou(p.thumb, over.mask);
  // Upside down, the same camera turned half round its line of sight, framed the same way: the overlap the reading had to beat.
  const flipped = laid({ ...p, drawn: p.drawn.slice().reverse() }, best.s, best.dx, best.dy).mask;
  // The box's teal shows in Folio's picture where it shows in the thumbnail, but for views where the expectations say why not.
  const tealSays = p.item.folioTeal ?? p.tealThumb > 0.005;
  check(`"${p.item.view}" draws as SolidWorks' picture of it`, o >= t.minOverlap && tealSays === over.teal > 0.005, `overlap ${o.toFixed(3)} (turned half round, ${iou(p.thumb, flipped).toFixed(3)}); teal ${(p.tealThumb * 100).toFixed(1)}% in the thumbnail, ${(over.teal * 100).toFixed(1)}% in Folio's${p.item.why ? ` (${p.item.why.split(':')[0]})` : ''}`);
  // Side by side, for a look: the thumbnail, and Folio's picture framed the same way.
  const both = new Uint8Array(2 * n * n * 3);
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      both.set(p.at(x, y), (y * 2 * n + x) * 3);
      const u = Math.floor(2 * ((x + 0.5 - n / 2 - best.dx) / best.s + n / 2));
      const v = Math.floor(2 * ((y + 0.5 - n / 2 - best.dy) / best.s + n / 2));
      const k = (v * 2 * n + u) * 3;
      both.set(u >= 0 && v >= 0 && u < 2 * n && v < 2 * n ? [p.picture[k], p.picture[k + 1], p.picture[k + 2]] : [255, 255, 255], (y * 2 * n + n + x) * 3);
    }
  writeFileSync(join(work, `view-${p.item.view.replace(/[^\w]+/g, '_')}.png`), core.encodePng({ width: 2 * n, height: n, components: 3, data: both }));
}

console.log(`Read and placed in ${(ms / 1000).toFixed(1)} s; what Folio did not read or show:\n  ${first.problems.join('\n  ')}`);
const passed = checks.filter(Boolean).length;
console.log(`${passed} of ${checks.length} passed; pictures in ${work}`);
process.exit(passed === checks.length ? 0 : 1);
