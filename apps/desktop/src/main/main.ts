// The desktop process: windows, files and policy.
// The page runs sandboxed with no Node access, and reaches this process only through the small
// allowlist of channels below, each of which checks its input.
import { listVoices, speakToWav } from '../../../../packages/cli/src/speech';
import { createHash, randomBytes } from 'node:crypto';
import { app, BrowserWindow, clipboard, desktopCapturer, dialog, ipcMain, Menu, net, protocol, safeStorage, screen, session, shell } from 'electron';
import { clipboardContent } from './clipboard';
import { execFile } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, FSWatcher, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { gunzipSync, gzipSync } from 'node:zlib';
import { basename, extname, join, normalize, resolve, sep } from 'node:path';
import { isOcrLanguageCode, ocrDataProblem, ocrLanguageAddress } from '../../../../packages/core/src/ocr-languages';
import { DesktopPolicy, loadPolicy } from './policy';
import { editMenuItems } from './edit-menu';
import { fontFolders, InstalledFonts, SYSTEM_FONT_PATHS } from '../../../../packages/core/src/fonts/system';
import { checkDownload, checkUpdateAddress, installerName, isNewer, SignedManifest, UpdateManifest, verifyManifest } from './updates';
import { authorizeAddress, CloudKind, fetchTokens, oauthSetup, SignInNeeded, Store, storeFor, Tokens, webDavStore } from './connectors';
import { listWindowsCertificates } from '../../../../packages/cli/src/certstore';
import { printingHost } from '../../../../packages/cli/src/host-printing';
import { acrobatTrustFiles, systemRootCertificates } from '../../../../packages/cli/src/system-trust';

// Match the installed shortcut so Windows groups running windows under Folio.
if (process.platform === 'win32') app.setAppUserModelId('dev.folio.desktop');
const windowIcon = join(
  app.isPackaged ? join(process.resourcesPath, 'icons') : join(app.getAppPath(), 'build'),
  process.platform === 'win32' ? 'icon.ico' : 'icon.png',
);

protocol.registerSchemesAsPrivileged([{ scheme: 'folio', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true } }]);

const RENDERER = join(__dirname, '..', 'renderer');
const CONTENT_SECURITY_POLICY = `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src blob: https:${app.isPackaged ? '' : ' http://127.0.0.1:*'}; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'`;
const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.wasm': 'application/wasm', '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream', '.ttf': 'font/ttf', '.gz': 'application/gzip', '.dic': 'text/plain', '.aff': 'text/plain', '.icc': 'application/vnd.iccprofile' };

let policy: DesktopPolicy;
let mainWindow: BrowserWindow | null = null;
/** Files the person chose in a dialog or opened with the app: the only paths the page may write to. */
const allowedPaths = new Set<string>();
const pendingOpen: string[] = [];

const dataFile = (name: string): string => join(app.getPath('userData'), name);

function recentList(): Array<{ path: string; name: string }> {
  if (policy.disableRecent) return [];
  try {
    const files = JSON.parse(readFileSync(dataFile('recent.json'), 'utf8'));
    return Array.isArray(files) ? files.filter((f) => typeof f?.path === 'string' && typeof f?.name === 'string') : [];
  } catch {
    return [];
  }
}

function remember(path: string): void {
  if (policy.disableRecent) return;
  const list = [{ path, name: basename(path) }, ...recentList().filter((r) => r.path !== path)].slice(0, 12);
  mkdirSync(app.getPath('userData'), { recursive: true });
  writeFileSync(dataFile('recent.json'), JSON.stringify(list));
}

const toFile = (path: string): { path: string; name: string; bytes: Uint8Array } => ({ path, name: basename(path), bytes: new Uint8Array(readFileSync(path)) });

function openExternal(url: string): void {
  // Links in documents can name anything, so only web and mail links leave the app.
  if (policy.disableExternalLinks) return;
  if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url);
}

/** What a right click offers: see edit-menu.ts. */
function showEditMenu(win: BrowserWindow, params: Electron.ContextMenuParams): void {
  const items = editMenuItems(params).map((item): Electron.MenuItemConstructorOptions => {
    if ('separator' in item) return { type: 'separator' };
    if ('role' in item) return { role: item.role, enabled: item.enabled };
    if ('word' in item) return { label: item.label, click: () => win.webContents.replaceMisspelling(item.word) };
    if ('addWord' in item) return { label: item.label, click: () => win.webContents.session.addWordToSpellCheckerDictionary(item.addWord) };
    return { label: item.label, enabled: false };
  });
  if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    title: 'Folio',
    icon: windowIcon,
    backgroundColor: '#f4f5f7',
    show: false,
    webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, spellcheck: true },
  });
  win.webContents.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning', buttons: ['Keep editing', 'Discard changes'], defaultId: 0, cancelId: 0,
      message: 'Discard unsaved changes?', detail: 'One or more open documents have changes that have not been saved.',
    });
    if (choice === 1) event.preventDefault();
  });
  win.once('ready-to-show', () => win.show());
  win.webContents.on('context-menu', (_e, params) => showEditMenu(win, params));
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('folio://app/')) {
      e.preventDefault();
      openExternal(url);
    }
  });
  void win.loadURL('folio://app/index.html');
  return win;
}

function sendOpen(win: BrowserWindow, path: string): void {
  if (!existsSync(path) || !statSync(path).isFile()) return;
  allowedPaths.add(resolve(path));
  remember(path);
  win.webContents.send('open-path', toFile(path));
}

/** Windows whose page has said it is listening. Until then, what arrives waits, since a message sent sooner is lost. */
const listening = new Set<number>();
const copiesWaiting = new Map<number, { path: string; name: string; bytes: Uint8Array }>();

function openOrQueue(path: string): void {
  if (mainWindow && listening.has(mainWindow.webContents.id)) sendOpen(mainWindow, path);
  else pendingOpen.push(path);
}

function handleArgv(argv: string[]): void {
  for (const a of argv.slice(app.isPackaged ? 1 : 2)) {
    if (a.startsWith('-') || !/\.(pdf|fdf|xfdf|docx|xlsx|pptx|doc|xls|ppt|rtf|txt|md|csv|html?|ps|eps|png|jpe?g|tiff?|bmp|gif)$/i.test(a)) continue;
    openOrQueue(a);
  }
}

function buildMenu(): void {
  const send = (command: string) => () => (BrowserWindow.getFocusedWindow() ?? mainWindow)?.webContents.send('menu', command);
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { label: 'File', submenu: [{ label: 'Open...', accelerator: 'CmdOrCtrl+O', click: send('open') }, { label: 'Save', accelerator: 'CmdOrCtrl+S', click: send('save') }, { label: 'Save As...', accelerator: 'CmdOrCtrl+Shift+S', click: send('saveAs') }, { type: 'separator' }, { label: 'Print...', accelerator: 'CmdOrCtrl+P', click: send('print') }, { type: 'separator' }, { label: 'Preferences', click: send('preferences') }, { type: 'separator' }, { role: 'quit' }] },
      { label: 'Edit', submenu: [{ label: 'Undo', click: send('undo') }, { label: 'Redo', click: send('redo') }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }, { type: 'separator' }, { label: 'Find...', accelerator: 'CmdOrCtrl+F', click: send('find') }] },
      { label: 'View', submenu: [{ label: 'Find a Tool...', accelerator: 'CmdOrCtrl+K', click: send('palette') }, { type: 'separator' }, { role: 'togglefullscreen' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' as const }])] },
      { label: 'Help', submenu: [{ label: 'About Folio', role: 'about' }] },
    ]),
  );
}

const fromPage = (e: Electron.IpcMainInvokeEvent): void => {
  // Only the app's own page may use these channels, never a frame or anything navigated to.
  if (e.senderFrame?.url && !e.senderFrame.url.startsWith('folio://app/')) throw new Error('Refused: this request did not come from the app');
};

const asBytes = (v: unknown): Uint8Array => {
  if (!(v instanceof Uint8Array)) throw new Error('Expected file bytes');
  return v;
};

interface ServerLink {
  origin: string;
  email: string;
  token: string;
}

let serverLink: ServerLink | null | undefined;

/** The saved sign-in. The token stays in this process, encrypted on disk, and the page never sees it. */
function currentServer(): ServerLink | null {
  if (serverLink !== undefined) return serverLink;
  serverLink = null;
  try {
    const saved = JSON.parse(readFileSync(dataFile('server.json'), 'utf8')) as { origin: string; email: string; token: string };
    if (safeStorage.isEncryptionAvailable() && serverOrigin(saved.origin) === saved.origin) serverLink = { origin: saved.origin, email: saved.email, token: safeStorage.decryptString(Buffer.from(saved.token, 'base64')) };
  } catch {
    /* Nothing saved, or something this machine can no longer read: the person signs in again. */
  }
  return serverLink;
}

function rememberServer(link: ServerLink | null): void {
  serverLink = link;
  const file = dataFile('server.json');
  rmSync(file, { force: true });
  // Without secure storage, a sign-in lasts until the app closes.
  if (link && safeStorage.isEncryptionAvailable()) {
    mkdirSync(app.getPath('userData'), { recursive: true });
    writeFileSync(file, JSON.stringify({ origin: link.origin, email: link.email, token: safeStorage.encryptString(link.token).toString('base64') }));
  }
}

/** Checks a server address against policy. Encryption is required, apart from this machine itself. */
function serverOrigin(address: string): string {
  if (policy.disableServer) throw new Error('An administrator has turned off connecting to a server.');
  const u = new URL(String(address));
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error('A server address has to start with https://');
  if (policy.serverUrl && u.origin !== new URL(policy.serverUrl).origin) throw new Error(`An administrator has set the server to ${new URL(policy.serverUrl).origin}.`);
  return u.origin;
}

/** Documents will go to this server, so the person confirms it in a dialog the page can neither draw nor answer. */
async function confirmServer(origin: string): Promise<void> {
  if (policy.serverUrl || currentServer()?.origin === origin) return;
  const r = await dialog.showMessageBox(mainWindow!, { type: 'question', buttons: ['Connect', 'Cancel'], defaultId: 1, cancelId: 1, message: `Connect to ${origin}?`, detail: 'Documents you share, send for review or send for signature will go to this server.' });
  if (r.response !== 0) throw new Error('The connection was cancelled.');
}

async function finishSignIn(origin: string, res: Response): Promise<{ origin: string; email: string }> {
  const data = (await res.json()) as { token?: string; user?: { email: string }; message?: string };
  if (!res.ok || !data.token || !data.user) throw new Error(data.message ?? `The server answered ${res.status}`);
  rememberServer({ origin, email: data.user.email, token: data.token });
  return { origin, email: data.user.email };
}

// ------------------------------------------------------------------ updates

let foundUpdate: UpdateManifest | null = null;

async function lookForUpdate(): Promise<{ configured: boolean; current: string; available: boolean; version?: string; notes?: string }> {
  const current = app.getVersion();
  if (policy.disableUpdates || !policy.updateUrl) return { configured: false, current, available: false };
  if (!policy.updatePublicKey) throw new Error('An update address is set, but no key to check updates with, so no update can be believed.');
  const res = await net.fetch(checkUpdateAddress(policy.updateUrl, !app.isPackaged).href, { redirect: 'error', cache: 'no-store' });
  if (!res.ok) throw new Error(`The update address answered ${res.status}`);
  const m = verifyManifest((await res.json()) as SignedManifest, policy.updatePublicKey);
  foundUpdate = isNewer(m.version, current) ? m : null;
  return { configured: true, current, available: !!foundUpdate, version: m.version, notes: m.notes };
}

function registerUpdateIpc(): void {
  ipcMain.handle('update:check', (e) => {
    fromPage(e);
    return lookForUpdate();
  });
  ipcMain.handle('update:install', async (e) => {
    fromPage(e);
    const m = foundUpdate;
    if (!m) throw new Error('There is no update waiting.');
    const name = installerName(m, process.platform);
    const res = await net.fetch(checkUpdateAddress(m.url, !app.isPackaged).href, { cache: 'no-store' });
    if (!res.ok) throw new Error(`The download answered ${res.status}`);
    const data = new Uint8Array(await res.arrayBuffer());
    checkDownload(data, m);
    const file = join(mkdtempSync(join(app.getPath('temp'), 'folio-update-')), name);
    writeFileSync(file, data);
    if (!app.isPackaged && process.env.FOLIO_TEST_NO_OPEN) return file;
    const problem = await shell.openPath(file);
    if (problem) throw new Error(problem);
    setTimeout(() => app.quit(), 800);
    return file;
  });
}

// ------------------------------------------------------------------ cloud storage

interface SavedConnection {
  id: string;
  kind: string;
  name: string;
  url?: string;
  clientId?: string;
  tenant?: string;
  /** Encrypted by the system: a password, or tokens. */
  secret?: string;
}

const REDIRECT = 'http://localhost/folio-oauth';
const fetchVia = (url: string, init?: Parameters<typeof net.fetch>[1]): Promise<Response> => net.fetch(url, init);

function readConnections(): SavedConnection[] {
  try {
    return JSON.parse(readFileSync(dataFile('connections.json'), 'utf8')) as SavedConnection[];
  } catch {
    return [];
  }
}

function allConnections(): Array<SavedConnection & { managed: boolean }> {
  if (policy.disableConnectors) return [];
  const saved = readConnections();
  const managed = policy.connectors.map((c) => ({ ...c, secret: saved.find((s) => s.id === `policy-${c.id}`)?.secret, id: `policy-${c.id}`, managed: true }));
  return [...managed, ...(policy.lockConnectors ? [] : saved.filter((s) => !s.id.startsWith('policy-')).map((s) => ({ ...s, managed: false })))];
}

function saveSecret(id: string, secret: unknown): void {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('This system offers no secure storage, so the sign-in cannot be kept.');
  const encoded = safeStorage.encryptString(JSON.stringify(secret)).toString('base64');
  const list = readConnections();
  const found = list.find((c) => c.id === id);
  if (found) found.secret = encoded;
  else {
    const c = policy.connectors.find((x) => `policy-${x.id}` === id);
    if (!c) throw new Error('There is no such place');
    list.push({ ...c, id, secret: encoded });
  }
  writeFileSync(dataFile('connections.json'), JSON.stringify(list));
}

const secretOf = <T,>(c: SavedConnection): T | null => (c.secret && safeStorage.isEncryptionAvailable() ? (JSON.parse(safeStorage.decryptString(Buffer.from(c.secret, 'base64'))) as T) : null);

function connectionFor(id: string): SavedConnection & { managed: boolean } {
  const c = allConnections().find((x) => x.id === String(id));
  if (!c) throw new Error('There is no such place');
  return c;
}

function cloudAddress(url: string): string {
  const u = new URL(url);
  const local = (u.hostname === 'localhost' || u.hostname === '127.0.0.1') && u.protocol === 'http:';
  if (u.protocol !== 'https:' && !(local && !app.isPackaged)) throw new Error('Cloud storage has to use an encrypted address (https).');
  return u.href;
}

/** A store for a connection, with its token renewed if it is about to run out. */
async function openStore(c: SavedConnection): Promise<Store> {
  if (c.kind === 'webdav') {
    const auth = secretOf<{ username: string; password: string }>(c);
    if (!auth) throw new SignInNeeded('Sign in again');
    return webDavStore(cloudAddress(c.url!), `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`, fetchVia);
  }
  let tokens = secretOf<Tokens>(c);
  if (!tokens) throw new SignInNeeded('Sign in first');
  if (tokens.expires < Date.now() + 60000) {
    if (!tokens.refresh) throw new SignInNeeded('Sign in again');
    tokens = await fetchTokens(oauthSetup(c.kind as CloudKind, c.tenant), { grant_type: 'refresh_token', refresh_token: tokens.refresh, client_id: c.clientId! }, fetchVia, tokens.refresh);
    saveSecret(c.id, tokens);
  }
  return storeFor(c.kind as CloudKind, tokens.access, fetchVia);
}

function registerCloudIpc(): void {
  ipcMain.handle('cloud:list', (e) => {
    fromPage(e);
    return allConnections().map((c) => ({ id: c.id, name: c.name, kind: c.kind, managed: c.managed, connected: !!c.secret }));
  });
  const addable = (): void => {
    if (policy.disableConnectors || policy.lockConnectors) throw new Error('An administrator has set which places can be used.');
  };
  ipcMain.handle('cloud:addWebDav', async (e, name: string, url: string, username: string, password: string) => {
    fromPage(e);
    addable();
    const href = cloudAddress(String(url));
    // Saved only once it has answered, so that a mistyped address or password is seen now.
    await webDavStore(href, `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`, fetchVia).list();
    const id = `webdav-${randomBytes(6).toString('hex')}`;
    writeFileSync(dataFile('connections.json'), JSON.stringify([...readConnections(), { id, kind: 'webdav', name: String(name).slice(0, 80), url: href }]));
    saveSecret(id, { username: String(username), password: String(password) });
    return id;
  });
  ipcMain.handle('cloud:addOAuth', (e, kind: string, name: string, clientId: string, tenant?: string) => {
    fromPage(e);
    addable();
    if (!['onedrive', 'dropbox', 'googledrive'].includes(String(kind))) throw new Error('Folio does not know that kind of storage.');
    if (!/^[\w.-]{4,200}$/.test(String(clientId))) throw new Error('That is not a usable application ID.');
    const id = `${String(kind)}-${randomBytes(6).toString('hex')}`;
    writeFileSync(dataFile('connections.json'), JSON.stringify([...readConnections(), { id, kind: String(kind), name: String(name).slice(0, 80), clientId: String(clientId), tenant: tenant ? String(tenant) : undefined }]));
    return id;
  });
  // The service's pages open in a window of their own, with their own session and no bridge to the app.
  ipcMain.handle('cloud:connect', async (e, id: string) => {
    fromPage(e);
    const c = connectionFor(id);
    if (c.kind === 'webdav') throw new Error('Remove this place and add it again with the new password.');
    if (!c.clientId) throw new Error('This place has no application ID.');
    const setup = oauthSetup(c.kind as CloudKind, c.tenant);
    const verifier = randomBytes(48).toString('base64url');
    const state = randomBytes(24).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const code = await new Promise<string>((ok, no) => {
      const win = new BrowserWindow({ parent: mainWindow!, modal: true, width: 560, height: 760, title: `Sign in to ${c.name}`, webPreferences: { sandbox: true, contextIsolation: true, partition: `cloud-${Date.now()}` } });
      let done = false;
      const watch = (event: { preventDefault(): void }, url: string): void => {
        if (!url.startsWith(REDIRECT)) return;
        event.preventDefault();
        done = true;
        const back = new URL(url);
        win.destroy();
        if (back.searchParams.get('state') !== state) no(new Error('The sign-in answer did not match what was asked.'));
        else if (back.searchParams.get('code')) ok(back.searchParams.get('code')!);
        else no(new Error(back.searchParams.get('error_description') ?? 'The sign-in was refused.'));
      };
      win.webContents.on('will-redirect', watch);
      win.webContents.on('will-navigate', watch);
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.on('closed', () => {
        if (!done) no(new Error('The sign-in was cancelled.'));
      });
      void win.loadURL(authorizeAddress(setup, c.clientId!, REDIRECT, state, challenge));
    });
    saveSecret(c.id, await fetchTokens(setup, { grant_type: 'authorization_code', code, client_id: c.clientId, redirect_uri: REDIRECT, code_verifier: verifier }, fetchVia));
  });
  ipcMain.handle('cloud:remove', (e, id: string) => {
    fromPage(e);
    const c = connectionFor(id);
    if (c.managed) throw new Error('An administrator set this place up.');
    writeFileSync(dataFile('connections.json'), JSON.stringify(readConnections().filter((x) => x.id !== c.id)));
  });
  ipcMain.handle('cloud:browse', async (e, id: string, folder?: string) => {
    fromPage(e);
    return (await openStore(connectionFor(id))).list(folder === undefined ? undefined : String(folder));
  });
  ipcMain.handle('cloud:open', async (e, id: string, file: string) => {
    fromPage(e);
    return (await openStore(connectionFor(id))).read(String(file));
  });
  ipcMain.handle('cloud:save', async (e, id: string, folder: string | undefined, name: string, bytes: unknown) => {
    fromPage(e);
    return (await openStore(connectionFor(id))).write(folder === undefined ? undefined : String(folder), String(name), asBytes(bytes));
  });
}

function registerServerIpc(): void {
  ipcMain.handle('server:status', (e) => {
    fromPage(e);
    const link = policy.disableServer ? null : currentServer();
    return { origin: link?.origin ?? (policy.serverUrl || null), email: link?.email ?? null, disabled: policy.disableServer, fixed: !!policy.serverUrl };
  });
  ipcMain.handle('server:config', async (e, address: string) => {
    fromPage(e);
    const res = await net.fetch(`${serverOrigin(address)}/v1/auth/config`, { redirect: 'error' });
    if (!res.ok) throw new Error(`The server answered ${res.status}`);
    return res.json();
  });
  ipcMain.handle('server:signIn', async (e, address: string, email: string, password: string) => {
    fromPage(e);
    const origin = serverOrigin(address);
    await confirmServer(origin);
    return finishSignIn(origin, await net.fetch(`${origin}/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: String(email), password: String(password) }), redirect: 'error' }));
  });
  // The identity provider's pages open in a window of their own, with their own session and no bridge to the app.
  ipcMain.handle('server:signInSso', async (e, address: string) => {
    fromPage(e);
    const origin = serverOrigin(address);
    await confirmServer(origin);
    const code = await new Promise<string>((ok, no) => {
      const win = new BrowserWindow({ parent: mainWindow!, modal: true, width: 560, height: 760, title: 'Sign in', webPreferences: { sandbox: true, contextIsolation: true, partition: `sso-${Date.now()}` } });
      let done = false;
      const watch = (event: { preventDefault(): void }, url: string): void => {
        const hit = url.startsWith(`${origin}/#/sso/`) ? url.slice(`${origin}/#/sso/`.length) : null;
        if (!hit) return;
        event.preventDefault();
        done = true;
        ok(hit);
        win.destroy();
      };
      win.webContents.on('will-redirect', watch);
      win.webContents.on('will-navigate', watch);
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.on('closed', () => {
        if (!done) no(new Error('The sign-in was cancelled.'));
      });
      void win.loadURL(`${origin}/v1/auth/oidc/start`);
    });
    return finishSignIn(origin, await net.fetch(`${origin}/v1/auth/oidc/exchange`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }), redirect: 'error' }));
  });
  ipcMain.handle('server:signOut', async (e) => {
    fromPage(e);
    const link = currentServer();
    rememberServer(null);
    if (link) await net.fetch(`${link.origin}/v1/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${link.token}` }, redirect: 'error' }).catch(() => undefined);
  });
  // The page can reach only the signed-in server's API, and not its sign-in routes.
  ipcMain.handle('server:request', async (e, method: string, path: string, body?: unknown, contentType?: string) => {
    fromPage(e);
    const link = policy.disableServer ? null : currentServer();
    if (!link) throw new Error('Sign in to a server first.');
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(String(method))) throw new Error('That kind of request is not allowed');
    const target = String(path);
    if (!target.startsWith('/v1/') || target.startsWith('/v1/auth/login') || target.startsWith('/v1/auth/oidc') || target.includes('..') || target.includes('\\')) throw new Error('That address is not part of the server\'s API');
    const res = await net.fetch(new URL(target, link.origin).href, { method: String(method), headers: { Authorization: `Bearer ${link.token}`, ...(contentType ? { 'Content-Type': String(contentType) } : {}) }, body: body === undefined ? undefined : (asBytes(body) as BodyInit), redirect: 'error' });
    return { status: res.status, contentType: res.headers.get('content-type') ?? '', body: new Uint8Array(await res.arrayBuffer()) };
  });
}

function registerIpc(): void {
  registerServerIpc();
  registerUpdateIpc();
  registerCloudIpc();
  // A copy, with no path behind it: two windows saving over one file would lose someone's work.
  ipcMain.handle('window:new', (_e, name: string, bytes: Uint8Array) => {
    const win = createWindow();
    copiesWaiting.set(win.webContents.id, { path: '', name: String(name).slice(0, 255), bytes });
  });
  // A page asks once it can listen, and gets what came while it could not.
  ipcMain.handle('window:ready', (e) => {
    listening.add(e.sender.id);
    const copy = copiesWaiting.get(e.sender.id);
    if (copy) {
      copiesWaiting.delete(e.sender.id);
      e.sender.send('open-path', copy);
    }
    if (mainWindow && e.sender.id === mainWindow.webContents.id) for (const p of pendingOpen.splice(0)) sendOpen(mainWindow, p);
  });
  ipcMain.handle('file:open', async (e) => {
    fromPage(e);
    const r = await dialog.showOpenDialog(mainWindow!, { properties: ['openFile', 'multiSelections'], filters: [{ name: 'Documents', extensions: ['pdf', 'docx', 'xlsx', 'pptx', 'doc', 'xls', 'ppt', 'rtf', 'txt', 'md', 'csv', 'html', 'ps', 'eps', 'png', 'jpg', 'jpeg', 'tif', 'tiff', 'bmp', 'gif'] }, { name: 'All files', extensions: ['*'] }] });
    return r.filePaths.map((p) => {
      allowedPaths.add(resolve(p));
      remember(p);
      return toFile(p);
    });
  });
  ipcMain.handle('file:readRecent', (e, path: string) => {
    fromPage(e);
    if (!recentList().some((r) => r.path === path) || !existsSync(path)) return null;
    const file = toFile(path);
    allowedPaths.add(resolve(path));
    remember(path);
    return file;
  });
  ipcMain.handle('file:save', (e, path: string, bytes: unknown) => {
    fromPage(e);
    if (!allowedPaths.has(resolve(String(path)))) throw new Error('This file was not opened in this session, so it cannot be overwritten. Use Save As.');
    writeFileSync(path, asBytes(bytes));
  });
  ipcMain.handle('file:saveAs', async (e, name: string, bytes: unknown) => {
    fromPage(e);
    const ext = extname(String(name)).slice(1);
    const r = await dialog.showSaveDialog(mainWindow!, { defaultPath: basename(String(name)), filters: ext ? [{ name: ext.toUpperCase(), extensions: [ext] }, { name: 'All files', extensions: ['*'] }] : undefined });
    if (r.canceled || !r.filePath) return null;
    writeFileSync(r.filePath, asBytes(bytes));
    allowedPaths.add(resolve(r.filePath));
    remember(r.filePath);
    return r.filePath;
  });
  ipcMain.handle('file:recent', (e) => {
    fromPage(e);
    return recentList();
  });
  ipcMain.handle('plugins:list', (e) => {
    fromPage(e);
    const root = policy.pluginFolder ? resolve(policy.pluginFolder) : '';
    if (!root || !existsSync(root)) return [];
    const out: Array<{ name: string; version: string; description?: string; main: string; error?: string }> = [];
    for (const entry of readdirSync(root).sort()) {
      const manifest = join(root, entry, 'plugin.json');
      if (!existsSync(manifest)) continue;
      try {
        const m = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string; version?: string; description?: string; main?: string };
        // The address it loads from goes by the folder it is in, so that one cannot claim to be another.
        if (m.name !== entry || !/^[a-z][a-z0-9-]{0,40}$/.test(entry)) throw new Error('plugin.json has to name the folder it is in, in lower-case letters, digits and dashes');
        const main = m.main ?? 'index.mjs';
        if (!/^[\w./-]+\.m?js$/.test(main) || main.split('/').includes('..')) throw new Error('The plug-in\'s main file has to be a script inside its folder');
        out.push({ name: entry, version: String(m.version ?? ''), description: m.description, main });
      } catch (err) {
        out.push({ name: entry, version: '', main: '', error: (err as Error).message });
      }
    }
    return out;
  });

  ipcMain.handle('policy', (e) => {
    fromPage(e);
    return policy;
  });

  // A throwaway window with scripts off, so a page converted to PDF cannot run anything.
  // What is on the clipboard, which the page is never allowed to read for itself. Only when the person asks to make a PDF of it.
  ipcMain.handle('clipboard:read', async (e) => {
    fromPage(e);
    return clipboardContent(clipboard);
  });

  ipcMain.handle('html:toPdf', async (e, html: string) => {
    fromPage(e);
    const partition = `html-${Date.now()}`;
    const win = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true, contextIsolation: true, partition } });
    try {
      win.webContents.session.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !d.url.startsWith('data:') }));
      await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(String(html))}`);
      return new Uint8Array(await win.webContents.printToPDF({ printBackground: true }));
    } finally {
      win.destroy();
    }
  });

  // Web capture. The site runs in its own throwaway session with no bridge to the app.
  ipcMain.handle('web:toPdf', async (e, url: string, levels: number, options?: { maxPages?: number; otherSites?: boolean }) => {
    fromPage(e);
    if (policy.disableWebCapture) throw new Error('An administrator has turned off web capture.');
    const first = new URL(String(url));
    if (first.protocol !== 'https:' && first.protocol !== 'http:') throw new Error('Only web addresses can be captured');
    const depth = Math.max(0, Number(levels) || 0);
    const most = Math.max(1, Number(options?.maxPages) || 200);
    const win = new BrowserWindow({ show: false, width: 1280, height: 1600, webPreferences: { sandbox: true, contextIsolation: true, partition: `web-${Date.now()}` } });
    const seen = new Set<string>();
    const out: Uint8Array[] = [];
    let frontier = [first.href];
    try {
      for (let level = 0; level <= depth && frontier.length && out.length < most; level++) {
        const next: string[] = [];
        for (const href of frontier) {
          if (seen.has(href) || out.length >= most) continue;
          seen.add(href);
          await win.loadURL(href);
          out.push(new Uint8Array(await win.webContents.printToPDF({ printBackground: true })));
          if (level < depth) {
            const links = (await win.webContents.executeJavaScript('[...document.querySelectorAll("a[href]")].map((a) => a.href)')) as string[];
            for (const l of links) {
              try {
                const u = new URL(l);
                u.hash = '';
                const site = u.protocol === 'https:' || u.protocol === 'http:';
                if (site && (options?.otherSites || u.origin === first.origin) && !seen.has(u.href)) next.push(u.href);
              } catch {
                /* not a usable link */
              }
            }
          }
        }
        frontier = [...new Set(next)];
      }
      return out;
    } finally {
      win.destroy();
    }
  });

  ipcMain.handle('screen:sources', async (e) => {
    fromPage(e);
    const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 200 } });
    return sources.map((s) => ({ id: s.id, name: s.name, kind: s.id.startsWith('screen') ? 'screen' : 'window', thumbnail: s.thumbnail.isEmpty() ? null : new Uint8Array(s.thumbnail.toPNG()) }));
  });

  ipcMain.handle('screen:capture', async (e, id?: string, options?: { hideApp?: boolean }) => {
    fromPage(e);
    // As big as the largest screen, so that no screen comes back scaled down. In whole pixels: a scaled display can make the size
    // fractional (1707 by 1067 at 150% is 2560.5 by 1600.5), and Electron's capture never answers a fractional size.
    const displays = screen.getAllDisplays();
    const size = { width: Math.ceil(Math.max(...displays.map((d) => d.size.width * d.scaleFactor))), height: Math.ceil(Math.max(...displays.map((d) => d.size.height * d.scaleFactor))) };
    // A picture of the screen is not meant to have Folio in front of what it is a picture of.
    const windows = options?.hideApp ? BrowserWindow.getAllWindows().filter((w) => w.isVisible()) : [];
    for (const w of windows) w.hide();
    if (windows.length) await new Promise((r) => setTimeout(r, 300));
    try {
      const sources = await desktopCapturer.getSources({ types: id && String(id).startsWith('window') ? ['window'] : ['screen'], thumbnailSize: size });
      const source = id ? sources.find((s) => s.id === id) : sources[0];
      if (!source) throw new Error('That could not be captured. It may have closed.');
      return new Uint8Array(source.thumbnail.toPNG());
    } finally {
      for (const w of windows) w.show();
    }
  });

  // An image out to whichever program opens that kind of file, and back each time it is saved there.
  const imageEdits = new Map<string, () => void>();
  ipcMain.handle('image:edit', async (e, id: string, name: string, bytes: unknown) => {
    fromPage(e);
    if (!/^[\w-]{1,64}$/.test(String(id))) throw new Error('That is not a usable name for an edit.');
    imageEdits.get(id)?.();
    const dir = mkdtempSync(join(app.getPath('temp'), 'folio-image-'));
    // Only a picture's extension, so that this can never be a way of starting a program.
    const file = join(dir, `image${/\.jpe?g$/i.test(String(name)) ? '.jpg' : '.png'}`);
    writeFileSync(file, asBytes(bytes));
    let seen = statSync(file).mtimeMs;
    let timer: NodeJS.Timeout | undefined;
    const sender = e.sender;
    // Programs often save by replacing the file, in several steps, so this looks once it has settled.
    const watcher: FSWatcher = watch(dir, () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          const now = statSync(file);
          if (now.mtimeMs === seen || !now.size || now.size > 200 * 1024 * 1024) return;
          seen = now.mtimeMs;
          if (!sender.isDestroyed()) sender.send('image:changed', id, new Uint8Array(readFileSync(file)));
        } catch {
          /* In the middle of being replaced. The next change will come. */
        }
      }, 400);
    });
    imageEdits.set(id, () => {
      clearTimeout(timer);
      watcher.close();
      imageEdits.delete(id);
      rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
    });
    const problem = !app.isPackaged && process.env.FOLIO_TEST_NO_OPEN ? '' : await shell.openPath(file);
    if (problem) {
      imageEdits.get(id)?.();
      throw new Error(problem);
    }
    return file;
  });
  ipcMain.handle('image:stop', (e, id: string) => {
    fromPage(e);
    imageEdits.get(String(id))?.();
  });
  app.on('will-quit', () => {
    for (const stop of [...imageEdits.values()]) stop();
  });

  // Scanning goes through Windows Image Acquisition, which shows the system's own dialog.
  ipcMain.handle('scan:acquire', async (e) => {
    fromPage(e);
    if (process.platform !== 'win32') throw new Error('Scanning is available on Windows.');
    const file = join(app.getPath('temp'), `folio-scan-${Date.now()}.jpg`);
    const script = `$d = New-Object -ComObject WIA.CommonDialog; $i = $d.ShowAcquireImage(1, 0, 0, '{B96B3CAE-0728-11D3-9D7B-0000F81EF32E}'); if ($i -eq $null) { exit 3 }; $i.SaveFile('${file.replace(/'/g, "''")}')`;
    await new Promise<void>((resolve, reject) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: false }, (err) => (err ? reject(new Error((err as { code?: number }).code === 3 ? 'The scan was cancelled.' : 'The scanner could not be reached.')) : resolve())));
    const bytes = new Uint8Array(readFileSync(file));
    rmSync(file, { force: true });
    return bytes;
  });

  // Revocation checks and timestamps. Certificates and documents name these addresses, so only
  // hosts an administrator has listed are ever contacted.
  ipcMain.handle('net:fetch', async (e, url: string, body?: unknown, contentType?: string) => {
    fromPage(e);
    const u = new URL(String(url));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Only web addresses can be fetched');
    if (!policy.networkAllowlist.includes(u.hostname) && !policy.networkAllowlist.includes('*')) throw new Error(`The host ${u.hostname} is not on the allowed list for signature checks. An administrator can add it to the policy.`);
    const res = await net.fetch(u.href, body ? { method: 'POST', body: asBytes(body) as BodyInit, headers: contentType ? { 'Content-Type': String(contentType) } : undefined, redirect: 'error' } : { redirect: 'error' });
    if (!res.ok) throw new Error(`${u.hostname} answered ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  });

  // Recognition languages and spelling. A download happens only when someone asks for that language.
  ipcMain.handle('ocr:languages', (e) => {
    fromPage(e);
    const added = existsSync(OCR_DATA()) ? readdirSync(OCR_DATA()).filter((f) => f.endsWith('.traineddata.gz')).map((f) => f.split('.')[0]) : [];
    return { installed: [...new Set(['eng', ...added])].sort(), downloads: !policy.disableLanguageDownloads };
  });
  ipcMain.handle('ocr:install', async (e, language: string, data?: unknown) => {
    fromPage(e);
    const code = String(language);
    if (!isOcrLanguageCode(code)) throw new Error(`"${code}" is not a language code. Use one such as deu or chi_sim.`);
    let got: Uint8Array;
    let from = 'a file';
    if (data !== undefined && data !== null) got = asBytes(data);
    else {
      if (policy.disableLanguageDownloads) throw new Error('An administrator has turned off getting languages over the network. Add the data from a file instead.');
      const address = ocrLanguageAddress(code, policy.ocrLanguageUrl || undefined);
      const res = await net.fetch(address.href);
      if (!res.ok) throw new Error(`${address.hostname} answered ${res.status} for ${code}`);
      got = new Uint8Array(await res.arrayBuffer());
      from = address.href;
    }
    const packed = got[0] === 0x1f && got[1] === 0x8b;
    const raw = packed ? gunzipSync(got) : got;
    const problem = ocrDataProblem(raw);
    if (problem) throw new Error(`What came for ${code} is not usable. ${problem}`);
    const out = packed ? got : gzipSync(raw);
    mkdirSync(OCR_DATA(), { recursive: true });
    writeFileSync(join(OCR_DATA(), `${code}.traineddata.gz`), out);
    return { language: code, bytes: out.length, sha256: createHash('sha256').update(out).digest('hex'), from };
  });
  ipcMain.handle('dict:list', (e) => {
    fromPage(e);
    const added = existsSync(DICTIONARIES()) ? readdirSync(DICTIONARIES()).filter((f) => f.endsWith('.aff')).map((f) => f.slice(0, -4)) : [];
    return [...new Set(['en', ...added])].sort();
  });
  ipcMain.handle('dict:add', (e, language: string, aff: unknown, dic: unknown) => {
    fromPage(e);
    const name = String(language);
    if (!/^[A-Za-z0-9_-]{2,24}$/.test(name)) throw new Error(`"${name}" is not a language name. Use one such as de or pt-BR.`);
    mkdirSync(DICTIONARIES(), { recursive: true });
    writeFileSync(join(DICTIONARIES(), `${name}.aff`), asBytes(aff));
    writeFileSync(join(DICTIONARIES(), `${name}.dic`), asBytes(dic));
  });
  ipcMain.handle('spell:state', (e) => {
    fromPage(e);
    const s = session.defaultSession;
    return { enabled: s.isSpellCheckerEnabled(), languages: s.getSpellCheckerLanguages(), available: s.availableSpellCheckerLanguages, downloads: !policy.disableLanguageDownloads || !!policy.dictionaryUrl };
  });
  ipcMain.handle('spell:set', (e, change: { enabled?: boolean; languages?: string[] }) => {
    fromPage(e);
    const s = session.defaultSession;
    if (typeof change?.enabled === 'boolean') s.setSpellCheckerEnabled(change.enabled);
    if (Array.isArray(change?.languages)) s.setSpellCheckerLanguages(change.languages.map(String).filter((l) => s.availableSpellCheckerLanguages.includes(l)));
    return { enabled: s.isSpellCheckerEnabled(), languages: s.getSpellCheckerLanguages() };
  });

  // Trusted lists kept for this person. What goes in has already been checked, by the same engine, in the page.
  const TRUST_LISTS = (): string => dataFile('trust-lists');
  const keptLists = (): Array<{ list: { id: string }; anchors: string[] }> => (existsSync(TRUST_LISTS()) ? readdirSync(TRUST_LISTS()).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(TRUST_LISTS(), f), 'utf8'))) : []);
  ipcMain.handle('trust:list', (e) => {
    fromPage(e);
    return keptLists().map((k) => k.list);
  });
  ipcMain.handle('trust:keep', (e, list: { id: string }, anchors: unknown) => {
    fromPage(e);
    if (!/^[\w-]{1,64}$/.test(String(list?.id))) throw new Error('That is not a usable name for a list.');
    if (!Array.isArray(anchors) || !anchors.every((a) => a instanceof Uint8Array)) throw new Error('Expected certificates');
    mkdirSync(TRUST_LISTS(), { recursive: true });
    writeFileSync(join(TRUST_LISTS(), `${list.id}.json`), JSON.stringify({ list, anchors: (anchors as Uint8Array[]).map((a) => Buffer.from(a).toString('base64')) }));
  });
  ipcMain.handle('trust:remove', (e, id: string) => {
    fromPage(e);
    if (!/^[\w-]{1,64}$/.test(String(id))) return false;
    const file = join(TRUST_LISTS(), `${id}.json`);
    if (!existsSync(file)) return false;
    rmSync(file);
    return true;
  });
  ipcMain.handle('trust:anchors', (e) => {
    fromPage(e);
    return keptLists().flatMap((k) => k.anchors.map((a) => new Uint8Array(Buffer.from(a, 'base64'))));
  });

  ipcMain.handle('certs:list', async (e) => {
    fromPage(e);
    return process.platform === 'win32' ? listWindowsCertificates() : [];
  });

  ipcMain.handle('speech:speak', (e, text: string, options: { voice?: string; rate?: number }) => {
    fromPage(e);
    return speakToWav(String(text), { voice: options?.voice ? String(options.voice) : undefined, rate: Number(options?.rate ?? 0) });
  });
  ipcMain.handle('speech:voices', (e) => {
    fromPage(e);
    return listVoices();
  });

  // The operating system's trusted roots, and Acrobat's trusted identities on this machine, read only when asked.
  ipcMain.handle('trust:system', (e) => {
    fromPage(e);
    return systemRootCertificates();
  });
  ipcMain.handle('trust:acrobatFiles', (e) => {
    fromPage(e);
    return acrobatTrustFiles().map((f) => ({ name: f.name, data: f.data }));
  });

  // Printing straight to drivers, as the command line does it.
  const printing = printingHost();
  ipcMain.handle('print:format', (e) => {
    fromPage(e);
    return printing.format;
  });
  ipcMain.handle('print:printers', (e) => {
    fromPage(e);
    return printing.printers();
  });
  ipcMain.handle('print:capabilities', (e, printer: string) => {
    fromPage(e);
    return printing.capabilities(String(printer));
  });
  ipcMain.handle('print:job', (e, data: Uint8Array, job: Record<string, unknown>) => {
    fromPage(e);
    if (!(data instanceof Uint8Array) || typeof job?.printer !== 'string') throw new Error('A print job needs its pages and a printer');
    // A file to write the job to may only be one the person chose, never one the page names on its own.
    const outputFile = typeof job.outputFile === 'string' && job.outputFile ? String(job.outputFile) : undefined;
    if (outputFile && !chosenPrintFiles.has(outputFile)) throw new Error('Choose where the printed file goes first');
    if (outputFile) chosenPrintFiles.delete(outputFile);
    return printing.print(data, { ...job, outputFile });
  });
  ipcMain.handle('print:choosePrintFile', async (e, name: string) => {
    fromPage(e);
    // Whoever starts the app can say where printed files go, as the tests do; a page never can.
    if (process.env.FOLIO_PRINT_TO) {
      chosenPrintFiles.add(process.env.FOLIO_PRINT_TO);
      return process.env.FOLIO_PRINT_TO;
    }
    const r = await dialog.showSaveDialog(mainWindow!, { defaultPath: String(name || 'Printed.pdf'), filters: [{ name: 'PDF', extensions: ['pdf'] }, { name: 'XPS', extensions: ['xps', 'oxps'] }] });
    if (r.canceled || !r.filePath) return null;
    chosenPrintFiles.add(r.filePath);
    return r.filePath;
  });
  ipcMain.handle('print:preferences', (e, printer: string) => {
    fromPage(e);
    return printing.preferences?.(String(printer));
  });
}

let fontsOnThisMachine: InstalledFonts | undefined;

function installedFonts(): InstalledFonts {
  fontsOnThisMachine ??= new InstalledFonts(
    {
      list: (dir) => {
        try {
          return readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, folder: e.isDirectory() }));
        } catch {
          return [];
        }
      },
      read: (path, offset, length) => {
        const fd = openSync(path, 'r');
        try {
          const out = new Uint8Array(length);
          return out.subarray(0, readSync(fd, out, 0, length, offset));
        } finally {
          closeSync(fd);
        }
      },
      size: (path) => statSync(path).size,
      readAll: (path) => new Uint8Array(readFileSync(path)),
    },
    // The machine's fonts, then the open ones that come with Folio to stand in for Office's.
    [...fontFolders(process.platform, process.env), join(RENDERER, 'vendor', 'fonts')],
  );
  return fontsOnThisMachine;
}

const OCR_DATA = (): string => dataFile('ocr-languages');
const DICTIONARIES = (): string => dataFile('dictionaries');

/** The file behind an address for language data. Only these exact forms, so an address can never walk out of the folder. */
function addedLanguageFile(pathname: string): { path: string } | null {
  const ocr = /^\/vendor\/tesseract\/lang\/([a-z_]{3,16})\.traineddata\.gz$/.exec(pathname);
  if (ocr) return { path: join(OCR_DATA(), `${ocr[1]}.traineddata.gz`) };
  const dict = /^\/vendor\/dict\/([A-Za-z0-9_-]{2,24})\.(aff|dic)$/.exec(pathname);
  if (dict) return { path: join(DICTIONARIES(), `${dict[1]}.${dict[2]}`) };
  return null;
}

function registerProtocol(): void {
  protocol.handle('folio', (request) => {
    const url = new URL(request.url);
    // Only the fixed list of each system's fonts, chosen by the kind of text and never by a path.
    const script = /^\/system-font\/(han|kana|hangul)$/.exec(url.pathname)?.[1] as 'han' | 'kana' | 'hangul' | undefined;
    if (url.host === 'app' && script) {
      const found = (SYSTEM_FONT_PATHS[process.platform]?.[script] ?? []).find((p) => existsSync(p));
      return found ? new Response(readFileSync(found) as BodyInit, { headers: { 'Content-Type': 'font/collection', 'X-Content-Type-Options': 'nosniff' } }) : new Response('Not found', { status: 404 });
    }
    // A font the document names, found by its family and never by a path.
    if (url.host === 'app' && url.pathname === '/named-font') {
      const found = installedFonts().find(url.searchParams.get('family') ?? '', { bold: url.searchParams.get('bold') === '1', italic: url.searchParams.get('italic') === '1' });
      return found ? new Response(found as BodyInit, { headers: { 'Content-Type': 'font/ttf', 'X-Content-Type-Options': 'nosniff' } }) : new Response('Not found', { status: 404 });
    }
    // A plug-in's own files, from the one folder an administrator named, to run in the engine's thread with no more rights than it has.
    const pluginFile = url.host === 'app' ? /^\/vendor\/plugins\/([a-z][a-z0-9-]{0,40})\/([\w./-]+\.(?:mjs|js|json|wasm))$/.exec(url.pathname) : null;
    if (pluginFile) {
      const folder = policy.pluginFolder ? resolve(policy.pluginFolder, pluginFile[1]) : '';
      const target = folder ? normalize(join(folder, pluginFile[2])) : '';
      if (!folder || !target.startsWith(folder + sep) || !existsSync(target) || !statSync(target).isFile()) return new Response('Not found', { status: 404 });
      return new Response(readFileSync(target) as BodyInit, { headers: { 'Content-Type': MIME[extname(target)] ?? 'application/octet-stream', 'Content-Security-Policy': CONTENT_SECURITY_POLICY, 'X-Content-Type-Options': 'nosniff' } });
    }
    // Languages someone has added live with their other data, and are asked for at the same addresses as the ones that come with the app.
    const added = url.host === 'app' ? addedLanguageFile(url.pathname) : null;
    if (added && existsSync(added.path) && !existsSync(join(RENDERER, url.pathname))) return new Response(readFileSync(added.path) as BodyInit, { headers: { 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' } });
    const root = resolve(RENDERER);
    const target = normalize(join(root, decodeURIComponent(url.pathname)));
    if (url.host !== 'app' || (target !== root && !target.startsWith(root + sep)) || !existsSync(target) || !statSync(target).isFile()) return new Response('Not found', { status: 404 });
    return new Response(readFileSync(target) as BodyInit, { headers: { 'Content-Type': MIME[extname(target)] ?? 'application/octet-stream', 'Content-Security-Policy': CONTENT_SECURITY_POLICY, 'X-Content-Type-Options': 'nosniff' } });
  });
}

/**
 * Draws one page and leaves. This is how Explorer's thumbnails and preview pane get their pictures, so
 * that a PDF from anywhere is only ever read in the sandboxed page, never in Explorer's own process.
 */
function renderForShell(args: string[]): void {
  const [input, output, size, page] = args;
  // Nothing here needs to be fast at the cost of a GPU process.
  app.disableHardwareAcceleration();
  const fail = (why: string): void => {
    console.error(why);
    app.exit(1);
  };
  setTimeout(() => fail('Drawing the page took too long.'), 18000);
  void app.whenReady().then(() => {
    policy = { ...(({}) as DesktopPolicy) };
    registerProtocol();
    ipcMain.handle('render:input', () => ({ bytes: new Uint8Array(readFileSync(input)), size: Number(size) || 256, page: Number(page) || 1 }));
    ipcMain.on('render:done', (_e, png: Uint8Array | null, why?: string) => {
      if (!png) return fail(why ?? 'The page could not be drawn.');
      writeFileSync(output, png);
      app.exit(0);
    });
    const win = new BrowserWindow({ show: false, webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, offscreen: true } });
    void win.loadURL('folio://app/index.html#folio-render');
  });
}

/**
 * Picks up what the "Folio PDF" printer writes, and opens it. A file is taken once it has stopped
 * growing, moved out of the shared folder, and opened from there, as any other file would be.
 */
/** Files the person chose in a save dialog for a print job to write to. A page cannot name one by itself. */
const chosenPrintFiles = new Set<string>();

function watchPrintFolder(): void {
  const folder = process.env.FOLIO_PRINT_FOLDER ?? (process.env.ProgramData ? join(process.env.ProgramData, 'Folio', 'print') : '');
  if (!folder) return;
  const sizes = new Map<string, number>();
  setInterval(() => {
    let names: string[];
    try {
      names = readdirSync(folder).filter((n) => n.toLowerCase().endsWith('.pdf'));
    } catch {
      return; // No printer here.
    }
    for (const name of names) {
      const from = join(folder, name);
      try {
        const { size } = statSync(from);
        if (!size || sizes.get(name) !== size) {
          sizes.set(name, size);
          continue;
        }
        sizes.delete(name);
        const target = join(mkdtempSync(join(tmpdir(), 'folio-printed-')), `Printed ${new Date().toLocaleString().replace(/[\\/:*?"<>|]/g, '-')}.pdf`);
        copyFileSync(from, target);
        rmSync(from);
        openOrQueue(target);
        mainWindow?.focus();
      } catch {
        /* The print service still has it. It will be there next time. */
      }
    }
  }, 1000);
}

const renderArgs = process.argv.indexOf('--folio-render');
if (renderArgs >= 0) renderForShell(process.argv.slice(renderArgs + 1));
else if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', (_e, argv) => {
    handleArgv(argv);
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  app.on('open-file', (e, path) => {
    e.preventDefault();
    openOrQueue(path);
  });
  void app.whenReady().then(async () => {
    // A development build can be pointed at a test policy. An installed copy reads only the machine's own.
    policy = await loadPolicy(app.isPackaged ? undefined : process.env.FOLIO_POLICY_FILE);
    // Presenting needs the screen. Nothing else a page might ask for is ever granted.
    session.defaultSession.setPermissionRequestHandler((_w, permission, cb, details) => cb((permission === 'media' && (details as { mediaTypes?: string[] }).mediaTypes?.length === 1 && (details as { mediaTypes?: string[] }).mediaTypes?.[0] === 'audio') || permission === 'clipboard-sanitized-write' || permission === 'fullscreen'));
    // Windows already knows some languages for spelling as you type. Chromium fetches any others from Google's servers
    // the moment one is chosen, so a machine with downloads off points that at nothing, and a mirror can stand in.
    if (policy.dictionaryUrl) session.defaultSession.setSpellCheckerDictionaryDownloadURL(policy.dictionaryUrl.endsWith('/') ? policy.dictionaryUrl : `${policy.dictionaryUrl}/`);
    else if (policy.disableLanguageDownloads) session.defaultSession.setSpellCheckerDictionaryDownloadURL('http://127.0.0.1:9/');
    registerProtocol();
    registerIpc();
    buildMenu();
    mainWindow = createWindow();
    handleArgv(process.argv);
    watchPrintFolder();
    // Looks once, a little after starting, so that a slow answer cannot hold the app up.
    setTimeout(() => {
      lookForUpdate().then((u) => {
        if (u.available) mainWindow?.webContents.send('update:available', { version: u.version, notes: u.notes });
      }, (e: Error) => console.error(`Looking for an update failed: ${e.message}`));
    }, Number(process.env.FOLIO_TEST_UPDATE_DELAY ?? 10000));
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow();
  });
}
