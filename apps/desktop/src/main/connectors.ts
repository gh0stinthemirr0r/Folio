// Opening from and saving to where people keep files. Each kind of store is the same four operations, so the
// rest of the app does not care which it is talking to. Fetching is passed in, so that these have no other way out.
import { localName, parseXml, xmlChildren, xmlDescend, xmlText } from '../../../../packages/core/src/xml';

export interface RemoteEntry {
  id: string;
  name: string;
  folder: boolean;
  size?: number;
  modified?: string;
}

export interface Store {
  list(folder?: string): Promise<RemoteEntry[]>;
  read(id: string): Promise<Uint8Array>;
  write(folder: string | undefined, name: string, data: Uint8Array): Promise<RemoteEntry>;
}

type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: BodyInit; redirect?: 'error' }) => Promise<Response>;

const PICKED_NAME = /^[^\\/:*?"<>|\x00-\x1f]{1,255}$/;

function checkName(name: string): string {
  if (!PICKED_NAME.test(name) || name === '.' || name === '..') throw new Error('That is not a usable file name');
  return name;
}

async function ok(res: Response, what: string): Promise<Response> {
  if (res.ok || res.status === 207) return res;
  if (res.status === 401) throw new SignInNeeded(`${what}: the store wants you to sign in again`);
  if (res.status === 403) throw new Error(`${what}: the store refused this`);
  if (res.status === 404) throw new Error(`${what}: it is not there any more`);
  throw new Error(`${what}: the store answered ${res.status}`);
}

/** The access token has expired, or was withdrawn. */
export class SignInNeeded extends Error {}

const bytesOf = async (res: Response): Promise<Uint8Array> => new Uint8Array(await res.arrayBuffer());

// ------------------------------------------------------------------ WebDAV, which is also Nextcloud and ownCloud

/**
 * Items are named by their paths, which come from the server, so each is checked to be under the address that was
 * set up. Otherwise an answer from the server could send the next request, with the password, somewhere else.
 */
export function webDavStore(base: string, authorization: string, fetchFn: Fetch): Store {
  const root = new URL(base.endsWith('/') ? base : `${base}/`);
  const headers = { Authorization: authorization };
  const inside = (path: string): URL => {
    const u = new URL(path, root);
    if (u.origin !== root.origin || !decodeURIComponent(u.pathname).startsWith(decodeURIComponent(root.pathname)) || decodeURIComponent(u.pathname).split('/').includes('..')) throw new Error('The store named a place outside the folder that was set up');
    return u;
  };
  return {
    async list(folder) {
      const at = inside(folder ?? root.pathname);
      const res = await ok(await fetchFn(at.href, { method: 'PROPFIND', redirect: 'error', headers: { ...headers, Depth: '1', 'Content-Type': 'application/xml' }, body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:displayname/><d:getcontentlength/><d:getlastmodified/><d:resourcetype/></d:prop></d:propfind>' }), 'Listing the folder');
      const out: RemoteEntry[] = [];
      for (const r of xmlDescend(parseXml(await res.text()), 'response')) {
        const href = xmlText(xmlDescend(r, 'href')[0]);
        if (!href) continue;
        const u = inside(href);
        if (u.pathname.replace(/\/$/, '') === at.pathname.replace(/\/$/, '')) continue;
        const types = xmlDescend(r, 'resourcetype')[0];
        const folderEntry = !!types && xmlChildren(types).some((c) => localName(c.name) === 'collection');
        const name = decodeURIComponent(u.pathname.replace(/\/$/, '').split('/').pop() ?? '');
        const size = Number(xmlText(xmlDescend(r, 'getcontentlength')[0]));
        out.push({ id: u.pathname, name, folder: folderEntry, size: Number.isFinite(size) && size > 0 ? size : undefined, modified: xmlText(xmlDescend(r, 'getlastmodified')[0]) || undefined });
      }
      return out.sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name));
    },
    async read(id) {
      return bytesOf(await ok(await fetchFn(inside(id).href, { redirect: 'error', headers }), 'Reading the file'));
    },
    async write(folder, name, data) {
      const dir = inside(folder ?? root.pathname);
      const target = inside(`${dir.pathname.replace(/\/$/, '')}/${encodeURIComponent(checkName(name))}`);
      await ok(await fetchFn(target.href, { method: 'PUT', redirect: 'error', headers: { ...headers, 'Content-Type': 'application/pdf' }, body: data as BodyInit }), 'Saving the file');
      return { id: target.pathname, name, folder: false, size: data.length };
    },
  };
}

// ------------------------------------------------------------------ OneDrive and SharePoint, through Microsoft Graph

export function graphStore(token: string, fetchFn: Fetch, base = 'https://graph.microsoft.com/v1.0'): Store {
  const headers = { Authorization: `Bearer ${token}` };
  const item = (id: string | undefined): string => (id ? `/me/drive/items/${encodeURIComponent(id)}` : '/me/drive/root');
  return {
    async list(folder) {
      const out: RemoteEntry[] = [];
      let next: string | undefined = `${base}${item(folder)}/children?$select=id,name,size,folder,file,lastModifiedDateTime&$top=200`;
      while (next && out.length < 5000) {
        // Follows only links on the same service, whatever an answer says.
        if (!next.startsWith(base)) throw new Error('The store named a place outside itself');
        const page = (await (await ok(await fetchFn(next, { redirect: 'error', headers }), 'Listing the folder')).json()) as { value: Array<{ id: string; name: string; size?: number; folder?: unknown; lastModifiedDateTime?: string }>; '@odata.nextLink'?: string };
        for (const v of page.value) out.push({ id: v.id, name: v.name, folder: !!v.folder, size: v.size, modified: v.lastModifiedDateTime });
        next = page['@odata.nextLink'];
      }
      return out.sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name));
    },
    async read(id) {
      // Graph answers with a redirect to where the bytes are, so this one has to follow it.
      return bytesOf(await ok(await fetchFn(`${base}${item(id)}/content`, { headers }), 'Reading the file'));
    },
    async write(folder, name, data) {
      const path = `${base}${item(folder)}:/${encodeURIComponent(checkName(name))}:`;
      // Larger files go up in pieces, in a session Graph opens for them.
      if (data.length <= 4 * 1024 * 1024) {
        const v = (await (await ok(await fetchFn(`${path}/content`, { method: 'PUT', redirect: 'error', headers: { ...headers, 'Content-Type': 'application/pdf' }, body: data as BodyInit }), 'Saving the file')).json()) as { id: string; name: string; size: number };
        return { id: v.id, name: v.name, folder: false, size: v.size };
      }
      const session = (await (await ok(await fetchFn(`${path}/createUploadSession`, { method: 'POST', redirect: 'error', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }) }), 'Starting the upload')).json()) as { uploadUrl: string };
      const piece = 320 * 1024 * 16;
      let last: { id?: string; name?: string; size?: number } = {};
      for (let at = 0; at < data.length; at += piece) {
        const chunk = data.subarray(at, Math.min(at + piece, data.length));
        const res = await ok(await fetchFn(session.uploadUrl, { method: 'PUT', redirect: 'error', headers: { 'Content-Range': `bytes ${at}-${at + chunk.length - 1}/${data.length}` }, body: chunk as BodyInit }), 'Uploading');
        last = (await res.json()) as typeof last;
      }
      return { id: last.id ?? '', name: last.name ?? name, folder: false, size: last.size ?? data.length };
    },
  };
}

// ------------------------------------------------------------------ Dropbox

/** Dropbox reads its arguments from a header, which can only hold plain characters. */
const dropboxArg = (o: unknown): string => JSON.stringify(o).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

export function dropboxStore(token: string, fetchFn: Fetch, api = 'https://api.dropboxapi.com/2', content = 'https://content.dropboxapi.com/2'): Store {
  const headers = { Authorization: `Bearer ${token}` };
  return {
    async list(folder) {
      const out: RemoteEntry[] = [];
      interface Page { entries: Array<{ '.tag': string; id: string; path_lower: string; name: string; size?: number; server_modified?: string }>; cursor: string; has_more: boolean }
      let page = (await (await ok(await fetchFn(`${api}/files/list_folder`, { method: 'POST', redirect: 'error', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ path: folder ?? '', limit: 500 }) }), 'Listing the folder')).json()) as Page;
      for (;;) {
        for (const e of page.entries) if (e['.tag'] !== 'deleted') out.push({ id: e.path_lower, name: e.name, folder: e['.tag'] === 'folder', size: e.size, modified: e.server_modified });
        if (!page.has_more || out.length > 5000) break;
        page = (await (await ok(await fetchFn(`${api}/files/list_folder/continue`, { method: 'POST', redirect: 'error', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ cursor: page.cursor }) }), 'Listing the folder')).json()) as Page;
      }
      return out.sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name));
    },
    async read(id) {
      return bytesOf(await ok(await fetchFn(`${content}/files/download`, { method: 'POST', redirect: 'error', headers: { ...headers, 'Dropbox-API-Arg': dropboxArg({ path: id }) } }), 'Reading the file'));
    },
    async write(folder, name, data) {
      if (data.length > 150 * 1024 * 1024) throw new Error('Files over 150 MB cannot be saved to Dropbox from here');
      const path = `${folder ?? ''}/${checkName(name)}`;
      const v = (await (await ok(await fetchFn(`${content}/files/upload`, { method: 'POST', redirect: 'error', headers: { ...headers, 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': dropboxArg({ path, mode: 'overwrite', mute: true }) }, body: data as BodyInit }), 'Saving the file')).json()) as { path_lower: string; name: string; size: number };
      return { id: v.path_lower, name: v.name, folder: false, size: v.size };
    },
  };
}

// ------------------------------------------------------------------ Google Drive

const DRIVE_FOLDER = 'application/vnd.google-apps.folder';

export function googleDriveStore(token: string, fetchFn: Fetch, api = 'https://www.googleapis.com/drive/v3', upload = 'https://www.googleapis.com/upload/drive/v3'): Store {
  const headers = { Authorization: `Bearer ${token}` };
  const quoted = (s: string): string => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  return {
    async list(folder) {
      const out: RemoteEntry[] = [];
      let pageToken: string | undefined;
      do {
        const q = new URLSearchParams({ q: `${quoted(folder ?? 'root')} in parents and trashed = false`, fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime)', pageSize: '200', ...(pageToken ? { pageToken } : {}) });
        const page = (await (await ok(await fetchFn(`${api}/files?${q}`, { redirect: 'error', headers }), 'Listing the folder')).json()) as { files: Array<{ id: string; name: string; mimeType: string; size?: string; modifiedTime?: string }>; nextPageToken?: string };
        for (const f of page.files) out.push({ id: f.id, name: f.name, folder: f.mimeType === DRIVE_FOLDER, size: f.size ? Number(f.size) : undefined, modified: f.modifiedTime });
        pageToken = page.nextPageToken;
      } while (pageToken && out.length < 5000);
      return out.sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name));
    },
    async read(id) {
      return bytesOf(await ok(await fetchFn(`${api}/files/${encodeURIComponent(id)}?alt=media`, { redirect: 'error', headers }), 'Reading the file'));
    },
    async write(folder, name, data) {
      checkName(name);
      // Drive allows several files of one name, so saving again has to find the one already there.
      const q = new URLSearchParams({ q: `name = ${quoted(name)} and ${quoted(folder ?? 'root')} in parents and trashed = false`, fields: 'files(id)' });
      const found = (await (await ok(await fetchFn(`${api}/files?${q}`, { redirect: 'error', headers }), 'Looking for the file')).json()) as { files: Array<{ id: string }> };
      if (found.files[0]) {
        const v = (await (await ok(await fetchFn(`${upload}/files/${encodeURIComponent(found.files[0].id)}?uploadType=media`, { method: 'PATCH', redirect: 'error', headers: { ...headers, 'Content-Type': 'application/pdf' }, body: data as BodyInit }), 'Saving the file')).json()) as { id: string; name: string };
        return { id: v.id, name: v.name, folder: false, size: data.length };
      }
      const boundary = `folio${Date.now().toString(36)}`;
      const head = new TextEncoder().encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: folder ? [folder] : undefined })}\r\n--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`);
      const tail = new TextEncoder().encode(`\r\n--${boundary}--\r\n`);
      const body = new Uint8Array(head.length + data.length + tail.length);
      body.set(head);
      body.set(data, head.length);
      body.set(tail, head.length + data.length);
      const v = (await (await ok(await fetchFn(`${upload}/files?uploadType=multipart`, { method: 'POST', redirect: 'error', headers: { ...headers, 'Content-Type': `multipart/related; boundary=${boundary}` }, body: body as BodyInit }), 'Saving the file')).json()) as { id: string; name: string };
      return { id: v.id, name: v.name, folder: false, size: data.length };
    },
  };
}

// ------------------------------------------------------------------ signing in

export type CloudKind = 'onedrive' | 'dropbox' | 'googledrive';

export interface OAuthSetup {
  authorize: string;
  token: string;
  scope: string;
  extra: Record<string, string>;
}

export function oauthSetup(kind: CloudKind, tenant = 'common'): OAuthSetup {
  switch (kind) {
    case 'onedrive':
      return { authorize: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`, token: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, scope: 'Files.ReadWrite offline_access', extra: {} };
    case 'dropbox':
      return { authorize: 'https://www.dropbox.com/oauth2/authorize', token: 'https://api.dropboxapi.com/oauth2/token', scope: 'files.content.read files.content.write files.metadata.read', extra: { token_access_type: 'offline' } };
    case 'googledrive':
      return { authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', scope: 'https://www.googleapis.com/auth/drive', extra: { access_type: 'offline', prompt: 'consent' } };
  }
}

export interface Tokens {
  access: string;
  refresh?: string;
  /** Milliseconds since 1970. */
  expires: number;
}

/** The first step of signing in with a proof key, which stands in for a secret an installed program cannot keep. */
export function authorizeAddress(setup: OAuthSetup, clientId: string, redirect: string, state: string, challenge: string): string {
  const q = new URLSearchParams({ client_id: clientId, response_type: 'code', redirect_uri: redirect, scope: setup.scope, state, code_challenge: challenge, code_challenge_method: 'S256', ...setup.extra });
  return `${setup.authorize}?${q}`;
}

/** Trades a code, or a refresh token, for an access token. */
export async function fetchTokens(setup: OAuthSetup, fields: Record<string, string>, fetchFn: Fetch, keepRefresh?: string): Promise<Tokens> {
  const res = await fetchFn(setup.token, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
  if (!res.ok) throw new SignInNeeded(`The sign-in was refused (${res.status})`);
  const t = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!t.access_token) throw new SignInNeeded('The sign-in gave no access');
  return { access: t.access_token, refresh: t.refresh_token ?? keepRefresh, expires: Date.now() + (t.expires_in ?? 3600) * 1000 };
}

export function storeFor(kind: CloudKind, token: string, fetchFn: Fetch): Store {
  return kind === 'onedrive' ? graphStore(token, fetchFn) : kind === 'dropbox' ? dropboxStore(token, fetchFn) : googleDriveStore(token, fetchFn);
}
