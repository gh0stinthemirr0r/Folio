// The 3D view, driven in real Electron over the debugging protocol. A PDF with U3D or PRC models on its pages opens; the Edit tools list
// the models; the view of the first opens it as the PDF says (the view it opens with: its camera, which parts show, the configuration),
// held pixel by pixel to the picture Folio's core draws from that same camera; it offers the PDF's views by name, and draws a chosen one
// as the core reads it, from that view's camera, with the parts the view hides gone. It draws with WebGL, colors and all; dragging turns
// it, the wheel zooms, the wire frame shows edges; two clicks on its surface measure the distance between them, which is held to what
// Folio's core finds for the same two rays from the view's camera. A model made in several configurations has them offered, the one the
// view shows chosen, and each other drawn when chosen, with the parts its own view shows. Then the second model's view, which for a model with lines draws them in their colors.
// The first argument is a model, put on a page of a new document with Folio's own command and given two more views there (one from
// another side and from a point, one hiding a part); or a PDF that already holds 3D models with views of its own, opened with the second
// model added. Needs a build. Usage: node tools/electron-3d-smoke.mjs <model.u3d|.prc|file.pdf> <second model.u3d|.prc> [work folder]
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const app = join(root, 'apps', 'desktop');
const exe = join(root, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
const cli = join(root, 'packages', 'cli', 'dist', 'folio.mjs');
const core = await import(new URL('../packages/core/dist/index.js', import.meta.url).href);
const port = 9351;
const [modelA, modelB, workArg] = process.argv.slice(2);
if (!modelA || !modelB) throw new Error('Usage: node tools/electron-3d-smoke.mjs <model.u3d|.prc|file.pdf> <second model.u3d|.prc> [work folder]');
const work = workArg ?? mkdtempSync(join(tmpdir(), 'folio-3d-'));
mkdirSync(work, { recursive: true });
const folio = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26 });

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `: ${String(detail).slice(0, 220)}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- the document
const fromPdf = /\.pdf$/i.test(modelA);
const doc = join(work, 'models.pdf');
if (fromPdf) {
  // A PDF with models and views of its own, opened as it is, with the second model added beside.
  folio('media', 'add3d', modelA, '--file', modelB, '--page', '1', '--rect', '470,140,760,330', '--title', basename(modelB), '-o', doc);
} else {
  writeFileSync(join(work, 'two.txt'), 'A page for a model.\f\nAnother page for another model.\n');
  const blank = join(work, 'blank.pdf');
  folio('create', 'from-file', '--file', join(work, 'two.txt'), '--file-name', 'two.txt', '-o', blank);
  const one = join(work, 'one.pdf');
  const made = join(work, 'made.pdf');
  folio('media', 'add3d', blank, '--file', modelA, '--page', '1', '--rect', '72,200,540,700', '--title', basename(modelA), '-o', one);
  folio('media', 'add3d', one, '--file', modelB, '--page', '1', '--rect', '72,60,300,190', '--title', basename(modelB), '-o', made);
  // Two more views of the first model: from the other side and from a point, and one that hides a part of it.
  const d = core.PdfDocument.load(new Uint8Array(readFileSync(made)));
  const annot = d.dictOf(d.arrayOf(core.pagesOf(d).page(0).dict.get('Annots'))[0]);
  const stream = d.resolve(annot.get('3DD'));
  const g = core.modelGeometry(new Uint8Array(readFileSync(modelA)));
  const { center, radius } = core.extentOf(g);
  const turned = core.turntableCamera(g, 150, 10);
  const side = { ...turned, eye: [0, 1, 2].map((k) => center[k] - turned.forward[k] * radius * 4.5), orbit: radius * 4.5, projection: { kind: 'perspective', fov: 30, binding: 'Min' } };
  const part = (g.meshes[0] ?? g.lines?.[0]).name.split('/').pop();
  const hidden = core.viewDict(`Without ${part}`, core.turntableCamera(g));
  hidden.set('NA', [new core.PdfDict({ Type: core.N('3DNode'), N: core.Str(part), V: false })]);
  stream.dict.set('VA', [...d.arrayOf(stream.dict.get('VA')), d.alloc(core.viewDict('Side', side)), d.alloc(hidden)]);
  writeFileSync(doc, core.saveDocument(d));
}

// What the core makes of the first model and the second, read from that document as the app will read it.
const coreDoc = core.PdfDocument.load(new Uint8Array(readFileSync(doc)));
const listedModels = core.list3D(coreDoc);
const firstModel = listedModels[0];
const secondModel = listedModels.find((m) => m.title === basename(modelB));
const firstRead = core.read3D(coreDoc, firstModel.id);
const labelOf = (m) => m.title ?? m.fileName ?? `${m.format} model`;
const defaultView = firstRead.views[firstRead.defaultView];
// As the app's commands read it: as a view shows it, in a configuration, with the PDF's views, which show one the view hides.
const geometryAs = (view, configuration) => core.modelGeometry(firstRead.bytes, firstRead.format, { view, configuration, views: firstRead.views });
const geometry = geometryAs(defaultView);
const summary = core.summarize3d(geometry);
const camera = core.cameraFor(defaultView, geometry);
const geometryB = core.modelGeometry(core.read3D(coreDoc, secondModel.id).bytes);
const summaryB = core.summarize3d(geometryB);
// Which of red, green and blue the model's own colors lean to, where it has colors of its own rather than at its corners.
const leans = (g) => {
  const colors = [...g.meshes.map((m) => m.color), ...(g.lines ?? []).map((l) => l.color)].filter(Boolean);
  return { red: colors.some((c) => c[0] > c[1] + 0.3 && c[0] > c[2] + 0.3), green: colors.some((c) => c[1] > c[0] + 0.3 && c[1] > c[2] + 0.3), blue: colors.some((c) => c[2] > c[0] + 0.3 && c[2] > c[1] + 0.3) };
};

const envBase = { ...process.env };
delete envBase.ELECTRON_RUN_AS_NODE;
const profile = mkdtempSync(join(tmpdir(), 'folio-3d-profile-'));
// Covered by other windows, Chromium on Windows counts a window hidden and stops drawing it, and input sent to it then waits for a frame
// that never comes: these keep it drawing while someone works over it.
const keepDrawing = ['--disable-features=CalculateNativeWinOcclusion', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'];
const child = spawn(exe, [app, `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, ...keepDrawing], { env: envBase, stdio: 'ignore' });

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const waiting = new Map();
  const errors = [];
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) {
      waiting.get(m.id)(m);
      waiting.delete(m.id);
    }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  });
  // A page that stops answering fails the run, rather than leaving it waiting.
  const send = (method, params = {}) => new Promise((r, j) => {
    const n = ++id;
    const late = setTimeout(() => {
      waiting.delete(n);
      j(new Error(`The page did not answer ${method} within 60 s`));
    }, 60000);
    waiting.set(n, (m) => {
      clearTimeout(late);
      r(m);
    });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  await send('Runtime.enable');
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? JSON.stringify(r.result.exceptionDetails));
    return r.result.result.value;
  };
  return { ws, send, evaluate, errors };
}

const pageList = async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter((t) => t.type === 'page' && t.url.startsWith('folio://'));

// The canvas's pixels, counted against its background: how many are the model's, how many are reddish, greenish, bluish or teal, how
// many are dark lines; where the middle row meets the model; and which pixels are the model's, top row first, one bit each.
const PIXELS = `(() => {
  const c = document.querySelector('[data-testid=model3d-canvas]');
  const bgc = (c.dataset.background || '247,247,250').split(',').map(Number);
  const gl = c.getContext('webgl');
  const w = c.width, h = c.height;
  const px = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  const isBg = (i) => Math.abs(px[i] - bgc[0]) < 4 && Math.abs(px[i + 1] - bgc[1]) < 4 && Math.abs(px[i + 2] - bgc[2]) < 4;
  let model = 0, red = 0, green = 0, blue = 0, teal = 0, dark = 0, hash = 0;
  const bits = new Uint8Array(Math.ceil((w * h) / 8));
  for (let i = 0; i < w * h; i++) {
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
    const bg = isBg(i * 4);
    if (!bg) {
      model++;
      const k = (h - 1 - Math.floor(i / w)) * w + (i % w);
      bits[k >> 3] |= 1 << (k & 7);
    }
    if (r > g + 40 && r > b + 40) red++;
    if (g > r + 40 && g > b + 40) green++;
    if (b > r + 40 && b > g + 20) blue++;
    if (g > r + 30 && b > r + 30) teal++;
    if (r < 60 && g < 60 && b < 70) dark++;
    hash = (hash * 31 + (bg ? 0 : r + g * 3 + b * 7)) % 1000000007;
  }
  // The middle row, top down as the page sees it: where the model starts and ends.
  const y = Math.floor(h / 2);
  const runs = [];
  let last = -1;
  for (let x = 0; x < w; x++) {
    if (!isBg(((h - 1 - y) * w + x) * 4)) {
      if (last === x - 1 && runs.length) runs[runs.length - 1][1] = x;
      else runs.push([x, x]);
      last = x;
    }
  }
  let s = '';
  for (let i = 0; i < bits.length; i++) s += String.fromCharCode(bits[i]);
  const rect = c.getBoundingClientRect();
  return { w, h, model, red, green, blue, teal, dark, hash, runs, y, bg: bgc, mask: btoa(s), left: rect.left, top: rect.top, cssW: rect.width, cssH: rect.height, dpr: window.devicePixelRatio || 1 };
})()`;

/** How much of what the canvas draws the core draws too, from a camera, as the same share of the same pixels (intersection over union). */
const overlap = (shot, g, cam, presentation) => {
  const pic = core.drawModel(g, shot.w, shot.h, cam, { ...core.drawOptionsOf(presentation), background: shot.bg.map((v) => v / 255) });
  const bits = Buffer.from(shot.mask, 'base64');
  let both = 0;
  let either = 0;
  let mine = 0;
  for (let k = 0; k < shot.w * shot.h; k++) {
    const canvas = (bits[k >> 3] >> (k & 7)) & 1;
    const ours = Math.max(...[0, 1, 2].map((c) => Math.abs(pic.data[k * 3 + c] - shot.bg[c]))) >= 4 ? 1 : 0;
    if (canvas && ours) both++;
    if (canvas || ours) either++;
    mine += ours;
  }
  return { iou: either ? both / either : 1, canvas: shot.model, core: mine, teal: tealShare(pic.data) };
};
const tealShare = (rgb) => {
  let n = 0;
  for (let i = 0; i < rgb.length; i += 3) if (rgb[i + 1] > rgb[i] + 30 && rgb[i + 2] > rgb[i] + 30) n++;
  return n / (rgb.length / 3);
};

try {
  let first;
  for (let i = 0; i < 60 && !first; i++) {
    first = await pageList().then((l) => l[0], () => undefined);
    if (!first) await sleep(500);
  }
  if (!first) throw new Error('The app did not start');
  const { ws, send, evaluate, errors } = await connect(first.webSocketDebuggerUrl);
  await sleep(2500);
  await evaluate(`(() => { const b = Uint8Array.from(atob(${JSON.stringify(readFileSync(doc).toString('base64'))}), (c) => c.charCodeAt(0)); const f = new File([b], 'models.pdf', { type: 'application/pdf' }); const d = new DataTransfer(); d.items.add(f); window.dispatchEvent(new DragEvent('drop', { dataTransfer: d, bubbles: true, cancelable: true })); })()`);
  await sleep(fromPdf ? 6000 : 3000);
  await evaluate(`(() => { const b = [...document.querySelectorAll('.rail button')].find((x) => x.textContent === 'Edit'); if (!b) throw new Error('No Edit group'); if (b.getAttribute('aria-pressed') !== 'true') b.click(); })()`);
  let listed = [];
  for (let i = 0; i < 20 && listed.length !== listedModels.length; i++) {
    await sleep(750);
    listed = await evaluate(`[...document.querySelectorAll('[data-testid=models-3d] li')].map((li) => li.textContent)`);
  }
  check('the Edit tools list every model', listed.length === listedModels.length, JSON.stringify(listed));
  await evaluate(`(() => { const b = [...document.querySelectorAll('[data-testid=models-3d] button')].find((x) => (x.getAttribute('aria-label') ?? '').includes(${JSON.stringify(labelOf(firstModel))})); if (!b) throw new Error('No view button'); b.click(); })()`);
  // Reading the model happens in the engine's thread; wait for the faces to show.
  const facesShown = async (faces) => {
    let text = '';
    for (let i = 0; i < 80 && !text.includes(`Faces${faces}`); i++) {
      await sleep(500);
      text = await evaluate(`document.querySelector('[data-testid=model3d-info]')?.textContent ?? ''`);
    }
    await sleep(800);
    return text;
  };
  const info = await facesShown(summary.faces);
  check('the view says how many faces the model has, as the view it opens with shows it', info.includes(`Faces${summary.faces}`), `${info} (core: ${summary.faces})`);
  check('the view gives the volume of a closed model', summary.volume === undefined || /Volume\s*\d/.test(info), info);
  const p0 = await evaluate(PIXELS);
  check('WebGL draws the model', p0.model > p0.w * p0.h * 0.02, `${p0.model} of ${p0.w * p0.h} pixels`);
  const opened = overlap(p0, geometry, camera, geometry.presentation ?? { background: defaultView?.background, renderMode: defaultView?.renderMode, lighting: defaultView?.lighting, crease: defaultView?.crease });
  check(`it opens from the camera its PDF gives${defaultView ? ` ("${defaultView.name}")` : ''}: what WebGL draws is what the core draws from that camera`, opened.iou > 0.92, `overlap ${opened.iou.toFixed(4)}, ${opened.canvas} and ${opened.core} pixels`);
  if (summary.colors) check('the colors at the corners show', p0.red > 50 && p0.blue > 50, `red ${p0.red}, blue ${p0.blue}`);
  const lean = leans(geometry);
  if (lean.red || lean.green || lean.blue) check('the model’s own colors show', (!lean.red || p0.red > 50) && (!lean.green || p0.green > 50) && (!lean.blue || p0.blue > 50), `red ${p0.red}, green ${p0.green}, blue ${p0.blue}`);
  const problemsShown = await evaluate(`document.querySelectorAll('[data-testid=model3d-problem]').length`);
  check('the view says what could not be read or shown, and only that', problemsShown === Math.min(10, summary.problems.length), `${problemsShown} shown, ${summary.problems.length} in the model`);
  const partialShown = await evaluate(`!!document.querySelector('[data-testid=model3d-partial]')`);
  check('the view warns that shapes may be missing only where they may be', partialShown === summary.partial, `shown ${partialShown}, partial ${summary.partial}`);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(work, 'model3d.png'), Buffer.from(shot.result.data, 'base64'));

  // The PDF's views, by name, the one it opens with chosen; another chosen is drawn as the core reads it, from its own camera.
  const viewNames = firstRead.views.map((v) => v.name);
  const offeredViews = await evaluate(`[...document.querySelectorAll('[data-testid=model3d-view] option')].map((o) => o.value)`);
  const chosenView = await evaluate(`document.querySelector('[data-testid=model3d-view]')?.value`);
  check('the view offers the PDF’s views, the one it opens with chosen', JSON.stringify(offeredViews) === JSON.stringify(viewNames) && chosenView === defaultView?.name, `${JSON.stringify(offeredViews)}, ${chosenView}`);
  const choose = (testId, name) => evaluate(`(() => { const s = document.querySelector('[data-testid=${testId}]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${JSON.stringify(name)}); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  // A view is shown once the window says which it is, which it does when the model as that view shows it has come.
  const viewShown = async (name, faces) => {
    let state = { value: '', text: '' };
    for (let i = 0; i < 80 && !(state.value === name && state.text.includes(`Faces${faces}`)); i++) {
      await sleep(500);
      state = await evaluate(`({ value: document.querySelector('[data-testid=model3d-view]')?.value ?? '', text: document.querySelector('[data-testid=model3d-info]')?.textContent ?? '' })`);
    }
    await sleep(800);
    return state;
  };
  const others = fromPdf ? [firstRead.views.find((v) => v.name === 'Internal components') ?? firstRead.views.find((v) => v !== defaultView)].filter(Boolean) : firstRead.views.filter((v) => v !== defaultView);
  for (const view of others) {
    const g = geometryAs(view);
    const s = core.summarize3d(g);
    await choose('model3d-view', view.name);
    const { value, text } = await viewShown(view.name, s.faces);
    check(`choosing the view "${view.name}" draws the model as it shows it`, text.includes(`Faces${s.faces}`) && value === view.name, `${text} (core: ${s.faces} faces; as it opened: ${summary.faces})`);
    const q = await evaluate(PIXELS);
    const seen = overlap(q, g, core.cameraFor(view, g), { background: view.background, renderMode: view.renderMode, lighting: view.lighting, crease: view.crease });
    check(`… from that view's camera`, seen.iou > 0.92 && q.hash !== p0.hash, `overlap ${seen.iou.toFixed(4)}, ${seen.canvas} and ${seen.core} pixels`);
    // A view that hides parts: what it hides is gone; where the core's picture has the teal of a part, so does the canvas, and not where not.
    if (view.nodes.some((n) => n.visible === false)) {
      const tealCanvas = q.teal / (q.w * q.h);
      check(`… the parts it hides gone, as the core draws it`, s.faces < summary.faces && (seen.teal > 0.005) === (tealCanvas > 0.005), `${s.faces} faces against ${summary.faces}; teal ${(tealCanvas * 100).toFixed(2)}% here, ${(seen.teal * 100).toFixed(2)}% in the core's picture, ${(opened.teal * 100).toFixed(2)}% as it opened`);
    }
    const shotView = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(work, `model3d-view-${view.name.replace(/[^\w]+/g, '_')}.png`), Buffer.from(shotView.result.data, 'base64'));
  }
  if (others.length && defaultView) {
    await choose('model3d-view', defaultView.name);
    await viewShown(defaultView.name, summary.faces);
    const back = await evaluate(PIXELS);
    check('choosing the view it opens with again draws it as it opened', back.hash === p0.hash, `${back.model} pixels against ${p0.model}`);
  }

  // A model made in several configurations: the view offers them, the one the view shows chosen, and draws each other one when chosen,
  // as the core draws it while the view applies: where the PDF has a view of that one, with the parts that view shows.
  if ((geometry.configurations ?? []).length > 1) {
    const offered = await evaluate(`[...document.querySelectorAll('[data-testid=model3d-configuration] option')].map((o) => o.value)`);
    const chosen = await evaluate(`document.querySelector('[data-testid=model3d-configuration]')?.value`);
    check('the view offers the model’s configurations, the one its view shows chosen', JSON.stringify(offered) === JSON.stringify(geometry.configurations) && chosen === geometry.configuration, `${JSON.stringify(offered)}, ${chosen}`);
    const viewed = firstRead.views.map((v) => geometryAs(v));
    let shots = 0;
    for (const other of geometry.configurations.filter((c) => c !== geometry.configuration)) {
      const otherFaces = core.summarize3d(geometryAs(defaultView, other)).faces;
      const own = viewed.findIndex((g) => g.configuration === other);
      const ownFaces = own >= 0 ? core.summarize3d(viewed[own]).faces : undefined;
      await choose('model3d-configuration', other);
      const infoOther = await facesShown(otherFaces);
      check(`choosing "${other}" draws it${own >= 0 ? `, with the parts its own view ("${firstRead.views[own].name}") shows` : ''}`, infoOther.includes(`Faces${otherFaces}`) && otherFaces !== summary.faces && (ownFaces === undefined || ownFaces === otherFaces), `${infoOther} (core: ${otherFaces} faces; its own view: ${ownFaces ?? 'none'}; the view's ${summary.faces})`);
      const shotOther = await send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(work, `model3d-configuration-${++shots}.png`), Buffer.from(shotOther.result.data, 'base64'));
    }
    await choose('model3d-configuration', geometry.configuration);
    check('choosing the view’s configuration again draws it again', (await facesShown(summary.faces)).includes(`Faces${summary.faces}`));
  }

  // Turning: a real drag across the canvas.
  const p1start = await evaluate(PIXELS);
  const cx = p1start.left + p1start.cssW / 2;
  const cy = p1start.top + p1start.cssH / 2;
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 });
  for (let i = 1; i <= 8; i++) await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx + i * 12, y: cy + i * 4, button: 'left', buttons: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx + 96, y: cy + 32, button: 'left', clickCount: 1 });
  await sleep(500);
  const p1 = await evaluate(PIXELS);
  check('dragging turns the model', p1.hash !== p1start.hash, `${p1start.model} -> ${p1.model} pixels`);
  await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: cx, y: cy, deltaX: 0, deltaY: -400 });
  await sleep(500);
  const p2 = await evaluate(PIXELS);
  check('the wheel zooms in', p2.model > p1.model * 1.2, `${p1.model} -> ${p2.model} pixels`);
  await evaluate(`[...document.querySelectorAll('.model3d-tools button')].find((b) => b.textContent.trim().startsWith('Reset view')).click()`);
  await sleep(500);
  const p3 = await evaluate(PIXELS);
  check('Reset view goes back to the view’s camera', p3.hash === p0.hash, `${p3.model} pixels`);
  await evaluate(`[...document.querySelectorAll('.model3d-tools button')].find((b) => b.textContent.trim() === 'Solid with edges').click()`);
  await sleep(500);
  const p4 = await evaluate(PIXELS);
  check('the edges show over the faces', p4.dark > p3.dark + 100, `dark pixels ${p3.dark} -> ${p4.dark}`);
  await evaluate(`[...document.querySelectorAll('.model3d-tools button')].find((b) => b.textContent.trim() === 'Solid').click()`);
  await sleep(500);

  // Measuring: two clicks on the surface, a little inside where the middle row meets the model on each side.
  await evaluate(`document.querySelector('[data-testid=model3d-measure]').click()`);
  await sleep(300);
  const p5 = await evaluate(PIXELS);
  // A little inside where the middle row first meets the model and where it last leaves it, which for a model of separate parts is
  // inside the first part and the last.
  const [r0, r1] = [p5.runs[0], p5.runs[p5.runs.length - 1]];
  const xs = [r0[0] + Math.round((r0[1] - r0[0]) * 0.3), r1[1] - Math.round((r1[1] - r1[0]) * 0.3)];
  // Clicks at whole CSS pixels, which is where the page will say they were.
  const clicks = xs.map((x) => ({ x: Math.round(p5.left + x / p5.dpr), y: Math.round(p5.top + p5.y / p5.dpr) }));
  for (const at of clicks) {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', clickCount: 1 });
    await sleep(400);
  }
  const readout = await evaluate(`document.querySelector('[data-testid=model3d-readout]').textContent`);
  // The same two rays, through Folio's core, from the camera of the view it opened with, from the click's place on the canvas in device
  // pixels, as the view takes it.
  const hits = clicks.map((c) => {
    const ray = core.rayAt(geometry, camera, p5.w, p5.h, (c.x - p5.left) * p5.dpr, (c.y - p5.top) * p5.dpr);
    return core.hitModel(geometry, ray.from, ray.dir);
  });
  const expected = hits[0] && hits[1] ? core.distance3d(hits[0].point, hits[1].point).units : NaN;
  const got = Number(/Distance:\s*([\d.e+-]+)/.exec(readout)?.[1]);
  check('two clicks measure the distance between them, as the core finds it', Number.isFinite(got) && Math.abs(got - expected) <= Math.max(1e-6, expected * 2e-3), `read "${readout}", core ${expected}`);
  const marks = await evaluate(`document.querySelectorAll('.model3d-marks circle').length`);
  check('both points are marked', marks === 2, `${marks} marks`);
  const a11y = await evaluate(`(() => { const d = document.querySelector('.dialog.model3d'); const unnamed = [...d.querySelectorAll('button')].filter((b) => !(b.getAttribute('aria-label') || b.textContent.trim())); const unlabelled = [...d.querySelectorAll('select')].filter((s) => !s.closest('label')); return { role: d.getAttribute('role'), label: d.getAttribute('aria-label'), unnamed: unnamed.length, unlabelled: unlabelled.length, canvasLabel: document.querySelector('[data-testid=model3d-canvas]').getAttribute('aria-label') }; })()`);
  check('the view is a labelled dialog whose buttons and choices all have names', a11y.role === 'dialog' && !!a11y.label && a11y.unnamed === 0 && a11y.unlabelled === 0 && /faces/.test(a11y.canvasLabel), JSON.stringify(a11y));
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(400);
  check('Escape closes the view', !(await evaluate(`!!document.querySelector('.dialog.model3d')`)));

  // The second model's view, and its lines where it has them.
  await evaluate(`(() => { const b = [...document.querySelectorAll('[data-testid=models-3d] button')].find((x) => (x.getAttribute('aria-label') ?? '').includes(${JSON.stringify(labelOf(secondModel))})); if (!b) throw new Error('No view button for the second model'); b.click(); })()`);
  const infoB = await facesShown(summaryB.faces);
  check('the second model opens with its faces counted', infoB.includes(`Faces${summaryB.faces}`), infoB);
  if (summaryB.segments) {
    check('the view counts its lines', infoB.includes(`Lines${summaryB.segments}`), infoB);
    const q = await evaluate(PIXELS);
    const leanB = leans(geometryB);
    check('its lines are drawn in their colors', q.model > 200 && (!leanB.red || q.red > 20) && (!leanB.blue || q.blue > 20), `${q.model} pixels, red ${q.red}, blue ${q.blue}`);
    const shotB = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(work, 'model3d-lines.png'), Buffer.from(shotB.result.data, 'base64'));
  }
  await evaluate(`[...document.querySelectorAll('.dialog.model3d button')].find((b) => b.getAttribute('aria-label') === 'Close').click()`);
  await sleep(300);
  check('no errors in the page', errors.length === 0, errors.join(' | '));
  ws.close();
} catch (e) {
  check('the run finished', false, e.stack ?? e.message);
} finally {
  child.kill();
  await sleep(500);
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {
    /* still in use */
  }
}
const passed = checks.filter(Boolean).length;
console.log(`${passed} of ${checks.length} passed; screenshots in ${work}`);
process.exit(passed === checks.length ? 0 : 1);
