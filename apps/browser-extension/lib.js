// What the extension does, apart from the browser. Everything it needs comes in as arguments, so the
// same code runs in the browser and in tests. It acts only when a person asks, on the tab they asked
// about. It reads nothing in the background, and sends nothing anywhere but the server they named.

/** A file name from a page's title: what a person would type, without what file systems refuse. */
export function fileNameFor(title, url) {
  const base = (title || '').trim() || (() => {
    try {
      return new URL(url).hostname;
    } catch {
      return 'page';
    }
  })();
  const clean = base.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120).replace(/[. ]+$/, '');
  return `${clean || 'page'}.pdf`;
}

export function base64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** A server's address as people type it, or an error they can act on. */
export function normalizeServer(text) {
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(text.trim()) ? text.trim() : `https://${text.trim()}`);
  } catch {
    throw new Error('That does not look like an address.');
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !local) throw new Error('The server must use https, so that documents and sign-ins are not sent in the open.');
  return url.origin;
}

/** The pages this can work on. Browsers keep their own pages and stores out of reach of any extension. */
export function canCapture(url) {
  return /^(https?|file):/i.test(url ?? '');
}

export function isPdfUrl(url) {
  try {
    return /\.pdf$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** Prints what the browser shows in a tab to PDF, through the browser's own engine. */
export async function pageToPdf(chrome, tabId) {
  const target = { tabId };
  await chrome.debugger.attach(target, '1.3');
  try {
    const r = await chrome.debugger.sendCommand(target, 'Page.printToPDF', { printBackground: true, preferCSSPageSize: true });
    return base64ToBytes(r.data);
  } finally {
    await chrome.debugger.detach(target).catch(() => undefined);
  }
}

/** What the tab shows, as bytes: the PDF it holds if it is a PDF, otherwise the page printed. */
export async function bytesOfTab(chrome, fetchFn, tab) {
  if (isPdfUrl(tab.url)) {
    const res = await fetchFn(tab.url, { credentials: 'include' });
    if (!res.ok) throw new Error(`Could not read that PDF: the site answered ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
  return pageToPdf(chrome, tab.id);
}

export async function settingsOf(chrome) {
  const { server, token } = await chrome.storage.local.get(['server', 'token']);
  return { server: server || '', token: token || '' };
}

export async function signIn(chrome, fetchFn, serverText, email, password) {
  const server = normalizeServer(serverText);
  const res = await fetchFn(`${server}/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || `Could not sign in: the server answered ${res.status}`);
  // The password goes no further than that. What stays is the session token the server gave.
  await chrome.storage.local.set({ server, token: body.token, email });
  return { server, email };
}

export async function signOut(chrome) {
  await chrome.storage.local.remove(['token', 'email']);
}

export async function upload(fetchFn, settings, name, bytes) {
  if (!settings.server || !settings.token) throw new Error('Choose a server in the options first.');
  const form = new FormData();
  form.append('name', name);
  form.append('file', new Blob([bytes], { type: 'application/pdf' }), name);
  const res = await fetchFn(`${settings.server}/v1/documents`, { method: 'POST', headers: { Authorization: `Bearer ${settings.token}` }, body: form });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) throw new Error('Your sign-in has run out. Sign in again in the options.');
  if (!res.ok) throw new Error(body.message || `The server answered ${res.status}`);
  return body;
}

/** Bytes to a file in the person's downloads, by a name they can change. */
export async function saveToDownloads(chrome, bytes, name) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return chrome.downloads.download({ url: `data:application/pdf;base64,${btoa(s)}`, filename: name, saveAs: false });
}

/** Opens a link in a tab nobody sees, waits for it, prints it and closes it. */
export async function linkToPdf(chrome, url, timeoutMs = 30000) {
  const tab = await chrome.tabs.create({ url, active: false });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        chrome.tabs.onUpdated.removeListener(listen);
        reject(new Error('That page took too long to load.'));
      }, timeoutMs);
      function listen(id, change) {
        if (id === tab.id && change.status === 'complete') {
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(listen);
          resolve();
        }
      }
      chrome.tabs.onUpdated.addListener(listen);
    });
    const bytes = await pageToPdf(chrome, tab.id);
    const after = await chrome.tabs.get(tab.id);
    return { bytes, name: fileNameFor(after.title, url) };
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => undefined);
  }
}
