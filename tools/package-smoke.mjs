// Starts the packaged app and checks that it runs from its package, that a document opens, and that an
// installed copy ignores the development-only policy override. Usage: node tools/package-smoke.mjs [editor.png] [home.png]
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const desktop = join(root, 'apps', 'desktop');
const { version } = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
const exe = join(desktop, 'release', version, 'win-unpacked', 'Folio.exe');
const port = 9334;
const profile = mkdtempSync(join(tmpdir(), 'folio-package-'));
const policyFile = join(profile, 'test-policy.json');
writeFileSync(policyFile, JSON.stringify({ serverUrl: 'http://localhost:1', disableScripting: true }));
const env = { ...process.env, FOLIO_POLICY_FILE: policyFile };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(exe, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], { env, stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const check = (name, ok, detail = '') => {
  checks.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `: ${detail}` : ''}`);
};

try {
  let page;
  for (let i = 0; i < 60 && !page; i++) {
    page = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l) => l.find((t) => t.type === 'page' && t.url.startsWith('folio://')), () => undefined);
    if (!page) await sleep(500);
  }
  if (!page) throw new Error('The packaged app did not start');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const waiting = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) {
      waiting.get(m.id)(m);
      waiting.delete(m.id);
    }
  };
  const send = (method, params = {}) => new Promise((r) => {
    const n = ++id;
    waiting.set(n, r);
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? JSON.stringify(r.result.exceptionDetails));
    return r.result.result.value;
  };
  async function until(expression) {
    for (let i = 0; i < 100; i++) {
      if (await evaluate(expression)) return true;
      await sleep(200);
    }
    return false;
  }
  const screenshot = async (file) => {
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(file, Buffer.from(shot.result.data, 'base64'));
  };
  check('home offers eight working quick actions', await until(`document.querySelectorAll('.quick button:enabled').length === 8`));
  check('the app icon loads in the header and matches the favicon', await until(`(() => {
    const logo = document.querySelector('.brand img');
    return logo?.naturalWidth > 0 && logo.src === document.querySelector('link[rel="icon"]')?.href;
  })()`));
  const installedIcon = readFileSync(join(desktop, 'release', version, 'win-unpacked', 'resources', 'icons', 'icon.ico'));
  check('the Windows window icon matches the installer artwork', installedIcon.equals(readFileSync(join(desktop, 'build', 'icon.ico'))));
  if (process.argv[3]) await screenshot(process.argv[3]);
  check('runs from its package', (await evaluate('location.href')).startsWith('folio://app/'));
  check('the page has no Node access', (await evaluate('typeof require + typeof process')) === 'undefinedundefined');
  const policy = await evaluate('window.folioDesktop.policy()');
  check('an installed copy ignores the development policy override', policy.serverUrl === '' && policy.disableScripting === false, JSON.stringify({ serverUrl: policy.serverUrl, disableScripting: policy.disableScripting }));
  check('engine commands load', (await evaluate(`[...document.querySelectorAll('.rail button')].length`)) > 10);
  const sample = readFileSync(join(root, 'apps', 'desktop', 'public', 'test', 'sample.pdf')).toString('base64');
  await evaluate(`[...document.querySelectorAll('.quick button')].find(b => b.textContent.includes('Combine files')).click()`);
  check('combine opens from Home', await until(`!!document.querySelector('.combine-files')`));
  // Supply two files to the real input without displaying an OS dialog to the test runner.
  await evaluate(`(() => {
    const original = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function() {
      const dt = new DataTransfer();
      const b = Uint8Array.from(atob(${JSON.stringify(sample)}), (c) => c.charCodeAt(0));
      for (const name of ['first.pdf', 'second.pdf']) dt.items.add(new File([b], name, {type:'application/pdf'}));
      this.files = dt.files;
      this.dispatchEvent(new Event('change'));
    };
    try { document.querySelector('.combine-files button').click(); }
    finally { HTMLInputElement.prototype.click = original; }
  })()`);
  check('both files can be selected', await until(`document.querySelectorAll('.combine-files li').length === 2`));
  await evaluate(`document.querySelector('button[aria-label="Move second.pdf up"]').click()`);
  check('file order changes', await until(`document.querySelector('.combine-files li').textContent.includes('second.pdf')`));
  await evaluate(`document.querySelector('.combine-files [type=submit]').click()`);
  check('a combined document opens as an unsaved tab', await until(`document.querySelectorAll('.pdfViewer .page').length === 10 && document.querySelector('.doc-tab.on').textContent.includes('•')`));
  await evaluate(`document.querySelector('button[aria-label="Home"]').click()`);
  check('returning Home keeps the unsaved document open', await until(`!!document.querySelector('.home') && document.querySelector('.doc-tab .name')?.textContent.includes('•')`));
  await evaluate(`(() => { const b = Uint8Array.from(atob(${JSON.stringify(sample)}), (c) => c.charCodeAt(0)); const dt = new DataTransfer(); dt.items.add(new File([b], 'sample.pdf', { type: 'application/pdf' })); window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); })()`);
  await until(`document.querySelectorAll('.pdfViewer .page').length === 5 && !!document.querySelector('.textLayer')?.textContent`);
  check('a document opens', (await evaluate(`document.querySelectorAll('.pdfViewer .page').length`)) === 5);
  check('its text can be selected', (await evaluate(`document.querySelector('.textLayer')?.textContent ?? ''`)).includes('Project Budget'));
  await evaluate(`document.querySelector('button[aria-label="Find in document"]').click()`);
  await until(`!!document.querySelector('.findbar input:focus')`);
  await send('Input.insertText', { text: 'workshop' });
  check('search shows a count for matching text', await until(`Number(document.querySelector('.findbar output')?.textContent.split('/')[1]) > 1`));
  await evaluate(`document.querySelector('button[aria-label="Close find"]').click()`);
  check('closing find clears highlights', await until(`!document.querySelector('.textLayer .highlight')`));
  for (const on of [true, false]) {
    await evaluate(`document.querySelector('button[aria-label="Two page view"]').click()`);
    check(`two-page view switches ${on ? 'on' : 'off'}`, await until(`!!document.querySelector('.pdfViewer .spread') === ${on}`));
  }
  // OCR, scripts and spelling need files from the package, so running a command checks they are there.
  const words = await evaluate(`[...document.querySelectorAll('.rail button')].find((b) => b.textContent === 'Comment').click(); new Promise((r) => setTimeout(() => r(document.querySelector('.tool-panel h2').textContent), 600))`);
  check('tools open', words === 'Comment', words);
  if (process.argv[2]) {
    await until(`!document.querySelector('.toast') && !!document.querySelector('.pdfViewer .page canvas')`);
    await screenshot(process.argv[2]);
  }
  ws.close();
} finally {
  child.kill();
  await sleep(800);
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* a locked temp folder is not a test failure */
  }
}
const bad = checks.filter((ok) => !ok).length;
console.log(`${checks.length - bad} of ${checks.length} checks passed`);
process.exitCode = bad ? 1 : 0;
