// The parts of the desktop app that talk to other services. They run here against stand-ins that check what is asked
// of them. No real cloud account is used, so the shapes of these requests rest on the services' published documentation.
import { describe, expect, it } from 'vitest';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { authorizeAddress, dropboxStore, fetchTokens, googleDriveStore, graphStore, oauthSetup, SignInNeeded, webDavStore } from '../../../apps/desktop/src/main/connectors';
import { checkDownload, checkUpdateAddress, installerName, isNewer, verifyManifest } from '../../../apps/desktop/src/main/updates';
import { parseRegQuery } from '../../../apps/desktop/src/main/policy';
import { clipboardContent } from '../../../apps/desktop/src/main/clipboard';

type Reply = { status?: number; body?: unknown; bytes?: Uint8Array };
interface Seen { url: string; method: string; headers: Record<string, string>; body?: unknown }

function stand(replies: (s: Seen) => Reply): { fetch: (url: string, init?: never) => Promise<Response>; seen: Seen[] } {
  const seen: Seen[] = [];
  return {
    seen,
    fetch: (async (url: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
      const s: Seen = { url, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body };
      seen.push(s);
      const r = replies(s);
      const body = r.bytes ?? (typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {}));
      return new Response(body as BodyInit, { status: r.status ?? 200 });
    }) as never,
  };
}

const PDF = new TextEncoder().encode('%PDF-1.7 stand-in');

describe('WebDAV', () => {
  const multistatus = (entries: string[]): string => `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${entries.join('')}</d:multistatus>`;
  const entry = (href: string, folder: boolean, size?: number): string => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${size ? `<d:getcontentlength>${size}</d:getcontentlength>` : ''}<d:getlastmodified>Mon, 02 Nov 2026 10:00:00 GMT</d:getlastmodified><d:resourcetype>${folder ? '<d:collection/>' : ''}</d:resourcetype></d:prop></d:propstat></d:response>`;
  const base = 'https://cloud.example.com/dav/files/me/';

  it('lists, reads and writes, with folders first and the folder itself left out', async () => {
    const s = stand((q) => (q.method === 'PROPFIND' ? { status: 207, body: multistatus([entry('/dav/files/me/', true), entry('/dav/files/me/b.pdf', false, 2048), entry('/dav/files/me/My%20Folder/', true)]) } : q.method === 'PUT' ? { status: 201 } : { bytes: PDF }));
    const store = webDavStore(base, 'Basic abc', s.fetch as never);
    const list = await store.list();
    expect(list.map((e) => [e.name, e.folder, e.size])).toEqual([['My Folder', true, undefined], ['b.pdf', false, 2048]]);
    expect(s.seen[0]).toMatchObject({ url: base, method: 'PROPFIND' });
    expect(s.seen[0].headers).toMatchObject({ Depth: '1', Authorization: 'Basic abc' });
    expect(await store.read(list[1].id)).toEqual(PDF);
    const saved = await store.write(list[0].id, 'A report, 1.pdf', PDF);
    expect(saved.name).toBe('A report, 1.pdf');
    expect(s.seen[2].url).toBe('https://cloud.example.com/dav/files/me/My%20Folder/A%20report%2C%201.pdf');
    expect(s.seen[2].method).toBe('PUT');
  });

  it('will not be sent anywhere else by what a server says', async () => {
    const evil = stand(() => ({ status: 207, body: multistatus([entry('https://evil.example.com/steal/', true)]) }));
    await expect(webDavStore(base, 'Basic abc', evil.fetch as never).list()).rejects.toThrow(/outside/);
    expect(evil.seen).toHaveLength(1);
    const up = stand(() => ({ status: 207, body: multistatus([entry('/dav/files/other/', true)]) }));
    await expect(webDavStore(base, 'Basic abc', up.fetch as never).list()).rejects.toThrow(/outside/);
    const store = webDavStore(base, 'Basic abc', stand(() => ({})).fetch as never);
    await expect(store.read('/dav/files/me/../../secrets.pdf')).rejects.toThrow(/outside/);
    await expect(store.read('https://evil.example.com/x.pdf')).rejects.toThrow(/outside/);
    await expect(store.write(undefined, '../../x.pdf', PDF)).rejects.toThrow(/usable file name/);
  });

  it('says plainly when it is refused', async () => {
    await expect(webDavStore(base, 'Basic x', stand(() => ({ status: 401 })).fetch as never).list()).rejects.toThrow(SignInNeeded);
    await expect(webDavStore(base, 'Basic x', stand(() => ({ status: 403 })).fetch as never).list()).rejects.toThrow(/refused/);
    await expect(webDavStore(base, 'Basic x', stand(() => ({ status: 500 })).fetch as never).list()).rejects.toThrow(/500/);
  });
});

describe('OneDrive, through Microsoft Graph', () => {
  const base = 'https://graph.microsoft.com/v1.0';

  it('lists every page, and keeps to the service', async () => {
    const s = stand((q) => (q.url.includes('skip') ? { body: { value: [{ id: '2', name: 'b.pdf', size: 5, file: {} }] } } : { body: { value: [{ id: '1', name: 'Work', folder: { childCount: 1 } }], '@odata.nextLink': `${base}/me/drive/root/children?skip=1` } }));
    const list = await graphStore('T', s.fetch as never).list();
    expect(list.map((e) => [e.id, e.folder])).toEqual([['1', true], ['2', false]]);
    expect(s.seen[0].headers.Authorization).toBe('Bearer T');
    expect(s.seen[0].url).toContain('/me/drive/root/children');
    const evil = stand(() => ({ body: { value: [], '@odata.nextLink': 'https://evil.example.com/next' } }));
    await expect(graphStore('T', evil.fetch as never).list()).rejects.toThrow(/outside/);
  });

  it('saves small files directly, and large ones in a session', async () => {
    const s = stand((q) => (q.url.endsWith('createUploadSession') ? { body: { uploadUrl: 'https://upload.example.com/s' } } : { body: { id: 'n', name: 'x.pdf', size: 1 } }));
    const store = graphStore('T', s.fetch as never);
    await store.write('folder1', 'x.pdf', PDF);
    expect(s.seen[0].url).toBe(`${base}/me/drive/items/folder1:/x.pdf:/content`);
    const big = new Uint8Array(6 * 1024 * 1024);
    await store.write(undefined, 'big.pdf', big);
    expect(s.seen[1].url).toBe(`${base}/me/drive/root:/big.pdf:/createUploadSession`);
    const chunks = s.seen.filter((q) => q.url === 'https://upload.example.com/s');
    expect(chunks.map((c) => c.headers['Content-Range'])).toEqual(['bytes 0-5242879/6291456', 'bytes 5242880-6291455/6291456']);
    // The session's address already says who is uploading, and the token stays with Graph.
    expect(chunks[0].headers.Authorization).toBeUndefined();
  });
});

describe('Dropbox', () => {
  it('lists through continuations, and carries plain characters in its header', async () => {
    const s = stand((q) => (q.url.endsWith('/continue') ? { body: { entries: [{ '.tag': 'file', id: 'id:2', path_lower: '/b.pdf', name: 'b.pdf', size: 3 }], cursor: 'c2', has_more: false } } : q.url.endsWith('list_folder') ? { body: { entries: [{ '.tag': 'folder', id: 'id:1', path_lower: '/a', name: 'A' }, { '.tag': 'deleted', id: 'x', path_lower: '/gone', name: 'gone' }], cursor: 'c1', has_more: true } } : q.url.endsWith('/upload') ? { body: { path_lower: '/é.pdf', name: 'é.pdf', size: 1 } } : { bytes: PDF }));
    const store = dropboxStore('T', s.fetch as never);
    expect((await store.list()).map((e) => e.name)).toEqual(['A', 'b.pdf']);
    expect(JSON.parse(s.seen[1].body as string)).toEqual({ cursor: 'c1' });
    expect(await store.read('/b.pdf')).toEqual(PDF);
    await store.write('/a', 'é.pdf', PDF);
    const header = s.seen.at(-1)!.headers['Dropbox-API-Arg'];
    expect(header).toBe('{"path":"/a/\\u00e9.pdf","mode":"overwrite","mute":true}');
    expect(/^[\x20-\x7e]+$/.test(header)).toBe(true);
    await expect(store.write(undefined, 'x.pdf', new Uint8Array(151 * 1024 * 1024))).rejects.toThrow(/150 MB/);
  });
});

describe('Google Drive', () => {
  it('asks safely, updates what is there, and creates what is not', async () => {
    const s = stand((q) => (q.url.includes('name+%3D') ? { body: { files: q.url.includes('existing') ? [{ id: 'f1' }] : [] } } : q.url.includes('alt=media') ? { bytes: PDF } : q.method === 'GET' ? { body: { files: [{ id: 'd', name: 'Docs', mimeType: 'application/vnd.google-apps.folder' }, { id: 'p', name: 'p.pdf', mimeType: 'application/pdf', size: '12' }] } } : { body: { id: 'new', name: 'n.pdf' } }));
    const store = googleDriveStore('T', s.fetch as never);
    const list = await store.list("it's");
    expect(list.map((e) => [e.name, e.folder, e.size])).toEqual([['Docs', true, undefined], ['p.pdf', false, 12]]);
    // A quote in an id cannot change what the query means.
    expect(new URL(s.seen[0].url).searchParams.get('q')).toBe("'it\\'s' in parents and trashed = false");
    await store.write(undefined, 'existing.pdf', PDF);
    expect(s.seen.at(-1)).toMatchObject({ method: 'PATCH', url: 'https://www.googleapis.com/upload/drive/v3/files/f1?uploadType=media' });
    await store.write('d', 'n.pdf', PDF);
    const made = s.seen.at(-1)!;
    expect(made.method).toBe('POST');
    expect(made.headers['Content-Type']).toMatch(/^multipart\/related; boundary=/);
    const text = new TextDecoder().decode(made.body as Uint8Array);
    expect(text).toContain('{"name":"n.pdf","parents":["d"]}');
    expect(text).toContain('%PDF-1.7 stand-in');
  });
});

describe('signing in to a service', () => {
  it('asks with a proof key, and keeps the refresh token if the answer has none', async () => {
    const setup = oauthSetup('onedrive', 'contoso');
    const u = new URL(authorizeAddress(setup, 'client', 'http://localhost/folio-oauth', 'st', 'ch'));
    expect(u.origin + u.pathname).toBe('https://login.microsoftonline.com/contoso/oauth2/v2.0/authorize');
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ client_id: 'client', response_type: 'code', state: 'st', code_challenge: 'ch', code_challenge_method: 'S256', redirect_uri: 'http://localhost/folio-oauth' });
    expect(new URL(authorizeAddress(oauthSetup('dropbox'), 'c', 'r', 's', 'x')).searchParams.get('token_access_type')).toBe('offline');
    expect(new URL(authorizeAddress(oauthSetup('googledrive'), 'c', 'r', 's', 'x')).searchParams.get('access_type')).toBe('offline');
    const s = stand(() => ({ body: { access_token: 'A', expires_in: 100 } }));
    const t = await fetchTokens(setup, { grant_type: 'refresh_token', refresh_token: 'R' }, s.fetch as never, 'R');
    expect(t.access).toBe('A');
    expect(t.refresh).toBe('R');
    expect(t.expires).toBeGreaterThan(Date.now());
    expect(s.seen[0].body).toBe('grant_type=refresh_token&refresh_token=R');
    await expect(fetchTokens(setup, {}, stand(() => ({ status: 400 })).fetch as never)).rejects.toThrow(SignInNeeded);
    await expect(fetchTokens(setup, {}, stand(() => ({ body: {} })).fetch as never)).rejects.toThrow(SignInNeeded);
  });
});

describe('updates', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const data = new TextEncoder().encode('an installer');
  const manifest = { version: '2.0.0', url: 'https://updates.example.com/Folio-2.0.0-x64.exe', sha256: createHash('sha256').update(data).digest('hex'), size: data.length, notes: 'New.' };
  const signed = (m: unknown = manifest, by = privateKey) => {
    const text = JSON.stringify(m);
    return { manifest: text, signature: sign(null, Buffer.from(text), by).toString('base64') };
  };

  it('compares versions, and never treats something odd as newer', () => {
    expect(isNewer('1.10.0', '1.9.9')).toBe(true);
    expect(isNewer('2.0.0', '1.99.99')).toBe(true);
    expect(isNewer('1.0.0', '1.0.0')).toBe(false);
    expect(isNewer('0.9.0', '1.0.0')).toBe(false);
    expect(isNewer('9.9.9-beta', '1.0.0')).toBe(false);
    expect(isNewer('nonsense', '1.0.0')).toBe(false);
  });

  it('believes only what the set key signed', () => {
    expect(verifyManifest(signed(), key).version).toBe('2.0.0');
    const other = generateKeyPairSync('ed25519').privateKey;
    expect(() => verifyManifest(signed(manifest, other), key)).toThrow(/not signed/);
    const tampered = signed();
    tampered.manifest = tampered.manifest.replace('2.0.0', '9.0.0');
    expect(() => verifyManifest(tampered, key)).toThrow(/not signed/);
    expect(() => verifyManifest({} as never, key)).toThrow(/expected form/);
    expect(() => verifyManifest(signed({ ...manifest, sha256: 'short' }), key)).toThrow(/hash/);
    expect(() => verifyManifest(signed({ ...manifest, version: 'latest' }), key)).toThrow(/version/);
    expect(() => verifyManifest(signed({ ...manifest, size: -1 }), key)).toThrow(/size/);
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    expect(() => verifyManifest(signed(), rsa)).toThrow(/Ed25519/);
  });

  it('checks the download, the address and the kind of file', () => {
    expect(() => checkDownload(data, manifest)).not.toThrow();
    expect(() => checkDownload(new TextEncoder().encode('an installeR'), manifest)).toThrow(/signed hash/);
    expect(() => checkDownload(new Uint8Array(3), manifest)).toThrow(/size/);
    expect(() => checkUpdateAddress('http://updates.example.com/x', true)).toThrow(/https/);
    expect(() => checkUpdateAddress('http://localhost:9/x', false)).toThrow(/https/);
    expect(checkUpdateAddress('http://localhost:9/x', true).port).toBe('9');
    expect(checkUpdateAddress('https://updates.example.com/x', false).hostname).toBe('updates.example.com');
    expect(installerName(manifest, 'win32')).toBe('Folio-2.0.0.exe');
    expect(() => installerName({ ...manifest, url: 'https://x/run.bat' }, 'win32')).toThrow(/installer/);
    expect(() => installerName({ ...manifest, url: 'https://x/a.exe' }, 'linux')).toThrow(/installer/);
  });
});

describe('languages', () => {
  it('has every string in every language, and falls back sensibly', async () => {
    (globalThis as { document?: unknown }).document = { documentElement: {} };
    const { LANGUAGES, moreTranslations, pickLanguage, setLanguage, t, translationOrder, translationTable } = await import('../../../apps/desktop/src/renderer/i18n');
    const table = translationTable();
    expect(table.length).toBeGreaterThan(100);
    expect(new Set(table.map((r) => r[0])).size).toBe(table.length);
    for (const row of table) {
      expect(row, row[0]).toHaveLength(translationOrder.length + 1);
      for (const cell of row) expect(cell.trim().length, row[0]).toBeGreaterThan(0);
      // Keyboard shortcuts stay in what is translated.
      const key = /Ctrl\+(\w)/.exec(row[0])?.[1];
      if (key) for (const cell of row) expect(cell).toMatch(new RegExp(`\\+${key}\\)`));
    }
    // A language that left most words as English is a mistake in the table.
    translationOrder.forEach((code, i) => {
      const same = table.filter((row) => row[i + 1] === row[0]).length;
      expect(same, code).toBeLessThan(table.length * 0.2);
    });
    // The languages listed apart go in the table's order, which these strings show from end to end of it.
    const more = moreTranslations();
    const english = table.map((r) => r[0]);
    for (const { code, words } of more) {
      expect(words, code).toHaveLength(table.length);
      for (const w of words) expect(w.length, code).toBeGreaterThan(0);
      for (const [key, shows] of [['Open (Ctrl+O)', /\+O\)$/], ['Save (Ctrl+S)', /\+S\)$/], ['Print (Ctrl+P)', /\+P\)$/], ['Undo (Ctrl+Z)', /\+Z\)$/], ['Redo (Ctrl+Y)', /\+Y\)$/], ['Drop any PDF, Word, Excel, PowerPoint, image or text file here', /PowerPoint/], ['What are you working on?', /[?\uff1f\u061f]$/], ['What do you want to do?', /[?\uff1f\u061f]$/], ['Editable .docx from a PDF', /\.docx/], ['Export to Word', /Word/], ['That password was not right.', /[.\u3002]$/], ['Nothing matches that.', /[.\u3002]$/], ['This page has no text.', /[.\u3002]$/], ['Open a document to use this.', /[.\u3002]$/], ['Move the pointer over the map.', /[.\u3002]$/], ['This box has no text.', /[.\u3002]$/]] as Array<[string, RegExp]>) {
        expect(words[english.indexOf(key)], `${code}: ${key}`).toMatch(shows);
      }
      const same = words.filter((w, i) => w === english[i]).length;
      expect(same, code).toBeLessThan(table.length * 0.2);
    }
    expect(LANGUAGES).toHaveLength(28);
    expect(LANGUAGES.map((l) => l.code)).toEqual(['en', ...translationOrder, ...more.map((m) => m.code)]);
    expect(pickLanguage('', 'de-AT')).toBe('de');
    expect(pickLanguage('', 'sv-SE')).toBe('sv');
    expect(pickLanguage('', 'zh-TW')).toBe('zh-TW');
    expect(pickLanguage('', 'zh-Hant-HK')).toBe('zh-TW');
    expect(pickLanguage('', 'zh-CN')).toBe('zh');
    expect(pickLanguage('', 'nn-NO')).toBe('nb');
    expect(pickLanguage('', 'he-IL')).toBe('he');
    expect(pickLanguage('', 'iw')).toBe('he');
    expect(pickLanguage('', 'ar-EG')).toBe('ar');
    expect(pickLanguage('', 'fa-IR')).toBe('en');
    expect(pickLanguage('fr', 'de-DE')).toBe('fr');
    expect(pickLanguage('nonsense', 'es-MX')).toBe('es');
    setLanguage('sv');
    expect(t('Bookmarks')).toBe('Bokmärken');
    const root = (globalThis as unknown as { document: { documentElement: { dir?: string } } }).document.documentElement;
    expect(root.dir).toBe('ltr');
    setLanguage('ar');
    expect(root.dir).toBe('rtl');
    expect(t('Bookmarks')).toBe('الإشارات المرجعية');
    setLanguage('he');
    expect(root.dir).toBe('rtl');
    expect(t('Open (Ctrl+O)')).toBe('פתיחה (Ctrl+O)');
    setLanguage('sv');
    setLanguage('zh-TW');
    expect(t('from your organization')).toBe('來自您的組織');
    setLanguage('fr');
    expect(t('Bookmarks')).toBe('Signets');
    expect(t('A string nobody has translated')).toBe('A string nobody has translated');
    setLanguage('en');
    expect(t('Bookmarks')).toBe('Bookmarks');
  });
});

describe('desktop policy', () => {
  it('reads the new settings from Group Policy', () => {
    const p = parseRegQuery(`HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Folio
    updateUrl    REG_SZ    https://updates.example.com/latest.json
    updatePublicKey    REG_SZ    AAAA
    disableConnectors    REG_DWORD    0x1
    lockConnectors    REG_DWORD    0x0
`);
    expect(p).toEqual({ updateUrl: 'https://updates.example.com/latest.json', updatePublicKey: 'AAAA', disableConnectors: true, lockConnectors: false });
  });
});

describe('what a right click offers', () => {
  it('gives corrections for a misspelled word, then the usual edits, and only copying where nothing can be typed', async () => {
    const { editMenuItems } = await import('../../../apps/desktop/src/main/edit-menu');
    const flags = { canCut: true, canCopy: true, canPaste: false };
    const wrong = editMenuItems({ misspelledWord: 'thiss', dictionarySuggestions: ['this', "this's", 'hiss', 'kiss', 'miss', 'piss', 'chiss'], isEditable: true, selectionText: 'thiss', editFlags: flags });
    expect(wrong.slice(0, 6).map((i) => ('word' in i ? i.word : null))).toEqual(['this', "this's", 'hiss', 'kiss', 'miss', 'piss']);
    expect(wrong[6]).toEqual({ label: 'Add to dictionary', addWord: 'thiss' });
    expect(wrong.slice(8)).toEqual([{ role: 'cut', enabled: true }, { role: 'copy', enabled: true }, { role: 'paste', enabled: false }, { separator: true }, { role: 'selectAll' }]);
    expect(editMenuItems({ misspelledWord: 'zzzq', dictionarySuggestions: [], isEditable: true, selectionText: '', editFlags: flags })[0]).toEqual({ label: 'No suggestions', disabled: true });
    expect(editMenuItems({ misspelledWord: '', dictionarySuggestions: [], isEditable: false, selectionText: 'words', editFlags: flags })).toEqual([{ role: 'copy' }]);
    expect(editMenuItems({ misspelledWord: '', dictionarySuggestions: [], isEditable: false, selectionText: '', editFlags: flags })).toEqual([]);
  });
});

describe('the clipboard, for a PDF made from it', () => {
  // A stand-in in the web's shape, which Electron's clipboard follows: items, each with its types and a blob for each.
  const board = (o: Record<string, string | Uint8Array>) => ({
    read: async () => [{ types: Object.keys(o), getType: async (type: string) => new Blob([o[type] as BlobPart]) }],
  });
  const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47);

  it('takes the richest form there is', async () => {
    // Word puts a web page, rich text, a picture of the selection and plain text there at once.
    const word = '<html><body><!--StartFragment--><p><b>Minutes</b></p><!--EndFragment--></body></html>';
    expect(await clipboardContent(board({ 'text/html': word, 'text/rtf': '{\\rtf1 Minutes}', 'text/plain': 'Minutes', 'image/png': png }))).toEqual({ kind: 'html', text: word });
    // WordPad gives rich text and plain text.
    expect(await clipboardContent(board({ 'text/rtf': '{\\rtf1 Minutes}', 'text/plain': 'Minutes' }))).toEqual({ kind: 'rtf', text: '{\\rtf1 Minutes}' });
    // A picture copied from a web page comes with a page that holds only the picture, and the picture wins.
    expect(await clipboardContent(board({ 'text/html': '<meta charset="utf-8"><img src="https://example.com/a.png">', 'image/png': png }))).toEqual({ kind: 'image', png });
    expect(await clipboardContent(board({ 'text/plain': 'Plain words' }))).toEqual({ kind: 'text', text: 'Plain words' });
    expect(await clipboardContent(board({}))).toBeNull();
    // Script and style are not words a page shows.
    expect((await clipboardContent(board({ 'text/html': '<style>p{}</style><script>x()</script>', 'image/png': png })))?.kind).toBe('image');
  });
});
