import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createHash, createHmac, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { createServer as createTcpServer, Socket } from 'node:net';
import { TLSSocket, createSecureContext } from 'node:tls';
import { generateIdentity } from '@folio/core';
import { MailQueue, Message, buildMessage, sendSmtp, sendWebhook } from '../src/mail';
import { RightsServerError, SecurityHandler, flagsToPermissions, rightsServerOf, textToPdf, PdfDocument, saveDocument, pagesOf, stampText, addField, listFields, createAnnotation, listAnnotations, parseCertificate, validateSignatures, timestampClient, parseTimestampToken, extractPageText, updateFieldProperties, signatureFields, digest } from '@folio/core';
import { openPdf, pageText } from '@folio/render';
// @ts-expect-error the build script has no type declarations
import { options as buildOptions } from '../build.mjs';
import { App, createApp } from '../src/app';
import { verifyIdToken } from '../src/auth';

const dir = mkdtempSync(join(tmpdir(), 'folio-server-'));
const ADMIN = { email: 'admin@example.com', password: 'correct horse battery' };
let app: App;
let base: string;
let admin: string;
let editor: string;
let reviewer: string;
let viewer: string;
// Workers resolve native and other unbundled modules from the project's node_modules.
const cache = join(process.cwd(), '.folio-cache');
mkdirSync(cache, { recursive: true });
const buildDir = mkdtempSync(join(cache, 'server-test-'));
const workerPath = join(buildDir, 'ops-worker.mjs');

function pdf(text = 'Project update', fields = false): Uint8Array {
  const d = PdfDocument.create();
  pagesOf(d).addPage();
  pagesOf(d).addPage();
  stampText(d, 0, { text, fontSize: 14, anchor: 'top-left', offsetX: 72, offsetY: 72 });
  if (fields) {
    addField(d, { name: 'full_name', type: 'text', pageIndex: 0, rect: { x0: 72, y0: 500, x1: 300, y1: 524 }, required: true, tooltip: 'Full name' });
    addField(d, { name: 'color', type: 'combo', pageIndex: 0, rect: { x0: 72, y0: 460, x1: 300, y1: 484 }, options: ['Red', 'Blue'] });
    addField(d, { name: 'agree', type: 'checkbox', pageIndex: 0, rect: { x0: 72, y0: 420, x1: 90, y1: 438 } });
    addField(d, { name: 'age', type: 'text', pageIndex: 0, rect: { x0: 72, y0: 380, x1: 300, y1: 404 } });
    updateFieldProperties(d, 'age', { validate: 'AFRange_Validate(true, 18, true, 120);' });
  }
  return saveDocument(d);
}

const call = async (method: string, path: string, token: string | null, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any; bytes: Uint8Array; headers: Headers }> => {
  const h: Record<string, string> = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body instanceof Uint8Array) payload = body as BodyInit;
  else if (body !== undefined) {
    payload = JSON.stringify(body);
    h['Content-Type'] = 'application/json';
  }
  const res = await fetch(base + path, { method, headers: h, body: payload, redirect: 'manual' });
  const bytes = new Uint8Array(await res.arrayBuffer());
  let json: any = null;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, bytes, headers: res.headers };
};
const get = (p: string, t: string | null = admin) => call('GET', p, t);
const post = (p: string, b?: unknown, t: string | null = admin) => call('POST', p, t, b ?? {});

function upload(data: Uint8Array, fields: Record<string, string> = {}, name = 'file', filename = 'doc.pdf'): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  f.set(name, new Blob([data as BlobPart], { type: 'application/pdf' }), filename);
  return f;
}

async function userToken(email: string, role: string): Promise<string> {
  const password = 'a long enough password';
  expect((await post('/v1/admin/users', { email, role, password, name: email.split('@')[0] })).status).toBe(201);
  const signedIn = await post('/v1/auth/login', { email, password }, null);
  expect(signedIn.status).toBe(200);
  return signedIn.json.token;
}

async function newDoc(token = editor, data = pdf()): Promise<string> {
  const r = await call('POST', '/v1/documents', token, upload(data));
  expect(r.status).toBe(201);
  return r.json.id;
}

beforeAll(async () => {
  await build(buildOptions(buildDir));
  app = createApp({ dataDir: join(dir, 'data'), baseUrl: 'http://placeholder', masterKey: 'ab'.repeat(32), bootstrapAdmin: ADMIN, workerPath, workers: 2, policy: { commandTimeoutMs: 60000 }, uiDir: join(dir, 'ui') });
  const port = await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${port}`;
  admin = (await post('/v1/auth/login', ADMIN, null)).json.token;
  editor = await userToken('ed@example.com', 'editor');
  reviewer = await userToken('rev@example.com', 'reviewer');
  viewer = await userToken('view@example.com', 'viewer');
}, 120000);

afterAll(async () => {
  await app?.close();
  rmSync(buildDir, { recursive: true, force: true, maxRetries: 3 });
});

describe('sign-in and roles', () => {
  it('signs in, and refuses wrong passwords', async () => {
    expect((await get('/v1/auth/me')).json.user.email).toBe(ADMIN.email);
    expect((await post('/v1/auth/login', { email: ADMIN.email, password: 'wrong wrong wrong' }, null)).status).toBe(401);
    expect((await post('/v1/auth/login', { email: 'nobody@example.com', password: 'wrong wrong wrong' }, null)).status).toBe(401);
    expect((await get('/v1/auth/me', null)).status).toBe(401);
    expect((await get('/v1/auth/me', 'fs_madeup')).status).toBe(401);
  });

  it('stores only hashes of passwords and tokens', () => {
    const u = app.db.prepare('SELECT password_hash FROM users WHERE email = ?').get(ADMIN.email) as { password_hash: string };
    expect(u.password_hash).toMatch(/^scrypt\$/);
    expect(u.password_hash).not.toContain(ADMIN.password);
    const dump = JSON.stringify(app.db.prepare('SELECT token_hash FROM sessions').all());
    expect(dump).not.toContain(admin);
  });

  it('enforces roles', async () => {
    expect((await post('/v1/ops/doc.info', {}, viewer)).status).toBe(403);
    expect((await get('/v1/admin/users', editor)).status).toBe(403);
    expect((await call('POST', '/v1/documents', viewer, upload(pdf()))).status).toBe(403);
    expect((await post('/v1/reviews', {}, reviewer)).status).toBe(403);
    expect((await get('/v1/admin/audit', viewer)).status).toBe(403);
    expect((await get('/metrics', viewer)).status).toBe(403);
    expect((await post('/v1/admin/users', { email: 'x@example.com', role: 'emperor', password: 'long enough pass' })).status).toBe(400);
    expect((await post('/v1/admin/users', { email: 'x@example.com', role: 'viewer', password: 'short' })).status).toBe(400);
  });

  it('issues and revokes API tokens, and locks out disabled accounts', async () => {
    const t = await post('/v1/tokens', { name: 'ci', days: 1 }, editor);
    expect(t.status).toBe(201);
    expect((await get('/v1/auth/me', t.json.token)).json.user.email).toBe('ed@example.com');
    expect((await get('/v1/tokens', editor)).json[0].token_hash).toBeUndefined();
    expect((await call('DELETE', `/v1/tokens/${t.json.id}`, editor)).status).toBe(200);
    expect((await get('/v1/auth/me', t.json.token)).status).toBe(401);
    const temp = await userToken('temp@example.com', 'viewer');
    const list = (await get('/v1/admin/users')).json as Array<{ id: string; email: string }>;
    const id = list.find((u) => u.email === 'temp@example.com')!.id;
    expect((await call('PATCH', `/v1/admin/users/${id}`, admin, { disabled: true })).status).toBe(200);
    expect((await get('/v1/auth/me', temp)).status).toBe(401);
    expect((await post('/v1/auth/login', { email: 'temp@example.com', password: 'a long enough password' }, null)).status).toBe(401);
    const me = list.find((u) => u.email === ADMIN.email)!.id;
    expect((await call('PATCH', `/v1/admin/users/${me}`, admin, { disabled: true })).status).toBe(400);
    expect((await call('PATCH', `/v1/admin/users/${me}`, admin, { role: 'viewer' })).status).toBe(400);
  });
});

describe('documents', () => {
  it('stores encrypted, versions, and detects edit conflicts', async () => {
    const data = pdf('A very distinctive sentence');
    const id = await newDoc(editor, data);
    const got = await get(`/v1/documents/${id}/content`, editor);
    expect(got.bytes).toEqual(data);
    // Nothing readable on disk.
    const blobRoot = join(dir, 'data', 'blobs');
    const needle = Buffer.from(data.subarray(0, 64));
    for (const d of readdirSync(blobRoot)) for (const f of readdirSync(join(blobRoot, d))) expect(readFileSync(join(blobRoot, d, f)).includes(needle)).toBe(false);
    const v2 = pdf('Second version');
    expect((await call('POST', `/v1/documents/${id}/versions?base=1&message=edit`, editor, v2)).json.current_version).toBe(2);
    expect((await call('POST', `/v1/documents/${id}/versions?base=1`, editor, pdf('stale'))).status).toBe(409);
    expect((await get(`/v1/documents/${id}/content?version=1`, editor)).bytes).toEqual(data);
    expect((await get(`/v1/documents/${id}/content`, editor)).bytes).toEqual(v2);
    expect((await get(`/v1/documents/${id}`, editor)).json.versions).toHaveLength(2);
  });

  it('notices stored data that has been changed', async () => {
    const id = await newDoc();
    const row = app.db.prepare('SELECT blob FROM versions WHERE doc_id = ?').get(id) as { blob: string };
    const path = join(dir, 'data', 'blobs', row.blob.slice(0, 2), row.blob);
    const raw = readFileSync(path);
    raw[raw.length - 1] ^= 1;
    writeFileSync(path, raw);
    expect((await get(`/v1/documents/${id}/content`, editor)).status).toBe(500);
  });

  it('keeps documents private until shared, without confirming they exist', async () => {
    const id = await newDoc();
    expect((await get(`/v1/documents/${id}`, viewer)).status).toBe(404);
    expect((await get(`/v1/documents/${id}/content`, reviewer)).status).toBe(404);
    expect((await get('/v1/documents', viewer)).json.some((d: { id: string }) => d.id === id)).toBe(false);
    expect((await post(`/v1/documents/${id}/shares`, { email: 'view@example.com', access: 'view' }, editor)).status).toBe(201);
    expect((await get(`/v1/documents/${id}/content`, viewer)).status).toBe(200);
    expect((await get('/v1/documents', viewer)).json.some((d: { id: string }) => d.id === id)).toBe(true);
    expect((await call('POST', `/v1/documents/${id}/versions`, viewer, pdf())).status).toBe(403);
    expect((await post(`/v1/documents/${id}/shares`, { email: 'bad', access: 'view' }, editor)).status).toBe(400);
    expect((await post(`/v1/documents/${id}/shares`, { email: 'a@example.com', access: 'owner' }, editor)).status).toBe(400);
    expect((await call('DELETE', `/v1/documents/${id}/shares/view@example.com`, editor)).status).toBe(200);
    expect((await get(`/v1/documents/${id}/content`, viewer)).status).toBe(404);
    expect((await call('DELETE', `/v1/documents/${id}`, viewer)).status).toBe(404);
    expect((await call('DELETE', `/v1/documents/${id}`, editor)).status).toBe(200);
    expect((await get(`/v1/documents/${id}`, editor)).status).toBe(404);
  });

  it('refuses uploads over the limit, by policy', async () => {
    await call('PUT', '/v1/admin/policy', admin, { maxUploadMb: 1 });
    const r = await call('POST', '/v1/documents', editor, new Uint8Array(1048576 + 100));
    expect(r.status).toBe(413);
    await call('PUT', '/v1/admin/policy', admin, { maxUploadMb: 200 });
  });
});

describe('operations', () => {
  it('returns a conflict when a newer version arrives while a PDF command runs', async () => {
    const documentId = await newDoc();
    const newer = pdf('Saved while another version was being edited');
    const run = app.pool.run.bind(app.pool);
    const pool = vi.spyOn(app.pool, 'run').mockImplementationOnce(async (cmd, input) => {
      const result = await run(cmd, input);
      expect((await call('POST', `/v1/documents/${documentId}/versions?base=1`, editor, newer)).status).toBe(201);
      return result;
    });
    try {
      const rotated = await post('/v1/ops/pages.rotate', { documentId, save: true, params: { degrees: 90 } }, editor);
      expect(rotated.status).toBe(409);
      expect(rotated.json.error).toBe('conflict');
      expect((await get(`/v1/documents/${documentId}/content`, editor)).bytes).toEqual(newer);
      expect((await get(`/v1/documents/${documentId}`, editor)).json.versions).toHaveLength(2);
    } finally {
      pool.mockRestore();
    }
  }, 60000);

  it('runs commands from uploads, JSON and stored documents', async () => {
    expect((await get('/v1/ops', viewer)).json.length).toBeGreaterThan(150);
    const info = await call('POST', '/v1/ops/doc.info', editor, upload(pdf(), {}, 'input'));
    expect(info.json.report.pageCount).toBe(2);
    const b64 = Buffer.from(pdf()).toString('base64');
    const rot = await post('/v1/ops/pages.rotate', { inputBase64: b64, params: { degrees: 90 } }, editor);
    const doc = PdfDocument.load(new Uint8Array(Buffer.from(rot.json.pdfBase64, 'base64')));
    expect(pagesOf(doc).rotation(pagesOf(doc).page(0).dict)).toBe(90);
    const raw = await call('POST', '/v1/ops/pages.extract', editor, { inputBase64: b64, params: { pages: '1' } }, { Accept: 'application/pdf' });
    expect(raw.headers.get('content-type')).toBe('application/pdf');
    expect(pagesOf(PdfDocument.load(raw.bytes)).count).toBe(1);
    const id = await newDoc();
    const saved = await post('/v1/ops/edit.stampText', { documentId: id, save: true, params: { text: 'Server stamp', pages: '1' } }, editor);
    expect(saved.json.savedVersion).toBe(2);
    const content = (await get(`/v1/documents/${id}/content`, editor)).bytes;
    const d = PdfDocument.load(content);
    expect(extractPageText(d, pagesOf(d).page(0).dict, 0).lines.map((l) => l.text).join()).toContain('Server stamp');
    const merged = new FormData();
    merged.append('files', new Blob([pdf() as BlobPart]), 'a.pdf');
    merged.append('files', new Blob([pdf() as BlobPart]), 'b.pdf');
    const mr = await call('POST', '/v1/ops/pages.merge', editor, merged);
    expect(pagesOf(PdfDocument.load(new Uint8Array(Buffer.from(mr.json.pdfBase64, 'base64')))).count).toBe(4);
    const exp = await post('/v1/ops/export.docx', { inputBase64: b64 }, editor);
    expect(exp.json.files[0].name).toBe('document.docx');
  }, 60000);

  it('explains failures usefully', async () => {
    expect((await post('/v1/ops/no.such', {}, editor)).status).toBe(404);
    expect((await post('/v1/ops/doc.info', {}, editor)).status).toBe(400);
    expect((await post('/v1/ops/pages.rotate', { save: true, inputBase64: Buffer.from(pdf()).toString('base64'), params: { degrees: 90 } }, editor)).status).toBe(400);
    expect((await post('/v1/ops/pages.rotate', { inputBase64: Buffer.from(pdf()).toString('base64'), params: { degrees: 45 } }, editor)).status).toBe(400);
    const garbage = await post('/v1/ops/doc.info', { inputBase64: Buffer.from('not a pdf').toString('base64') }, editor);
    expect(garbage.status).toBe(422);
    expect(garbage.json.message).toBeTruthy();
    const failedCheck = await post('/v1/ops/preflight.run', { inputBase64: Buffer.from(pdf()).toString('base64'), params: { profile: 'pdfa-1b' } }, editor);
    expect(failedCheck.status).toBe(200);
    expect(failedCheck.json.failed).toBe(true);
  });

  it('honours policy', async () => {
    const b64 = Buffer.from(pdf()).toString('base64');
    await call('PUT', '/v1/admin/policy', admin, { disabledCommands: ['pages.rotate'], roleCommands: { editor: ['doc.*', 'pages.rotate', 'pages.extract'] } });
    expect((await post('/v1/ops/pages.rotate', { inputBase64: b64 }, editor)).status).toBe(403);
    expect((await post('/v1/ops/edit.pageNumbers', { inputBase64: b64 }, editor)).status).toBe(403);
    expect((await post('/v1/ops/doc.info', { inputBase64: b64 }, editor)).status).toBe(200);
    const commands = (await get('/v1/ops', editor)).json.map((c: { id: string }) => c.id);
    expect(commands).not.toContain('pages.rotate');
    expect(commands).not.toContain('edit.pageNumbers');
    expect(commands).toContain('doc.info');
    await call('PUT', '/v1/admin/policy', admin, { disabledCommands: [], roleCommands: {} });
    expect((await call('PUT', '/v1/admin/policy', admin, { madeUp: 1 })).status).toBe(400);
  });

  it('survives a command that never ends', async () => {
    const pool = app.pool;
    await call('PUT', '/v1/admin/policy', admin, { commandTimeoutMs: 700 });
    const before = pool.timedOut;
    // Scripting has its own deadline, which is set longer here than the server's, so the worker must be ended.
    const r = await post('/v1/ops/script.run', { inputBase64: Buffer.from(pdf()).toString('base64'), params: { code: 'while (true) {}', timeoutMs: 120000 } }, editor);
    expect(r.status).toBe(504);
    expect(pool.timedOut).toBe(before + 1);
    await call('PUT', '/v1/admin/policy', admin, { commandTimeoutMs: 60000 });
    const after = await post('/v1/ops/doc.info', { inputBase64: Buffer.from(pdf()).toString('base64') }, editor);
    expect(after.status).toBe(200);
  }, 60000);
});

describe('audit log', () => {
  it('records actions, and detects any tampering', async () => {
    const id = await newDoc();
    const entries = (await get('/v1/admin/audit?limit=5000')).json as Array<{ seq: number; action: string; target: string; actor: string }>;
    expect(entries.find((e) => e.action === 'document.created' && e.target === id)?.actor).toBe('ed@example.com');
    expect(entries.some((e) => e.action === 'auth.failed')).toBe(true);
    const ok = (await get('/v1/admin/audit/verify')).json;
    expect(ok.ok).toBe(true);
    expect(ok.records).toBe(entries.length);
    const target = entries[Math.floor(entries.length / 2)];
    const original = app.db.prepare('SELECT actor FROM audit WHERE seq = ?').get(target.seq) as { actor: string };
    app.db.prepare('UPDATE audit SET actor = ? WHERE seq = ?').run('someone-else', target.seq);
    const bad = (await get('/v1/admin/audit/verify')).json;
    expect(bad.ok).toBe(false);
    expect(bad.firstBad).toBe(target.seq);
    app.db.prepare('UPDATE audit SET actor = ? WHERE seq = ?').run(original.actor, target.seq);
    expect((await get('/v1/admin/audit/verify')).json.ok).toBe(true);
  });
});

describe('shared review', () => {
  it('does not partially create reviews or send invitations for invalid member lists', async () => {
    const documentId = await newDoc();
    const before = (await get('/v1/admin/outbox')).json.length;
    for (const members of [['rev@example.com', ' REV@example.com '], ['rev@example.com', null], ['rev@example.com', { email: 'next@example.com', step: -1 }]]) {
      expect((await post('/v1/reviews', { documentId, members }, editor)).status).toBe(400);
    }
    await call('PUT', '/v1/admin/policy', admin, { shareDomains: ['example.com'] });
    try {
      expect((await post('/v1/reviews', { documentId, members: ['rev@example.com', 'someone@external.example'] }, editor)).status).toBe(403);
    } finally {
      await call('PUT', '/v1/admin/policy', admin, { shareDomains: [] });
    }
    expect((await get('/v1/admin/outbox')).json).toHaveLength(before);
    expect((await get(`/v1/documents/${documentId}`, reviewer)).status).toBe(404);
    expect((await get('/v1/reviews', editor)).json.some((r: { doc_id: string }) => r.doc_id === documentId)).toBe(false);
  });

  it('syncs comments between people and merges them into the document', async () => {
    const id = await newDoc();
    const created = await post('/v1/reviews', { documentId: id, title: 'Draft', members: ['rev@example.com'], deadline: '2099-01-01T00:00:00Z' }, editor);
    expect(created.status).toBe(201);
    const rid = created.json.id;
    expect((await get(`/v1/documents/${id}`, reviewer)).status).toBe(200);
    expect((await get(`/v1/reviews/${rid}`, viewer)).status).toBe(403);
    expect((await get(`/v1/reviews/${rid}`, await userToken('outsider@example.com', 'reviewer'))).status).toBe(404);
    const tracker = (await get(`/v1/reviews/${rid}`, reviewer)).json;
    expect(tracker.members[0]).toMatchObject({ email: 'rev@example.com', status: 'viewed' });
    const a = await post(`/v1/reviews/${rid}/comments`, { type: 'Text', pageIndex: 0, rect: { x0: 10, y0: 10, x1: 30, y1: 30 }, contents: 'Please fix this' }, reviewer);
    expect(a.status).toBe(201);
    const b = await post(`/v1/reviews/${rid}/comments`, { type: 'Square', pageIndex: 1, rect: { x0: 50, y0: 50, x1: 100, y1: 100 }, contents: 'And this' }, editor);
    expect(b.json.seq).toBeGreaterThan(a.json.seq);
    const all = (await get(`/v1/reviews/${rid}/comments`, editor)).json;
    expect(all.comments.map((c: { comment: { contents: string } }) => c.comment.contents)).toEqual(['Please fix this', 'And this']);
    // Polling from a cursor only returns what is new.
    expect((await get(`/v1/reviews/${rid}/comments?since=${all.cursor}`, reviewer)).json.comments).toEqual([]);
    expect((await call('PATCH', `/v1/reviews/${rid}/comments/${a.json.id}`, editor, { contents: 'nope' })).status).toBe(200);
    const changed = (await get(`/v1/reviews/${rid}/comments?since=${all.cursor}`, reviewer)).json;
    expect(changed.comments).toHaveLength(1);
    expect(changed.comments[0].comment.contents).toBe('nope');
    expect((await call('PATCH', `/v1/reviews/${rid}/comments/${b.json.id}`, reviewer, { contents: 'mine now' })).status).toBe(403);
    expect((await call('DELETE', `/v1/reviews/${rid}/comments/${b.json.id}`, reviewer)).status).toBe(403);
    expect((await call('DELETE', `/v1/reviews/${rid}/comments/${b.json.id}`, editor)).status).toBe(200);
    const after = (await get(`/v1/reviews/${rid}/comments?since=${changed.cursor}`, reviewer)).json;
    expect(after.comments[0]).toMatchObject({ id: b.json.id, deleted: true });
    expect((await get(`/v1/reviews/${rid}`, editor)).json.members[0]).toMatchObject({ status: 'commented', comments: 1 });
    expect((await post(`/v1/reviews/${rid}/comments`, { contents: 'no type' }, reviewer)).status).toBe(400);
    const xfdf = await get(`/v1/reviews/${rid}/export`, editor);
    expect(new TextDecoder().decode(xfdf.bytes)).toContain('nope');
    expect((await post(`/v1/reviews/${rid}/merge`, {}, reviewer)).status).toBe(403);
    const merged = await post(`/v1/reviews/${rid}/merge`, {}, editor);
    expect(merged.json).toMatchObject({ merged: 1, errors: [], version: 2 });
    expect((await post(`/v1/reviews/${rid}/merge`, {}, editor)).status).toBe(409);
    expect((await call('DELETE', `/v1/reviews/${rid}/comments/${a.json.id}`, reviewer)).status).toBe(409);
    expect((await get(`/v1/documents/${id}`, editor)).json.versions).toHaveLength(2);
    const doc = PdfDocument.load((await get(`/v1/documents/${id}/content`, editor)).bytes);
    expect(listAnnotations(doc).map((x) => x.contents)).toEqual(['nope']);
    expect((await post(`/v1/reviews/${rid}/comments`, { type: 'Text', pageIndex: 0, rect: { x0: 0, y0: 0, x1: 9, y1: 9 } }, reviewer)).status).toBe(409);
  });

  it('closes at the deadline, and runs approvals in order', async () => {
    const id = await newDoc();
    const past = await post('/v1/reviews', { documentId: id, members: ['rev@example.com'], deadline: '2000-01-01T00:00:00Z' }, editor);
    expect((await post(`/v1/reviews/${past.json.id}/comments`, { type: 'Text', pageIndex: 0, rect: { x0: 0, y0: 0, x1: 9, y1: 9 } }, reviewer)).status).toBe(409);
    expect((await get(`/v1/reviews/${past.json.id}`, editor)).json.status).toBe('closed');
    const second = await userToken('second@example.com', 'reviewer');
    const flow = await post('/v1/reviews', { documentId: id, kind: 'approval', members: [{ email: 'rev@example.com', step: 1 }, { email: 'second@example.com', step: 2 }] }, editor);
    const rid = flow.json.id;
    expect((await post(`/v1/reviews/${rid}/decision`, { decision: 'approved' }, second)).status).toBe(409);
    expect((await post(`/v1/reviews/${rid}/decision`, { decision: 'approved' }, reviewer)).status).toBe(200);
    expect((await post(`/v1/reviews/${rid}/decision`, { decision: 'approved' }, second)).json.status).toBe('approved');
    const rejected = await post('/v1/reviews', { documentId: id, kind: 'approval', members: ['rev@example.com'] }, editor);
    expect((await post(`/v1/reviews/${rejected.json.id}/decision`, { decision: 'maybe' }, reviewer)).status).toBe(400);
    expect((await post(`/v1/reviews/${rejected.json.id}/decision`, { decision: 'rejected' }, reviewer)).json.status).toBe('rejected');
    expect((await post(`/v1/reviews/${rejected.json.id}/decision`, { decision: 'approved' }, reviewer)).status).toBe(409);
  });
});

describe('time-stamp authority', () => {
  it('answers RFC 3161 requests, in a form a client accepts', async () => {
    const client = timestampClient(`${base}/tsa`);
    const imprint = digest('SHA-256', new TextEncoder().encode('document'));
    const token = await client(imprint, 'SHA-256');
    const info = parseTimestampToken(token);
    expect(info.imprint).toEqual(imprint);
    expect(info.nonce).toBeDefined();
    expect(Math.abs(info.time.getTime() - Date.now())).toBeLessThan(60000);
    const bad = await call('POST', '/tsa', null, new Uint8Array([1, 2, 3]), { 'Content-Type': 'application/timestamp-query' });
    expect(bad.status).toBe(200);
    expect(bad.bytes[0]).toBe(0x30);
    await expect(timestampClient(`${base}/tsa`, async () => bad.bytes)(imprint, 'SHA-256')).rejects.toThrow(/rejected/);
    expect((await call('POST', '/tsa', null, new Uint8Array([1]), { 'Content-Type': 'text/plain' })).status).toBe(415);
    const openssl = 'C:/Program Files/Git/usr/bin/openssl.exe';
    if (existsSync(openssl)) {
      const d = mkdtempSync(join(tmpdir(), 'folio-tsa-'));
      const dataFile = join(d, 'data.txt');
      writeFileSync(dataFile, 'hello');
      const query = join(d, 'q.tsq');
      execFileSync(openssl, ['ts', '-query', '-data', dataFile, '-sha256', '-cert', '-out', query], { stdio: 'ignore' });
      const answer = await call('POST', '/tsa', null, new Uint8Array(readFileSync(query)), { 'Content-Type': 'application/timestamp-query' });
      const reply = join(d, 'r.tsr');
      writeFileSync(reply, answer.bytes);
      const text = execFileSync(openssl, ['ts', '-reply', '-in', reply, '-text'], { encoding: 'utf8' });
      expect(text).toMatch(/Status: Granted/);
      expect(text).toMatch(/Nonce: 0x/);
      const cert = join(d, 'seal.pem');
      const der = (await get('/v1/pki/ca.cer', null)).bytes;
      writeFileSync(cert, `-----BEGIN CERTIFICATE-----\n${Buffer.from(der).toString('base64').replace(/(.{64})/g, '$1\n')}\n-----END CERTIFICATE-----\n`);
      const verified = execFileSync(openssl, ['ts', '-verify', '-data', dataFile, '-in', reply, '-CAfile', cert], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      expect(verified).toMatch(/Verification: OK/);
    }
  }, 60000);
});

describe('signature envelopes', () => {
  const field = (kind: string, page = 1, y = 300, extra: Record<string, unknown> = {}) => ({ kind, page, rect: { x0: 72, y0: y, x1: 272, y1: y + 36 }, ...extra });

  const signerToken = (url: string): string => url.split('/sign/')[1];

  it('runs a two-step signing, then seals with an audit report', async () => {
    const original = pdf('Agreement between the parties');
    const form = new FormData();
    form.set('envelope', JSON.stringify({
      name: 'Agreement', message: 'Please sign', branding: { company: 'Acme' }, recipients: [
        { name: 'Ada Lovelace', email: 'ada@example.com', step: 1, fields: [field('signature'), field('date', 1, 250), field('text', 1, 200, { label: 'Title', required: true, id: 'title' }), field('checkbox', 1, 150, { id: 'ok', required: true })] },
        { name: 'Grace Hopper', email: 'grace@example.com', step: 2, accessCode: 'open-sesame', fields: [field('signature', 2), field('initials', 2, 250)] },
      ],
    }));
    form.set('file', new Blob([original as BlobPart]), 'a.pdf');
    const made = await call('POST', '/v1/envelopes', editor, form);
    expect(made.status).toBe(201);
    expect(made.json.status).toBe('out');
    expect(made.json.links.map((l: { email: string }) => l.email)).toEqual(['ada@example.com']);
    const id = made.json.id;
    const ada = signerToken(made.json.links[0].url);
    const opened = await get(`/v1/sign/${ada}`, null);
    expect(opened.json.signer.name).toBe('Ada Lovelace');
    expect(opened.json.fields).toHaveLength(4);
    expect(opened.json.branding.company).toBe('Acme');
    expect((await get(`/v1/sign/${ada}/document`, null)).bytes).toEqual(original);
    const complete = (t: string, body: unknown, headers = {}) => call('POST', `/v1/sign/${t}/complete`, null, body, headers);
    expect((await complete(ada, { typedName: 'Ada Lovelace' })).status).toBe(400);
    expect((await complete(ada, { consent: true, values: { ok: true } })).json.message).toMatch(/Title/);
    expect((await complete(ada, { consent: true, values: { title: 'CEO' } })).json.message).toMatch(/must be checked/);
    const first = await complete(ada, { consent: true, typedName: 'Ada Lovelace', values: { title: 'CEO', ok: true } });
    expect(first.json.finished).toBe(false);
    expect(first.json.next[0].email).toBe('grace@example.com');
    // A used link is dead.
    expect((await get(`/v1/sign/${ada}`, null)).status).toBe(404);
    const grace = signerToken(first.json.next[0].url);
    expect((await get(`/v1/sign/${grace}`, null)).status).toBe(403);
    const code = { 'X-Access-Code': 'open-sesame' };
    expect((await call('GET', `/v1/sign/${grace}`, null, undefined, code)).status).toBe(200);
    expect((await complete(grace, { consent: true, typedName: 'Grace Hopper' })).status).toBe(403);
    expect((await get(`/v1/envelopes/${id}/document`, editor)).status).toBe(409);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=', 'base64').toString('base64');
    const last = await complete(grace, { consent: true, typedName: 'Grace Hopper', signatureImage: png }, code);
    expect(last.json).toEqual({ finished: true, next: [] });
    const view = (await get(`/v1/envelopes/${id}`, editor)).json;
    expect(view.status).toBe('completed');
    expect(view.recipients.every((r: { status: string }) => r.status === 'signed')).toBe(true);
    expect(view.events.map((e: { event: string }) => e.event)).toEqual(expect.arrayContaining(['created', 'sent', 'invited', 'viewed', 'signed', 'completed']));
    const final = (await get(`/v1/envelopes/${id}/document`, editor)).bytes;
    const o = await openPdf(final);
    const firstPage = await pageText(o, 0);
    expect(firstPage).toContain('Agreement between the parties');
    expect(firstPage).toContain('Ada Lovelace');
    expect(firstPage).toContain('CEO');
    expect(o.numPages).toBeGreaterThan(2);
    const report = await pageText(o, o.numPages - 1);
    expect(report).toContain('Signature audit report');
    expect(report).toContain('grace@example.com');
    expect(report).toContain(createHash('sha256').update(original).digest('hex'));
    await o.close();
    // The seal is real: it validates, is certified, is timestamped, and shows later changes.
    const seal = parseCertificate((await get('/v1/pki/ca.cer', null)).bytes);
    const [v] = await validateSignatures(final, { trustAnchors: [seal] });
    expect(v.verdict).toBe('valid');
    expect(v.identity).toBe('trusted');
    expect(v.certificationLevel).toBe(1);
    expect(v.timeSource).toBe('timestamp');
    expect(signatureFields(PdfDocument.load(final)).map((f) => f.name)).toEqual(['FolioSeal']);
    const tampered = new Uint8Array(final);
    const at = new TextDecoder('latin1').decode(final).indexOf('Agreement');
    if (at > 0) tampered[at] ^= 1;
    const changedDoc = PdfDocument.load(final);
    createAnnotation(changedDoc, { type: 'Text', pageIndex: 0, rect: { x0: 0, y0: 0, x1: 9, y1: 9 }, contents: 'Sneaky' });
    const [after] = await validateSignatures(saveDocument(changedDoc, { incremental: true }), { trustAnchors: [seal] });
    expect(after.verdict).not.toBe('valid');
    expect(app.audit.list(0, 5000).some((e) => e.action === 'envelope.completed' && e.target === id)).toBe(true);
    // Invitations and notices are queued for delivery.
    const outbox = (await get('/v1/admin/outbox')).json as Array<{ recipient: string; subject: string }>;
    expect(outbox.some((m) => m.recipient === 'ada@example.com' && m.subject.includes('Acme: Please sign'))).toBe(true);
    expect(outbox.some((m) => m.recipient === 'grace@example.com' && m.subject.startsWith('Completed'))).toBe(true);
  }, 120000);

  it('handles decline, void, reminders, expiry and bad input', async () => {
    const send = (recipients: unknown[], extra = {}) => post('/v1/envelopes', { documentId: docId, name: 'X', recipients, ...extra }, editor);
    const docId = await newDoc();
    const one = [{ name: 'A', email: 'a@example.com', fields: [field('signature')] }];
    const d = await send(one);
    const t = signerToken(d.json.links[0].url);
    expect((await post(`/v1/sign/${t}/decline`, { reason: 'Wrong amount' }, null)).status).toBe(200);
    expect((await get(`/v1/envelopes/${d.json.id}`, editor)).json.status).toBe('declined');
    expect((await get(`/v1/sign/${t}`, null)).status).toBe(410);
    const v = await send(one);
    const vt = signerToken(v.json.links[0].url);
    expect((await post(`/v1/envelopes/${v.json.id}/void`, { reason: 'Mistake' }, editor)).status).toBe(200);
    expect((await get(`/v1/sign/${vt}`, null)).status).toBe(404);
    expect((await post(`/v1/envelopes/${v.json.id}/void`, {}, editor)).status).toBe(409);
    const r = await send(one);
    const oldLink = signerToken(r.json.links[0].url);
    expect((await post(`/v1/envelopes/${r.json.id}/remind`, {}, editor)).json.reminded).toBe(1);
    expect((await get(`/v1/sign/${oldLink}`, null)).status).toBe(404);
    const exp = await send(one, { expiresDays: 1 });
    app.db.prepare('UPDATE envelopes SET expires_at = ? WHERE id = ?').run('2000-01-01T00:00:00Z', exp.json.id);
    expect((await get(`/v1/sign/${signerToken(exp.json.links[0].url)}`, null)).status).toBe(410);
    expect((await send([])).status).toBe(400);
    expect((await send([{ name: 'A', email: 'not-an-email' }])).status).toBe(400);
    expect((await send([{ name: 'A', email: 'a@example.com', fields: [field('signature', 99)] }])).status).toBe(400);
    expect((await get(`/v1/envelopes/${r.json.id}`, viewer)).status).toBe(403);
    const otherEditor = await userToken('ed2@example.com', 'editor');
    expect((await get(`/v1/envelopes/${r.json.id}`, otherEditor)).status).toBe(404);
    expect((await get('/v1/sign/garbage', null)).status).toBe(404);
    const draft = await send(one, { send: false });
    expect(draft.json.status).toBe('draft');
    expect((await post(`/v1/envelopes/${draft.json.id}/send`, {}, editor)).json.links).toHaveLength(1);
  });

  it('lets a signer finish from a plain web page, with no account', async () => {
    const made = await post('/v1/envelopes', { documentId: await newDoc(editor, pdf('Page signing')), name: 'Web <b>signing</b>', message: 'Sign <script>alert(1)</script> please', recipients: [{ name: 'Web Signer', email: 'web@example.com', fields: [field('signature'), field('text', 1, 200, { id: 'title', label: 'Title', required: true })] }] }, editor);
    const path = new URL(made.json.links[0].url).pathname;
    const page = await call('GET', path, null);
    expect(page.status).toBe(200);
    const html = new TextDecoder().decode(page.bytes);
    expect(html).toContain('Web Signer');
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<b>signing</b>');
    expect(html).toContain('/page/2.png');
    const image = await call('GET', `${path}/page/1.png`, null);
    expect(image.headers.get('content-type')).toBe('image/png');
    expect(image.bytes[1]).toBe(0x50);
    expect((await call('GET', `${path}/page/x.png`, null)).status).toBe(404);
    const submit = (body: string) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    const missing = await submit('action=sign&typedName=Web+Signer&consent=on');
    expect(missing.status).toBe(422);
    expect(await missing.text()).toContain('Title');
    const done = await submit('action=sign&typedName=Web+Signer&consent=on&field_title=Director');
    expect(done.status).toBe(200);
    expect(await done.text()).toContain('Everyone has signed');
    expect((await get(`/v1/envelopes/${made.json.id}`, editor)).json.status).toBe('completed');
    expect((await call('GET', path, null)).status).toBe(404);
    const coded = await post('/v1/envelopes', { documentId: await newDoc(editor, pdf('Coded')), name: 'Coded', recipients: [{ name: 'Coded Signer', email: 'coded@example.com', accessCode: '4821' }] }, editor);
    const codedPath = new URL(coded.json.links[0].url).pathname;
    const asked = await call('GET', codedPath, null);
    expect(asked.status).toBe(403);
    expect(new TextDecoder().decode(asked.bytes)).toContain('access code');
    expect(new TextDecoder().decode(asked.bytes)).not.toContain('Coded Signer');
    expect((await call('GET', `${codedPath}/page/1.png`, null)).status).toBe(403);
    const send = (body: string, cookie?: string) => fetch(base + codedPath, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { Cookie: cookie } : {}) }, body });
    const wrong = await send('action=unlock&accessCode=0000');
    expect(wrong.status).toBe(403);
    expect(await wrong.text()).toContain('wrong');
    const right = await send('action=unlock&accessCode=4821');
    expect(right.status).toBe(303);
    const cookie = right.headers.get('set-cookie')!;
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain(`Path=${codedPath}`);
    const pair = cookie.split(';')[0];
    expect((await fetch(base + codedPath, { headers: { Cookie: pair } })).status).toBe(200);
    expect((await fetch(`${base}${codedPath}/page/1.png`, { headers: { Cookie: pair } })).status).toBe(200);

    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=';
    const drawn = await send(`action=sign&typedName=Coded+Signer&consent=on&signatureImage=${encodeURIComponent(png)}`, pair);
    expect(drawn.status).toBe(200);
    expect(await drawn.text()).toContain('Everyone has signed');
    const events = (await get(`/v1/envelopes/${coded.json.id}`, editor)).json;
    expect(events.status).toBe('completed');

    // Guessing is limited, whichever route the guesses take.
    const guarded = await post('/v1/envelopes', { documentId: await newDoc(editor, pdf('Guarded')), name: 'Guarded', recipients: [{ name: 'G', email: 'g@example.com', accessCode: '9999' }] }, editor);
    const guardedToken = new URL(guarded.json.links[0].url).pathname.split('/').pop()!;
    for (let i = 0; i < 5; i++) expect((await call('GET', `/v1/sign/${guardedToken}`, null, undefined, { 'x-access-code': '1111' })).status).toBe(403);
    expect((await call('GET', `/v1/sign/${guardedToken}`, null, undefined, { 'x-access-code': '9999' })).status).toBe(429);
    const blocked = await fetch(`${base}/sign/${guardedToken}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'action=unlock&accessCode=9999' });
    expect(blocked.status).toBe(429);
    expect(await blocked.text()).toContain('Too many');
    expect(app.audit.list().some((e) => e.action === 'envelope.locked')).toBe(true);

    const refused = await post('/v1/envelopes', { documentId: await newDoc(), name: 'No', recipients: [{ name: 'A', email: 'a@example.com' }] }, editor);
    const declinePath = new URL(refused.json.links[0].url).pathname;
    const declined = await fetch(base + declinePath, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'action=decline' });
    expect(await declined.text()).toContain('declined');
    expect((await get(`/v1/envelopes/${refused.json.id}`, editor)).json.status).toBe('declined');
  }, 60000);

  it('sends in bulk from a spreadsheet', async () => {
    const form = new FormData();
    form.set('envelope', JSON.stringify({ name: 'NDA', message: 'Hello {{name}}', fields: [field('signature')] }));
    form.set('file', new Blob([pdf() as BlobPart]), 'a.pdf');
    form.set('recipients', new Blob(['name,email\nAda,ada@example.com\nGrace,grace@example.com\nBad,not-an-email\n']), 'r.csv');
    const r = await call('POST', '/v1/envelopes/bulk', editor, form);
    expect(r.status).toBe(201);
    expect(r.json.envelopes).toHaveLength(2);
    expect(r.json.errors).toEqual([{ row: 3, error: 'not-an-email is not an email address' }]);
    const opened = await get(`/v1/sign/${signerToken(r.json.envelopes[1].url)}`, null);
    expect(opened.json.envelope).toBe('NDA - Grace');
    expect(opened.json.message).toBe('Hello Grace');
  });
});

describe('preparing envelopes', () => {
  it('places fields from text tags, and takes the tags out', async () => {
    const tagged = saveDocument(textToPdf('Agreement.\n\nFirst signer: {{Sig_es_:signer1:signature}}\n\nSecond signer: {{Sig_es_:signer2:signature}}\n\nTitle: {{*Title_es_:signer2}}'));
    const id = await newDoc(editor, tagged);
    const send = (recipients: unknown[]) => post('/v1/envelopes', { documentId: id, name: 'Tagged', textTags: true, recipients }, editor);
    expect((await send([{ name: 'One', email: 'one@example.com' }])).json.message).toContain('signer 2');
    const made = await send([{ name: 'One', email: 'one@example.com' }, { name: 'Two', email: 'two@example.com' }]);
    expect(made.status).toBe(201);
    const token = new URL(made.json.links[0].url).pathname.split('/').pop()!;
    const first = (await call('GET', `/v1/sign/${token}`, null)).json;
    expect(first.fields).toHaveLength(1);
    expect(first.fields[0].kind).toBe('signature');
    const shown = (await call('GET', `/v1/sign/${token}/document`, null)).bytes;
    const text = extractPageText(PdfDocument.load(shown), pagesOf(PdfDocument.load(shown)).page(0).dict, 0).lines.map((l) => l.text).join(' ');
    expect(text).not.toContain('_es_');
    expect(text).toContain('Agreement');
    const none = await post('/v1/envelopes', { documentId: await newDoc(editor), name: 'None', textTags: true, recipients: [{ name: 'A', email: 'a@example.com' }] }, editor);
    expect(none.status).toBe(400);
  }, 60000);

  it('checks what tags ask for when someone signs, and shows fields only when their conditions hold', async () => {
    const tagged = saveDocument(textToPdf(['Order form.', 'Email {{*mail_es_:signer1:email}}', 'Are you a company {{company_es_:signer1}}', 'Tax number {{*tax_es_:signer1:showif(field=company,value=yes):validate(type=pattern,pattern="[0-9]{4}")}}', 'Sign {{Sig_es_:signer1:signature}}', 'Dated {{Dte_es_:signer1:date(format=mm/dd/yyyy)}}', 'Reviewer {{*reviewer_es_:signer2:showif(field=company,value=yes)}}', 'Sign {{Sig_es_:signer2:signature}}'].join('\n\n')));
    const send = async (): Promise<string[]> => {
      const made = await post('/v1/envelopes', { documentId: await newDoc(editor, tagged), name: 'Conditional', textTags: true, recipients: [{ name: 'One', email: 'one@example.com' }, { name: 'Two', email: 'two@example.com', step: 2 }] }, editor);
      expect(made.status).toBe(201);
      return made.json.links.map((l: { url: string }) => new URL(l.url).pathname.split('/').pop()!);
    };
    const [token] = await send();
    const first = (await call('GET', `/v1/sign/${token}`, null)).json as { fields: Array<{ id: string; name?: string; validate?: unknown; when?: unknown }> };
    const id = (name: string): string => first.fields.find((f) => f.name === name)!.id;
    expect(first.fields.find((f) => f.name === 'mail')!.validate).toMatchObject({ kind: 'email' });
    expect(first.fields.find((f) => f.name === 'tax')!.when).toMatchObject({ field: 'company', value: 'yes', action: 'show' });
    // The page marks what depends on what, and works with or without its script.
    const page = new TextDecoder().decode((await call('GET', `/sign/${token}`, null)).bytes);
    expect(page).toContain('data-when=');
    expect(page).toContain('type="email"');
    const sign = (values: Record<string, unknown>) => call('POST', `/v1/sign/${token}/complete`, null, { consent: true, typedName: 'One', values });
    const badMail = await sign({ [id('mail')]: 'not an address', [id('company')]: 'no' });
    expect(badMail.status).toBe(400);
    expect(badMail.json.message).toContain('email address');
    const noTax = await sign({ [id('mail')]: 'a@b.co', [id('company')]: 'yes' });
    expect(noTax.status).toBe(400);
    expect(noTax.json.message).toContain('required');
    const badTax = await sign({ [id('mail')]: 'a@b.co', [id('company')]: 'yes', [id('tax')]: 'abc' });
    expect(badTax.json.message).toContain('form asked for');
    // Not a company: the tax number is not asked for, even if something came in for it.
    const done = await sign({ [id('mail')]: 'a@b.co', [id('company')]: 'no', [id('tax')]: 'ignored' });
    expect(done.status).toBe(200);
    // The second person's field goes by what the first entered, which is settled by now.
    const list = await send();
    const firstAgain = (await call('GET', `/v1/sign/${list[0]}`, null)).json as typeof first;
    const pick = (name: string): string => firstAgain.fields.find((f) => f.name === name)!.id;
    const signed = await call('POST', `/v1/sign/${list[0]}/complete`, null, { consent: true, typedName: 'One', values: { [pick('mail')]: 'a@b.co', [pick('company')]: 'yes', [pick('tax')]: '1234' } });
    expect(signed.status).toBe(200);
    const next = (signed.json.next as Array<{ url: string }>)[0];
    const second = (await call('GET', `/v1/sign/${new URL(next.url).pathname.split('/').pop()!}`, null)).json as typeof first;
    expect(second.fields.map((f) => f.name)).toContain('reviewer');
    expect(second.fields.find((f) => f.name === 'reviewer')!.when).toBeUndefined();
  }, 60000);

  it('leaves what a server keeps for everyone to its administrator', async () => {
    const list = new TextEncoder().encode('<TrustServiceStatusList xmlns="http://uri.etsi.org/02231/v2#"><SchemeInformation><SchemeTerritory>XX</SchemeTerritory></SchemeInformation></TrustServiceStatusList>');
    const one = (id: string, fields: Record<string, string | Blob>) => {
      const f = new FormData();
      for (const [k, v] of Object.entries(fields)) f.set(k, v);
      return call('POST', `/v1/ops/${id}`, editor, f);
    };
    // Anyone may read a list, but it takes the server's own administrator to trust one.
    const read = await one('trust.readList', { file: new Blob([list as BlobPart]) });
    expect(read.status).toBe(200);
    const kept = await one('trust.importList', { file: new Blob([list as BlobPart]), acceptSigner: 'true' });
    expect(kept.status).toBeGreaterThanOrEqual(400);
    const language = await one('ocr.installLanguage', { language: 'deu', file: new Blob([list as BlobPart]) });
    expect(language.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(language.json)).toContain('not available here');
    const dictionary = await one('spell.addDictionary', { language: 'de', aff: new Blob([list as BlobPart]), dic: new Blob([list as BlobPart]) });
    expect(dictionary.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(dictionary.json)).toContain('not available here');
  }, 60000);

  it('keeps templates, private unless shared', async () => {
    const form = (name: string, shared: boolean): FormData => {
      const f = upload(pdf('Template text'));
      f.set('template', JSON.stringify({ name, shared, message: 'Please sign', roles: [{ role: 'Buyer', fields: [{ kind: 'signature', page: 1, rect: { x0: 72, y0: 300, x1: 272, y1: 336 } }] }, { role: 'Seller', fields: [] }] }));
      return f;
    };
    const mine = await call('POST', '/v1/templates', editor, form('Private one', false));
    const open = await call('POST', '/v1/templates', editor, form('Shared one', true));
    expect([mine.status, open.status]).toEqual([201, 201]);
    const other = await userToken('other-editor@example.com', 'editor');
    const names = async (t: string) => ((await get('/v1/templates', t)).json as Array<{ name: string }>).map((x) => x.name);
    expect(await names(editor)).toEqual(['Private one', 'Shared one']);
    expect(await names(other)).toEqual(['Shared one']);
    const listed = ((await get('/v1/templates', other)).json as Array<{ roles: Array<{ role: string }>; mine: boolean }>)[0];
    expect(listed.roles.map((r) => r.role)).toEqual(['Buyer', 'Seller']);
    expect(listed.mine).toBe(false);
    expect((await get(`/v1/templates/${open.json.id}/document`, other)).status).toBe(200);
    expect((await get(`/v1/templates/${mine.json.id}/document`, other)).status).toBe(404);
    expect((await call('DELETE', `/v1/templates/${open.json.id}`, other)).status).toBe(404);
    expect((await get('/v1/templates', viewer)).status).toBe(403);
    expect((await call('DELETE', `/v1/templates/${open.json.id}`, editor)).status).toBe(200);
    expect(await names(other)).toEqual([]);
    const bad = upload(pdf());
    bad.set('template', JSON.stringify({ name: 'No roles', roles: [] }));
    expect((await call('POST', '/v1/templates', editor, bad)).status).toBe(400);
  }, 60000);
});

describe('web forms', () => {
  it('preserves PDF choice controls and does not publish private or non-editable values', async () => {
    const doc = PdfDocument.create();
    pagesOf(doc).addPage();
    let y = 700;
    const position = () => ({ pageIndex: 0, rect: { x0: 72, y0: y -= 36, x1: 240, y1: y + 24 } });
    addField(doc, { ...position(), name: 'news', type: 'checkbox', value: 'Yes' });
    for (const exportValue of ['Print', 'Digital']) addField(doc, { ...position(), name: 'format', type: 'radio', exportValue, value: 'Digital' });
    addField(doc, { ...position(), name: 'topics', type: 'list', required: true, multiSelect: true, options: ['Art', 'Music', 'Travel'], value: ['Art', 'Travel'] });
    addField(doc, { ...position(), name: 'frequency', type: 'list', options: ['Daily', 'Weekly'], value: 'Weekly' });
    addField(doc, { ...position(), name: 'city', type: 'combo', editable: true, options: ['Vienna'] });
    addField(doc, { ...position(), name: 'code', type: 'text', password: true, value: 'private code' });
    addField(doc, { ...position(), name: 'total', type: 'text', readOnly: true, value: 'private total' });
    addField(doc, { ...position(), name: 'hidden', type: 'text', hidden: true, value: 'private hidden' });
    addField(doc, { ...position(), name: 'internal', type: 'text', noExport: true, value: 'private internal' });
    const documentId = await newDoc(editor, saveDocument(doc));
    const { slug, id } = (await post('/v1/webforms', { documentId }, editor)).json;
    const html = new TextDecoder().decode((await get(`/f/${slug}`, null)).bytes);
    expect(html).not.toContain('private');
    expect(JSON.stringify((await get(`/v1/public/forms/${slug}`, null)).json)).not.toContain('private');
    expect(html).toContain('name="news" checked');
    expect(html).toContain('<option value="Digital" selected>');
    expect(html).toContain('name="topics" multiple required');
    expect(html).toContain('<option value="Art" selected>');
    expect(html).toContain('<option value="Travel" selected>');
    expect(html).toContain('<option value="Weekly" selected>');
    expect(html).not.toContain('name="frequency" multiple');
    expect(html).toContain('list="city-choices"');
    const submit = (body: unknown) => post(`/v1/public/forms/${slug}`, body, null);
    for (const topics of [[], ['Other'], ['Music', null], ['']]) expect((await submit({ topics })).status).toBe(422);
    expect((await submit({ topics: ['Art'], format: 'Video' })).status).toBe(422);
    const submitPage = (body: string) => fetch(`${base}/f/${slug}`, { method: 'POST', body });
    const invalid = await submitPage('topics=Music&topics=Art&format=Wrong');
    expect(invalid.status).toBe(422);
    expect(await invalid.text()).toContain('<option value="Music" selected>');
    const sent = await submitPage('news=on&topics=Music&topics=Art&format=Print&frequency=Daily&city=London&total=0');
    expect(sent.status).toBe(200);
    const [result] = (await get(`/v1/webforms/${id}/responses`, editor)).json;
    expect(result.data).toEqual({ news: true, topics: ['Music', 'Art'], format: 'Print', frequency: 'Daily', city: 'London' });
    const filled = await get(`/v1/webforms/${id}/responses/${result.id}/document`, editor);
    const fields = listFields(PdfDocument.load(filled.bytes));
    expect(Object.fromEntries(fields.map((f) => [f.name, f.value]))).toMatchObject({ news: 'Yes', topics: ['Music', 'Art'], format: 'Print', frequency: 'Daily', city: 'London', total: 'private total' });
  }, 60000);

  it('publishes, validates, collects, and exports safely', async () => {
    const id = await newDoc(editor, pdf('Survey', true));
    expect((await post('/v1/webforms', { documentId: await newDoc() }, editor)).status).toBe(400);
    const made = await post('/v1/webforms', { documentId: id, title: 'Survey <b>2026</b>' }, editor);
    expect(made.status).toBe(201);
    const { slug, id: formId } = made.json;
    const schema = (await get(`/v1/public/forms/${slug}`, null)).json;
    expect(schema.fields.map((f: { name: string }) => f.name)).toEqual(['full_name', 'color', 'agree', 'age']);
    const page = await call('GET', `/f/${slug}`, null);
    const html = new TextDecoder().decode(page.bytes);
    expect(html).toContain('Full name');
    expect(html).not.toContain('<b>2026</b>');
    expect(html).toContain('&lt;b&gt;2026');
    expect(page.headers.get('content-security-policy')).toContain("default-src 'self'");
    const submit = (b: unknown) => call('POST', `/v1/public/forms/${slug}`, null, b);
    expect((await submit({ color: 'Red' })).json.rejected[0]).toMatchObject({ name: 'full_name' });
    expect((await submit({ full_name: 'Ada', color: 'Purple' })).json.rejected[0]).toMatchObject({ name: 'color' });
    // The form's own validation script runs, too.
    expect((await submit({ full_name: 'Ada', age: '5' })).json.rejected[0]).toMatchObject({ name: 'age' });
    const ok = await submit({ full_name: '=HYPERLINK("http://evil.example")', color: 'Blue', agree: true, age: '30' });
    expect(ok.status).toBe(201);
    const browser = await fetch(`${base}/f/${slug}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'full_name=Grace&color=Red&age=40&agree=on' });
    expect(browser.status).toBe(200);
    expect(await browser.text()).toContain('Thank you');
    const again = await fetch(`${base}/f/${slug}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'color=<script>alert(1)</script>' });
    expect(again.status).toBe(422);
    expect(await again.text()).not.toContain('<script>alert');
    const responses = (await get(`/v1/webforms/${formId}/responses`, editor)).json;
    expect(responses).toHaveLength(2);
    expect((await get(`/v1/webforms/${formId}/responses`, await userToken('ed3@example.com', 'editor'))).status).toBe(404);
    const csv = new TextDecoder().decode((await get(`/v1/webforms/${formId}/responses?format=csv`, editor)).bytes);
    expect(csv).toContain('Grace');
    // A formula in a response must not run when the export is opened in a spreadsheet.
    expect(csv).toContain("'=HYPERLINK");
    const filled = await get(`/v1/webforms/${formId}/responses/${responses[1].id}/document`, editor);
    const d = PdfDocument.load(filled.bytes);
    expect(extractPageText(d, pagesOf(d).page(0).dict, 0).lines.length).toBeGreaterThan(0);
    expect((await post(`/v1/webforms/${formId}/close`, {}, editor)).status).toBe(200);
    expect((await get(`/v1/public/forms/${slug}`, null)).status).toBe(404);
    expect((await call('GET', `/f/${slug}`, null)).status).toBe(404);
  }, 60000);
});

describe('single sign-on', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'ES256', use: 'sig' };
  const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
  const issue = (claims: Record<string, unknown>, header: Record<string, unknown> = { alg: 'ES256', kid: 'k1' }): string => {
    const body = `${b64(header)}.${b64(claims)}`;
    const sig = createSign('sha256').update(body).sign({ key: privateKey, dsaEncoding: 'ieee-p1363' });
    return `${body}.${sig.toString('base64url')}`;
  };
  const now = () => Math.floor(Date.now() / 1000);
  const good = { issuer: 'https://idp.test', audience: 'folio', nonce: 'n1' };
  const claims = { iss: 'https://idp.test', aud: 'folio', nonce: 'n1', exp: now() + 300, sub: 'u1', email: 'a@b.c' };

  it('accepts only tokens that check out completely', () => {
    expect(verifyIdToken(issue(claims), [jwk as never], good).email).toBe('a@b.c');
    const refuse = (t: string, why: RegExp): void => {
      expect(() => verifyIdToken(t, [jwk as never], good)).toThrow(why);
    };
    refuse(issue({ ...claims, iss: 'https://evil.test' }), /wrong issuer/);
    refuse(issue({ ...claims, aud: 'other' }), /another application/);
    refuse(issue({ ...claims, exp: now() - 3600 }), /expired/);
    refuse(issue({ ...claims, nonce: 'replayed' }), /does not answer/);
    refuse(issue({ ...claims, nbf: now() + 3600 }), /not yet valid/);
    refuse(`${issue(claims).slice(0, -6)}AAAAAA`, /signature is invalid/);
    // The classic forgeries: no signature at all, and HMAC keyed with the public key.
    refuse(`${b64({ alg: 'none' })}.${b64(claims)}.`, /not accepted/);
    refuse(`${b64({ alg: 'HS256', kid: 'k1' })}.${b64(claims)}.${randomBytes(32).toString('base64url')}`, /not accepted/);
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const forged = `${b64({ alg: 'ES256', kid: 'k1' })}.${b64(claims)}`;
    refuse(`${forged}.${createSign('sha256').update(forged).sign({ key: other.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`, /signature is invalid/);
    refuse('not.a.token', /./);
  });

  it('signs in through an identity provider, mapping groups to roles', async () => {
    let idpBase = '';
    let lastNonce = '';
    let lastChallenge = '';
    const idp: Server = createServer((req, res) => {
      const url = new URL(req.url!, idpBase);
      if (url.pathname === '/token') {
        let body = '';
        req.on('data', (d) => (body += d));
        req.on('end', () => {
          const q = new URLSearchParams(body);
          // PKCE: the verifier must match the challenge sent when sign-in began.
          if (createHash('sha256').update(q.get('code_verifier') ?? '').digest('base64url') !== lastChallenge) {
            res.writeHead(400);
            res.end('{"error":"invalid_grant"}');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id_token: issue({ iss: idpBase, aud: 'folio', nonce: lastNonce, exp: now() + 300, sub: 'sso-1', email: 'sso.user@example.com', name: 'Sso User', groups: ['pdf-editors'] }) }));
        });
      } else if (url.pathname === '/jwks') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ keys: [jwk] }));
      } else res.writeHead(404).end();
    });
    await new Promise<void>((ok) => idp.listen(0, '127.0.0.1', () => ok()));
    idpBase = `http://127.0.0.1:${(idp.address() as { port: number }).port}`;
    const sso = createApp({ dataDir: join(dir, 'sso'), baseUrl: 'http://folio.test', workerPath, workers: 1, oidc: { issuer: idpBase, clientId: 'folio', groupRoles: { 'pdf-editors': 'editor' }, discovery: { authorization_endpoint: `${idpBase}/auth`, token_endpoint: `${idpBase}/token`, jwks_uri: `${idpBase}/jwks` } }, allowLocalPasswords: false });
    const port = await sso.listen(0, '127.0.0.1');
    const url = `http://127.0.0.1:${port}`;
    try {
      const start = await fetch(`${url}/v1/auth/oidc/start`, { redirect: 'manual' });
      expect(start.status).toBe(302);
      const to = new URL(start.headers.get('location')!);
      expect(to.searchParams.get('code_challenge_method')).toBe('S256');
      expect(to.searchParams.get('redirect_uri')).toBe('http://folio.test/v1/auth/oidc/callback');
      lastNonce = to.searchParams.get('nonce')!;
      lastChallenge = to.searchParams.get('code_challenge')!;
      const state = to.searchParams.get('state')!;
      expect((await fetch(`${url}/v1/auth/oidc/callback?code=c&state=forged`)).status).toBe(400);
      const back = await fetch(`${url}/v1/auth/oidc/callback?code=c&state=${state}`);
      expect(back.status).toBe(200);
      const { token, user } = (await back.json()) as { token: string; user: { role: string; email: string } };
      expect(user).toMatchObject({ email: 'sso.user@example.com', role: 'editor' });
      // A person's browser gets a one-time code rather than the session itself.
      const again = await fetch(`${url}/v1/auth/oidc/start`, { redirect: 'manual' });
      const againTo = new URL(again.headers.get('location')!);
      lastNonce = againTo.searchParams.get('nonce')!;
      lastChallenge = againTo.searchParams.get('code_challenge')!;
      const browser = await fetch(`${url}/v1/auth/oidc/callback?code=c&state=${againTo.searchParams.get('state')}`, { redirect: 'manual', headers: { Accept: 'text/html,application/xhtml+xml' } });
      expect(browser.status).toBe(302);
      const landing = browser.headers.get('location')!;
      expect(landing).toMatch(/^http:\/\/folio\.test\/#\/sso\//);
      const code = landing.split('/').pop()!;
      const swap = (c: string) => fetch(`${url}/v1/auth/oidc/exchange`, { method: 'POST', body: JSON.stringify({ code: c }) });
      expect((await swap('made-up')).status).toBe(400);
      const swapped = await swap(code);
      expect(swapped.status).toBe(200);
      const fromCode = (await swapped.json()) as { token: string; user: { email: string } };
      expect(fromCode.user.email).toBe('sso.user@example.com');
      expect((await fetch(`${url}/v1/auth/me`, { headers: { Authorization: `Bearer ${fromCode.token}` } })).status).toBe(200);
      expect((await swap(code)).status).toBe(400);
      const me = await fetch(`${url}/v1/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
      expect(me.status).toBe(200);
      // State works once only.
      expect((await fetch(`${url}/v1/auth/oidc/callback?code=c&state=${state}`)).status).toBe(400);
      expect((await fetch(`${url}/v1/auth/login`, { method: 'POST', body: '{}' })).status).toBe(403);
      expect(sso.audit.list().some((e) => e.action === 'auth.sso.provisioned')).toBe(true);
    } finally {
      await sso.close();
      idp.close();
    }
  }, 60000);
});

describe('workflows and policy', () => {
  it('holds their steps to the same rules as commands', async () => {
    const before = (await get('/v1/admin/policy')).json;
    const steps = (action: string) => ({ workflow: { name: 'x', steps: [{ action, params: action === 'pages.rotate' ? { angle: 90 } : {} }] } });
    const run = async (action: string, token = editor) => post('/v1/ops/workflow.run', { documentId: await newDoc(editor), params: steps(action) }, token);
    expect((await run('pages.rotate')).status).toBe(200);
    expect((await call('PUT', '/v1/admin/policy', admin, { ...before, disabledCommands: ['pages.rotate', 'sanitize.remove'] })).status).toBe(200);
    try {
      expect((await run('pages.rotate')).status).toBe(403);
      // Under its own name in the workflow's vocabulary too.
      expect((await run('sanitize')).status).toBe(403);
      expect((await run('pages.delete')).status).not.toBe(403);
    } finally {
      await call('PUT', '/v1/admin/policy', admin, before);
    }
    // A role that is limited to some commands cannot reach others this way.
    expect((await call('PUT', '/v1/admin/policy', admin, { ...before, roleCommands: { editor: ['workflow.run', 'doc.info'] } })).status).toBe(200);
    try {
      expect((await run('pages.rotate')).status).toBe(403);
    } finally {
      await call('PUT', '/v1/admin/policy', admin, before);
    }
    expect((await run('pages.rotate')).status).toBe(200);
  }, 60000);
});

describe('approved algorithms', () => {
  it('refuses to produce anything with others, where policy says', async () => {
    const before = (await get('/v1/admin/policy')).json;
    expect((await post('/v1/ops/protect.encrypt', { documentId: await newDoc(editor), params: { userPassword: 'x', cipher: 'rc4-128' } }, editor)).status).toBe(200);
    expect((await call('PUT', '/v1/admin/policy', admin, { ...before, approvedAlgorithmsOnly: true })).status).toBe(200);
    try {
      const refused = await post('/v1/ops/protect.encrypt', { documentId: await newDoc(editor), params: { userPassword: 'x', cipher: 'rc4-128' } }, editor);
      expect(refused.status).toBe(403);
      expect(refused.json.message).toContain('approved');
      expect((await post('/v1/ops/protect.encrypt', { documentId: await newDoc(editor), params: { userPassword: 'x', cipher: 'aes-256' } }, editor)).status).toBe(200);
    } finally {
      await call('PUT', '/v1/admin/policy', admin, before);
    }
  }, 60000);
});

describe('signers checked by text message', () => {
  it('sends a code, and accepts only that code', async () => {
    const texts: Array<{ to: string; text: string; auth?: string }> = [];
    let down = false;
    const gateway: Server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        texts.push({ ...JSON.parse(body), auth: req.headers.authorization });
        res.writeHead(down ? 500 : 200).end();
      });
    });
    await new Promise<void>((ok) => gateway.listen(0, '127.0.0.1', () => ok()));
    const on = createApp({ dataDir: join(dir, 'sms'), baseUrl: 'http://folio.test', workerPath, workers: 1, bootstrapAdmin: ADMIN, sms: { webhook: `http://127.0.0.1:${(gateway.address() as { port: number }).port}/send`, token: 'gateway-key' } });
    const port = await on.listen(0, '127.0.0.1');
    const url = `http://127.0.0.1:${port}`;
    try {
      const token = ((await (await fetch(`${url}/v1/auth/login`, { method: 'POST', body: JSON.stringify(ADMIN) })).json()) as { token: string }).token;
      const auth = { Authorization: `Bearer ${token}` };
      const doc = ((await (await fetch(`${url}/v1/documents?name=a.pdf`, { method: 'POST', headers: auth, body: pdf('Texted') as BodyInit })).json()) as { id: string }).id;
      const send = (recipients: unknown[]) => fetch(`${url}/v1/envelopes`, { method: 'POST', headers: auth, body: JSON.stringify({ documentId: doc, name: 'Texted', recipients }) });
      expect((await send([{ name: 'T', email: 't@example.com', phone: 'not a number' }])).status).toBe(400);
      expect((await send([{ name: 'T', email: 't@example.com', phone: '+15551234567', accessCode: '1' }])).status).toBe(400);
      const made = (await (await send([{ name: 'T', email: 't@example.com', phone: '+1 (555) 123-4567' }])).json()) as { links: Array<{ url: string }> };
      const link = new URL(made.links[0].url).pathname.split('/').pop()!;
      const open = (code?: string) => fetch(`${url}/v1/sign/${link}`, { headers: code ? { 'x-access-code': code } : {} });
      expect(texts).toHaveLength(0);
      const first = await open();
      expect(first.status).toBe(403);
      expect(((await first.json()) as { message: string }).message).toContain('ending 4567');
      await expect.poll(() => texts.length).toBe(1);
      expect(texts[0].to).toBe('+15551234567');
      expect(texts[0].auth).toBe('Bearer gateway-key');
      const code = /is (\d{6})\./.exec(texts[0].text)![1];
      // Asking again does not send another, which would run up a bill and confuse whoever is waiting.
      expect((await open()).status).toBe(403);
      await new Promise((r) => setTimeout(r, 100));
      expect(texts).toHaveLength(1);
      const wrong = code === '000000' ? '111111' : '000000';
      const bad = await open(wrong);
      expect(bad.status).toBe(403);
      expect(((await bad.json()) as { message: string }).message).toContain('wrong');
      expect((await open(code)).status).toBe(200);
      // The page people see says the same.
      const page = await fetch(`${url}/sign/${link}`);
      expect(page.status).toBe(403);
      expect(await page.text()).toContain('ending 4567');
      // Guessing locks it, like an access code.
      for (let i = 0; i < 5; i++) await open(wrong);
      expect((await open(code)).status).toBe(429);
      expect(on.audit.list().some((e) => e.action === 'envelope.locked')).toBe(true);
      // A failed gateway is on the record.
      down = true;
      const other = (await (await send([{ name: 'U', email: 'u@example.com', phone: '+15559876543' }])).json()) as { links: Array<{ url: string }> };
      await fetch(`${url}/v1/sign/${new URL(other.links[0].url).pathname.split('/').pop()}`);
      await expect.poll(() => on.audit.list().some((e) => e.action === 'sms.failed')).toBe(true);
    } finally {
      await on.close();
      gateway.close();
    }
    // Without a service set up, the sender is told at once.
    const refused = await post('/v1/envelopes', { documentId: await newDoc(editor), name: 'x', recipients: [{ name: 'A', email: 'a@example.com', phone: '+15551112222' }] }, editor);
    expect(refused.status).toBe(400);
    expect(refused.json.message).toContain('No text message service');
  }, 60000);
});

describe('agreements that collect a payment', () => {
  it('sends the signer to pay, and believes only a signed message of the right amount', async () => {
    const sessions: Array<{ form: URLSearchParams; auth?: string }> = [];
    const service: Server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        sessions.push({ form: new URLSearchParams(body), auth: req.headers.authorization });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ id: `cs_${sessions.length}`, url: `https://pay.example/${sessions.length}` }));
      });
    });
    await new Promise<void>((ok) => service.listen(0, '127.0.0.1', () => ok()));
    const webhookSecret = 'whsec_test';
    const on = createApp({ dataDir: join(dir, 'pay'), baseUrl: 'http://folio.test', workerPath, workers: 1, bootstrapAdmin: ADMIN, payments: { provider: 'stripe', secretKey: 'sk_test_1', webhookSecret, apiBase: `http://127.0.0.1:${(service.address() as { port: number }).port}` } });
    const port = await on.listen(0, '127.0.0.1');
    const url = `http://127.0.0.1:${port}`;
    const hook = (event: unknown, secret = webhookSecret, at = Math.floor(Date.now() / 1000)) => {
      const raw = JSON.stringify(event);
      const sig = createHmac('sha256', secret).update(`${at}.${raw}`).digest('hex');
      return fetch(`${url}/v1/payments/webhook`, { method: 'POST', headers: { 'Stripe-Signature': `t=${at},v1=${sig}` }, body: raw });
    };
    try {
      const token = ((await (await fetch(`${url}/v1/auth/login`, { method: 'POST', body: JSON.stringify(ADMIN) })).json()) as { token: string }).token;
      const auth = { Authorization: `Bearer ${token}` };
      const doc = ((await (await fetch(`${url}/v1/documents?name=a.pdf`, { method: 'POST', headers: auth, body: pdf('Pay me') as BodyInit })).json()) as { id: string }).id;
      const send = (payment: unknown) => fetch(`${url}/v1/envelopes`, { method: 'POST', headers: auth, body: JSON.stringify({ documentId: doc, name: 'Invoice 7', payment, recipients: [{ name: 'P', email: 'p@example.com', fields: [{ id: 'sig', kind: 'signature', page: 1, rect: { x0: 72, y0: 100, x1: 272, y1: 150 } }] }] }) });
      expect((await send({ amount: -5, currency: 'usd' })).status).toBe(400);
      expect((await send({ amount: 12.5, currency: 'usd' })).status).toBe(400);
      expect((await send({ amount: 500, currency: 'dollars' })).status).toBe(400);
      const made = (await (await send({ amount: 2500, currency: 'USD', description: 'Deposit' })).json()) as { id: string; payment: { status: string }; links: Array<{ url: string }> };
      expect(made.payment.status).toBe('due');
      const link = new URL(made.links[0].url).pathname.split('/').pop()!;

      // A signing link is not a payment link.
      expect((await fetch(`${url}/pay/${link}`, { redirect: 'manual' })).status).toBe(404);
      expect(sessions).toHaveLength(0);

      const signed = await fetch(`${url}/sign/${link}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ consent: 'on', typedName: 'P', field_sig: 'P' }) });
      const page = await signed.text();
      expect(page.replace(/<style>.*<\/style>/s, '')).toContain('USD 25.00');
      const pay = /href="\/pay\/(pay_[\w-]+)"/.exec(page)![1];

      const go = await fetch(`${url}/pay/${pay}`, { redirect: 'manual' });
      expect(go.status).toBe(303);
      expect(go.headers.get('location')).toBe('https://pay.example/1');
      expect(sessions[0].auth).toBe('Bearer sk_test_1');
      expect(sessions[0].form.get('line_items[0][price_data][unit_amount]')).toBe('2500');
      expect(sessions[0].form.get('line_items[0][price_data][currency]')).toBe('usd');
      expect(sessions[0].form.get('line_items[0][price_data][product_data][name]')).toBe('Deposit');
      expect(sessions[0].form.get('metadata[envelope]')).toBe(made.id);
      expect(sessions[0].form.get('customer_email')).toBe('p@example.com');
      expect(sessions[0].form.get('success_url')).toContain('http://folio.test/pay/');

      const view = async () => ((await (await fetch(`${url}/v1/envelopes/${made.id}`, { headers: auth })).json()) as { payment: { status: string }; events: Array<{ event: string }> });
      const completed = (amount = 2500, currency = 'usd') => ({ type: 'checkout.session.completed', data: { object: { id: 'cs_1', metadata: { envelope: made.id }, payment_status: 'paid', amount_total: amount, currency } } });

      // Wrong signature, an old message, no signature: all refused, and nothing changes.
      expect((await hook(completed(), 'whsec_other')).status).toBe(400);
      expect((await hook(completed(), webhookSecret, Math.floor(Date.now() / 1000) - 3600)).status).toBe(400);
      expect((await fetch(`${url}/v1/payments/webhook`, { method: 'POST', body: JSON.stringify(completed()) })).status).toBe(400);
      expect((await view()).payment.status).toBe('due');

      // Correctly signed, but for another sum: not paid, and recorded.
      expect((await hook(completed(100))).status).toBe(200);
      expect((await view()).payment.status).toBe('due');
      expect((await view()).events.some((e) => e.event === 'payment.mismatch')).toBe(true);

      // Not paid yet, whatever else it says.
      expect((await hook({ type: 'checkout.session.completed', data: { object: { id: 'cs_1', metadata: { envelope: made.id }, payment_status: 'unpaid', amount_total: 2500, currency: 'usd' } } })).status).toBe(200);
      expect((await view()).payment.status).toBe('due');

      expect((await hook(completed())).status).toBe(200);
      expect((await view()).payment.status).toBe('paid');
      expect(on.audit.list().some((e) => e.action === 'envelope.paid')).toBe(true);

      // A repeat is harmless, and there is nothing left to pay.
      expect((await hook(completed())).status).toBe(200);
      expect((await fetch(`${url}/pay/${pay}`, { redirect: 'manual' })).status).toBe(409);
    } finally {
      await on.close();
      await new Promise((ok) => service.close(ok));
    }
  }, 60000);

  it('says so when no payment service is set up', async () => {
    const r = await call('POST', '/v1/envelopes', admin, { name: 'x', payment: { amount: 100, currency: 'usd' }, recipients: [{ name: 'A', email: 'a@example.com' }], documentBase64: 'AA==' });
    expect(r.status).toBe(400);
    expect((await call('POST', '/v1/payments/webhook', null, {})).status).toBe(404);
  });
});

describe('the Office add-in', () => {
  it('is served with its own policy, and the manifest names this server', async () => {
    const on = createApp({ dataDir: join(dir, 'addin'), baseUrl: 'https://folio.example.com/', workerPath, workers: 1, bootstrapAdmin: ADMIN, addinDir: join(process.cwd(), 'apps', 'office-addin') });
    const port = await on.listen(0, '127.0.0.1');
    const url = `http://127.0.0.1:${port}`;
    try {
      const manifest = await fetch(`${url}/addin/manifest.xml`);
      expect(manifest.status).toBe(200);
      const text = await manifest.text();
      expect(text).not.toContain('{{BASE}}');
      expect(text).toContain('https://folio.example.com/addin/taskpane.html');
      expect(text).not.toContain('https://folio.example.com//');
      expect(manifest.headers.get('content-type')).toContain('xml');
      const pane = await fetch(`${url}/addin/taskpane.html`);
      expect(pane.status).toBe(200);
      expect(pane.headers.get('content-security-policy')).toContain('https://appsforoffice.microsoft.com');
      expect(pane.headers.get('content-security-policy')).toContain('frame-ancestors');
      expect(pane.headers.get('x-frame-options')).toBeNull();
      // Everything else stays locked down, and nothing outside the folder can be asked for.
      expect((await fetch(`${url}/v1/auth/config`)).headers.get('x-frame-options')).toBe('DENY');
      expect((await fetch(`${url}/addin/..%2f..%2fpackage.json`)).status).toBe(404);
      expect((await fetch(`${url}/addin/`)).status).toBe(404);
    } finally {
      await on.close();
    }
  });

  it('is not served unless asked for', async () => {
    expect((await call('GET', '/addin/manifest.xml', null)).status).toBe(404);
  });
});

describe('spaces', () => {
  const textPdf = (text: string): Uint8Array => saveDocument(textToPdf(text));

  it('keeps documents together for search, for its members only', async () => {
    const owner = await userToken('space-owner@example.com', 'editor');
    const member = await userToken('space-member@example.com', 'reviewer');
    const stranger = await userToken('space-stranger@example.com', 'editor');
    const made = await post('/v1/spaces', { name: 'Orders' }, owner);
    expect(made.status).toBe(201);
    const id = made.json.id;
    expect((await post('/v1/spaces', { name: ' ' }, owner)).status).toBe(400);
    expect((await post('/v1/spaces', { name: 'x' }, viewer)).status).toBe(403);
    const budget = await newDoc(owner, textPdf('We have a budget of 900 for this month.'));
    const other = await newDoc(owner, textPdf('The supplier delivers goods within thirty days of an order.'));
    expect((await post(`/v1/spaces/${id}/documents`, { documentId: budget }, owner)).status).toBe(201);
    expect((await post(`/v1/spaces/${id}/documents`, { documentId: other }, owner)).status).toBe(201);
    // Someone else's document cannot be pulled in, and neither can one they may only view.
    expect((await post(`/v1/spaces/${id}/documents`, { documentId: budget }, stranger)).status).toBe(404);
    expect((await post(`/v1/spaces/${id}/members`, { email: 'nobody@example.com' }, owner)).status).toBe(400);
    expect((await post(`/v1/spaces/${id}/members`, { email: 'space-member@example.com' }, owner)).status).toBe(201);
    expect((await post(`/v1/spaces/${id}/members`, { email: 'space-stranger@example.com' }, member)).status).toBe(403);
    const viewOnly = await newDoc(stranger, textPdf('Shared to view.'));
    await post(`/v1/documents/${viewOnly}/shares`, { email: 'space-member@example.com', access: 'view' }, stranger);
    expect((await post(`/v1/spaces/${id}/documents`, { documentId: viewOnly }, member)).status).toBe(403);
    // Strangers see nothing of it.
    expect((await get(`/v1/spaces/${id}`, stranger)).status).toBe(404);
    expect((await post(`/v1/spaces/${id}/search`, { query: 'budget' }, stranger)).status).toBe(404);
    expect(((await get('/v1/spaces', stranger)).json as unknown[]).length).toBe(0);
    const listed = (await get('/v1/spaces', member)).json as Array<{ name: string; documents: number; mine: boolean }>;
    expect(listed).toEqual([expect.objectContaining({ name: 'Orders', documents: 2, mine: false })]);
    const hits = (await post(`/v1/spaces/${id}/search`, { query: 'budget month' }, member)).json as Array<{ document: string; page: number; snippet: string }>;
    expect(hits[0].page).toBe(1);
    expect(hits[0].snippet).toContain('budget of 900');
    expect(hits.map((h) => h.snippet).join()).not.toContain('supplier');
    // The files share a name. Each result must still open the correct document.
    const search = (query: string, limit?: number) => post(`/v1/spaces/${id}/search`, { query, limit }, member);
    expect((await search('BUDGET supplier')).json.map((r: { documentId: string }) => r.documentId).sort()).toEqual([budget, other].sort());
    expect((await search('budget supplier delivers', 1)).json).toEqual([expect.objectContaining({ documentId: other, page: 1 })]);
    expect((await search('supplier', -1)).status).toBe(400);
    // A new version of a document is what gets searched from then on.
    await call('POST', `/v1/documents/${budget}/versions`, owner, upload(textPdf('We have a budget of 1200 from now on.')));
    const fresh = (await post(`/v1/spaces/${id}/search`, { query: 'budget' }, member)).json as Array<{ snippet: string }>;
    expect(fresh[0].snippet).toContain('1200');
    expect((await call('DELETE', `/v1/spaces/${id}/documents/${budget}`, member)).status).toBe(403);
    // What is kept is encrypted the same way as the document, and a deleted document drops out.
    expect((await call('DELETE', `/v1/documents/${budget}`, owner)).status).toBe(200);
    const gone = (await post(`/v1/spaces/${id}/search`, { query: 'budget' }, member)).json as unknown[];
    expect(gone).toEqual([]);
    expect((await call('DELETE', `/v1/spaces/${id}/documents/${other}`, member)).status).toBe(403);
    expect((await call('DELETE', `/v1/spaces/${id}/documents/${other}`, owner)).status).toBe(200);
    expect((await call('DELETE', `/v1/spaces/${id}`, member)).status).toBe(403);
    expect((await call('DELETE', `/v1/spaces/${id}`, owner)).status).toBe(200);
    expect((await get(`/v1/spaces/${id}`, owner)).status).toBe(404);
  }, 60000);
});

describe('the HTTP surface', () => {
  it('reports health and metrics', async () => {
    expect((await get('/healthz', null)).json).toEqual({ ok: true });
    expect((await get('/readyz', null)).json.ok).toBe(true);
    const m = new TextDecoder().decode((await get('/metrics')).bytes);
    expect(m).toMatch(/folio_requests_total \d+/);
    expect(m).toMatch(/folio_ops_completed_total \d+/);
  });

  it('sets security headers, and answers errors in JSON', async () => {
    const r = await get('/healthz', null);
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('x-frame-options')).toBe('DENY');
    const missing = await get('/no/such/path', null);
    expect(missing.status).toBe(404);
    expect(missing.json.error).toBe('not_found');
    expect((await call('DELETE', '/healthz', null)).status).toBe(405);
    expect((await get('/invalid%encoding', null)).status).toBe(400);
    expect((await call('POST', '/v1/auth/login', null, new TextEncoder().encode('{bad json'))).status).toBe(400);
  });

  it('does not let a path escape the UI folder', async () => {
    const ui = join(dir, 'ui');
    mkdirSync(ui, { recursive: true });
    writeFileSync(join(ui, 'index.html'), '<title>Folio</title>');
    writeFileSync(join(dir, 'secret.txt'), 'top secret');
    expect(new TextDecoder().decode((await get('/', null)).bytes)).toContain('Folio');
    for (const path of ['/../secret.txt', '/..%2fsecret.txt', '/%2e%2e/secret.txt', '/..%5csecret.txt', '/....//secret.txt']) {
      const res = await new Promise<number>((resolve, reject) => {
        const u = new URL(base);
        import('node:http').then(({ request }) => {
          const q = request({ host: u.hostname, port: u.port, path, method: 'GET' }, (r) => {
            r.resume();
            resolve(r.statusCode!);
          });
          q.on('error', reject);
          q.end();
        }, reject);
      });
      expect(res, path).toBe(404);
    }
  });

  it('limits how fast people can guess passwords', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 25; i++) statuses.push((await post('/v1/auth/login', { email: 'victim@example.com', password: `guess-number-${i}` }, null)).status);
    expect(statuses).toContain(429);
  }, 60000);
});

/** A mail server that speaks just enough SMTP to receive a message, and notes what it saw. */
async function fakeSmtp(o: { key?: string; cert?: string; rejectRcpt?: boolean } = {}): Promise<{ port: number; messages: Array<{ from: string; to: string; data: string; encrypted: boolean; auth?: string; authEncrypted?: boolean }>; close(): Promise<void>; lines: string[] }> {
  const messages: Array<{ from: string; to: string; data: string; encrypted: boolean; auth?: string; authEncrypted?: boolean }> = [];
  const lines: string[] = [];
  const sockets = new Set<Socket>();
  const server = createTcpServer((plain) => {
    sockets.add(plain);
    let encrypted = false;
    let inData = false;
    let buffer = '';
    let current = { from: '', to: '', data: '', encrypted: false } as (typeof messages)[number];
    let auth: string | undefined;
    let authEncrypted: boolean | undefined;
    const attach = (sock: Socket): void => {
      sock.on('error', () => undefined);
      sock.on('data', (d: Buffer) => {
        buffer += d.toString('latin1');
        for (;;) {
          const at = buffer.indexOf('\r\n');
          if (at < 0) return;
          const line = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          if (inData) {
            if (line === '.') {
              inData = false;
              messages.push({ ...current, encrypted, auth, authEncrypted });
              sock.write('250 queued\r\n');
            } else current.data += `${line}\n`;
            continue;
          }
          lines.push(line);
          const verb = line.split(/[ :]/)[0].toUpperCase();
          if (verb === 'EHLO') sock.write(`250-mail.test\r\n${o.key && !encrypted ? '250-STARTTLS\r\n' : ''}250 AUTH PLAIN LOGIN\r\n`);
          else if (verb === 'STARTTLS') {
            // Encrypted bytes may follow at once, so nothing reads them as commands in the meantime.
            sock.removeAllListeners('data');
            sock.pause();
            sock.write('220 go ahead\r\n', () => {
              const secure = new TLSSocket(sock, { isServer: true, secureContext: createSecureContext({ key: o.key, cert: o.cert }) });
              encrypted = true;
              sockets.add(secure);
              attach(secure);
            });
            return;
          } else if (verb === 'AUTH') {
            auth = Buffer.from(line.split(' ')[2], 'base64').toString('utf8');
            authEncrypted = encrypted;
            sock.write('235 ok\r\n');
          } else if (verb === 'MAIL') {
            current = { from: line, to: '', data: '', encrypted };
            sock.write('250 ok\r\n');
          } else if (verb === 'RCPT') {
            current.to = line;
            sock.write(o.rejectRcpt ? '550 no such person\r\n' : '250 ok\r\n');
          } else if (verb === 'DATA') {
            inData = true;
            sock.write('354 go\r\n');
          } else if (verb === 'QUIT') sock.end('221 bye\r\n');
          else sock.write('500 what\r\n');
        }
      });
    };
    attach(plain);
    plain.write('220 mail.test ready\r\n');
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
  return {
    port: (server.address() as { port: number }).port,
    messages,
    lines,
    close: async () => {
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
}

const pem = (label: string, der: Uint8Array): string => `-----BEGIN ${label}-----\n${Buffer.from(der).toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END ${label}-----\n`;

describe('sharing', () => {
  it('tells people what was shared with them, with a link', async () => {
    const id = await newDoc(editor);
    expect((await post(`/v1/documents/${id}/shares`, { email: 'told@example.com', access: 'view' }, editor)).status).toBe(201);
    const mail = (await get('/v1/admin/outbox')).json as Array<{ recipient: string; subject: string; body: string }>;
    const message = mail.find((m) => m.recipient === 'told@example.com')!;
    expect(message.subject).toContain('shared');
    expect(message.body).toContain(`/#/documents/${id}`);
  });
});

describe('policy settings do what they say', () => {
  it('removes audit records past retention, and the chain still checks', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'folio-retention-'));
    const q = createApp({ dataDir, baseUrl: 'http://folio.test', workerPath, workers: 1 });
    try {
      for (let i = 0; i < 5; i++) q.audit.append('tester', `event.${i}`);
      const before = q.audit.list().length;
      const future = Date.now() + 10 * 86400000;
      // Keeping for longer than the records have existed removes nothing.
      expect(q.audit.purge(30, future)).toBe(0);
      expect(q.audit.purge(0, future)).toBe(0);
      expect(q.audit.purge(5, future)).toBe(before);
      expect(q.audit.list().map((e) => e.action)).toEqual(['audit.purged']);
      expect(q.audit.verify()).toMatchObject({ ok: true, records: 1 });
      q.audit.append('tester', 'after');
      expect(q.audit.verify()).toMatchObject({ ok: true, records: 2 });
      // Tampering after a purge still shows, in a record or in where the chain starts.
      const last = q.audit.list().at(-1)!;
      q.db.prepare('UPDATE audit SET actor = ? WHERE seq = ?').run('someone else', last.seq);
      expect(q.audit.verify()).toMatchObject({ ok: false, firstBad: last.seq, reason: 'This record was changed' });
      q.db.prepare('UPDATE audit SET actor = ? WHERE seq = ?').run('tester', last.seq);
      expect(q.audit.verify().ok).toBe(true);
      q.db.prepare("UPDATE settings SET value = ? WHERE key = 'audit.checkpoint'").run(JSON.stringify({ seq: 0, hash: '0'.repeat(64) }));
      expect(q.audit.verify().ok).toBe(false);
    } finally {
      await q.close();
    }
  }, 30000);

  it('refuses policy values that would break the server', async () => {
    for (const bad of [{ disabledCommands: 5 }, { disabledCommands: [1] }, { maxUploadMb: 'lots' }, { maxUploadMb: -1 }, { approvedAlgorithmsOnly: 'yes' }, { roleCommands: null }, { roleCommands: [] }, { roleCommands: { editor: 5 } }, { roleCommands: { editor: [1] } }, { nonsense: true }]) {
      expect((await call('PUT', '/v1/admin/policy', admin, bad)).status).toBe(400);
    }
  });

  it('applies the network allowlist as soon as it changes', async () => {
    const id = await newDoc(editor);
    const stamp = () => call('POST', '/v1/ops/sign.timestamp', editor, { documentId: id, params: { tsaUrl: `${base}/tsa` } });
    expect((await call('PUT', '/v1/admin/policy', admin, { networkAllowlist: ['allowed.example'] })).status).toBe(200);
    const refused = await stamp();
    expect(refused.status).toBe(422);
    expect(refused.json.message).toContain('not on the network allowlist');
    await call('PUT', '/v1/admin/policy', admin, { networkAllowlist: ['127.0.0.1'] });
    expect((await stamp()).status).toBe(200);
    // With no hosts listed, which is the default, nothing can be contacted, whatever address a caller names.
    await call('PUT', '/v1/admin/policy', admin, { networkAllowlist: [] });
    const closed = await stamp();
    expect(closed.status).toBe(400);
    expect(closed.json.message).toContain('not allowed here');
    const signingToo = await call('POST', '/v1/ops/sign.sign', editor, { documentId: id, params: { tsaUrl: `${base}/tsa`, identity: { base64: 'AAAA' }, password: 'x' } });
    expect(signingToo.status).toBeGreaterThanOrEqual(400);
    expect(app.audit.verify().ok).toBe(true);
  }, 60000);
});

describe('mail', () => {
  it('builds messages that a title cannot break out of', () => {
    const m = buildMessage('Folio <folio@example.com>', { to: 'a@example.com', subject: 'Sign this\r\nBcc: everyone@example.com', body: 'Hello' });
    expect(m).toContain('Subject: Sign this Bcc: everyone@example.com\r\n');
    expect(m.split('\r\n').filter((l) => /^bcc:/i.test(l))).toEqual([]);
    expect(buildMessage('f@example.com', { to: 'a@example.com', subject: 'Résumé', body: 'x' })).toContain(`Subject: =?UTF-8?B?${Buffer.from('Résumé').toString('base64')}?=`);
    expect(() => buildMessage('f@example.com', { to: 'a@example.com\r\nRCPT TO:<b@example.com>', subject: 's', body: 'x' })).toThrow(/not an email address/);
  });

  it('delivers over STARTTLS, and signs in only once encrypted', async () => {
    const id = await generateIdentity({ name: { commonName: 'localhost' }, algorithm: 'ECDSA-P256', validYears: 1, usage: 'signing', extKeyUsage: ['1.3.6.1.5.5.7.3.1'] });
    const cert = pem('CERTIFICATE', id.certificate);
    const mail = await fakeSmtp({ key: pem('PRIVATE KEY', id.privateKeyPkcs8), cert });
    try {
      const config = { from: 'Folio <folio@example.com>', smtp: { host: 'localhost', port: mail.port, user: 'relay', password: 'secret', ca: cert } };
      await sendSmtp(config, { to: 'signer@example.com', subject: 'Please sign', body: 'Open this: https://folio.example.com/sign/abc\n\nThanks ✓' }, 8000);
      expect(mail.messages).toHaveLength(1);
      const got = mail.messages[0];
      expect(got.encrypted).toBe(true);
      expect(got.authEncrypted).toBe(true);
      expect(got.auth).toBe('\0relay\0secret');
      expect(got.from).toBe('MAIL FROM:<folio@example.com>');
      expect(got.to).toBe('RCPT TO:<signer@example.com>');
      const body = Buffer.from(got.data.split('\n\n')[1].replace(/\n/g, ''), 'base64').toString('utf8');
      expect(body).toContain('https://folio.example.com/sign/abc');
      expect(body).toContain('Thanks ✓');
      // The secret was never seen in the clear.
      expect(mail.lines.slice(0, mail.lines.indexOf('STARTTLS') + 1).join()).not.toContain('AUTH');
      // A certificate this machine does not trust stops everything.
      await expect(sendSmtp({ ...config, smtp: { ...config.smtp, ca: undefined } }, { to: 'x@example.com', subject: 's', body: 'b' }, 8000)).rejects.toThrow();
      expect(mail.messages).toHaveLength(1);
    } finally {
      await mail.close();
    }
  }, 30000);

  it('refuses to send in the clear unless told it may', async () => {
    const mail = await fakeSmtp();
    try {
      const smtp = { host: '127.0.0.1', port: mail.port, user: 'relay', password: 'secret' };
      await expect(sendSmtp({ from: 'f@example.com', smtp }, { to: 'a@example.com', subject: 's', body: 'b' })).rejects.toThrow(/does not offer encryption/);
      expect(mail.lines.join()).not.toContain('AUTH');
      expect(mail.messages).toHaveLength(0);
      await sendSmtp({ from: 'f@example.com', smtp: { ...smtp, allowPlaintext: true } }, { to: 'a@example.com', subject: 's', body: 'b' });
      expect(mail.messages[0].encrypted).toBe(false);
    } finally {
      await mail.close();
    }
  });

  it('reports a refused recipient', async () => {
    const mail = await fakeSmtp({ rejectRcpt: true });
    try {
      await expect(sendSmtp({ from: 'f@example.com', smtp: { host: '127.0.0.1', port: mail.port, allowPlaintext: true } }, { to: 'a@example.com', subject: 's', body: 'b' })).rejects.toThrow(/refused RCPT.*550/);
    } finally {
      await mail.close();
    }
  });

  it('writes a file into a message, so that a mail program can take it back out', () => {
    const data = new Uint8Array(5000).map((_, i) => i % 251);
    const m = buildMessage('Folio <f@example.com>', { to: 'a@example.com', subject: 'Report', body: 'Attached.', attachment: { name: 'Q3 "final".pdf', mime: 'application/pdf', data } });
    const out = spawnSync('python', ['-I', '-c', `
import email, email.policy, hashlib, json, sys
msg = email.message_from_bytes(sys.stdin.buffer.read(), policy=email.policy.default)
parts = [p for p in msg.walk() if not p.is_multipart()]
att = [p for p in parts if p.get_content_disposition() == 'attachment'][0]
print(json.dumps({'defects': [str(d) for d in msg.defects], 'text': parts[0].get_content().strip(), 'name': att.get_filename(), 'type': att.get_content_type(), 'sha': hashlib.sha256(att.get_payload(decode=True)).hexdigest()}))
`], { input: m, encoding: 'utf8' });
    const seen = JSON.parse(out.stdout);
    expect(seen).toEqual({ defects: [], text: 'Attached.', name: 'Q3 _final_.pdf', type: 'application/pdf', sha: createHash('sha256').update(data).digest('hex') });
    expect(() => buildMessage('f@example.com', { to: 'a@example.com', subject: 's', body: 'x', attachment: { name: 'x.pdf\r\nBcc: b@example.com', mime: 'application/pdf', data } })).not.toThrow();
    expect(buildMessage('f@example.com', { to: 'a@example.com', subject: 's', body: 'x', attachment: { name: 'x.pdf\r\nBcc: b@example.com', mime: 'bad type\r\nX: y', data } })).not.toMatch(/^Bcc:|^X: y/m);
  });

  it('emails a document within the limits, and forgets the file once it is sent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'folio-mail-'));
    const a = createApp({ dataDir: dir, baseUrl: 'http://folio.test', workerPath, workers: 1, bootstrapAdmin: { email: 'admin@example.com', password: 'a-long-enough-password' }, policy: { mailMaxAttachmentMb: 1, shareDomains: ['example.com'] } });
    await new Promise<void>((ok) => a.server.listen(0, '127.0.0.1', () => ok()));
    const url = `http://127.0.0.1:${(a.server.address() as { port: number }).port}`;
    try {
      const login = await (await fetch(`${url}/v1/auth/login`, { method: 'POST', body: JSON.stringify({ email: 'admin@example.com', password: 'a-long-enough-password' }), headers: { 'Content-Type': 'application/json' } })).json() as { token: string };
      const headers = { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' };
      const doc = PdfDocument.create();
      pagesOf(doc).addPage();
      const small = saveDocument(doc);
      const up = await fetch(`${url}/v1/documents?name=Report.pdf`, { method: 'POST', body: small as never, headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/pdf' } });
      const id = ((await up.json()) as { id: string }).id;
      const send = (body: unknown): Promise<Response> => fetch(`${url}/v1/documents/${id}/email`, { method: 'POST', headers, body: JSON.stringify(body) });
      expect((await send({ to: 'nope' })).status).toBe(400);
      expect((await send({ to: 'a@elsewhere.test' })).status).toBe(403);
      const ok = await send({ to: 'A@example.com', subject: 'The report', message: 'Here it is.' });
      expect(ok.status).toBe(202);
      const row = (): { recipient: string; subject: string; attachment: Uint8Array | null; attachment_name: string } => a.db.prepare('SELECT * FROM outbox ORDER BY created_at DESC LIMIT 1').get() as never;
      expect(row().recipient).toBe('a@example.com');
      expect(row().attachment_name).toBe('Report.pdf');
      expect(Buffer.from(row().attachment!).equals(Buffer.from(small))).toBe(true);
      const seen: Message[] = [];
      await new MailQueue(a.db, { from: 'f@example.com' }, async (m) => void seen.push(m)).drain();
      expect(seen[0].attachment?.name).toBe('Report.pdf');
      expect(Buffer.from(seen[0].attachment!.data).equals(Buffer.from(small))).toBe(true);
      expect(row().attachment).toBeNull();
      const audit = a.db.prepare("SELECT detail FROM audit WHERE action = 'document.emailed'").get() as { detail: string };
      expect(audit.detail).toContain('a@example.com');
      // The store takes PDFs, and says so at once for anything else.
      expect((await fetch(`${url}/v1/documents?name=page.pdf`, { method: 'POST', body: '<html></html>', headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/pdf' } })).status).toBe(415);
      // A file too large to send says what to do instead.
      const pad = new Uint8Array(1200000);
      const big = await fetch(`${url}/v1/documents/${id}/versions`, { method: 'POST', body: new Uint8Array([...small, ...pad]), headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/pdf' } });
      expect(big.status).toBe(201);
      const refused = await send({ to: 'a@example.com' });
      expect(refused.status).toBe(413);
      expect(await refused.text()).toMatch(/Share it instead/);

      // Security policies are handed out by an administrator, and hold no passwords.
      expect(await (await fetch(`${url}/v1/security-policies`, { headers })).json()).toEqual([]);
      const put = (body: unknown): Promise<Response> => fetch(`${url}/v1/admin/security-policies`, { method: 'PUT', headers, body: JSON.stringify(body) });
      expect((await put({ name: 'x' })).status).toBe(400);
      expect((await put([{ name: 'Internal', userPassword: 'secret' }])).status).toBe(400);
      expect((await put([{ name: 'Internal', cipher: 'aes-256', copy: false }])).status).toBe(200);
      expect(await (await fetch(`${url}/v1/security-policies`, { headers })).json()).toEqual([{ name: 'Internal', cipher: 'aes-256', copy: false }]);
      expect((await fetch(`${url}/v1/security-policies`)).status).toBe(401);
    } finally {
      await a.close();
    }
  });

  it('retries with growing waits, then forgets the text it sent', async () => {
    const queueDir = mkdtempSync(join(tmpdir(), 'folio-mail-'));
    const q = createApp({ dataDir: queueDir, baseUrl: 'http://folio.test', workerPath, workers: 1 });
    try {
      q.db.prepare('INSERT INTO outbox (id, recipient, subject, body, created_at) VALUES (?, ?, ?, ?, ?)').run('m1', 'a@example.com', 'Please sign', 'https://folio.test/sign/secret-link', new Date().toISOString());
      const row = () => q.db.prepare('SELECT * FROM outbox WHERE id = ?').get('m1') as { attempts: number; next_attempt: number; error: string; sent_at: string | null; body: string };
      const seen: string[] = [];
      let up = false;
      const queue = new MailQueue(q.db, { from: 'f@example.com' }, async (m) => {
        seen.push(m.to);
        if (!up) throw new Error('Connection refused');
      });
      const t0 = Date.now();
      expect(await queue.drain(t0)).toBe(0);
      expect(row()).toMatchObject({ attempts: 1, error: 'Connection refused', sent_at: null });
      expect(row().next_attempt).toBe(t0 + 60000);
      // It is not tried again before its time.
      await queue.drain(t0 + 1000);
      expect(seen).toHaveLength(1);
      await queue.drain(t0 + 60000);
      expect(row().attempts).toBe(2);
      expect(row().next_attempt).toBe(t0 + 60000 + 120000);
      up = true;
      expect(await queue.drain(t0 + 180000)).toBe(1);
      expect(row().sent_at).toBeTruthy();
      expect(row().body).toBe('');
      expect(await queue.drain(t0 + 999999)).toBe(0);
      expect(queue.sent).toBe(1);
      expect(queue.failed).toBe(2);
      // No mail settings means messages wait for an administrator.
      q.db.prepare('INSERT INTO outbox (id, recipient, subject, body, created_at) VALUES (?, ?, ?, ?, ?)').run('m2', 'a@example.com', 's', 'kept', new Date().toISOString());
      expect(await new MailQueue(q.db, undefined).drain()).toBe(0);
      expect((q.db.prepare('SELECT body FROM outbox WHERE id = ?').get('m2') as { body: string }).body).toBe('kept');
    } finally {
      await q.close();
    }
  }, 30000);

  it('can post messages to a web service, signed', async () => {
    let received: { body: string; signature: string } | null = null;
    const hook = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (d: Buffer) => chunks.push(d));
      req.on('end', () => {
        received = { body: Buffer.concat(chunks).toString(), signature: String(req.headers['x-folio-signature']) };
        res.writeHead(202).end();
      });
    });
    await new Promise<void>((ok) => hook.listen(0, '127.0.0.1', () => ok()));
    try {
      const url = `http://127.0.0.1:${(hook.address() as { port: number }).port}/`;
      await sendWebhook({ from: 'f@example.com', webhook: { url, secret: 'shh' } }, { to: 'a@example.com', subject: 'Hi', body: 'There' });
      expect(JSON.parse(received!.body)).toEqual({ from: 'f@example.com', to: 'a@example.com', subject: 'Hi', text: 'There' });
      expect(received!.signature).toBe(createHmac('sha256', 'shh').update(received!.body).digest('hex'));
    } finally {
      hook.close();
    }
  });
});

describe('documents whose key the server holds', () => {
  it('gives the key only to those named, until it is withdrawn or runs out, and logs each time', async () => {
    const original = pdf('Board minutes, not for sharing');
    const made = await call('POST', '/v1/rights', editor, upload(original, { policy: JSON.stringify({ users: ['rev@example.com'], print: false, copy: false }) }, 'file', 'minutes.pdf'));
    expect(made.status).toBe(201);
    const id = made.headers.get('folio-rights-id')!;
    const file = made.bytes;
    // Without the server it does not open, and says where to go: in the open, for any program to read.
    expect(rightsServerOf(file)).toEqual({ server: 'http://placeholder', id });
    expect(rightsServerOf(original)).toBeNull();
    expect(() => PdfDocument.load(file)).toThrow(RightsServerError);
    expect(() => PdfDocument.load(file, { password: 'a guess' })).toThrow(/Folio server at http:\/\/placeholder/);
    // The key is kept sealed under the master key.
    const row = app.db.prepare('SELECT sealed_key FROM rights WHERE id = ?').get(id) as { sealed_key: string };
    expect(row.sealed_key).toMatch(/^gcm:/);
    // The reviewer it names gets the key, with the limits its owner set, and the limits are in the file too.
    const opened = await post(`/v1/rights/${id}/open`, {}, reviewer);
    expect(opened.status).toBe(200);
    expect(opened.json).toMatchObject({ name: 'minutes.pdf', owner: false, permissions: { print: false, copy: false, modify: false }, expiresAt: null });
    expect(opened.json.password).toMatch(/^[\w-]{43}$/);
    expect(row.sealed_key).not.toContain(opened.json.password);
    const doc = PdfDocument.load(file, { password: opened.json.password });
    expect(extractPageText(doc, pagesOf(doc).page(0).dict, 0).lines.map((l) => l.text).join()).toContain('Board minutes');
    expect(doc.security?.authenticatedAs).toBe('user');
    expect(flagsToPermissions(doc.security!.P)).toMatchObject({ print: false, copy: false, modify: false, fillForms: true });
    // Someone it does not name is refused, and so is anyone not signed in.
    const refused = await post(`/v1/rights/${id}/open`, {}, viewer);
    expect(refused.status).toBe(403);
    expect(refused.json.error).toBe('not_allowed');
    expect((await post(`/v1/rights/${id}/open`, {}, null)).status).toBe(401);
    expect((await post('/v1/rights/no-such-id/open', {}, reviewer)).status).toBe(404);
    // Only its owner, or an administrator, sees it or changes it.
    expect((await get(`/v1/rights/${id}`, reviewer)).status).toBe(404);
    expect((await call('PATCH', `/v1/rights/${id}`, reviewer, { users: ['rev@example.com', 'view@example.com'] })).status).toBe(404);
    expect((await get(`/v1/rights/${id}`, admin)).status).toBe(200);
    // After it has gone out, its owner opens it to everyone at a domain, and then sets a date already past.
    expect((await call('PATCH', `/v1/rights/${id}`, editor, { users: ['not an address'] })).status).toBe(400);
    expect((await call('PATCH', `/v1/rights/${id}`, editor, { users: ['@example.com'] })).json.policy.users).toEqual(['@example.com']);
    expect((await post(`/v1/rights/${id}/open`, {}, viewer)).status).toBe(200);
    const expired = await call('PATCH', `/v1/rights/${id}`, editor, { expiresAt: '2020-01-01' });
    expect(expired.json.status).toBe('expired');
    const late = await post(`/v1/rights/${id}/open`, {}, reviewer);
    expect(late.status).toBe(403);
    expect(late.json.message).toMatch(/until 2020-01-01/);
    // Its owner can still open it, and give it more time.
    expect((await post(`/v1/rights/${id}/open`, {}, editor)).json.permissions).toEqual({ print: true, copy: true, modify: true });
    expect((await call('PATCH', `/v1/rights/${id}`, editor, { expiresAt: null })).json.status).toBe('active');
    // Withdrawn, it opens for nobody, owner included, and says why.
    const revoked = await post(`/v1/rights/${id}/revoke`, { note: 'A corrected version has been sent' }, editor);
    expect(revoked.json).toMatchObject({ status: 'revoked', revokeNote: 'A corrected version has been sent' });
    const after = await post(`/v1/rights/${id}/open`, {}, reviewer);
    expect(after.status).toBe(403);
    expect(after.json).toMatchObject({ error: 'revoked', message: 'Its owner has withdrawn this document: A corrected version has been sent' });
    expect((await post(`/v1/rights/${id}/open`, {}, editor)).status).toBe(403);
    expect((await call('PATCH', `/v1/rights/${id}`, editor, { expiresAt: null })).status).toBe(409);
    // Each open and each refusal is there for its owner to see, by whom and when, in the audit log's chain.
    const seen = await get(`/v1/rights/${id}`, editor);
    expect(seen.json).toMatchObject({ opens: 3, refusals: 5 });
    const actions = seen.json.events.map((e: { action: string; actor: string }) => `${e.action} ${e.actor}`);
    expect(actions).toEqual(expect.arrayContaining(['rights.protected ed@example.com', 'rights.opened rev@example.com', 'rights.denied view@example.com', 'rights.denied anonymous', 'rights.changed ed@example.com', 'rights.revoked ed@example.com']));
    expect((await get('/v1/rights', editor)).json.map((r: { id: string }) => r.id)).toContain(id);
    expect((await get('/v1/rights', reviewer)).json).toEqual([]);
    expect((await get('/v1/admin/audit/verify')).json.ok).toBe(true);
    // A file that has a password already is not protected over it, and a reviewer may not protect files.
    const locked = PdfDocument.load(original);
    locked.pendingSecurity = SecurityHandler.fromSpec({ userPassword: 'x', ownerPassword: 'y', cipher: 'aes-256' });
    expect((await call('POST', '/v1/rights', editor, upload(saveDocument(locked), { users: 'rev@example.com' }))).status).toBe(422);
    expect((await call('POST', '/v1/rights', reviewer, upload(original, { users: 'rev@example.com' }))).status).toBe(403);
    // From outside: qpdf, through pikepdf, sees AES-256 and the limits, cannot open it with no password, and opens it with the one given.
    const pydeps = process.env.FOLIO_PYDEPS;
    if (pydeps) {
      const work = mkdtempSync(join(tmpdir(), 'folio-rights-'));
      writeFileSync(join(work, 'protected.pdf'), file);
      const out = spawnSync('python', ['-I', join(process.cwd(), 'tools', 'rights_check.py'), join(work, 'protected.pdf'), opened.json.password, pydeps], { encoding: 'utf8' });
      expect(out.stderr).toBe('');
      expect(JSON.parse(out.stdout)).toEqual({ withoutPassword: 'refused', method: 'aesv3', bits: 256, print: false, extract: false, modify: false, server: 'http://placeholder', id, text: true, pdfminerSawLimit: true });
    }
  });
});

describe('signers checked by an identity service', () => {
  it('sends the signer to the service, and believes only its signed, fresh answer, once', async () => {
    const secret = 'shared-identity-secret';
    const started: Array<{ reference: string; person: { name: string; email: string }; callback: string; return: string }> = [];
    // A stand-in for the service: it checks the server's signature as a real one would, and hands back a page to send the person to.
    const provider: Server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const sig = String(req.headers['folio-signature'] ?? '');
        const t = /t=(\d+)/.exec(sig)?.[1];
        const v = /v1=([0-9a-f]+)/.exec(sig)?.[1];
        if (!t || v !== createHmac('sha256', secret).update(`${t}.`).update(body).digest('hex')) {
          res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'bad signature' }));
          return;
        }
        started.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ url: `https://id.example/check/${started.length}` }));
      });
    });
    await new Promise<void>((ok) => provider.listen(0, '127.0.0.1', () => ok()));
    const on = createApp({ dataDir: join(dir, 'identity'), baseUrl: 'http://folio.test', workerPath, workers: 1, bootstrapAdmin: ADMIN, identity: { url: `http://127.0.0.1:${(provider.address() as { port: number }).port}/start`, secret, name: 'Stand-in ID' } });
    const port = await on.listen(0, '127.0.0.1');
    const url = `http://127.0.0.1:${port}`;
    try {
      const token = ((await (await fetch(`${url}/v1/auth/login`, { method: 'POST', body: JSON.stringify(ADMIN) })).json()) as { token: string }).token;
      const auth = { Authorization: `Bearer ${token}` };
      const doc = ((await (await fetch(`${url}/v1/documents?name=a.pdf`, { method: 'POST', headers: auth, body: pdf('Checked') as BodyInit })).json()) as { id: string }).id;
      const made = (await (await fetch(`${url}/v1/envelopes`, { method: 'POST', headers: auth, body: JSON.stringify({ documentId: doc, name: 'Checked', recipients: [{ name: 'Pat Example', email: 'pat@example.com', idCheck: true }, { name: 'Lou Second', email: 'lou@example.com', idCheck: true, step: 1 }] }) })).json()) as { id: string; links: Array<{ email: string; url: string }> };
      const linkOf = (email: string): string => new URL(made.links.find((l) => l.email === email)!.url).pathname.split('/').pop()!;
      const link = linkOf('pat@example.com');
      // Before the check, neither the API nor the page shows the document.
      const api = await fetch(`${url}/v1/sign/${link}`);
      expect(api.status).toBe(403);
      expect(((await api.json()) as { error: string }).error).toBe('identity_needed');
      const page = await fetch(`${url}/sign/${link}`);
      expect(page.status).toBe(403);
      const shown = await page.text();
      expect(shown).toContain('Confirm who I am');
      expect(shown).toContain('Stand-in ID');
      expect((await fetch(`${url}/v1/sign/${link}/document`)).status).toBe(403);
      // The button goes through the server, which starts the check and sends the person on. Nothing about them goes in an address.
      const go = await fetch(`${url}/sign/${link}/identity`, { redirect: 'manual' });
      expect(go.status).toBe(303);
      expect(go.headers.get('location')).toBe('https://id.example/check/1');
      expect(started[0]).toMatchObject({ person: { name: 'Pat Example', email: 'pat@example.com' }, callback: 'http://folio.test/v1/identity/result', return: `http://folio.test/sign/${link}` });
      const reference = started[0].reference;
      expect(reference).toMatch(/^[\w-]{43}$/);
      // An answer counts only with the shared secret's signature, only while fresh, and only for a check that is waiting.
      const answer = (body: unknown, o: { secret?: string; at?: number } = {}): Promise<Response> => {
        const raw = JSON.stringify(body);
        const t = Math.floor((o.at ?? Date.now()) / 1000);
        return fetch(`${url}/v1/identity/result`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Folio-Signature': `t=${t},v1=${createHmac('sha256', o.secret ?? secret).update(`${t}.`).update(raw).digest('hex')}` }, body: raw });
      };
      expect((await answer({ reference, status: 'verified', method: 'government_id', name: 'Pat Example' }, { secret: 'not the secret' })).status).toBe(400);
      expect((await answer({ reference, status: 'verified', method: 'government_id', name: 'Pat Example' }, { at: Date.now() - 600000 })).status).toBe(400);
      expect((await answer({ reference: 'made-up', status: 'verified' })).status).toBe(404);
      // An ID in another person's name fails, and counts as a try.
      expect(await (await answer({ reference, status: 'verified', method: 'government_id', name: 'Sam Other' })).json()).toEqual({ verified: false });
      expect((await fetch(`${url}/v1/sign/${link}`)).status).toBe(403);
      // A reference is answered once.
      expect((await answer({ reference, status: 'verified', method: 'government_id', name: 'Pat Example' })).status).toBe(404);
      // A second try, with a new reference, and the name written another way.
      await fetch(`${url}/sign/${link}/identity`, { redirect: 'manual' });
      expect(started[1].reference).not.toBe(reference);
      expect(await (await answer({ reference: started[1].reference, status: 'verified', method: 'government_id', name: 'PATRICIA EXAMPLE' })).json()).toEqual({ verified: true });
      expect((await fetch(`${url}/v1/sign/${link}`)).status).toBe(200);
      // The envelope's record says how, by whom, and under what name.
      const events = ((await (await fetch(`${url}/v1/envelopes/${made.id}`, { headers: auth })).json()) as { events: Array<{ event: string; actor: string; detail: string | null }> }).events;
      const verified = events.find((e) => e.event === 'identity_verified')!;
      expect(verified.actor).toBe('pat@example.com');
      expect(JSON.parse(verified.detail!)).toEqual({ provider: 'Stand-in ID', method: 'government_id', name: 'PATRICIA EXAMPLE' });
      expect(events.filter((e) => e.event === 'identity_failed').map((e) => JSON.parse(e.detail!).reason)).toEqual(["the name found, Sam Other, is not the signer's"]);
      // Three failed checks, and the signer has to ask the sender.
      const lou = linkOf('lou@example.com');
      for (let i = 0; i < 3; i++) {
        expect((await fetch(`${url}/sign/${lou}/identity`, { redirect: 'manual' })).status).toBe(303);
        expect(await (await answer({ reference: started.at(-1)!.reference, status: 'failed', method: 'knowledge', reason: 'answers did not match' })).json()).toEqual({ verified: false });
      }
      const locked = await fetch(`${url}/sign/${lou}/identity`, { redirect: 'manual' });
      expect(locked.status).toBe(429);
      expect(await locked.text()).toContain('ask the sender');
      // With the service down, a signer gets a page that says so.
      await new Promise<void>((done) => {
        provider.close(() => done());
        provider.closeAllConnections();
      });
      const later = (await (await fetch(`${url}/v1/envelopes`, { method: 'POST', headers: auth, body: JSON.stringify({ documentId: doc, name: 'Later', recipients: [{ name: 'Kim Third', email: 'kim@example.com', idCheck: true }] }) })).json()) as { links: Array<{ url: string }> };
      const down = await fetch(`${url}/sign/${new URL(later.links[0].url).pathname.split('/').pop()}/identity`, { redirect: 'manual' });
      expect(down.status).toBe(502);
      expect(await down.text()).toContain('could not start');
    } finally {
      await on.close();
      provider.close();
    }
    // Without a service set up, the sender is told at once.
    const refused = await post('/v1/envelopes', { documentId: await newDoc(editor), name: 'x', recipients: [{ name: 'A', email: 'a@example.com', idCheck: true }] }, editor);
    expect(refused.status).toBe(400);
    expect(refused.json.message).toContain('No identity service');
  }, 60000);
});
