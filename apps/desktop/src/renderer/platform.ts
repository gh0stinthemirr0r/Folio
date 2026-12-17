// What differs between the desktop app and a browser tab.

export interface ServerReply {
  status: number;
  contentType: string;
  body: Uint8Array;
}

export interface DesktopBridge {
  openFiles(): Promise<Array<{ path: string; name: string; bytes: Uint8Array }>>;
  readRecent(path: string): Promise<{ path: string; name: string; bytes: Uint8Array } | null>;
  saveFile(path: string, bytes: Uint8Array): Promise<void>;
  saveAs(suggestedName: string, bytes: Uint8Array): Promise<string | null>;
  htmlToPdf(html: string): Promise<Uint8Array>;
  /** What is on the clipboard, in the richest form it is there in, or null. */
  clipboardRead(): Promise<{ kind: 'html' | 'rtf' | 'text'; text: string } | { kind: 'image'; png: Uint8Array } | null>;
  webPageToPdf(url: string, levels: number, options?: { maxPages?: number; otherSites?: boolean }): Promise<Uint8Array[]>;
  captureSources(): Promise<Array<{ id: string; name: string; kind: 'screen' | 'window'; thumbnail: Uint8Array | null }>>;
  captureScreen(id?: string, options?: { hideApp?: boolean }): Promise<Uint8Array>;
  scanPage(): Promise<Uint8Array>;
  trustLists(): Promise<never[]>;
  keepTrustList(list: unknown, anchors: Uint8Array[]): Promise<void>;
  removeTrustList(id: string): Promise<boolean>;
  trustListAnchors(): Promise<Uint8Array[]>;
  ocrLanguages(): Promise<{ installed: string[]; downloads: boolean }>;
  installOcrLanguage(language: string, data?: Uint8Array): Promise<{ language: string; bytes: number; sha256: string; from: string }>;
  dictionaries(): Promise<string[]>;
  addDictionary(language: string, aff: Uint8Array, dic: Uint8Array): Promise<void>;
  spellState(): Promise<{ enabled: boolean; languages: string[]; available: string[]; downloads: boolean }>;
  setSpelling(change: { enabled?: boolean; languages?: string[] }): Promise<{ enabled: boolean; languages: string[] }>;
  fetch(url: string, body?: Uint8Array, contentType?: string): Promise<Uint8Array>;
  serverStatus(): Promise<{ origin: string | null; email: string | null; disabled: boolean; fixed: boolean }>;
  serverConfig(address: string): Promise<{ oidc: boolean; passwords: boolean }>;
  serverSignIn(address: string, email: string, password: string): Promise<{ origin: string; email: string }>;
  serverSignInSso(address: string): Promise<{ origin: string; email: string }>;
  serverSignOut(): Promise<void>;
  serverRequest(method: string, path: string, body?: Uint8Array, contentType?: string): Promise<ServerReply>;
  recent(): Promise<Array<{ path: string; name: string }>>;
  policy(): Promise<Record<string, unknown>>;
  plugins(): Promise<Array<{ name: string; version: string; description?: string; main: string; error?: string }>>;
  certificates(): Promise<Array<{ thumbprint: string; subject: string; issuer: string; notAfter: string; hasPrivateKey: boolean }>>;
  editImage(id: string, name: string, bytes: Uint8Array): Promise<string>;
  stopImageEdit(id: string): Promise<void>;
  onImageChanged(listener: (id: string, bytes: Uint8Array) => void): void;
  checkForUpdate(): Promise<{ configured: boolean; current: string; available: boolean; version?: string; notes?: string }>;
  installUpdate(): Promise<string>;
  onUpdateAvailable(listener: (update: { version: string; notes?: string }) => void): void;
  cloudList(): Promise<Array<{ id: string; name: string; kind: string; connected: boolean; managed: boolean }>>;
  cloudAddWebDav(name: string, url: string, username: string, password: string): Promise<string>;
  cloudAddOAuth(kind: string, name: string, clientId: string, tenant?: string): Promise<string>;
  cloudConnect(id: string): Promise<void>;
  cloudRemove(id: string): Promise<void>;
  cloudBrowse(id: string, folder?: string): Promise<Array<{ id: string; name: string; folder: boolean; size?: number }>>;
  cloudOpen(id: string, file: string): Promise<Uint8Array>;
  cloudSave(id: string, folder: string | undefined, name: string, bytes: Uint8Array): Promise<{ id: string }>;
  speak(text: string, options: { voice?: string; rate?: number }): Promise<Uint8Array>;
  voices(): Promise<Array<{ name: string; language?: string; gender?: string }>>;
  printFormat(): Promise<'xps' | 'pdf'>;
  systemTrust(): Promise<Uint8Array[]>;
  acrobatTrustFiles(): Promise<Array<{ name: string; data: Uint8Array }>>;
  printers(): Promise<Array<{ name: string; isDefault: boolean; driver?: string; port?: string; status?: string; xpsDriver?: boolean }>>;
  printerCapabilities(printer: string): Promise<PrinterCaps>;
  printJob(data: Uint8Array, job: Record<string, unknown>): Promise<{ ok: boolean; status: string; jobId?: number; conflicts?: string }>;
  choosePrintFile(name: string): Promise<string | null>;
  printerPreferences(printer: string): Promise<void>;
  /** Another window on a copy of this document. */
  openWindow?(name: string, bytes: Uint8Array): Promise<void>;
  onOpenPath(listener: (file: { path: string; name: string; bytes: Uint8Array }) => void): () => void;
  onMenu(listener: (command: string) => void): () => void;
}

declare global {
  interface Window {
    folioDesktop?: DesktopBridge;
    showSaveFilePicker?: (o: unknown) => Promise<{ createWritable(): Promise<{ write(d: BlobPart): Promise<void>; close(): Promise<void> }>; name: string }>;
  }
}

export interface PrinterCaps {
  printer: string;
  features: Array<{ name: string; label: string; standard: boolean; options: Array<{ name: string; label: string }>; current?: string }>;
  papers: Array<{ option: string; label: string; width: number; height: number }>;
  duplex: boolean;
  color: boolean;
  maxCopies?: number;
  imageable?: [number, number, number, number];
}

export const desktop: DesktopBridge | undefined = window.folioDesktop;

const SERVER_TOKEN = 'folio.serverToken';
const SERVER_EMAIL = 'folio.serverEmail';

const stored = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

/**
 * Reaching a Folio server. In the desktop app the main process holds the sign-in, so the page never has
 * it. In a browser the app is served by the server itself, so the two share an origin.
 */
export const server = {
  /** Whether the person has to say which server, which a page served by one does not. */
  needsAddress: !!desktop,

  async status(): Promise<{ origin: string | null; email: string | null; disabled: boolean; fixed: boolean }> {
    if (desktop) return desktop.serverStatus();
    return { origin: location.origin, email: stored(SERVER_TOKEN) ? stored(SERVER_EMAIL) : null, disabled: false, fixed: true };
  },

  async config(address: string): Promise<{ oidc: boolean; passwords: boolean }> {
    if (desktop) return desktop.serverConfig(address);
    const res = await fetch('/v1/auth/config');
    if (!res.ok) throw new Error('No Folio server is answering here.');
    return (await res.json()) as { oidc: boolean; passwords: boolean };
  },

  /** Keeps what a sign-in gave, in a browser. */
  keep(token: string, email: string): void {
    try {
      localStorage.setItem(SERVER_TOKEN, token);
      localStorage.setItem(SERVER_EMAIL, email);
    } catch {
      /* Without storage there is no way to keep a sign-in here. */
    }
  },

  async signIn(address: string, email: string, password: string): Promise<void> {
    if (desktop) {
      await desktop.serverSignIn(address, email, password);
      return;
    }
    const res = await fetch('/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
    const data = (await res.json().catch(() => ({}))) as { token?: string; user?: { email: string }; message?: string };
    if (!res.ok || !data.token) throw new Error(data.message ?? `The server answered ${res.status}`);
    this.keep(data.token, data.user?.email ?? email);
  },

  async signInSso(address: string): Promise<void> {
    if (desktop) await desktop.serverSignInSso(address);
    else location.href = '/v1/auth/oidc/start';
  },

  /** A browser comes back from single sign-on with a code that works once. */
  async finishSso(code: string): Promise<void> {
    const res = await fetch('/v1/auth/oidc/exchange', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
    const data = (await res.json().catch(() => ({}))) as { token?: string; user?: { email: string }; message?: string };
    if (!res.ok || !data.token) throw new Error(data.message ?? 'The sign-in could not be finished.');
    this.keep(data.token, data.user?.email ?? '');
  },

  async signOut(): Promise<void> {
    if (desktop) {
      await desktop.serverSignOut();
      return;
    }
    const token = stored(SERVER_TOKEN);
    try {
      localStorage.removeItem(SERVER_TOKEN);
      localStorage.removeItem(SERVER_EMAIL);
    } catch {
      /* nothing was kept */
    }
    if (token) await fetch('/v1/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } }).catch(() => undefined);
  },

  async request(method: string, path: string, body?: Uint8Array, contentType?: string): Promise<ServerReply> {
    if (desktop) return desktop.serverRequest(method, path, body, contentType);
    const token = stored(SERVER_TOKEN);
    const res = await fetch(path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(contentType ? { 'Content-Type': contentType } : {}) }, body: body as BodyInit | undefined });
    return { status: res.status, contentType: res.headers.get('content-type') ?? '', body: new Uint8Array(await res.arrayBuffer()) };
  },
};

/** Offers bytes to the person as a file. Returns the name it was saved under, or null if declined. */
export async function saveAsFile(name: string, data: Uint8Array, mime = 'application/octet-stream'): Promise<{ name: string; path?: string } | null> {
  if (desktop) {
    const path = await desktop.saveAs(name, data);
    return path ? { name: path.replace(/^.*[\\/]/, ''), path } : null;
  }
  const blob = new Blob([data as BlobPart], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  return { name };
}

export function pickFiles(accept?: string, multiple = false): Promise<Array<{ name: string; bytes: Uint8Array }>> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = multiple;
    if (accept) input.accept = accept;
    input.onchange = async () => {
      const files = [...(input.files ?? [])];
      void Promise.all(files.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) }))).then(resolve, reject);
    };
    input.oncancel = () => resolve([]);
    input.click();
  });
}

const PREFS_KEY = 'folio.prefs';

export interface SavedStep {
  action: string;
  label?: string;
  params?: Record<string, unknown>;
  prompt?: boolean;
  continueOnError?: boolean;
  instruction?: string;
}

export interface SavedAction {
  name: string;
  description?: string;
  steps: SavedStep[];
}

export interface Prefs {
  /** Trusts the operating system's own root certificates when validating signatures. */
  trustSystemRoots?: boolean;
  /** Preflight profiles people wrote here. */
  preflightProfiles?: Array<Record<string, unknown>>;
  /** Lets a document's clips start by themselves when their page opens. */
  clipsStartThemselves?: boolean;
  /** Words the spelling check leaves alone, and the languages it checks in. */
  spellIgnore?: string[];
  spellLanguages?: string[];
  /** Trap presets saved by name, and how each ink traps. */
  trapPresets?: Array<Record<string, unknown>>;
  inkSettings?: Record<string, { density?: number; type?: string }>;
  theme: 'system' | 'light' | 'dark';
  author: string;
  scripting: boolean;
  zoom: string;
  showThumbnails: boolean;
  allowNetwork: boolean;
  trustedCertificates: string[];
  recentWeb: string[];
  language: string;
  /** Commands the person has pinned, their custom tool set. */
  pinned: string[];
  /** Pinned tools saved by name. */
  toolSets?: Array<{ name: string; commands: string[] }>;
  /** Protection settings saved by name, which hold no passwords. */
  securityPolicies?: Array<{ name: string; cipher?: string; print?: string; copy?: boolean; modify?: boolean; annotate?: boolean }>;
  /** Actions the person has built. */
  actions: SavedAction[];
  /** The language of the app's own words. Empty follows the system. */
  uiLanguage: string;
  /** The voice for reading aloud. Empty follows the system. */
  voice: string;
  speechRate: number;
  /** Replaces the colors pages are drawn in, for people who read better that way. */
  pageColors: 'document' | 'highContrast' | 'dark' | 'sepia';
}

export const DEFAULT_PREFS: Prefs = { actions: [], uiLanguage: '', voice: '', speechRate: 1, theme: 'system', author: '', scripting: true, zoom: 'page-width', showThumbnails: true, allowNetwork: false, trustedCertificates: [], recentWeb: [], language: 'en', pinned: [], pageColors: 'document' };

export function loadPrefs(): Prefs {
  try {
    return { ...DEFAULT_PREFS, ...(JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<Prefs>) };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function savePrefs(p: Prefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    /* A private window may refuse storage. Settings then last until the window closes. */
  }
}
