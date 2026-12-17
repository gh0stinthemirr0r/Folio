// Check form editing, export, font substitution and certificate preferences in a built Electron app.
// Usage: node tools/electron-convert-smoke.mjs <work folder> [signed.pdf, validated with this computer's roots]
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { strToU8, zipSync } from 'fflate';

const root = resolve(import.meta.dirname, '..');
const app = join(root, 'apps', 'desktop');
const exe = join(root, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
const sample = join(app, 'public', 'test', 'sample.pdf');
const port = 9346;
const work = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'folio-convert-'));
const signed = process.argv[3];
mkdirSync(work, { recursive: true });

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `: ${String(detail).slice(0, 200)}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const envBase = { ...process.env };
delete envBase.ELECTRON_RUN_AS_NODE;
const profile = mkdtempSync(join(tmpdir(), 'folio-electron-'));
// Opening a private copy by path exercises the real Save command without touching the fixture.
const budget = join(profile, 'budget.pdf');
const original = readFileSync(sample);
writeFileSync(budget, original);
const child = spawn(exe, [app, `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, budget], { env: envBase, stdio: 'ignore' });

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const waiting = new Map();
  const errors = [];
  // What the engine's worker asked the app for, by address, with the answer's status: fonts come so.
  const workerRequests = [];
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) {
      waiting.get(m.id)(m);
      waiting.delete(m.id);
    }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (m.method === 'Target.attachedToTarget') {
      const sessionId = m.params.sessionId;
      ws.send(JSON.stringify({ id: ++id, method: 'Network.enable', params: {}, sessionId }));
      ws.send(JSON.stringify({ id: ++id, method: 'Runtime.runIfWaitingForDebugger', params: {}, sessionId }));
    }
    if (m.method === 'Network.responseReceived' && m.sessionId) workerRequests.push({ url: m.params.response.url, status: m.params.response.status });
  });
  const send = (method, params = {}) => new Promise((r) => {
    const n = ++id;
    waiting.set(n, r);
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  await send('Runtime.enable');
  await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? JSON.stringify(r.result.exceptionDetails));
    return r.result.result.value;
  };
  return { ws, send, evaluate, errors, workerRequests };
}

const pageList = async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter((t) => t.type === 'page' && t.url.startsWith('folio://'));

try {
  let first;
  for (let i = 0; i < 60 && !first; i++) {
    first = await pageList().then((l) => l[0], () => undefined);
    if (!first) await sleep(500);
  }
  if (!first) throw new Error('The app did not start');
  const { ws, send, evaluate, errors, workerRequests } = await connect(first.webSocketDebuggerUrl);
  await sleep(2500);
  const button = (label) => `[...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent ?? '').trim().startsWith(${JSON.stringify(label)}))`;
  const click = (label) => evaluate(`(() => { const b = ${button(label)}; if (!b) throw new Error('No button: ' + ${JSON.stringify(label)}); b.click(); })()`);
  const text = () => evaluate('document.body.innerText');
  const tabs = () => evaluate(`[...document.querySelectorAll('.doc-tab .name')].map((b) => b.title)`);
  const result = () => evaluate(`document.querySelector('[aria-label="Result"]')?.textContent ?? ''`);
  const group = (name) => evaluate(`(() => { const b = [...document.querySelectorAll('.rail button')].find((x) => x.textContent === ${JSON.stringify(name)}); if (b.getAttribute('aria-pressed') !== 'true') b.click(); })()`);
  const drop = (file, name) => evaluate(`(() => { const b = Uint8Array.from(atob(${JSON.stringify(readFileSync(file).toString('base64'))}), (c) => c.charCodeAt(0)); const dt = new DataTransfer(); dt.items.add(new File([b], ${JSON.stringify(name)}, { type: 'application/pdf' })); window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); })()`);
  const until = async (test, ms = 15000) => {
    for (let t = 0; t < ms; t += 250) {
      if (await test()) return true;
      await sleep(250);
    }
    return false;
  };

  // Trust preferences.
  await click('Preferences');
  await sleep(600);
  await evaluate(`[...document.querySelectorAll('label')].find((l) => l.textContent.includes('Also trust what this computer trusts')).querySelector('input').click()`);
  check('trusting this computer\'s roots can be chosen', await evaluate(`[...document.querySelectorAll('label')].find((l) => l.textContent.includes('Also trust what this computer trusts')).querySelector('input').checked`));
  check('identities can be imported from Acrobat', await evaluate(`!!${button('From Acrobat on this computer')} && !!${button('Import identities')}`));
  await click('Done');
  await sleep(400);

  const form = () => evaluate(`(() => {
    const input = (name) => document.querySelector('.annotationLayer input[name="' + name + '"]');
    const tab = document.querySelector('.doc-tab.on .name');
    return { name: tab?.title, dirty: tab?.textContent.trim().startsWith('•'), organizer: input('organizer')?.value,
      confirmed: input('confirmed')?.checked, workshops: input('workshops')?.value, total: input('total')?.value };
  })()`);
  const checkForm = async (title, name, filled, dirty) => {
    const ok = await until(async () => {
      const f = await form();
      return f.name === name && f.dirty === dirty && f.workshops === (filled ? '7' : '12') && f.confirmed === filled &&
        Number(f.total?.replace(/[$,]/g, '')) === (filled ? 8750 : 15000) &&
        f.organizer === (filled ? 'Jordan Example' : '');
    });
    check(title, ok, JSON.stringify(await form()));
    return ok;
  };
  if (!await checkForm('the project budget opens with its form controls', 'budget.pdf', false, false)) throw new Error('Missing sample fields');
  // Move focus between controls. PDF.js uses the new focus target to commit changes and run calculations.
  for (const [field, text] of [['organizer', 'Jordan Example'], ['workshops', '7']]) {
    const selector = JSON.stringify(`.annotationLayer input[name="${field}"]`);
    await evaluate(`document.querySelector(${selector}).select()`);
    await send('Input.insertText', { text });
  }
  await evaluate(`document.querySelector('.annotationLayer input[name="confirmed"]').focus(); document.querySelector('.annotationLayer input[name="confirmed"]').click()`);
  await checkForm('editing the form recalculates the estimate and marks the document changed', 'budget.pdf', true, true);
  await drop(sample, 'other.pdf');
  await checkForm('a second copy opens without the first tab’s edits', 'other.pdf', false, false);
  await evaluate(`document.querySelector('.doc-tab .name[title="budget.pdf"]').click()`);
  await checkForm('the draft survives changing tabs', 'budget.pdf', true, true);
  check('a form edit enables Undo', await evaluate(`!!document.querySelector('button[aria-label="Undo"]:enabled')`));
  await click('Undo');
  await checkForm('undo restores the original values and clean state', 'budget.pdf', false, false);
  check('undoing a draft enables Redo', await evaluate(`!!document.querySelector('button[aria-label="Redo"]:enabled')`));
  await click('Redo');
  await checkForm('redo restores the draft', 'budget.pdf', true, true);
  await evaluate(`document.querySelector('button[aria-label="Save"]').click()`);
  await checkForm('save keeps the new values and clears the changed state', 'budget.pdf', true, false);
  await drop(budget, 'reopened.pdf');
  await checkForm('reopening the saved bytes restores all three entries', 'reopened.pdf', true, false);
  check('saving writes only the working copy', !readFileSync(budget).equals(original) && readFileSync(sample).equals(original));

  // Exports, from the Convert tools.
  const exportTo = async (title, ext) => {
    await group('Convert');
    await sleep(600);
    await evaluate(`[...document.querySelectorAll('.command-list li button')].find((b) => b.textContent.includes(${JSON.stringify(title)})).click()`);
    await sleep(400);
    await evaluate(`document.querySelector('.tool-body form button[type=submit]').click()`);
    return until(async () => evaluate(`[...document.querySelectorAll('.file-out')].some((b) => b.textContent.includes(${JSON.stringify(ext)}))`));
  };
  check('it exports to Word', await exportTo('Export to Word', '.docx'));
  await evaluate(`document.querySelector('[aria-label="Close result"]')?.click()`);
  await evaluate(`document.querySelector('.back')?.click()`);
  check('and to WordPerfect', await exportTo('Export to WordPerfect', '.wpd'));

  // A letter from Word, in a font this computer does not have (New Century Schoolbook, where Office puts only
  // Century Schoolbook), opens set in the open font Folio carries to the same widths, and the app says so.
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const letter = join(work, 'letter.docx');
  writeFileSync(letter, zipSync({
    '[Content_Types].xml': strToU8(`${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`),
    '_rels/.rels': strToU8(`${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`),
    'word/document.xml': strToU8(`${head}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:rPr><w:rFonts w:ascii="New Century Schoolbook" w:hAnsi="New Century Schoolbook"/></w:rPr><w:t>Dear Jordan Example, here is the workshop schedule.</w:t></w:r></w:p></w:body></w:document>`),
  }));
  await drop(letter, 'letter.docx');
  check('a Word file whose font this computer lacks opens in the font Folio carries in its place, and says so', await until(async () => (await tabs()).includes('letter.pdf') && /New Century Schoolbook is not on this machine, so TeX Gyre Schola, drawn to the same widths, stood in/.test(`${await result()} ${await text()}`), 30000), `${(await tabs()).join()} | ${(await result()).slice(0, 300)}`);
  // A schedule in Chinese and Korean is set in this computer's own fonts for them, which the engine asks the app for.
  const cjk = join(work, 'cjk.txt');
  writeFileSync(cjk, '工作坊 时间表 研修 일정 A workshop schedule in three scripts.\n');
  await drop(cjk, 'cjk.txt');
  const served = (script) => workerRequests.some((r) => r.url.endsWith(`/system-font/${script}`) && r.status === 200);
  check("a schedule in Chinese and Korean is set in this computer's fonts for them", await until(async () => (await tabs()).includes('cjk.pdf') && served('han') && served('hangul'), 30000), workerRequests.filter((r) => /font/.test(r.url)).map((r) => `${r.status} ${r.url}`).join(', ').slice(0, 300));

  // A signature as received, trusted through this computer's roots.
  if (signed) {
    await drop(signed, 'signed.pdf');
    await until(async () => (await tabs()).includes('signed.pdf'));
    await sleep(1500);
    await evaluate(`[...document.querySelectorAll('[aria-label="Side panels"] button')].find((b) => /Signatures/.test(b.getAttribute('aria-label') ?? b.title ?? b.textContent)).click()`);
    check("a signature is trusted through this computer's roots", await until(async () => /from this computer's trusted root certificates/.test(await text()), 20000), (await text()).slice(-400));
  }
  check('nothing raised an error', errors.length === 0, errors[0]);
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
