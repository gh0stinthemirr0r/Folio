// Article reading, portfolios, map locations, spoken comments, tool sets, security policies and saving speech as
// sound, driven in real Electron over the debugging protocol, with a fake microphone. Needs a build.
// Usage: node tools/electron-extras-smoke.mjs <work folder>
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const app = join(root, 'apps', 'desktop');
const exe = join(root, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
const cli = join(root, 'packages', 'cli', 'dist', 'folio.mjs');
const port = 9346;
const work = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'folio-extras-'));
mkdirSync(work, { recursive: true });
const folio = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const sample = join(root, 'apps', 'desktop', 'public', 'test', 'sample.pdf');

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `: ${String(detail).slice(0, 200)}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- documents to look at
const article = join(work, 'article.pdf');
const threadBase = join(work, 'article-base.pdf');
writeFileSync(join(work, 'story.txt'), 'The start of the story, on the first page of it.\n'.repeat(3));
folio('create', 'from-file', '--file', join(work, 'story.txt'), '--file-name', 'story.txt', '-o', threadBase);
folio('threads', 'add', threadBase, '--title', 'The story', '--beads', JSON.stringify([{ pageIndex: 0, rect: { x0: 40, y0: 640, x1: 580, y1: 780 } }, { pageIndex: 0, rect: { x0: 40, y0: 400, x1: 580, y1: 600 } }]), '-o', article);

const portfolio = join(work, 'portfolio.pdf');
folio('portfolio', 'add', sample, '--file', sample, '--file-name', 'inner.pdf', '--folder', 'Reports', '-o', join(work, 'with-file.pdf'));
folio('portfolio', 'view', join(work, 'with-file.pdf'), '--view', 'D', '-o', portfolio);

// A page that is a map, written out by hand since nothing in the app makes one.
const map = join(work, 'map.pdf');
{
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /VP [<< /Type /Viewport /BBox [100 100 500 700] /Name (Test map) /Measure << /Type /Measure /Subtype /GEO /GPTS [40 -80 50 -80 50 -70 40 -70] /LPTS [0 0 0 1 1 1 1 0] /GCS << /Type /GEOGCS /EPSG 4326 >> >> >>] >>',
    '<< /Length 44 >>\nstream\n0.8 0.9 0.8 rg 100 100 400 600 re f\nendstream',
  ];
  let body = '%PDF-1.7\n';
  const offsets = [];
  objects.forEach((o, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const at = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`;
  writeFileSync(map, body, 'latin1');
}

const envBase = { ...process.env };
delete envBase.ELECTRON_RUN_AS_NODE;
const profile = mkdtempSync(join(tmpdir(), 'folio-extras-profile-'));
const child = spawn(exe, [app, `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'], { env: envBase, stdio: 'ignore' });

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
  await sleep(2500);
  const drop = async (file, name) => {
    await evaluate(`(() => { const b = Uint8Array.from(atob(${JSON.stringify(readFileSync(file).toString('base64'))}), (c) => c.charCodeAt(0)); const f = new File([b], ${JSON.stringify(name)}, { type: 'application/pdf' }); const d = new DataTransfer(); d.items.add(f); window.dispatchEvent(new DragEvent('drop', { dataTransfer: d, bubbles: true, cancelable: true })); })()`);
    await sleep(2500);
  };
  const group = async (name) => {
    await evaluate(`(() => { const b = [...document.querySelectorAll('.rail button')].find((x) => x.textContent === ${JSON.stringify(name)}); if (!b) throw new Error('No group ' + ${JSON.stringify(name)}); if (b.getAttribute('aria-pressed') !== 'true') b.click(); })()`);
    await sleep(900);
  };
  const buttonIn = (selector, text) => `[...document.querySelectorAll(${JSON.stringify(`${selector} button`)})].find((b) => (b.getAttribute('aria-label') ?? b.textContent ?? '').trim().startsWith(${JSON.stringify(text)}))`;
  const click = (selector, text) => evaluate(`(() => { const b = ${buttonIn(selector, text)}; if (!b) throw new Error('No button: ' + ${JSON.stringify(text)}); b.click(); })()`);
  const text = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`);
  const setValue = (selector, value) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('No field ' + ${JSON.stringify(selector)}); const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); })()`);

  // ---------------------------------------------------------------- rewriting text where it sits
  const prose = join(work, 'prose.pdf');
  writeFileSync(join(work, 'prose.txt'), `${'These are words that go on for long enough to wrap around on the page more than once, so that they read as one paragraph. '.repeat(3)}\n\nA second paragraph sits below it.\n`);
  folio('create', 'from-file', '--file', join(work, 'prose.txt'), '--file-name', 'prose.txt', '-o', prose);
  await drop(prose, 'prose.pdf');
  await group('Edit');
  await click('.tool-body', 'Edit text and objects');
  await sleep(1500);
  check('text shows as blocks to edit', (await evaluate(`document.querySelectorAll('.edit-box.text').length`)) >= 2);
  await evaluate(`document.querySelector('.edit-box.text').click()`);
  await sleep(500);
  const editor = `document.querySelector('.text-editor [role=textbox]')`;
  check('a block opens as one paragraph, however many lines it had', (await evaluate(`${editor}.children.length`)) === 1 && /once, so that they/.test(await text('.text-editor [role=textbox]')));
  await evaluate(`(() => { const el = ${editor}; const t = el.querySelector('span').firstChild; const r = document.createRange(); r.setStart(t, 0); r.setEnd(t, 5); const s = getSelection(); s.removeAllRanges(); s.addRange(r); })()`);
  await sleep(200);
  await click('.text-bar', 'Bold');
  await evaluate(`(() => { const el = ${editor}; el.focus(); const r = document.createRange(); r.selectNodeContents(el); r.collapse(false); const s = getSelection(); s.removeAllRanges(); s.addRange(r); document.execCommand('insertText', false, ' Added at the end.'); })()`);
  await click('.text-bar', 'Spacing and flow');
  await sleep(200);
  check('spacing and flow are there to set', !!(await evaluate(`!!document.querySelector('.text-bar input[aria-label="Line spacing in points"]')`)));
  writeFileSync(join(work, 'text-editor.png'), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).result.data, 'base64'));
  await evaluate(`${editor}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))`);
  await sleep(3000);
  const onPage = await text('.page .textLayer');
  check('what was typed lands on the page', /Added at the end/.test(onPage), onPage.slice(-120));
  check('and what was selected turned bold', /Bold/i.test(await evaluate(`document.querySelector('.edit-box.text').title`)), await evaluate(`document.querySelector('.edit-box.text').title`));
  check('the other paragraph is still there', /A second paragraph sits below it/.test(onPage));
  await click('.tool-body', 'Edit text and objects');
  await sleep(300);

  // ---------------------------------------------------------------- output preview
  await drop(join(root, 'tools', 'fixtures', 'overprint.pdf'), 'overprint.pdf');
  await group('Print');
  await click('[data-testid=print-tools]', 'Preview inks on this page');
  for (let i = 0; i < 40 && !(await evaluate(`!!document.querySelector('[data-testid=total-ink]')`)); i++) await sleep(300);
  const inkTable = await text('[data-testid=print-tools] .ink-table');
  check('inks show with how much of the page they cover', /Cyan/.test(inkTable) && /Yellow/.test(inkTable) && /%/.test(inkTable), inkTable.slice(0, 120));
  check('total ink shows', /up to 200%/.test(await text('[data-testid=total-ink]')), await text('[data-testid=total-ink]'));
  const pixel = (x, y) => `(() => { const c = document.querySelector('[data-testid=output-layer]'); const k = c.width / 400; return [...c.getContext('2d').getImageData(Math.floor(${x} * k), Math.floor((400 - ${y}) * k), 1, 1).data].slice(0, 3); })()`;
  await sleep(500);
  const over = await evaluate(pixel(200, 300));
  const knocked = await evaluate(pixel(80, 300));
  check('overprinting shows on the page as it will print', over[1] > over[2] + 40 && knocked[2] < 90 && knocked[0] > 200, `${over} and ${knocked}`);
  await evaluate(`document.querySelector('input[aria-label="Show Yellow"]').click()`);
  await sleep(600);
  const noYellow = await evaluate(pixel(200, 300));
  check('and an ink can be hidden', noYellow[2] > 150, String(noYellow));
  await evaluate(`document.querySelector('input[aria-label="Show Yellow"]').click()`);
  await sleep(300);
  await evaluate(`(() => { const c = document.querySelector('[data-testid=output-layer]'); const b = c.getBoundingClientRect(); const at = { clientX: b.left + b.width * 0.5, clientY: b.top + b.height * 0.25, bubbles: true }; c.dispatchEvent(new PointerEvent('pointermove', at)); c.dispatchEvent(new MouseEvent('click', at)); })()`);
  await sleep(1200);
  check('the pointer reads the inks under it', /Cyan 100%.*Yellow 100%.*Total 200%/.test(await text('[data-testid=ink-reading]')), await text('[data-testid=ink-reading]'));
  check('and a click says what is painted there', /overprinting/.test(await text('[data-testid=inspected]')), (await text('[data-testid=inspected]')).slice(0, 200));
  writeFileSync(join(work, 'output-preview.png'), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).result.data, 'base64'));
  await click('[data-testid=print-tools]', 'Preview inks on this page');
  await sleep(300);

  // ---------------------------------------------------------------- following an article
  await drop(article, 'article.pdf');
  await group('Document');
  const articleText = await text('[data-testid=article-reader] .article-text');
  check('an article reads from its boxes', /The start of the story/.test(articleText), articleText);
  check('it starts on the first box of two', /1 \/ 2/.test(await text('[data-testid=article-reader] .row')));
  await click('[data-testid=article-reader]', 'Next box');
  await sleep(500);
  check('and moves to the next', /2 \/ 2/.test(await text('[data-testid=article-reader] .row')));

  // ---------------------------------------------------------------- portfolios
  await drop(portfolio, 'portfolio.pdf');
  await group('Portfolio');
  const inPortfolio = await text('[data-testid=portfolio-view]');
  check('a portfolio lists its files by folder', /Reports/.test(inPortfolio) && /inner\.pdf/.test(inPortfolio), inPortfolio);
  const tabsBefore = await evaluate(`document.querySelectorAll('.tabs .doc-tab:not(.add)').length`);
  await click('[data-testid=portfolio-view]', 'inner.pdf');
  await sleep(2500);
  const tabsAfter = await evaluate(`document.querySelectorAll('.tabs .doc-tab:not(.add)').length`);
  check('and a file opens in a tab of its own', tabsAfter === tabsBefore + 1, `${tabsBefore} then ${tabsAfter}`);

  // ---------------------------------------------------------------- maps
  await drop(map, 'map.pdf');
  await group('Measure');
  await sleep(600);
  check('a page that is a map offers its location tool', !!(await evaluate(`!!document.querySelector('[data-testid=geo-readout]')`)));
  await click('[data-testid=geo-readout]', 'Show the location');
  await sleep(300);
  const box = await evaluate(`(() => { const r = document.querySelector('.page[data-page-number="1"] canvas').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })()`);
  // The middle of the map, which runs across 400 by 600 points centered on the page.
  const middle = { x: box.left + box.width * (300 / 612), y: box.top + box.height * (1 - 400 / 792) };
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: middle.x, y: middle.y });
  await sleep(300);
  const where = await text('[data-testid=geo-where]');
  const m = /([\d.]+)° N, ([\d.]+)° W/.exec(where);
  check('it says where the pointer is on the earth', !!m && Math.abs(Number(m[1]) - 45) < 0.5 && Math.abs(Number(m[2]) - 75) < 0.5, where);

  // ---------------------------------------------------------------- spoken comments, from a fake microphone
  await drop(sample, 'sample.pdf');
  await group('Comment');
  await click('[data-testid=sound-comments]', 'Record a comment');
  await sleep(1800);
  check('recording starts', !!(await evaluate(`!!(${buttonIn('[data-testid=sound-comments]', 'Stop recording')})`)));
  await click('[data-testid=sound-comments]', 'Stop recording');
  await sleep(3000);
  const listed = await evaluate(`document.querySelectorAll('[data-testid=sound-comments] li').length`);
  check('a recording becomes a comment in the file', listed === 1, `${listed} listed`);
  const played = await evaluate(`new Promise((resolve) => {
    const original = window.Audio;
    window.Audio = function (url) { const a = new original(url); a.addEventListener('playing', () => resolve({ ok: true, duration: a.duration })); a.addEventListener('error', () => resolve({ ok: false })); return a; };
    document.querySelector('[data-testid=sound-comments] li button').click();
    setTimeout(() => resolve({ ok: false, timeout: true }), 8000);
  })`);
  check('and plays back', played.ok && played.duration > 0.3, JSON.stringify(played));

  // ---------------------------------------------------------------- tool sets
  await group('Organize');
  await evaluate(`document.querySelector('.command-list .pin').click()`);
  await sleep(200);
  await group('My tools');
  await setValue('[data-testid=tool-sets] input', 'My work');
  await sleep(100);
  await evaluate(`[...document.querySelectorAll('[data-testid=tool-sets] button')].find((b) => b.type === 'submit').click()`);
  await sleep(300);
  check('pinned tools save as a named set', /My work/.test(await text('[data-testid=tool-sets] ul')));
  await evaluate(`document.querySelector('.command-list .pin').click()`);
  await sleep(300);
  check('unpinning leaves the set', (await evaluate(`document.querySelectorAll('.command-list li').length`)) === 0);
  await click('[data-testid=tool-sets] ul', 'My work');
  await sleep(300);
  check('and choosing the set brings its tools back', (await evaluate(`document.querySelectorAll('.command-list li').length`)) === 1);

  // ---------------------------------------------------------------- security policies
  await group('Protect');
  await evaluate(`document.querySelector('[data-testid=security-policies] details').open = true`);
  await setValue('[data-testid=security-policies] details input:not([type=checkbox])', 'Internal');
  await sleep(100);
  await evaluate(`[...document.querySelectorAll('[data-testid=security-policies] details button')].find((b) => b.type === 'submit').click()`);
  await sleep(300);
  check('a policy saves by name', /Internal/.test(await text('[data-testid=security-policies] ul')));
  await setValue('[data-testid=security-policies] input[aria-label="Password to open"]', 'open-me');
  await setValue('[data-testid=security-policies] input[aria-label="Password to change permissions"]', 'owner-me');
  await sleep(100);
  await click('[data-testid=security-policies] ul', 'Internal');
  await sleep(2500);
  const secured = await evaluate(`[...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' ')`);
  check('and applies to the open file', /Applied "Internal"/.test(secured), secured);
  check('which the view can still open', !/could not be displayed/.test(secured) && (await evaluate(`!!document.querySelector('.page canvas')`)), secured);

  // ---------------------------------------------------------------- speech through the system's engine
  await drop(sample, 'read.pdf');
  await group('Accessibility');
  await evaluate(`[...document.querySelectorAll('.command-list button')].find((b) => /^Save as audio/.test(b.textContent)).click()`);
  await sleep(500);
  await setValue('input[id="param-pages"]', '1');
  await evaluate(`document.querySelector('.tool-body button[type=submit]').click()`);
  for (let i = 0; i < 60 && !/\.wav/.test(await text('.tool-body')); i++) await sleep(500);
  check('pages read aloud come back as a sound file', /read\.wav/.test(await text('.tool-body')), (await text('.tool-body')).slice(0, 160));
  check('nothing threw along the way', errors.length === 0, errors.join(' | '));
  ws.close();
} catch (e) {
  check('the run finished', false, e.message);
} finally {
  child.kill();
  await sleep(800);
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
}
const failed = checks.filter((c) => !c).length;
console.log(`${checks.length - failed} of ${checks.length} checks passed`);
process.exit(failed ? 1 : 0);
