// Starts the packaged-layout Electron app, drives it over the debugging protocol, and checks that
// its security settings hold and that a document opens. Usage: node tools/electron-smoke.mjs <screenshot.png>
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, sign as edSign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const app = join(root, 'apps', 'desktop');
const exe = join(root, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
const port = 9333;
const profile = mkdtempSync(join(tmpdir(), 'folio-electron-'));
// A real server for the app to talk to, fixed by a test policy so that no dialog needs answering.
const serverPort = 8097;
const server = `http://localhost:${serverPort}`;
const serverProcess = spawn(process.execPath, [join(root, 'tools', 'e2e-server.mjs')], { cwd: root, env: { ...process.env, PORT: String(serverPort) }, stdio: 'ignore' });
// A stand-in for an update host and a WebDAV share, on this machine only.
const updateKeys = generateKeyPairSync('ed25519');
const installer = new TextEncoder().encode('stand-in installer');
const standPort = 8096;
const stand = `http://localhost:${standPort}`;
let published = null;
let webdavEscape = false;
const davFiles = new Map([['/dav/first.pdf', readFileSync(join(root, 'apps', 'desktop', 'public', 'test', 'sample.pdf'))]]);
const signUpdate = (o, key = updateKeys.privateKey) => {
  const manifest = JSON.stringify({ version: '9.9.9', url: `${stand}/Folio-9.9.9.exe`, sha256: createHash('sha256').update(installer).digest('hex'), size: installer.length, notes: 'Stand-in.', ...o });
  return { manifest, signature: edSign(null, Buffer.from(manifest), key).toString('base64') };
};
published = signUpdate({});
const standServer = createServer((req, res) => {
  const chunks = [];
  req.on('data', (d) => chunks.push(d));
  req.on('end', () => {
    const path = decodeURIComponent(new URL(req.url, stand).pathname);
    if (path === '/latest.json') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(published));
    if (path === '/Folio-9.9.9.exe') return res.writeHead(200).end(installer);
    if (path.startsWith('/dav')) {
      if (req.headers.authorization !== `Basic ${Buffer.from('tester:dav-pass-1').toString('base64')}`) return res.writeHead(401).end();
      if (req.method === 'PROPFIND') {
        const entry = (href, folder, size) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${size ? `<d:getcontentlength>${size}</d:getcontentlength>` : ''}<d:resourcetype>${folder ? '<d:collection/>' : ''}</d:resourcetype></d:prop></d:propstat></d:response>`;
        const files = [...davFiles].map(([k, v]) => entry(encodeURI(k), false, v.length)).join('');
        return res.writeHead(207, { 'Content-Type': 'application/xml' }).end(`<d:multistatus xmlns:d="DAV:">${entry('/dav/', true)}${webdavEscape ? entry('/elsewhere/', true) : files}</d:multistatus>`);
      }
      if (req.method === 'PUT') {
        davFiles.set(path, Buffer.concat(chunks));
        return res.writeHead(201).end();
      }
      if (davFiles.has(path)) return res.writeHead(200).end(davFiles.get(path));
    }
    res.writeHead(404).end();
  });
});
await new Promise((ok) => standServer.listen(standPort, '127.0.0.1', ok));
const policyFile = join(profile, 'test-policy.json');
writeFileSync(policyFile, JSON.stringify({ serverUrl: server, updateUrl: `${stand}/latest.json`, updatePublicKey: updateKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }));
const env = { ...process.env, FOLIO_POLICY_FILE: policyFile, FOLIO_TEST_NO_OPEN: '1' };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(exe, [app, `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
child.stdout.on('data', (d) => (log += d));
child.stderr.on('data', (d) => (log += d));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function target() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find((t) => t.type === 'page' && t.url.startsWith('folio://'));
      if (page) return page;
    } catch {
      /* not up yet */
    }
    await sleep(500);
  }
  throw new Error(`The app did not start.\n${log}`);
}

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `: ${detail}` : ''}`);
};

try {
  const page = await target();
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const waiting = new Map();
  const pageLog = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) pageLog.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
    if (m.method === 'Runtime.exceptionThrown') pageLog.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') pageLog.push(`${m.params.entry.text} ${m.params.entry.url ?? ''}`);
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
  await send('Runtime.enable');
  await send('Log.enable');
  await sleep(2500);
  check('loads over the app protocol', (await evaluate('location.href')).startsWith('folio://app/'));
  check('page has no Node access', (await evaluate('typeof require + typeof process + typeof module')) === 'undefinedundefinedundefined');
  const bridge = await evaluate('Object.keys(window.folioDesktop).sort().join()');
  check('bridge exposes only its allowlist', bridge === 'acrobatTrustFiles,addDictionary,captureScreen,captureSources,certificates,checkForUpdate,choosePrintFile,clipboardRead,cloudAddOAuth,cloudAddWebDav,cloudBrowse,cloudConnect,cloudList,cloudOpen,cloudRemove,cloudSave,dictionaries,editImage,fetch,htmlToPdf,installOcrLanguage,installUpdate,keepTrustList,ocrLanguages,onImageChanged,onMenu,onOpenPath,onUpdateAvailable,openFiles,openWindow,plugins,policy,printFormat,printJob,printerCapabilities,printerPreferences,printers,readRecent,recent,removeTrustList,renderDone,renderInput,saveAs,saveFile,scanPage,serverConfig,serverRequest,serverSignIn,serverSignInSso,serverSignOut,serverStatus,setSpelling,speak,spellState,stopImageEdit,systemTrust,trustListAnchors,trustLists,voices,webPageToPdf', bridge);
  check('a CSP is in force', await evaluate(`new Promise((ok) => { document.addEventListener('securitypolicyviolation', () => ok(true), { once: true }); const s = document.createElement('script'); s.src = 'https://example.com/x.js'; document.head.appendChild(s); setTimeout(() => ok(false), 1500); })`));
  check('inline scripts are blocked', (await evaluate(`(() => { window.__ran = false; const s = document.createElement('script'); s.textContent = 'window.__ran = true'; document.head.appendChild(s); return window.__ran; })()`)) === false);
  check('saving a file never opened is refused', await evaluate(`window.folioDesktop.saveFile('C:/Windows/Temp/folio-should-not-exist.txt', new Uint8Array(1)).then(() => false, () => true)`));
  check('reading a path not in recents is refused', (await evaluate(`window.folioDesktop.readRecent('C:/Windows/win.ini')`)) === null);
  check('fetching an unlisted host is refused', await evaluate(`window.folioDesktop.fetch('https://example.com/').then(() => false, (e) => /not on the allowed list/.test(e.message))`));
  check('fetching a file URL is refused', await evaluate(`window.folioDesktop.fetch('file:///C:/Windows/win.ini').then(() => false, () => true)`));
  check('capturing a local file as a web page is refused', await evaluate(`window.folioDesktop.webPageToPdf('file:///C:/Windows/win.ini', 0).then(() => false, () => true)`));
  check('policy loads', (await evaluate('window.folioDesktop.policy().then((p) => Array.isArray(p.disabledCommands))')) === true);
  const sample = readFileSync(join(app, 'public', 'test', 'sample.pdf')).toString('base64');
  await evaluate(`(() => { const b = Uint8Array.from(atob(${JSON.stringify(sample)}), (c) => c.charCodeAt(0)); const dt = new DataTransfer(); dt.items.add(new File([b], 'sample.pdf', { type: 'application/pdf' })); window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); })()`);
  for (let i = 0; i < 100; i++) {
    if (await evaluate(`!!document.querySelector('.page canvas') && !!document.querySelector('.textLayer')?.textContent`)) break;
    await sleep(200);
  }
  check('a dropped PDF opens', (await evaluate(`document.querySelectorAll('.pdfViewer .page').length`)) === 5);
  check('the page text is selectable', (await evaluate(`document.querySelector('.textLayer')?.textContent ?? ''`)).includes('Project Budget'));
  check('thumbnails render', (await evaluate(`document.querySelectorAll('.thumb').length`)) === 5);
  // A highlight comes out in its own color. Drawing the page and its thumbnail from one document at once used to lose the color.
  const yellow = await evaluate(`(() => { const c = document.querySelector('.page canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, Math.min(c.height, Math.round(c.width * 0.4))).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > 230 && d[i + 1] > 200 && d[i + 2] < 90) n++; return n; })()`);
  check('a highlight is drawn in its color', yellow > 200, `${yellow} yellow pixels`);

  // Reaching a server goes through the desktop process, which holds the sign-in and allows only the API.
  for (let i = 0; i < 40; i++) {
    if (await fetch(`${server}/healthz`).then((r) => r.ok, () => false)) break;
    await sleep(250);
  }
  const refused = (call, pattern) => evaluate(`window.folioDesktop.${call}.then(() => false, (e) => ${pattern}.test(e.message))`);
  check('the page cannot reach a server itself', await evaluate(`fetch(${JSON.stringify(`${server}/healthz`)}).then(() => false, () => true)`));
  check('nothing reaches a server before sign-in', await refused(`serverRequest('GET', '/v1/documents')`, '/Sign in/'));
  check('a server other than the one set by policy is refused', await refused(`serverSignIn('https://elsewhere.example', 'a@example.com', 'x')`, '/administrator/'));
  const signIn = (password) => `serverSignIn(${JSON.stringify(server)}, 'admin@folio.test', ${JSON.stringify(password)})`;
  check('a wrong password is refused', await refused(signIn('not the password'), '/password|credentials|sign/i'));
  const status = await evaluate(`window.folioDesktop.${signIn('folio-e2e-admin-password')}.then(() => window.folioDesktop.serverStatus())`);
  check('signing in works', status.email === 'admin@folio.test' && status.fixed === true, JSON.stringify(status));
  check('the page never holds the sign-in', !JSON.stringify(status).includes('token') && (await evaluate(`Object.keys(localStorage).join()`)).indexOf('serverToken') < 0);
  check('sign-in routes cannot be reached through the bridge', await refused(`serverRequest('POST', '/v1/auth/login')`, '/not part/'));
  check('a path cannot climb out of the API', await refused(`serverRequest('GET', '/v1/../healthz')`, '/not part/'));
  check('only the API can be reached', await refused(`serverRequest('GET', '/healthz')`, '/not part/'));
  await evaluate(`[...document.querySelectorAll('.rail button')].find((b) => b.textContent === 'Share').click()`);
  await sleep(1500);
  check('the Share panel signs itself in', (await evaluate(`document.querySelector('.share .muted')?.textContent ?? ''`)).includes('Administrator'));
  await evaluate(`[...document.querySelectorAll('.share button')].find((b) => b.textContent.includes('Save to the server')).click()`);
  await sleep(1500);
  const docs = await evaluate(`window.folioDesktop.serverRequest('GET', '/v1/documents').then((r) => JSON.parse(new TextDecoder().decode(r.body)).map((d) => d.name))`);
  check('a document saves to the server', docs.includes('sample.pdf'), docs.join());
  // Sending for signature carries a file and a form together across the bridge.
  await evaluate(`(() => { const put = (label, value) => { const el = document.querySelector('[aria-label="' + label + '"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); }; put('Signer name', 'Sam Signer'); put('Signer email', 'sam@folio.test'); })()`);
  await sleep(200);
  await evaluate(`[...document.querySelectorAll('.share button')].find((b) => b.textContent.trim() === 'Send').click()`);
  await sleep(2000);
  const sent = await evaluate(`window.folioDesktop.serverRequest('GET', '/v1/envelopes').then((r) => JSON.parse(new TextDecoder().decode(r.body)).map((e) => e.name + ':' + e.status))`);
  check('a document goes out for signature', sent.join() === 'sample.pdf:out', sent.join());
  // A document whose key the server holds: protected for one reader, opened by that reader with the owner's limits, and refused once withdrawn.
  const bridgeJson = (method, path, body) => `window.folioDesktop.serverRequest('${method}', '${path}', ${body ? `new TextEncoder().encode(${JSON.stringify(JSON.stringify(body))}), 'application/json'` : 'undefined'}).then((r) => ({ status: r.status, json: r.body.length ? JSON.parse(new TextDecoder().decode(r.body)) : null }))`;
  check('a reader account is made', (await evaluate(bridgeJson('POST', '/v1/admin/users', { email: 'reader@folio.test', role: 'viewer', name: 'Reader', password: 'reader-e2e-password' }))).status === 201);
  const protectedB64 = await evaluate(`(async () => {
    const b = Uint8Array.from(atob(${JSON.stringify(sample)}), (c) => c.charCodeAt(0));
    const boundary = 'folioe2e';
    const crlf = String.fromCharCode(13, 10);
    const head = new TextEncoder().encode('--' + boundary + crlf + 'Content-Disposition: form-data; name="policy"' + crlf + crlf + JSON.stringify({ users: ['reader@folio.test'], print: false, copy: false }) + crlf + '--' + boundary + crlf + 'Content-Disposition: form-data; name="file"; filename="budget.pdf"' + crlf + 'Content-Type: application/pdf' + crlf + crlf);
    const tail = new TextEncoder().encode(crlf + '--' + boundary + '--' + crlf);
    const body = new Uint8Array(head.length + b.length + tail.length); body.set(head); body.set(b, head.length); body.set(tail, head.length + b.length);
    const r = await window.folioDesktop.serverRequest('POST', '/v1/rights', body, 'multipart/form-data; boundary=' + boundary);
    if (r.status !== 201) return 'status ' + r.status;
    let s = ''; for (const x of r.body) s += String.fromCharCode(x); return btoa(s);
  })()`);
  check('a document is protected through the server', protectedB64.length > 100, protectedB64.slice(0, 60));
  await evaluate(`[...document.querySelectorAll('.rail button')].find((b) => b.textContent === 'Protect').click()`);
  await sleep(1500);
  check('its owner sees it among those protected', (await evaluate(`document.querySelector('[data-testid="rights-list"]')?.textContent ?? ''`)).includes('budget.pdf'));
  const dropProtected = () => evaluate(`(() => { const b = Uint8Array.from(atob(window.__protected), (c) => c.charCodeAt(0)); const dt = new DataTransfer(); dt.items.add(new File([b], 'budget (protected).pdf', { type: 'application/pdf' })); window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); })()`);
  await evaluate(`window.__protected = ${JSON.stringify(protectedB64)}`);
  await evaluate(`window.folioDesktop.serverSignOut()`);
  await evaluate(`window.folioDesktop.serverSignIn(${JSON.stringify(server)}, 'reader@folio.test', 'reader-e2e-password')`);
  // What a copy from the page's text puts on the clipboard: the text, for a file that allows it.
  const copied = `(() => { const layer = document.querySelector('.textLayer'); const span = [...layer.querySelectorAll('span')].find((s) => s.textContent.trim().length > 3); const range = document.createRange(); range.selectNodeContents(span); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); const dt = new DataTransfer(); span.dispatchEvent(new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true })); sel.removeAllRanges(); return dt.getData('text/plain'); })()`;
  check('copying text from a file that allows it works', (await evaluate(copied)).length > 3);
  const tabsBefore = await evaluate(`document.querySelectorAll('[aria-label^="Close "]').length`);
  await dropProtected();
  await sleep(5000);
  check('the reader named opens it', (await evaluate(`document.querySelectorAll('[aria-label^="Close "]').length`)) === tabsBefore + 1 && (await evaluate(`document.querySelectorAll('.pdfViewer .page').length`)) === 5);
  check('copying its text gives nothing, as its owner asked', (await evaluate(copied)) === '');
  await evaluate(`document.querySelector('[aria-label="Print"]').click()`);
  await sleep(500);
  check('printing it is refused', (await evaluate(`[...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ')`)).includes('does not allow printing'));
  await evaluate(`document.querySelector('[aria-label="Close budget (protected).pdf"]').click()`);
  await sleep(500);
  await evaluate(`window.folioDesktop.serverSignOut()`);
  await evaluate(`window.folioDesktop.${signIn('folio-e2e-admin-password')}`);
  const rightsListed = await evaluate(bridgeJson('GET', '/v1/rights'));
  const rightsId = rightsListed.json[0].id;
  check('the open is counted', rightsListed.json[0].opens === 1, JSON.stringify(rightsListed.json[0]));
  await evaluate(bridgeJson('POST', `/v1/rights/${rightsId}/revoke`, { note: 'Replaced by the signed copy' }));
  await evaluate(`window.folioDesktop.serverSignOut()`);
  await evaluate(`window.folioDesktop.serverSignIn(${JSON.stringify(server)}, 'reader@folio.test', 'reader-e2e-password')`);
  await dropProtected();
  await sleep(3000);
  check('once withdrawn it is refused, with the reason its owner gave', (await evaluate(`[...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ')`)).includes('Replaced by the signed copy'));
  check('and does not open', (await evaluate(`document.querySelectorAll('[aria-label^="Close "]').length`)) === tabsBefore);
  await evaluate(`window.folioDesktop.serverSignOut()`);
  await evaluate(`window.folioDesktop.${signIn('folio-e2e-admin-password')}`);
  // Web capture runs in its own window, and sees no bridge to the app.
  const captured = await evaluate(`window.folioDesktop.webPageToPdf(${JSON.stringify(`${server}/healthz`)}, 0).then((pages) => pages.map((p) => new TextDecoder().decode(p.subarray(0, 5))).join())`);
  check('a web page captures to PDF', captured === '%PDF-', captured);
  await evaluate(`window.folioDesktop.serverSignOut()`);
  check('signing out ends access', await refused(`serverRequest('GET', '/v1/documents')`, '/Sign in/'));
  // The engine worker, the script sandbox and OCR assets all load through the app protocol.
  await evaluate(`[...document.querySelectorAll('.rail button')].find((b) => b.textContent === 'Comment').click()`);
  await sleep(500);
  check('tool panel opens', (await evaluate(`document.querySelector('.tool-panel h2').textContent`)) === 'Comment');
  const toasts = await evaluate(`[...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ')`);
  if (toasts) console.log(`Shown to the user: ${toasts}`);
  const unexpected = pageLog.filter((l) => !/example\.com|Content Security Policy|inline script|localhost:8097\/healthz/i.test(l));
  check('no errors in the page console', unexpected.length === 0, unexpected.slice(0, 6).join(' || ').slice(0, 900));
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  if (process.argv[2]) writeFileSync(process.argv[2], Buffer.from(shot.result.data, 'base64'));
  // Electron has no window.prompt, so naming a field has to go through the app's own dialog.
  await evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Forms')?.click()`);
  await sleep(400);
  await evaluate(`[...document.querySelectorAll('.tool-grid button')].find((b) => b.textContent.trim() === 'Text')?.click()`);
  await sleep(300);
  const area = await evaluate(`(() => { const r = document.querySelector('.pdfViewer .page').getBoundingClientRect(); return { x: r.x + 80, y: r.y + 300 }; })()`);
  const mouse = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...extra });
  await mouse('mousePressed', area.x, area.y);
  await mouse('mouseMoved', area.x + 100, area.y + 30);
  await mouse('mouseReleased', area.x + 120, area.y + 40);
  await sleep(500);
  check('naming a new field opens a dialog', (await evaluate(`document.querySelector('form.dialog h2')?.textContent ?? ''`)) === 'Field name');
  await evaluate(`document.querySelector('form.dialog').requestSubmit()`);
  await sleep(1500);
  await evaluate(`[...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'Form fields' || b.title === 'Form fields')?.click()`);
  await sleep(800);
  check('the new field is added', await evaluate(`[...document.querySelectorAll('.side-panel li')].some((l) => l.textContent.startsWith('Text'))`));
  await evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Forms')?.click()`);

  // An image out to another program and back. The file is changed from here, as that program would.
  check('a strange name for an image edit is refused', await refused(`editImage('../../x', 'image.png', new Uint8Array(4))`, '/usable name/'));
  const imageFile = await evaluate(`(() => { window.__changed = new Promise((ok) => window.folioDesktop.onImageChanged((id, bytes) => ok(id + ':' + bytes.length))); return window.folioDesktop.editImage('smoke-1', 'evil.exe', new Uint8Array([1, 2, 3])); })()`);
  check('an image goes out only as a picture file', /[\\/]folio-image-[^\\/]+[\\/]image\.png$/.test(imageFile), imageFile);
  await sleep(300);
  writeFileSync(imageFile, Buffer.alloc(10, 7));
  check('saving it there brings it back', (await evaluate(`Promise.race([window.__changed, new Promise((ok) => setTimeout(() => ok('nothing came'), 5000))])`)) === 'smoke-1:10');
  await evaluate(`window.folioDesktop.stopImageEdit('smoke-1')`);
  await sleep(200);
  check('stopping cleans up', !existsSync(imageFile));

  // Updates: only what the set key signed, and only an installer that matches what was signed.
  const look = () => evaluate(`window.folioDesktop.checkForUpdate().then((u) => JSON.stringify(u), (e) => e.message)`);
  const found = JSON.parse(await look());
  check('a signed update is found', found.available === true && found.version === '9.9.9', JSON.stringify(found));
  const installed = await evaluate(`window.folioDesktop.installUpdate().then((p) => p, (e) => 'failed: ' + e.message)`);
  check('a signed update downloads and checks out', /Folio-9\.9\.9\.exe$/.test(installed) && readFileSync(installed, 'utf8') === 'stand-in installer', installed);
  published = signUpdate({}, generateKeyPairSync('ed25519').privateKey);
  check('an update signed by another key is refused', /not signed/.test(await look()));
  published = signUpdate({ sha256: 'a'.repeat(64) });
  await look();
  check('a download that does not match is refused', /signed hash/.test(await evaluate(`window.folioDesktop.installUpdate().then(() => 'installed', (e) => e.message)`)));
  published = signUpdate({ version: '0.0.1' });
  check('an older version is not offered', JSON.parse(await look()).available === false);
  check('then there is nothing to install', /no update/.test(await evaluate(`window.folioDesktop.installUpdate().then(() => 'installed', (e) => e.message)`)));

  // Cloud storage, against a stand-in WebDAV share. The page never gets the password back.
  check('no places at first', (await evaluate(`window.folioDesktop.cloudList().then((l) => l.length)`)) === 0);
  check('a wrong password is seen when adding', await refused(`cloudAddWebDav('Share', '${stand}/dav/', 'tester', 'wrong')`, '/sign in/'));
  check('an unencrypted address elsewhere is refused', await refused(`cloudAddWebDav('Share', 'http://example.com/dav/', 'a', 'b')`, '/https/'));
  const place = await evaluate(`window.folioDesktop.cloudAddWebDav('Share', '${stand}/dav/', 'tester', 'dav-pass-1')`);
  const places = await evaluate(`window.folioDesktop.cloudList().then((l) => JSON.stringify(l))`);
  check('a place can be added', places.includes('"connected":true') && !places.includes('dav-pass-1'), places);
  const listed = await evaluate(`window.folioDesktop.cloudBrowse('${place}').then((l) => l.map((e) => e.name).join())`);
  check('its files are listed', listed === 'first.pdf', listed);
  check('a file opens from it', (await evaluate(`window.folioDesktop.cloudOpen('${place}', '/dav/first.pdf').then((b) => new TextDecoder().decode(b.subarray(0, 5)))`)) === '%PDF-');
  await evaluate(`window.folioDesktop.cloudSave('${place}', undefined, 'A copy.pdf', new TextEncoder().encode('%PDF-saved'))`);
  check('a file saves to it', davFiles.get('/dav/A copy.pdf')?.toString() === '%PDF-saved');
  webdavEscape = true;
  check('a server cannot send it elsewhere', await refused(`cloudBrowse('${place}')`, '/outside/'));
  webdavEscape = false;
  check('reaching outside the share is refused', await refused(`cloudOpen('${place}', 'http://example.com/x.pdf')`, '/outside/'));
  const onDisk = readFileSync(join(profile, 'connections.json'), 'utf8');
  check('the password is not stored in the clear', !onDisk.includes('dav-pass-1') && !onDisk.includes(Buffer.from('tester:dav-pass-1').toString('base64')) && onDisk.includes('"secret"'));
  await evaluate(`window.folioDesktop.cloudRemove('${place}')`);
  check('a place can be removed', (await evaluate(`window.folioDesktop.cloudList().then((l) => l.length)`)) === 0);

  // Replacing page colors for low vision. This reloads the app, so it comes last.
  // The document was changed above, and the app rightly asks before losing that, so it closes first.
  await evaluate(`(() => { window.confirm = () => true; [...document.querySelectorAll('button')].find((b) => /^Close /.test(b.getAttribute('aria-label') ?? ''))?.click(); })()`);
  await sleep(300);
  await evaluate(`(() => { const p = JSON.parse(localStorage.getItem('folio.prefs') || '{}'); p.pageColors = 'highContrast'; localStorage.setItem('folio.prefs', JSON.stringify(p)); window.onbeforeunload = null; })()`);
  await send('Page.reload', { ignoreCache: false });
  await sleep(2500);
  await evaluate(`(() => { const b = Uint8Array.from(atob(${JSON.stringify(sample)}), (c) => c.charCodeAt(0)); const dt = new DataTransfer(); dt.items.add(new File([b], 'sample.pdf', { type: 'application/pdf' })); window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })); })()`);
  await sleep(4000);
  const corner = await evaluate(`(() => { const c = document.querySelector('.page canvas'); return [...c.getContext('2d').getImageData(4, 4, 1, 1).data].join(); })()`);
  check('page colors can be replaced', corner === '0,0,0,255', corner);
  ws.close();
} finally {
  child.kill();
  serverProcess.kill();
  await sleep(800);
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* a locked temp folder is not a test failure */
  }
}
standServer.close();
const bad = checks.filter((c) => !c.ok);
console.log(`${checks.length - bad.length} of ${checks.length} checks passed`);
process.exitCode = bad.length ? 1 : 0;
