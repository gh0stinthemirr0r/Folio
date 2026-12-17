// The ways of looking at a document, the debugger, printing, and what arrives from outside, driven in
// real Electron over the debugging protocol. Needs a build. Usage: node tools/electron-view-smoke.mjs <work folder>
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const app = join(root, 'apps', 'desktop');
const exe = join(root, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
const cli = join(root, 'packages', 'cli', 'dist', 'folio.mjs');
const port = 9344;
const work = process.argv[2] ? resolve(process.argv[2]) : mkdtempSync(join(tmpdir(), 'folio-view-'));
mkdirSync(work, { recursive: true });
const folio = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const sample = join(root, 'apps', 'desktop', 'public', 'test', 'sample.pdf');

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `: ${String(detail).slice(0, 200)}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- drawing for Explorer, with no window at all
const envBase = { ...process.env };
delete envBase.ELECTRON_RUN_AS_NODE;
{
  const profile = mkdtempSync(join(tmpdir(), 'folio-render-'));
  const out = join(work, 'rendered.png');
  rmSync(out, { force: true });
  const r = spawnSync(exe, [app, `--user-data-dir=${profile}`, '--folio-render', sample, out, '128', '1'], { env: envBase, timeout: 40000 });
  check('drawing one page for Explorer finishes', r.status === 0, `exit ${r.status}`);
  const png = existsSync(out) ? readFileSync(out) : Buffer.alloc(0);
  check('and writes a picture of the size asked for', png.length > 100 && Math.max(png.readUInt32BE(16), png.readUInt32BE(20)) === 128, png.length ? `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}` : 'nothing');
  const bad = spawnSync(exe, [app, `--user-data-dir=${profile}`, '--folio-render', join(work, 'no-such.pdf'), out, '128', '1'], { env: envBase, timeout: 40000 });
  check('a file that cannot be read fails, without hanging', bad.status !== 0 && bad.status !== null, `exit ${bad.status}`);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}

// ---------------------------------------------------------------- documents to look at
const blank = join(work, 'pages.pdf');
folio('create', 'blank', '--pages', '14', '-o', blank);
const styles = ['Split', 'Blinds', 'Box', 'Wipe', 'Dissolve', 'Glitter', 'Fly', 'Push', 'Cover', 'Uncover', 'Fade', 'R'];
let staged = blank;
styles.forEach((style, i) => {
  const next = join(work, `pages-${i}.pdf`);
  folio('pages', 'transition', staged, '--pages', String(i + 2), '--style', style, '--duration', '0.15', ...(style === 'Split' ? ['--dimension', 'V', '--motion', 'O'] : []), ...(style === 'Wipe' ? ['--direction', '90'] : []), '-o', next);
  staged = next;
});
const tagged = join(work, 'tagged.pdf');
folio('a11y', 'autotag', sample, '--language', 'en-US', '-o', tagged);

const printFolder = join(work, 'print-folder');
const printedFile = join(work, 'printed-by-driver.pdf');
mkdirSync(printFolder, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), 'folio-electron-'));
// Started with a file, as opening a PDF from Explorer does.
// The viewer draws page overlays on animation frames. Keep those frames going when
// another smoke test opens its own window above this one.
const child = spawn(exe, [app, '--disable-backgrounding-occluded-windows', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, sample], { env: { ...envBase, FOLIO_PRINT_FOLDER: printFolder, FOLIO_PRINT_TO: printedFile }, stdio: 'ignore' });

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
  const send = (method, params = {}) => new Promise((r) => {
    const n = ++id;
    waiting.set(n, r);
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

try {
  let first;
  for (let i = 0; i < 60 && !first; i++) {
    first = await pageList().then((l) => l[0], () => undefined);
    if (!first) await sleep(500);
  }
  if (!first) throw new Error('The app did not start');
  const { ws, send, evaluate, errors } = await connect(first.webSocketDebuggerUrl);
  await sleep(1500);
  const drop = (file, name) => evaluate(`(() => { const b = Uint8Array.from(atob(${JSON.stringify(readFileSync(file).toString('base64'))}), (c) => c.charCodeAt(0)); const dt = new DataTransfer(); dt.items.add(new File([b], ${JSON.stringify(name)}, { type: 'application/pdf' })); window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); })()`);
  const button = (label) => `[...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent ?? '').trim() === ${JSON.stringify(label)})`;
  const click = (label) => evaluate(`(() => { const b = ${button(label)}; if (!b) throw new Error('No button: ' + ${JSON.stringify(label)}); b.click(); })()`);
  const mouse = async (type, x, y, buttons = 0) => send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1 });
  const centerOf = (selector) => evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);

  await sleep(3000);
  check('a file given when starting opens', await evaluate(`!!document.querySelector('.page canvas')`));

  // The loupe.
  await click('Loupe');
  await sleep(200);
  const [cx, cy] = await centerOf('.page canvas');
  await mouse('mouseMoved', cx, cy);
  await sleep(200);
  const lens = await evaluate(`(() => { const c = document.querySelector('.loupe'); if (!c) return null; const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; const seen = new Set(); for (let i = 0; i < d.length; i += 4000) seen.add(d[i] + ',' + d[i + 1] + ',' + d[i + 2]); return { left: c.style.left, colors: seen.size }; })()`);
  check('the loupe follows the pointer, showing the page', lens && lens.left !== '' && lens.colors >= 1, JSON.stringify(lens));
  await click('Loupe');
  check('and goes away', !(await evaluate(`!!document.querySelector('.loupe')`)));

  // Zooming by dragging.
  const zoomLabel = () => evaluate(`document.querySelector('.zoom').textContent`);
  const before = await zoomLabel();
  await click('Drag to zoom');
  await sleep(150);
  await mouse('mouseMoved', cx, cy);
  await mouse('mousePressed', cx, cy, 1);
  await mouse('mouseMoved', cx, cy - 120, 1);
  await mouse('mouseReleased', cx, cy - 120);
  await sleep(500);
  await click('Drag to zoom');
  const after = await zoomLabel();
  check('dragging up zooms in', parseInt(after, 10) > parseInt(before, 10), `${before} to ${after}`);

  // The small map of the page.
  await click('Pan and zoom window');
  await sleep(800);
  const map = await evaluate(`(() => { const c = document.querySelector('.pan-map canvas'); const b = document.querySelector('.pan-box'); return { w: c?.width, boxWidth: parseFloat(b?.style.width ?? '0'), }; })()`);
  check('the pan and zoom window shows the page and the view', map.w > 10 && map.boxWidth > 0, JSON.stringify(map));
  const scrolled = () => evaluate(`document.querySelector('.viewer-scroll').scrollTop`);
  const top0 = await scrolled();
  const mapBox = await evaluate(`(() => { const r = document.querySelector('.pan-map canvas').getBoundingClientRect(); return [r.left + r.width / 2, r.bottom - 3]; })()`);
  await mouse('mouseMoved', mapBox[0], mapBox[1]);
  await mouse('mousePressed', mapBox[0], mapBox[1], 1);
  await mouse('mouseReleased', mapBox[0], mapBox[1]);
  await sleep(300);
  check('clicking on it moves the view', (await scrolled()) !== top0, `${top0} to ${await scrolled()}`);
  await click('Pan and zoom window');
  await evaluate(`document.querySelector('button[aria-label="Fit page width"]').click()`);
  await sleep(600);
  await evaluate(`document.querySelector('.viewer-scroll').scrollTop = 0`);
  await sleep(600);

  // Rulers and snapping to a guide.
  await click('Show rulers');
  for (let i = 0; i < 75 && !(await evaluate(`!!document.querySelector('.page[data-page-number="1"] .ruler.corner')`)); i++) await sleep(200);
  if (!(await evaluate(`!!document.querySelector('.page[data-page-number="1"] .ruler.corner')`))) {
    const state = await evaluate(`({
      visibility: document.visibilityState, zoom: document.querySelector('.zoom')?.textContent,
      pressed: document.querySelector('[aria-label="Show rulers"]')?.getAttribute('aria-pressed'),
      page: document.querySelector('.page')?.className, overlays: document.querySelectorAll('.folio-overlay').length
    })`);
    throw new Error(`The first page ruler did not appear. ${JSON.stringify(state)}`);
  }
  check('rulers show their unit', (await evaluate(`document.querySelector('.ruler.corner').textContent`)) === 'in');
  await evaluate(`document.querySelector('.ruler.corner').click()`);
  await sleep(100);
  check('the unit can be changed', (await evaluate(`document.querySelector('.ruler.corner').textContent`)) === 'cm');
  const rulerBox = await evaluate(`(() => { const r = document.querySelector('.ruler.across').getBoundingClientRect(); return [r.left, r.top + 5, r.width]; })()`);
  const guideX = rulerBox[0] + rulerBox[2] * 0.4;
  await mouse('mouseMoved', guideX, rulerBox[1]);
  await mouse('mousePressed', guideX, rulerBox[1], 1);
  await mouse('mouseReleased', guideX, rulerBox[1]);
  await sleep(200);
  check('clicking a ruler adds a guide', (await evaluate(`document.querySelectorAll('.page[data-page-number="1"] .guide.x').length`)) === 1);
  await evaluate(`[...document.querySelectorAll('.rail button')].find((b) => b.textContent.includes('Comment')).click()`);
  await sleep(300);
  await evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Rectangle' || b.getAttribute('aria-label') === 'Rectangle').click()`);
  await sleep(200);
  const pageBox = await evaluate(`(() => { const r = document.querySelector('.page').getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; })()`);
  // Opening the tools can move the page, so the guide is found again.
  const guideNow = () => evaluate(`document.querySelector('.page[data-page-number="1"] .guide.x').getBoundingClientRect().left`);
  const startX = (await guideNow()) + 4;
  const startY = pageBox[1] + pageBox[3] * 0.5;
  await mouse('mouseMoved', startX, startY);
  await mouse('mousePressed', startX, startY, 1);
  await mouse('mouseMoved', startX + 60, startY + 40, 1);
  await mouse('mouseReleased', startX + 60, startY + 40);
  await sleep(2500);
  // Look for the first vertical crimson (#d7263d) stroke across the whole canvas.
  // Individual antialiased glyph pixels can be red, but do not span the middle of the rectangle.
  const leftEdge = await evaluate(`(() => {
    const c = document.querySelector('.page[data-page-number="1"] canvas');
    const box = c.getBoundingClientRect();
    const ratio = c.width / box.width;
    const y = Math.round((${startY + 12} - box.top) * c.height / box.height);
    const rows = Math.max(1, Math.round(16 * c.height / box.height));
    const d = c.getContext('2d').getImageData(0, y, c.width, rows).data;
    for (let x = 0; x < c.width; x++) {
      let hits = 0;
      for (let r = 0; r < rows; r++) {
        const i = (x + c.width * r) * 4;
        if (d[i] - d[i + 1] > 40 && d[i + 2] > d[i + 1]) hits++;
      }
      if (hits >= rows * 0.85) return box.left + x / ratio;
    }
    return null;
  })()`);
  const guideAfter = await guideNow();
  check('what is drawn near a guide lands on it', leftEdge !== null && Math.abs(leftEdge - guideAfter) < 2.5, `guide ${guideAfter}, pressed at ${startX}, edge ${leftEdge}`);
  await evaluate(`document.querySelector('.guide.x').click()`);
  await click('Show rulers');
  await evaluate(`(() => { const b = [...document.querySelectorAll('.rail button')].find((x) => x.textContent.includes('Comment')); b.click(); })()`);

  // Printing, straight to the printer's driver: Microsoft Print to PDF, which every Windows has, writing to a file.
  await click('Print');
  await sleep(300);
  check('printing starts with its options', await evaluate(`!!document.querySelector('[role=dialog][aria-label=Print]')`));
  await evaluate(`[...document.querySelectorAll('[aria-label=Print] button')].find((b) => b.textContent === 'Cancel').click()`);
  await sleep(100);
  check('and can be cancelled', !(await evaluate(`!!document.querySelector('[role=dialog][aria-label=Print]')`)));

  await drop(staged, 'transitions.pdf');
  await sleep(3500);
  const setSelect = (label, value) => evaluate(`(() => { const el = document.querySelector('[aria-label=Print] select[aria-label=${JSON.stringify(label)}]'); if (!el) throw new Error('No select ' + ${JSON.stringify(label)}); const proto = Object.getPrototypeOf(el); Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const hint = async (want) => {
    for (let i = 0; i < 60; i++) {
      const t = await evaluate(`document.querySelector('[aria-label=Print] [aria-live]')?.textContent ?? ''`);
      if (want.test(t)) return t;
      await sleep(200);
    }
    return evaluate(`document.querySelector('[aria-label=Print] [aria-live]')?.textContent ?? ''`);
  };
  await click('Print');
  let printers = '';
  for (let i = 0; i < 60 && !/Microsoft Print to PDF/.test(printers); i++) {
    await sleep(250);
    printers = await evaluate(`[...document.querySelectorAll('[aria-label=Print] select[aria-label=Printer] option')].map((o) => o.textContent).join('|')`);
  }
  check('the printers on this machine are listed, from their drivers', /Microsoft Print to PDF/.test(printers), printers);
  await setSelect('Printer', 'Microsoft Print to PDF');
  let papers = '';
  for (let i = 0; i < 60 && !/Letter/.test(papers); i++) {
    await sleep(250);
    papers = await evaluate(`[...document.querySelectorAll('[aria-label=Print] select[aria-label=Paper] option')].map((o) => o.textContent).join('|')`);
  }
  check("the printer's own paper sizes are offered", /Letter/.test(papers) && /A4/.test(papers), papers.slice(0, 120));
  check('each page makes a sheet', /^14 sheets/.test(await hint(/^14 sheets/)), await hint(/^14 sheets/));
  await setSelect('On each sheet', 'multiple');
  await sleep(100);
  await setSelect('Pages a sheet', '4');
  check('four to a sheet gives fewer sheets', /^4 sheets/.test(await hint(/^4 sheets/)), await hint(/^4 sheets/));
  await setSelect('On each sheet', 'booklet');
  const bookletHint = await hint(/both sides/);
  check('a booklet folds four pages to a sheet, printed on both sides', /^8 sides, on 4 sheets printed on both sides/.test(bookletHint), bookletHint);
  await evaluate(`[...document.querySelectorAll('[aria-label=Print] button')].find((b) => b.textContent === 'Cancel').click()`);
  await sleep(200);
  // A document with words in it goes to the driver, and its output is read back.
  await drop(sample, 'letter.pdf');
  await sleep(3000);
  await click('Print');
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    if (/Letter/.test(await evaluate(`[...document.querySelectorAll('[aria-label=Print] select[aria-label=Paper] option')].map((o) => o.textContent).join('|')`))) break;
  }
  await setSelect('Printer', 'Microsoft Print to PDF');
  await sleep(500);
  // Write the printer's output to a file, which the test names through the environment, so no dialog asks.
  await evaluate(`(() => { const d = [...document.querySelectorAll('[aria-label=Print] details')].find((x) => x.querySelector('summary')?.textContent.includes("printer's own")); d.open = true; const box = [...d.querySelectorAll('label')].find((l) => l.textContent.includes('Write the printer')).querySelector('input'); box.click(); })()`);
  await sleep(100);
  rmSync(printedFile, { force: true });
  await evaluate(`[...document.querySelectorAll('[aria-label=Print] button')].find((b) => b.textContent === 'Print').click()`);
  // The job is done when Folio says it was sent, which is when the driver says it finished.
  let sent = '';
  for (let i = 0; i < 480 && !/Sent \d+ sheets? to/.test(sent); i++) {
    await sleep(250);
    sent = await evaluate(`[...document.querySelectorAll('.toast, [role=status], [role=alert]')].map((t) => t.textContent).join(' | ')`);
  }
  check('Folio says when the printer has the job', /Sent \d+ sheets? to Microsoft Print to PDF/.test(sent), sent.slice(0, 200));
  for (let i = 0; i < 40 && !(existsSync(printedFile) && statSync(printedFile).size > 0); i++) await sleep(250);
  check('the printer driver wrote the job', existsSync(printedFile) && statSync(printedFile).size > 1000, existsSync(printedFile) ? `${statSync(printedFile).size} bytes` : 'no file');
  if (existsSync(printedFile)) {
    // pdf.js reads what Microsoft's driver wrote: as many pages, Letter size, and the words there as words.
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const printed = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(printedFile)), useSystemFonts: false }).promise;
    const original = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(sample)), useSystemFonts: false }).promise;
    const words = async (doc) => {
      const out = [];
      for (let i = 1; i <= doc.numPages; i++) out.push(...(await (await doc.getPage(i)).getTextContent()).items.map((t) => t.str).join(' ').split(/\s+/).filter(Boolean));
      return out;
    };
    const a = await words(original);
    const b = await words(printed);
    const view = (await printed.getPage(1)).view;
    check('every page reached the driver, on Letter paper', printed.numPages === original.numPages && Math.round(view[2]) === 612 && Math.round(view[3]) === 792, `${printed.numPages} of ${original.numPages}, ${view}`);
    const left = new Map();
    for (const w of a) left.set(w, (left.get(w) ?? 0) + 1);
    let shared = 0;
    for (const w of b) if (left.get(w)) { left.set(w, left.get(w) - 1); shared++; }
    check('and its text came out as text, not pictures', a.length > 20 && shared / a.length > 0.98, `${shared} of ${a.length} words`);
  }
  await sleep(500);
  // Back to the document the rest of the checks work on.
  await evaluate(`document.querySelector('button[aria-label="Close letter.pdf"]')?.click()`);
  await sleep(800);

  // Every transition, in true full screen.
  const box = await evaluate(`(() => { const r = ${button('Present in full screen')}.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  await mouse('mouseMoved', box[0], box[1]);
  await mouse('mousePressed', box[0], box[1], 1);
  await mouse('mouseReleased', box[0], box[1]);
  await sleep(1500);
  check('presenting opens', await evaluate(`!!document.querySelector('.presentation')`));
  check('in true full screen', await evaluate(`!!document.fullscreenElement`));
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home' }))`);
  await sleep(500);
  errors.length = 0;
  let clean = 0;
  for (const style of styles) {
    await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))`);
    await sleep(120);
    const during = await evaluate(`document.querySelectorAll('.presentation-stage canvas').length`);
    await sleep(700);
    const settled = await evaluate(`document.querySelectorAll('.presentation-stage canvas').length`);
    if (settled === 1) clean++;
    else console.log(`  ${style}: ${during} during, ${settled} after`);
  }
  check(`all ${styles.length} transition styles finish with one page showing`, clean === styles.length, `${clean} of ${styles.length}`);
  check('none of them raised an error', errors.length === 0, errors[0]);
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  await sleep(600);
  check('and leaving full screen closes it', !(await evaluate(`!!document.querySelector('.presentation')`)));

  // The debugger.
  await evaluate(`[...document.querySelectorAll('.rail button')].find((b) => b.textContent.includes('Automate')).click()`);
  await sleep(400);
  await evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Open the debugger')).click()`);
  await sleep(300);
  const debugClick = (title) => evaluate(`[...document.querySelectorAll('.debug-bar button')].find((b) => b.textContent.trim().startsWith(${JSON.stringify(title)})).click()`);
  await debugClick('Run');
  await sleep(1500);
  const where = () => evaluate(`document.querySelector('.debug-source li.current .gutter')?.textContent`);
  const vars = () => evaluate(`Object.fromEntries([...document.querySelectorAll('.debug-values')][0].querySelectorAll('div').values().map((d) => [d.querySelector('dt').textContent, d.querySelector('dd').textContent]))`);
  check('the debugger runs to the first statement', (await where()) === '1', await where());
  await debugClick('Over');
  await sleep(50);
  check('stepping over moves on', (await where()) === '2', await where());
  await debugClick('Over');
  await sleep(50);
  const inLoop = await vars();
  check('and shows the variables', inLoop.total === '0', JSON.stringify(inLoop));
  await debugClick('Into');
  await sleep(50);
  check('stepping into enters the function', (await where()) === '6' && (await evaluate(`document.querySelector('.debug-list').textContent`)).includes('add'), await where());
  await debugClick('Out');
  await sleep(50);
  check('stepping out returns from it', ['3'].includes(await where()), await where());
  await debugClick('Back');
  await sleep(50);
  check('and it can step back', (await where()) === '6', await where());
  await evaluate(`[...document.querySelectorAll('.gutter')][7].click()`);
  await debugClick('Continue');
  await sleep(50);
  check('continuing stops at a breakpoint', (await where()) === '8', await where());
  await evaluate(`(() => { const i = document.querySelector('[aria-label="Expression to watch"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'total * 2'); i.dispatchEvent(new Event('input', { bubbles: true })); i.closest('form').requestSubmit(); })()`);
  await sleep(1500);
  const watch = await evaluate(`[...document.querySelectorAll('.debug-values')][1].textContent`);
  check('a watch shows its value at this step, keeping the place', watch.includes('12') && (await where()) === '8', watch);
  await evaluate(`document.querySelector('.debugger button[aria-label="Close"]').click()`);

  // Another window.
  await evaluate(`(() => { const b = ${button('New window')}; b.click(); })()`);
  await sleep(4000);
  const windows = await pageList();
  check('a new window opens', windows.length === 2, windows.length);
  const second = windows.find((w) => w.id !== first.id);
  if (second) {
    const other = await connect(second.webSocketDebuggerUrl);
    await sleep(2500);
    check('showing the same document', await other.evaluate(`!!document.querySelector('.page canvas') && document.body.textContent.includes('transitions')`), await other.evaluate(`document.body.textContent.slice(0, 120)`));
    other.ws.close();
    await fetch(`http://127.0.0.1:${port}/json/close/${second.id}`);
    await sleep(500);
  }

  // Printing to the "Folio PDF" printer arrives as a file in a folder.
  const tabs = () => evaluate(`document.querySelectorAll('button[aria-label^="Close "]').length`);
  const tabsBefore = await tabs();
  copyFileSync(sample, join(printFolder, 'incoming.pdf'));
  await sleep(4500);
  check('a printed file opens by itself', (await tabs()) === tabsBefore + 1, `${tabsBefore} to ${await tabs()}`);
  check('and leaves the folder', readdirSync(printFolder).length === 0, readdirSync(printFolder).join());

  // The reading order on the page.
  await drop(tagged, 'tagged.pdf');
  await sleep(3500);
  await evaluate(`[...document.querySelectorAll('button')].find((b) => /^Tags$/.test(b.getAttribute('aria-label') ?? b.title ?? b.textContent ?? '')).click()`);
  await sleep(800);
  await evaluate(`document.querySelector('.reading-order input').click()`);
  await sleep(1500);
  const boxes = await evaluate(`document.querySelectorAll('.page[data-page-number="1"] .order-box').length`);
  const rows = await evaluate(`document.querySelectorAll('.reading-order li').length`);
  check('the reading order shows on the page and in the panel', boxes > 0 && boxes === rows, `${boxes} boxes, ${rows} rows`);
  check('the first box is numbered 1', (await evaluate(`document.querySelector('.order-box span').textContent`)) === '1');
  ws.close();
} catch (e) {
  check('the run finished', false, e.message);
} finally {
  child.kill();
  await sleep(800);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
const failed = checks.filter((c) => !c).length;
console.log(`${checks.length - failed} of ${checks.length} checks passed`);
process.exit(failed ? 1 : 0);

void statSync;
