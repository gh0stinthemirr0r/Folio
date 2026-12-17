// Runs axe-core, the independent accessibility checker, over the running app in real Electron: the start page,
// an open document, every tool group, the side panels and the dialogs. Needs a build, and axe.min.js from the
// axe-core package, which is not a dependency of Folio.
// Usage: node tools/a11y-scan.mjs <axe.min.js> [report.json]
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const app = join(root, 'apps', 'desktop');
const exe = join(root, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
const axeSource = readFileSync(process.argv[2], 'utf8');
const sample = join(root, 'apps', 'desktop', 'public', 'test', 'sample.pdf');
const port = 9347;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const envBase = { ...process.env };
delete envBase.ELECTRON_RUN_AS_NODE;
const profile = mkdtempSync(join(tmpdir(), 'folio-a11y-'));
const child = spawn(exe, [app, `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], { env: envBase, stdio: 'ignore' });

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const waiting = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) {
      waiting.get(m.id)(m);
      waiting.delete(m.id);
    }
  });
  const send = (method, params = {}) => new Promise((r) => {
    const n = ++id;
    waiting.set(n, r);
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? JSON.stringify(r.result.exceptionDetails));
    return r.result.result.value;
  };
  return { ws, send, evaluate };
}

const report = [];
let code = 0;
try {
  let first;
  for (let i = 0; i < 60 && !first; i++) {
    first = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l) => l.find((t) => t.type === 'page' && t.url.startsWith('folio://')), () => undefined);
    if (!first) await sleep(500);
  }
  if (!first) throw new Error('The app did not start');
  const { ws, send, evaluate } = await connect(first.webSocketDebuggerUrl);
  await send('Runtime.enable');
  await send('Page.enable');
  await sleep(2000);
  await send('Page.addScriptToEvaluateOnNewDocument', { source: axeSource });
  await evaluate(axeSource);

  const scan = async (name) => {
    // PDF.js labels page landmarks during rendering. Wait for them to settle on slower machines.
    for (let i = 0; i < 75 && (await evaluate(`!!document.querySelector('.page.loading')`)); i++) await sleep(200);
    const found = await evaluate(`axe.run(document, { resultTypes: ['violations', 'incomplete'], runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] }).then((r) => ({
      violations: r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.slice(0, 6).map((n) => ({ target: n.target.join(' '), html: n.html.slice(0, 160), why: n.failureSummary?.slice(0, 200) })), count: v.nodes.length })),
      unsure: r.incomplete.map((v) => ({ id: v.id, count: v.nodes.length, nodes: v.nodes.slice(0, 8).map((n) => ({ target: n.target.join(' '), html: n.html.slice(0, 120), why: (n.any?.[0]?.message ?? n.failureSummary ?? '').slice(0, 140) })) })),
    }))`);
    report.push({ name, ...found });
    console.log(`${name}: ${found.violations.length ? found.violations.map((v) => `${v.id}(${v.impact}, ${v.count})`).join(', ') : 'no violations'}${found.unsure.length ? `; to look at: ${found.unsure.map((v) => `${v.id}(${v.count})`).join(', ')}` : ''}`);
  };

  await scan('start page');

  const drop = async (file, name) => {
    await evaluate(`(() => { const b = Uint8Array.from(atob(${JSON.stringify(readFileSync(file).toString('base64'))}), (c) => c.charCodeAt(0)); const dt = new DataTransfer(); dt.items.add(new File([b], ${JSON.stringify(name)}, { type: 'application/pdf' })); window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); })()`);
    for (let i = 0; i < 75; i++) {
      if (await evaluate(`document.querySelector('.doc-tab.on .name')?.title === ${JSON.stringify(name)} && !!document.querySelector('.pdfViewer .page canvas')`)) return;
      await sleep(200);
    }
    throw new Error(`Did not open ${name}`);
  };
  await drop(sample, 'sample.pdf');
  await scan('open document');

  const rail = await evaluate(`[...document.querySelectorAll('.rail button')].map((b) => b.textContent)`);
  for (const name of rail) {
    await evaluate(`[...document.querySelectorAll('.rail button')].find((b) => b.textContent === ${JSON.stringify(name)}).click()`);
    await sleep(900);
    await scan(`tools: ${name}`);
    // The first generated form of the group, where it has one.
    const opened = await evaluate(`(() => { const b = document.querySelector('.command-list li button'); if (!b) return false; b.click(); return true; })()`);
    if (opened) {
      await sleep(500);
      await scan(`form in ${name}`);
      await evaluate(`document.querySelector('.back')?.click()`);
      await sleep(200);
    }
  }
  await evaluate(`[...document.querySelectorAll('.rail button')][0].click()`);
  await sleep(300);

  const panels = await evaluate(`[...document.querySelectorAll('[aria-label="Side panels"] button')].map((b) => b.getAttribute('aria-label') ?? b.title ?? b.textContent)`);
  for (const name of panels) {
    await evaluate(`[...document.querySelectorAll('[aria-label="Side panels"] button')].find((b) => (b.getAttribute('aria-label') ?? b.title ?? b.textContent) === ${JSON.stringify(name)}).click()`);
    await sleep(800);
    await scan(`panel: ${name}`);
  }

  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'k', code: 'KeyK', modifiers: 2, windowsVirtualKeyCode: 75 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'k', code: 'KeyK', modifiers: 2, windowsVirtualKeyCode: 75 });
  await sleep(500);
  await scan('command palette');
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(300);
  const prefs = await evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((x) => (x.getAttribute('aria-label') ?? x.title ?? '').startsWith('Preferences')); if (!b) return false; b.click(); return true; })()`);
  if (prefs) {
    await sleep(600);
    await scan('preferences');
  }
  // What only shows when asked for.
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await evaluate(`(() => { const b = [...document.querySelectorAll('.dialog button')].find((x) => x.textContent === 'Done'); if (b) b.click(); })()`);
  await sleep(300);
  const railGroup = async (name) => {
    await evaluate(`(() => { const b = [...document.querySelectorAll('.rail button')].find((x) => x.textContent === ${JSON.stringify(name)}); if (b.getAttribute('aria-pressed') !== 'true') b.click(); })()`);
    await sleep(700);
  };
  const press = (selector, label) => evaluate(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(`${selector} button`)})].find((x) => (x.getAttribute('aria-label') ?? x.textContent).trim().startsWith(${JSON.stringify(label)})); if (!b) throw new Error('No button: ' + ${JSON.stringify(label)}); b.click(); })()`);
  // Printing straight to a printer, with what the printer can do.
  await evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((x) => (x.getAttribute('aria-label') ?? x.textContent).trim() === 'Print'); if (b) b.click(); })()`);
  for (let i = 0; i < 40 && !(await evaluate(`!!document.querySelector('[role=dialog][aria-label=Print]')`)); i++) await sleep(250);
  await sleep(1500);
  await scan('printing');
  await evaluate(`[...document.querySelectorAll('[aria-label=Print] button')].find((b) => b.textContent === 'Cancel')?.click()`);
  await sleep(300);
  await railGroup('Convert');
  await press('.tool-body', 'Create PDF from a screen capture');
  for (let i = 0; i < 40 && !(await evaluate(`!!document.querySelector('.capture-sources li')`)); i++) await sleep(250);
  await scan('choosing what to capture');
  await press('.dialog.capture', 'Cancel');
  await sleep(200);
  await railGroup('Standards');
  await press('[data-testid=preflight-profiles]', 'New profile');
  await sleep(200);
  await press('.profile-editor', 'Add check');
  await sleep(200);
  await scan('writing a preflight profile');
  await press('.profile-editor', 'Cancel');
  await sleep(200);
  await railGroup('Edit');
  await press('.tool-body', 'Check this document');
  await sleep(1500);
  await scan('checking spelling');
  const folio = (...args) => execFileSync(process.execPath, [join(root, 'packages', 'cli', 'dist', 'folio.mjs'), ...args], { stdio: 'ignore' });
  const folder = mkdtempSync(join(tmpdir(), 'folio-a11y-files-'));
  folio('portfolio', 'add', sample, '--file', sample, '--file-name', 'inner.pdf', '--folder', 'Reports', '-o', join(folder, 'one.pdf'));
  folio('portfolio', 'view', join(folder, 'one.pdf'), '--view', 'T', '--theme', 'Slate', '-o', join(folder, 'portfolio.pdf'));
  await drop(join(folder, 'portfolio.pdf'), 'portfolio.pdf');
  await railGroup('Portfolio');
  await sleep(600);
  await scan('a portfolio as tiles');
  await press('[data-testid=portfolio-view] [role=group]', 'List');
  await sleep(200);
  await scan('a portfolio as a list');
  await press('[data-testid=portfolio-view] [role=group]', 'Full view');
  await sleep(200);
  await scan('a portfolio in full view');
  await evaluate(`document.querySelector('.scrim')?.click()`);
  await sleep(300);
  // A document with a 3D model, its list in the Edit tools, and the 3D view, before and while measuring.
  const blank = join(folder, 'blank.pdf');
  writeFileSync(join(folder, 'page.txt'), 'A page for a model.\n');
  folio('create', 'from-file', '--file', join(folder, 'page.txt'), '--file-name', 'page.txt', '-o', blank);
  folio('media', 'add3d', blank, '--file', join(root, 'packages', 'commands', 'test', 'fixtures', 'u3d', 'color_sphere2.u3d'), '--page', '1', '--rect', '72,300,540,700', '--title', 'Colored sphere', '-o', join(folder, 'model.pdf'));
  await drop(join(folder, 'model.pdf'), 'model.pdf');
  await railGroup('Edit');
  await sleep(1200);
  await scan('tools: Edit, with a 3D model');
  await press('[data-testid=models-3d]', 'View in 3D');
  for (let i = 0; i < 40 && !(await evaluate(`/Faces/.test(document.querySelector('[data-testid=model3d-info]')?.textContent ?? '')`)); i++) await sleep(250);
  await scan('a 3D model');
  await press('.model3d-tools', 'Measure distance');
  await sleep(200);
  await scan('measuring on a 3D model');
  await press('.dialog.model3d', 'Close');
  await sleep(200);
  // A PRC model with lines and no faces, whose view counts its lines.
  folio('media', 'add3d', blank, '--file', join(root, 'packages', 'commands', 'test', 'fixtures', 'prc', 'wires.prc'), '--page', '1', '--rect', '72,300,540,700', '--title', 'Lines', '-o', join(folder, 'lines.pdf'));
  await drop(join(folder, 'lines.pdf'), 'lines.pdf');
  await railGroup('Edit');
  await sleep(1200);
  await press('[data-testid=models-3d]', 'View in 3D');
  for (let i = 0; i < 40 && !(await evaluate(`/Lines/.test(document.querySelector('[data-testid=model3d-info]')?.textContent ?? '')`)); i++) await sleep(250);
  await scan('a PRC model with lines');
  await press('.dialog.model3d', 'Close');
  await sleep(200);
  // A PRC model cut short, which still draws a part: the view warns that shapes may be missing, and lists what it could not read.
  writeFileSync(join(folder, 'cut.prc'), readFileSync(join(root, 'packages', 'commands', 'test', 'fixtures', 'prc', 'groups.prc')).subarray(0, 537));
  folio('media', 'add3d', blank, '--file', join(folder, 'cut.prc'), '--page', '1', '--rect', '72,300,540,700', '--title', 'Cut short', '-o', join(folder, 'cut.pdf'));
  await drop(join(folder, 'cut.pdf'), 'cut.pdf');
  await railGroup('Edit');
  await sleep(1200);
  await press('[data-testid=models-3d]', 'View in 3D');
  for (let i = 0; i < 40 && !(await evaluate(`!!document.querySelector('.model3d-notes')`)); i++) await sleep(250);
  await evaluate(`document.querySelector('.model3d-notes summary').click()`);
  await sleep(200);
  await scan('a PRC model read only in part, with what was not read listed');
  await press('.dialog.model3d', 'Close');
  await sleep(200);
  rmSync(folder, { recursive: true, force: true });
  const serious = report.flatMap((r) => r.violations).filter((v) => v.impact === 'critical' || v.impact === 'serious');
  console.log(`${report.length} views, ${report.reduce((n, r) => n + r.violations.length, 0)} violations, of which ${serious.length} serious or critical`);
  code = serious.length ? 1 : 0;
  ws.close();
} catch (e) {
  console.log(`The scan did not finish: ${e.message}`);
  code = 2;
} finally {
  if (process.argv[3]) writeFileSync(process.argv[3], JSON.stringify(report, null, 1));
  child.kill();
  await sleep(800);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
process.exit(code);
