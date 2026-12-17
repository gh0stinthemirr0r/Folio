// Spelling, recognition languages, screen capture, portfolio layouts, how clips play, preflight profiles, plug-ins, trusted lists and
// the interface languages, driven in real Electron over the debugging protocol. Needs a build. The only window captured is Folio's own.
// Usage: node tools/electron-languages-smoke.mjs <work folder>
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const app = join(root, 'apps', 'desktop');
const exe = join(root, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
const cli = join(root, 'packages', 'cli', 'dist', 'folio.mjs');
const port = 9348;
const work = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'folio-languages-'));
mkdirSync(work, { recursive: true });
const folio = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const sample = join(root, 'apps', 'desktop', 'public', 'test', 'sample.pdf');

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `: ${String(detail).slice(0, 220)}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- what to look at
const misspelled = join(work, 'misspelled.pdf');
writeFileSync(join(work, 'misspelled.txt'), 'These words have a mispelled one in them.\n');
folio('create', 'from-file', '--file', join(work, 'misspelled.txt'), '--file-name', 'misspelled.txt', '-o', misspelled);

// A page that is a picture of its words.
const scanFile = join(work, 'scan.pdf');
writeFileSync(join(work, 'words.txt'), 'The quick brown fox jumps over the lazy dog.\nPack my box with five dozen liquor jugs.\n');
folio('create', 'from-file', '--file', join(work, 'words.txt'), '--file-name', 'words.txt', '-o', join(work, 'words.pdf'));
mkdirSync(join(work, 'words-png'), { recursive: true });
folio('export', 'png', join(work, 'words.pdf'), '--dpi', '200', '-o', join(work, 'words-png', 'words.png'));
folio('create', 'from-images', '--files', join(work, 'words-png', readdirSync(join(work, 'words-png')).find((f) => f.endsWith('.png'))), '--fit', 'true', '-o', scanFile);

const portfolio = join(work, 'portfolio.pdf');
folio('portfolio', 'add', sample, '--file', sample, '--file-name', 'inner.pdf', '--folder', 'Reports', '-o', join(work, 'one.pdf'));
folio('portfolio', 'add', join(work, 'one.pdf'), '--file', sample, '--file-name', 'alpha.pdf', '-o', join(work, 'two.pdf'));
folio('portfolio', 'view', join(work, 'two.pdf'), '--view', 'T', '--theme', 'Ocean', '-o', portfolio);

// A second of quiet tone, as a clip.
const seconds = 1;
const rate = 8000;
const samples = rate * seconds;
const wav = Buffer.alloc(44 + samples * 2);
wav.write('RIFF', 0); wav.writeUInt32LE(36 + samples * 2, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(Math.sin((i / rate) * 880) * 500), 44 + i * 2);
writeFileSync(join(work, 'tone.wav'), wav);
const clip = join(work, 'clip.pdf');
folio('media', 'add', sample, '--file', join(work, 'tone.wav'), '--file-name', 'tone.wav', '--page', '1', '--rect', '100,100,400,300', '--volume', '40', '--repeat', '3', '--controls', 'false', '-o', clip);

let asked = 0;
const server = createServer((req, res) => {
  asked++;
  res.setHeader('Content-Type', 'audio/wav');
  res.end(wav);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const streamUrl = `http://127.0.0.1:${server.address().port}/talk.wav`;
const stream = join(work, 'stream.pdf');
folio('media', 'add', sample, '--url', streamUrl, '--page', '1', '--rect', '100,100,400,300', '--title', 'A talk', '-o', stream);

// A plug-in, and what it can and cannot do in the app.
const pluginFolder = join(work, 'plugins');
mkdirSync(join(pluginFolder, 'acme-stamp'), { recursive: true });
writeFileSync(join(pluginFolder, 'acme-stamp', 'plugin.json'), JSON.stringify({ name: 'acme-stamp', version: '1.2.0', description: 'Stamps for Acme.' }));
writeFileSync(join(pluginFolder, 'acme-stamp', 'index.mjs'), `export default (folio) => {
  folio.command({ id: 'approve', title: 'Approve', summary: 'Stamps APPROVED on the first page.', mutates: true, run: ({ bytes }) => {
    const doc = folio.core.PdfDocument.load(bytes);
    folio.core.stampText(doc, 0, { text: 'APPROVED BY ACME', fontSize: 14, anchor: 'top-left', offsetX: 72, offsetY: 72 });
    return { bytes: folio.core.saveDocument(doc) };
  } });
  folio.command({ id: 'reach', title: 'Reach out', summary: 'Tries the network.', creates: true, run: async () => {
    let answer;
    try { answer = String((await fetch(${JSON.stringify(streamUrl)})).status); } catch (e) { answer = 'refused: ' + e.message; }
    return { report: { answer } };
  } });
};`);
mkdirSync(join(pluginFolder, 'broken'), { recursive: true });
writeFileSync(join(pluginFolder, 'broken', 'plugin.json'), JSON.stringify({ name: 'not-its-folder', version: '1' }));
const policyFile = join(work, 'policy.json');
writeFileSync(policyFile, JSON.stringify({ pluginFolder }));

const profile = mkdtempSync(join(tmpdir(), 'folio-languages-profile-'));
const child = spawn(exe, [app, `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--autoplay-policy=no-user-gesture-required'], { stdio: 'ignore', env: { ...process.env, FOLIO_POLICY_FILE: policyFile } });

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

try {
  let first;
  for (let i = 0; i < 60 && !first; i++) {
    first = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l) => l.find((t) => t.type === 'page' && t.url.startsWith('folio://')), () => undefined);
    if (!first) await sleep(500);
  }
  if (!first) throw new Error('The app did not start');
  const { ws, send, evaluate, errors } = await connect(first.webSocketDebuggerUrl);
  await sleep(2500);
  const drop = async (file, name) => {
    await evaluate(`(() => { const b = Uint8Array.from(atob(${JSON.stringify(readFileSync(file).toString('base64'))}), (c) => c.charCodeAt(0)); const f = new File([b], ${JSON.stringify(name)}); const d = new DataTransfer(); d.items.add(f); const t = document.querySelector('.main, .app') ?? document.body; t.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: d })); })()`);
    await sleep(2500);
  };
  const group = async (name) => {
    await evaluate(`(() => { const b = [...document.querySelectorAll('.rail button')].find((x) => x.textContent === ${JSON.stringify(name)}); if (!b) throw new Error('No group ' + ${JSON.stringify(name)}); if (!b.classList.contains('on') && b.getAttribute('aria-pressed') !== 'true') b.click(); })()`);
    await sleep(900);
  };
  const buttonIn = (selector, text) => `[...document.querySelectorAll(${JSON.stringify(`${selector} button`)})].find((b) => (b.getAttribute('aria-label') ?? b.textContent).trim().startsWith(${JSON.stringify(text)}))`;
  const click = (selector, text) => evaluate(`(() => { const b = ${buttonIn(selector, text)}; if (!b) throw new Error('No button: ' + ${JSON.stringify(text)}); b.click(); })()`);
  const text = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`);
  const setValue = (selector, value) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('No field ' + ${JSON.stringify(selector)}); const proto = el.tagName === 'SELECT' ? HTMLSelectElement : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement; Object.getOwnPropertyDescriptor(proto.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); })()`);
  const toasts = () => evaluate(`[...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' ')`);
  const pageTextOf = () => evaluate(`[...document.querySelectorAll('.textLayer span')].map((s) => s.textContent).join(' ')`);

  // ---------------------------------------------------------------- spelling
  await drop(misspelled, 'misspelled.pdf');
  await group('Edit');
  await click('.tool-body', 'Check this document');
  for (let i = 0; i < 40 && !(await evaluate(`!!document.querySelector('.spell-card')`)); i++) await sleep(250);
  check('a check of the document finds the word and offers corrections', /mispelled/.test(await text('.spell-card')) && (await evaluate(`[...document.querySelectorAll('.spell-suggestions button')].some((b) => b.textContent === 'misspelled')`)), await text('.spell-card'));
  await evaluate(`[...document.querySelectorAll('.spell-suggestions button')].find((b) => b.textContent === 'misspelled').click()`);
  await sleep(150);
  await click('.spell-card', 'Change');
  await sleep(2500);
  check('and correcting it changes the page', /misspelled/.test(await pageTextOf()) && !/mispelled/.test(await pageTextOf()), await pageTextOf());
  const spelling = await evaluate('window.folioDesktop.spellState()');
  check('spelling as you type reports its languages, and starts on', spelling.enabled && spelling.available.includes('de-DE'), JSON.stringify(spelling.languages));
  await evaluate('window.folioDesktop.setSpelling({ enabled: false })');
  check('and can be turned off', !(await evaluate('window.folioDesktop.spellState()')).enabled);
  await evaluate('window.folioDesktop.setSpelling({ enabled: true })');

  // ---------------------------------------------------------------- languages kept beside the app
  const eng = readFileSync(join(root, 'node_modules', '@tesseract.js-data', 'eng', '4.0.0_best_int', 'eng.traineddata.gz'));
  const added = await evaluate(`window.folioDesktop.installOcrLanguage('fra', Uint8Array.from(atob(${JSON.stringify(eng.toString('base64'))}), (c) => c.charCodeAt(0)))`);
  check('a recognition language can come from a file', added.language === 'fra' && added.from === 'a file');
  check('and is served to the recognizer from where the others are', (await evaluate(`fetch('folio://app/vendor/tesseract/lang/fra.traineddata.gz').then((r) => r.status)`)) === 200);
  const refused = await evaluate(`window.folioDesktop.installOcrLanguage('ita', new TextEncoder().encode('not language data at all')).then(() => 'taken', (e) => e.message)`);
  check('what is not language data is refused', /not usable/.test(refused), refused);
  check('and an address that walks out of the folder finds nothing', (await evaluate(`fetch('folio://app/vendor/tesseract/lang/..%2F..%2Fsecret.gz').then((r) => r.status)`)) === 404);
  await evaluate(`window.folioDesktop.addDictionary('xx', new TextEncoder().encode('SET UTF-8\\nTRY abc\\n'), new TextEncoder().encode('2\\nmispelled\\nhello\\n'))`);
  check('a dictionary can be added', (await evaluate('window.folioDesktop.dictionaries()')).includes('xx'));
  check('and is served to the engine', (await evaluate(`fetch('folio://app/vendor/dict/xx.aff').then((r) => r.text())`)).startsWith('SET UTF-8'));
  // Checking in that language instead of English, chosen where people choose it.
  await evaluate(`document.querySelector('[aria-label="Preferences"]').click()`);
  await sleep(600);
  await evaluate(`(() => { const boxes = [...document.querySelectorAll('.check-list label')]; const box = (name) => boxes.find((l) => l.textContent.trim().toLowerCase() === name).querySelector('input'); box('xx').click(); box('english').click(); })()`);
  await sleep(200);
  await click('.dialog.wide', 'Done');
  await drop(misspelled, 'misspelled-again.pdf');
  await group('Edit');
  await click('.tool-body', 'Check this document');
  for (let i = 0; i < 40 && !(await evaluate(`!!document.querySelector('.spell-card')`)); i++) await sleep(250);
  const inOther = await text('.spell-card');
  check('and a document is checked in it, by what it holds', !!inOther && !/^mispelled/.test(inOther), inOther);
  await evaluate(`document.querySelector('[aria-label="Preferences"]').click()`);
  await sleep(600);
  await evaluate(`(() => { const boxes = [...document.querySelectorAll('.check-list label')]; const box = (name) => boxes.find((l) => l.textContent.trim().toLowerCase() === name).querySelector('input'); box('xx').click(); box('english').click(); })()`);
  await sleep(200);
  await click('.dialog.wide', 'Done');

  // ---------------------------------------------------------------- a scan rebuilt in a font of its own
  await drop(scanFile, 'scan.pdf');
  await group('OCR');
  await click('.command-list', 'Recognize text');
  await sleep(400);
  await setValue('.tool-body select', 'clearscan');
  // In the language added above, which is the English data under another name, so that the words still read.
  await setValue('#param-languages', '["fra"]');
  await sleep(100);
  await evaluate(`document.querySelector('.tool-body button[type=submit]').click()`);
  let said = '';
  for (let i = 0; i < 160 && !/quick brown/.test(await pageTextOf()); i++) {
    said = (await toasts()) || said;
    await sleep(500);
  }
  check('in the app too, a scan comes back as text in a font of its own', /quick brown/.test(await pageTextOf()), `${(await pageTextOf()).slice(0, 80)} ${said}`);
  await evaluate(`document.querySelector('.back')?.click()`);
  await sleep(300);
  // Pictures of pages, which take a JPEG encoder that has only ever known Node.
  await group('Convert');
  await click('.command-list', 'Export pages to JPEG');
  await sleep(300);
  await evaluate(`document.querySelector('.tool-body button[type=submit]').click()`);
  for (let i = 0; i < 40 && !/\.jpe?g/.test(await text('.tool-body .result')); i++) await sleep(250);
  check('pages export as JPEG, in the engine thread', /\.jpe?g/.test(await text('.tool-body .result')), `${await text('.tool-body .result')} ${await toasts()}`);
  await evaluate(`document.querySelector('.back')?.click()`);
  await sleep(300);

  // ---------------------------------------------------------------- screen capture, of this window only
  await group('Convert');
  await click('.tool-body', 'Create PDF from a screen capture');
  for (let i = 0; i < 40 && !(await evaluate(`!!document.querySelector('.capture-sources li')`)); i++) await sleep(250);
  check('capturing lists screens and windows, with pictures', (await evaluate(`document.querySelectorAll('.capture-sources li').length`)) > 0);
  const own = await evaluate(`(() => { const b = [...document.querySelectorAll('.capture-sources button')].find((x) => /Folio/.test(x.textContent)); if (b) b.click(); return !!b; })()`);
  check("the app's own window is among them", own);
  if (own) {
    for (let i = 0; i < 40 && !(await evaluate(`!!document.querySelector('.capture-stage img')`)); i++) await sleep(250);
    await sleep(400);
    const box = await evaluate(`(() => { const r = document.querySelector('.capture-stage img').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
    const at = (fx, fy) => ({ x: box.x + box.width * fx, y: box.y + box.height * fy, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at(0.25, 0.25), button: 'none' });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at(0.25, 0.25) });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at(0.5, 0.5) });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at(0.75, 0.75) });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at(0.75, 0.75) });
    await sleep(300);
    const said = await text('.dialog.capture .hint');
    check('dragging picks an area, in pixels of the capture', /\d+ by \d+ pixels\.$/.test(said) && !/whole/.test(said), said);
    const size = /(\d+) by (\d+) pixels/.exec(said);
    await evaluate(`document.querySelectorAll('.capture-stage .capture-area').length`);
    await click('.dialog.capture', 'Create PDF');
    await sleep(2500);
    const info = await evaluate(`[...document.querySelectorAll('.doc-tab')].map((t) => t.textContent).join(' | ')`);
    check('and makes a document of just that', /Folio/.test(info) && !(await evaluate(`!!document.querySelector('.dialog.capture')`)), info);
    const pageSize = await evaluate(`(() => { const c = document.querySelector('.page canvas'); return c ? [c.width, c.height] : null; })()`);
    check('in the shape of what was chosen', !!pageSize && Math.abs(pageSize[0] / pageSize[1] - Number(size[1]) / Number(size[2])) < 0.02, JSON.stringify(pageSize));
  }

  // ---------------------------------------------------------------- portfolio layouts
  await drop(portfolio, 'portfolio.pdf');
  await group('Portfolio');
  await sleep(800);
  const held = await evaluate(`document.querySelectorAll('.portfolio-tiles .portfolio-tile').length`);
  check('a portfolio opens in the layout it asks for', held >= 2, `${held} tiles`);
  check('in the colors of its theme', (await evaluate(`document.querySelector('.portfolio-browser').style.getPropertyValue('--pf-background')`)) === '#e6f2f5');
  await click('[data-testid=portfolio-view] [role=group]', 'List');
  await sleep(300);
  check('and turns into a list', (await evaluate(`document.querySelectorAll('.portfolio-browser tbody tr').length`)) === held);
  const firstName = () => evaluate(`document.querySelector('.portfolio-browser table:last-of-type tbody tr td').textContent`);
  await evaluate(`document.querySelector('.portfolio-browser th button').click()`);
  await sleep(200);
  check('whose columns sort', /descending|ascending/.test(await evaluate(`document.querySelector('.portfolio-browser th').getAttribute('aria-sort')`)), await firstName());
  await click('[data-testid=portfolio-view] [role=group]', 'Full view');
  await sleep(300);
  check('and fills the window when asked', await evaluate(`!!document.querySelector('.dialog.portfolio-full .portfolio-browser')`));
  await click('.dialog.portfolio-full', 'Done');

  // ---------------------------------------------------------------- how clips play
  await drop(clip, 'clip.pdf');
  for (let i = 0; i < 40 && !(await evaluate(`!!document.querySelector('.clip-play')`)); i++) await sleep(250);
  await evaluate(`document.querySelector('.clip-play').click()`);
  for (let i = 0; i < 40 && !(await evaluate(`!!document.querySelector('.clip-player')`)); i++) await sleep(250);
  const player = await evaluate(`(() => { const a = document.querySelector('.clip-player'); return { volume: a.volume, controls: a.controls, tag: a.tagName, duration: a.duration }; })()`);
  check('a clip plays at the volume the file sets, with no controls where it says none', player.tag === 'AUDIO' && Math.abs(player.volume - 0.4) < 0.01 && player.controls === false, JSON.stringify(player));
  await sleep(1400);
  check('and is still going after its first time through, as it asks to repeat', await evaluate(`(() => { const a = document.querySelector('.clip-player'); return !!a && !a.paused; })()`));

  await drop(stream, 'stream.pdf');
  for (let i = 0; i < 40 && !(await evaluate(`!!document.querySelector('.clip-play')`)); i++) await sleep(250);
  check('a clip on the network is not touched by opening the page', asked === 0, `${asked} requests`);
  await evaluate(`document.querySelector('.clip-play').click()`);
  await sleep(300);
  check('and asks first, naming where it comes from', /127\.0\.0\.1/.test(await text('.clip-note')), await text('.clip-note'));
  check('still with nothing fetched', asked === 0);
  await click('.clip-note', 'Play');
  for (let i = 0; i < 40 && !asked; i++) await sleep(250);
  check('and plays from there once told to', asked > 0, `${asked} requests`);

  // ---------------------------------------------------------------- preflight profiles
  await drop(sample, 'profile.pdf');
  await group('Standards');
  await click('[data-testid=preflight-profiles]', 'New profile');
  await sleep(300);
  await setValue('.profile-editor input', 'Print shop');
  await setValue('.profile-editor select[aria-label="Check to add"]', 'pageCount');
  await sleep(100);
  await click('.profile-editor', 'Add check');
  await sleep(200);
  await setValue('.profile-rule input[type=number]', '99');
  await sleep(100);
  await click('.profile-editor', 'Save');
  await sleep(300);
  check('a profile can be written and kept', /Print shop/.test(await text('[data-testid=preflight-profiles] ul')));
  await click('[data-testid=preflight-profiles] ul', 'Run');
  for (let i = 0; i < 40 && !(await evaluate(`!!document.querySelector('.verdict')`)); i++) await sleep(250);
  check('and run, saying what it finds', /problem/.test(await text('.verdict')) && /fewer than 99/.test(await text('.findings')), await text('.findings'));

  // ---------------------------------------------------------------- plug-ins
  await group('Plug-ins');
  await sleep(500);
  const listed = await text('.tool-body');
  check('plug-ins an administrator put in place show, and one that would not load says why', /acme-stamp/.test(listed) && /did not load/.test(listed), listed.slice(0, 200));
  await click('.command-list', 'Approve');
  await sleep(400);
  await evaluate(`document.querySelector('.tool-body button[type=submit]').click()`);
  await sleep(2500);
  check("a plug-in's command changes the document", /APPROVED BY ACME/.test(await pageTextOf()));
  await click('.tool-panel h2', 'Back to the list');
  await sleep(200);
  const before = asked;
  await click('.command-list', 'Reach out');
  await sleep(400);
  await evaluate(`document.querySelector('.tool-body button[type=submit]').click()`);
  await sleep(1500);
  check('and it has no way to the network', asked === before && /refused/.test(await text('.tool-body')), (await text('.tool-body')).slice(-120));

  // ---------------------------------------------------------------- ink settings and trapping
  await drop(join(root, 'tools', 'fixtures', 'overprint.pdf'), 'overprint.pdf');
  await group('Print');
  await evaluate(`document.querySelectorAll('[data-testid=print-tools] details').forEach((d) => { d.open = true; })`);
  await click('[data-testid=print-tools]', 'Preview inks on this page');
  for (let i = 0; i < 40 && !(await evaluate(`!!document.querySelector('[aria-label="Density of Cyan"]')`)); i++) await sleep(300);
  await setValue('[aria-label="Density of Cyan"]', '0.55');
  await sleep(200);
  check('an ink has a density of its own', (await evaluate(`document.querySelector('[aria-label="Density of Cyan"]').value`)) === '0.55');
  await click('[data-testid=print-tools]', 'Save preset');
  await sleep(200);
  check('a trap preset saves by name', (await evaluate(`document.querySelector('[aria-label="Trap preset"]').options.length`)) >= 1);
  const beforeTrap = await evaluate(`document.querySelector('.doc-tab.on').textContent`);
  await click('[data-testid=print-tools]', 'Trap this document');
  await sleep(2500);
  check('and traps the open document', /trap/i.test(await toasts()) || (await evaluate(`document.querySelector('.doc-tab.on').textContent`)) !== beforeTrap, await toasts());
  await click('[data-testid=print-tools]', 'Preview inks on this page');
  await sleep(300);

  // ---------------------------------------------------------------- preferences
  await evaluate(`document.querySelector('[aria-label="Preferences"]').click()`);
  await sleep(600);
  const prefs = await text('.dialog.wide');
  check('Preferences has spelling, recognition languages and trusted lists', /Spelling as you type/.test(prefs) && /Languages for recognizing text/.test(prefs) && /Trusted lists/.test(prefs), prefs.slice(0, 120));
  const pickLanguage = (code) => evaluate(`(() => { const el = [...document.querySelectorAll('.dialog.wide select')].find((x) => [...x.options].some((o) => o.value === 'zh-TW')); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, ${JSON.stringify(code)}); el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await pickLanguage('sv');
  await sleep(500);
  const railWords = () => evaluate(`document.documentElement.lang + ': ' + [...document.querySelectorAll('.rail button')].map((b) => b.textContent).join(' ')`);
  check('the interface speaks one of the newer languages', (await railWords()).includes('Ordna'), await railWords());
  await pickLanguage('zh-TW');
  await sleep(500);
  check('and another', (await railWords()).includes('整理'), await railWords());
  // Arabic and Hebrew read from the right, so the interface mirrors. The pages keep their own direction.
  const layout = () => evaluate(`(() => {
    const rail = document.querySelector('.rail').getBoundingClientRect();
    const viewer = document.querySelector('.viewer-scroll');
    const rect = (el) => el ? el.getBoundingClientRect() : null;
    return { dir: document.documentElement.dir, railLeft: Math.round(rail.left), railRight: Math.round(innerWidth - rail.right), viewerDir: viewer ? getComputedStyle(viewer).direction : null, spills: document.documentElement.scrollWidth > innerWidth + 1 || [...document.querySelectorAll('.rail button, .toolbar button, .doc-tab')].some((b) => { const r = rect(b); return r && (r.left < -1 || r.right > innerWidth + 1); }) };
  })()`);
  await pickLanguage('ar');
  await sleep(700);
  const arabic = await layout();
  check('in Arabic the interface reads from the right, with the tool rail at the right edge', arabic.dir === 'rtl' && arabic.railRight <= 4 && arabic.railLeft > 200, JSON.stringify(arabic));
  check('its words are Arabic', (await railWords()).includes('تنظيم'), await railWords());
  check('pages keep their own direction', arabic.viewerDir === 'ltr' || arabic.viewerDir === null, String(arabic.viewerDir));
  check('nothing runs off the window', !arabic.spills, JSON.stringify(arabic));
  const arShot = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(work, 'arabic.png'), Buffer.from(arShot.result.data, 'base64'));
  await pickLanguage('he');
  await sleep(700);
  const hebrew = await layout();
  check('and Hebrew too', hebrew.dir === 'rtl' && hebrew.railRight <= 4 && (await railWords()).includes('ארגון') && !hebrew.spills, JSON.stringify(hebrew));
  const heShot = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(work, 'hebrew.png'), Buffer.from(heShot.result.data, 'base64'));
  await pickLanguage('en');
  await sleep(500);
  const back = await layout();
  check('back in English it reads from the left again', back.dir === 'ltr' && back.railLeft <= 4, JSON.stringify(back));
  await click('.dialog.wide', 'Done');

  check('nothing threw along the way', errors.length === 0, errors.join(' | '));
  void toasts;
  ws.close();
} catch (e) {
  check('the run finished', false, e.message);
} finally {
  child.kill();
  server.close();
  await sleep(800);
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
}
const failed = checks.filter((c) => !c).length;
console.log(`${checks.length - failed} of ${checks.length} checks passed`);
process.exit(failed ? 1 : 0);
