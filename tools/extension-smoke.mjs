// Runs the browser extension in a real Chromium browser, against a real Folio server, with a profile
// made for the occasion. Usage: node tools/extension-smoke.mjs [path to browser]
//
// The one thing changed from what ships is a copy of the manifest granting the test server's address
// up front, since a browser's permission prompt cannot be answered from here.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const candidates = [process.argv[2], 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean);
const browser = candidates.find((p) => existsSync(p));
if (!browser) {
  console.log('No Chromium browser here, so nothing was checked.');
  process.exit(0);
}

const work = mkdtempSync(join(tmpdir(), 'folio-ext-'));
const extension = join(work, 'extension');
cpSync(join(root, 'apps', 'browser-extension'), extension, { recursive: true });
const manifest = JSON.parse(readFileSync(join(extension, 'manifest.json'), 'utf8'));
manifest.host_permissions = ['http://localhost/*', 'http://127.0.0.1/*'];
writeFileSync(join(extension, 'manifest.json'), JSON.stringify(manifest));

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
  if (!ok) failed++;
};

// A page to print, a PDF to fetch, and a small stand-in for the server's two routes the extension calls.
const received = [];
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (url.pathname === '/page.html') {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><title>A test / page: with * odd name?</title><body style="background:#eef"><h1>Hello from a web page</h1><a href="/other.html">Other</a></body>');
    } else if (url.pathname === '/other.html') {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><title>The other page</title><h1>Linked page</h1>');
    } else if (url.pathname === '/doc.pdf') {
      res.setHeader('Content-Type', 'application/pdf');
      res.end(readFileSync(process.env.FOLIO_EXT_PDF ?? join(root, 'tools', 'hardening', 'empty.pdf')));
    } else if (url.pathname === '/v1/auth/login') {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (body.password !== 'right') {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: 'bad_credentials', message: 'That email or password is wrong' }));
      } else res.end(JSON.stringify({ token: 'tok-1', user: { email: body.email } }));
    } else if (url.pathname === '/v1/documents') {
      received.push({ auth: req.headers.authorization, type: req.headers['content-type'], body: Buffer.concat(chunks) });
      res.statusCode = 201;
      res.end(JSON.stringify({ id: 'doc-1' }));
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const site = `http://127.0.0.1:${server.address().port}`;

const child = spawn(browser, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-networking', '--disable-component-update', `--user-data-dir=${join(work, 'profile')}`, '--remote-debugging-port=0', '--remote-allow-origins=*', `--disable-extensions-except=${extension}`, `--load-extension=${extension}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
// The browser says where to reach it on its error output, and in a file in its profile. Edge installed as a package starts through a
// small program that hands over and ends at once, so only the file is there to read.
let endpoint;
await new Promise((ok, fail) => {
  let text = '';
  let exited = false;
  const started = Date.now();
  child.stderr.on('data', (d) => {
    text += d;
  });
  child.on('exit', () => {
    exited = true;
  });
  const look = () => {
    const m = /DevTools listening on (ws:\S+)/.exec(text);
    const portFile = join(work, 'profile', 'DevToolsActivePort');
    if (m) endpoint = m[1];
    else if (existsSync(portFile)) {
      const [port, path] = readFileSync(portFile, 'utf8').split(/\r?\n/);
      if (port && path) endpoint = `ws://127.0.0.1:${port}${path}`;
    }
    if (endpoint) ok();
    else if (Date.now() - started > 30000) fail(new Error(exited ? `The browser exited: ${text.slice(0, 400)}` : 'The browser did not start'));
    else setTimeout(look, 200);
  };
  look();
});

const ws = new WebSocket(endpoint);
await new Promise((r) => ws.addEventListener('open', r));
let nextId = 1;
const waiting = new Map();
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.id && waiting.has(m.id)) {
    const { ok, fail } = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.error) fail(new Error(m.error.message));
    else ok(m.result);
  }
});
const send = (method, params = {}, sessionId) => new Promise((ok, fail) => {
  const id = nextId++;
  waiting.set(id, { ok, fail });
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  // Downloads stay in the folder made for this run.
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: work });
  // The extension's id comes from the worker it starts.
  let worker;
  for (let i = 0; i < 40 && !worker; i++) {
    const { targetInfos } = await send('Target.getTargets');
    worker = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://') && t.url.endsWith('/background.js'));
    if (!worker) await sleep(250);
  }
  check('the browser loads the extension', !!worker, worker?.url);
  if (!worker) throw new Error('No extension to test');
  const id = new URL(worker.url).host;

  const open = async (url) => {
    const { targetId } = await send('Target.createTarget', { url });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Runtime.enable', {}, sessionId);
    return { targetId, sessionId };
  };
  const inPage = async (sessionId, expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };

  const page = await open(`${site}/page.html`);
  await sleep(600);
  const ext = await open(`chrome-extension://${id}/options.html`);
  await sleep(400);

  const tabId = await inPage(ext.sessionId, `chrome.tabs.query({ url: '${site}/page.html' }).then((t) => t[0].id)`);
  check('it finds the tab', typeof tabId === 'number');

  const pdf = await inPage(ext.sessionId, `import(chrome.runtime.getURL('lib.js')).then(async (lib) => { const b = await lib.pageToPdf(chrome, ${tabId}); return { head: String.fromCharCode(...b.subarray(0, 5)), size: b.length }; })`);
  check('it prints the page to a PDF', pdf.head === '%PDF-' && pdf.size > 500, `${pdf.size} bytes`);
  writeFileSync(join(work, 'printed.pdf'), Buffer.from(await inPage(ext.sessionId, `import(chrome.runtime.getURL('lib.js')).then(async (lib) => { const b = await lib.pageToPdf(chrome, ${tabId}); return Array.from(b); })`)));

  const reply = await inPage(ext.sessionId, `chrome.runtime.sendMessage({ action: 'save', tabId: ${tabId} })`);
  check('Save, through the background worker', reply.ok === true, reply.message ?? reply.error);
  const name = reply.message ?? '';
  check('the file name is cleaned', !/[\\/:*?"<>|]/.test(name.replace(/^Saved /, '')) && name.endsWith('.pdf'), name);
  await sleep(500);
  const downloads = await inPage(ext.sessionId, `chrome.downloads.search({}).then((d) => d.map((x) => ({ state: x.state, name: x.filename, mime: x.mime, bytes: x.fileSize })))`);
  check('the browser took the download', downloads.length > 0 && downloads[0].mime === 'application/pdf', JSON.stringify(downloads[0] ?? {}));
  check('in the folder for this test, not the real one', downloads.every((d) => d.name.startsWith(work)), downloads[0]?.name);

  const bad = await inPage(ext.sessionId, `import(chrome.runtime.getURL('lib.js')).then((lib) => lib.signIn(chrome, fetch, '${site}', 'a@b.test', 'wrong').then(() => 'signed in', (e) => e.message))`);
  check('a wrong password is refused, with the reason', /wrong/i.test(bad), bad);
  await inPage(ext.sessionId, `import(chrome.runtime.getURL('lib.js')).then((lib) => lib.signIn(chrome, fetch, '${site}', 'a@b.test', 'right'))`);
  const stored = await inPage(ext.sessionId, `chrome.storage.local.get(null)`);
  check('it keeps the session, and not the password', stored.token === 'tok-1' && !JSON.stringify(stored).includes('right'), Object.keys(stored).join(', '));

  const sent = await inPage(ext.sessionId, `chrome.runtime.sendMessage({ action: 'send', tabId: ${tabId} })`);
  check('Send to Folio, through the background worker', sent.ok === true, sent.message ?? sent.error);
  check('the server got a PDF with the token', received.length === 1 && received[0].auth === 'Bearer tok-1' && received[0].body.includes('%PDF-'), `${received[0]?.body.length} bytes`);
  check('it links to the document in the web app', /#\/documents\/doc-1$/.test(sent.open ?? ''), sent.open);

  const linked = await inPage(ext.sessionId, `import(chrome.runtime.getURL('lib.js')).then(async (lib) => { const r = await lib.linkToPdf(chrome, '${site}/other.html'); return { name: r.name, head: String.fromCharCode(...r.bytes.subarray(0, 5)) }; })`);
  check('it prints a linked page in a hidden tab', linked.head === '%PDF-' && linked.name === 'The other page.pdf', linked.name);
  const left = await inPage(ext.sessionId, `chrome.tabs.query({ url: '${site}/other.html' }).then((t) => t.length)`);
  check('and closes that tab', left === 0);

  const refused = await inPage(ext.sessionId, `chrome.tabs.query({ url: 'chrome-extension://*/*' }).then((t) => chrome.runtime.sendMessage({ action: 'save', tabId: t[0].id }))`);
  check('browser pages are refused with a reason', refused.ok === false && /out of reach/.test(refused.error), refused.error);

  const reject = await inPage(ext.sessionId, `import(chrome.runtime.getURL('lib.js')).then((lib) => { try { lib.normalizeServer('http://example.com'); return 'accepted'; } catch (e) { return e.message; } })`);
  check('plain http is refused for a server elsewhere', /https/.test(reject), reject);

  void page;
} catch (e) {
  check('the run finished', false, e.message);
}

// Closing through the browser itself reaches it however it was started.
await send('Browser.close').catch(() => undefined);
ws.close();
child.kill();
await sleep(1500);
server.close();
try {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
} catch {
  /* A browser that has only just exited can hold on to its profile for a moment. */
}
console.log(failed ? `${failed} failed` : 'All passed');
process.exit(failed ? 1 : 0);
