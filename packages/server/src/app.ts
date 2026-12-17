// The HTTP API: documents and versions, the operations pool, shared reviews, signature envelopes,
// web forms, the time-stamp authority, administration and health.
import { createServer, Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CommandDef, allCommands, assertApprovedAlgorithms, getCommand, workflowCommands } from '@folio/commands';
import { BUILTIN_WORKFLOWS, FF, SecurityHandler, CommentData, PdfDocument, annotationSpecFrom, applySharedComments, commentThreads, exportXfdf, listFields, pagesOf, parseDelimited, saveDocument, TextTagField } from '@folio/core';
import { Accounts, OidcClient, Permission, ROLES, User, require as requirePermission } from './auth';
import { AuditLog, BlobStore, DEFAULT_POLICY, Policy, ServerConfig, newId, nowIso, openDatabase, sha256Hex } from './core';
import { MailQueue } from './mail';
import { FORM_CSS, PAD_SCRIPT, SigningPageInput, accessCodePage, identityPage, messagePage, paymentPage, signingPage } from './signpage';
import { readIdentityResult } from './identity';
import { RecipientInput } from './esign';
import { createCheckout, parsePaymentRequest, readWebhook } from './payments';
import { Ctx, Form, HttpError, RateLimiter, Reply, Router, SECURITY_HEADERS, escapeHtml } from './http';
import { OpsPool } from './ops';
import { EnvelopeService, SealService } from './esign';

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.wasm': 'application/wasm', '.map': 'application/json', '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream', '.ttf': 'font/ttf', '.gz': 'application/gzip', '.ico': 'image/x-icon' };

interface DocRow {
  id: string;
  owner_id: string;
  name: string;
  current_version: number;
  classification: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

type C = Ctx<User>;

export interface App {
  server: Server;
  db: DatabaseSync;
  audit: AuditLog;
  accounts: Accounts;
  pool: OpsPool;
  envelopes: EnvelopeService;
  mail: MailQueue;
  seal: SealService;
  policy(): Policy;
  listen(port: number, host?: string): Promise<number>;
  close(): Promise<void>;
}

export function createApp(config: ServerConfig): App {
  const db = openDatabase(config.dataDir);
  const blobs = new BlobStore(join(config.dataDir, 'blobs'), config.masterKey);
  const audit = new AuditLog(db, config.audit);
  const accounts = new Accounts(db);
  const seal = new SealService(db, blobs);
  // Text messages go through a service an administrator names. Its address and key come from configuration, never a request.
  const sendText = config.sms ? async (to: string, text: string): Promise<void> => {
    const res = await fetch(config.sms!.webhook, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', ...(config.sms!.token ? { Authorization: `Bearer ${config.sms!.token}` } : {}) }, body: JSON.stringify({ to, text }) });
    if (!res.ok) throw new Error(`The text message service answered ${res.status}`);
  } : undefined;
  const envelopes = new EnvelopeService(db, blobs, audit, seal, config.baseUrl, sendText, config.identity);
  const router = new Router<User>();
  const loginLimiter = new RateLimiter(20, 20);
  const publicLimiter = new RateLimiter(240, 120);

  const stored = db.prepare('SELECT value FROM settings WHERE key = ?').get('policy') as { value: string } | undefined;
  // Older installations can have retired settings in the configuration or database.
  const settings = { ...DEFAULT_POLICY, ...config.policy, ...(stored ? JSON.parse(stored.value) : {}) };
  let policy = Object.fromEntries(Object.keys(DEFAULT_POLICY).map((k) => [k, settings[k]])) as Policy;
  const workerPath = config.workerPath ?? new URL('./ops-worker.mjs', import.meta.url);
  const pool = new OpsPool(workerPath, config.workers ?? 2, { allowlist: policy.networkAllowlist, langPath: config.langPath });

  if (config.bootstrapAdmin && !accounts.list().length) {
    accounts.create({ ...config.bootstrapAdmin, name: 'Administrator', role: 'admin' });
    audit.append('system', 'admin.bootstrap', config.bootstrapAdmin.email);
  }
  const oidc = config.oidc ? new OidcClient(config.oidc, `${config.baseUrl}/v1/auth/oidc/callback`, accounts) : null;
  const metrics = { requests: 0, errors: 0, started: Date.now() };
  const mailQueue = new MailQueue(db, config.mail);
  mailQueue.start();
  audit.purge(policy.auditRetentionDays);
  const retention = setInterval(() => audit.purge(policy.auditRetentionDays), 86400000);
  retention.unref();

  const need = (c: C, p: Permission): User => requirePermission(c.user, p);
  const log = (c: C, action: string, target?: string | null, detail?: unknown): void => void audit.append(c.user?.email ?? 'anonymous', action, target, detail, c.ip);

  // Keep related rows together even if a later write fails. All database work here is synchronous.
  const transaction = <T>(write: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  // ---------------------------------------------------------------- auth

  const ssoCodes = new Map<string, { token: string; user: User; expires: number }>();

  router.post('/v1/auth/login', async (c) => {
    if (config.allowLocalPasswords === false) throw new HttpError(403, 'Password sign-in is turned off. Use single sign-on.', 'sso_only');
    if (!loginLimiter.take(c.ip)) throw new HttpError(429, 'Too many sign-in attempts. Please wait a minute.', 'rate_limited');
    const { email, password } = await c.json<{ email?: string; password?: string }>();
    if (!email || !password) throw new HttpError(400, 'Give an email and a password', 'bad_request');
    try {
      const { token, user } = accounts.login(email, password);
      audit.append(user.email, 'auth.login', null, undefined, c.ip);
      return { json: { token, user: publicUser(user) } };
    } catch (e) {
      audit.append(String(email).slice(0, 200), 'auth.failed', null, undefined, c.ip);
      throw e;
    }
  });

  router.post('/v1/auth/logout', (c) => {
    const token = bearer(c);
    if (token) accounts.endSession(token);
    return { json: { ok: true } };
  });

  router.get('/v1/auth/me', (c) => {
    if (!c.user) throw new HttpError(401, 'Sign in first', 'unauthenticated');
    return { json: { user: publicUser(c.user), permissions: ROLES[c.user.role] ?? [], policy: { disabledCommands: policy.disabledCommands } } };
  });

  router.get('/v1/auth/config', () => ({ json: { oidc: !!oidc, passwords: config.allowLocalPasswords !== false } }));

  router.get('/v1/auth/oidc/start', async () => {
    if (!oidc) throw new HttpError(404, 'Single sign-on is not configured', 'not_configured');
    return { status: 302, headers: { Location: await oidc.start() } };
  });

  router.get('/v1/auth/oidc/callback', async (c) => {
    if (!oidc) throw new HttpError(404, 'Single sign-on is not configured', 'not_configured');
    if (!loginLimiter.take(c.ip)) throw new HttpError(429, 'Too many sign-in attempts. Please wait a minute.', 'rate_limited');
    const err = c.query.get('error');
    if (err) throw new HttpError(401, `The identity provider refused: ${err}`, 'idp_refused');
    const { token, user, created } = await oidc.finish(c.query.get('code') ?? '', c.query.get('state') ?? '');
    audit.append(user.email, created ? 'auth.sso.provisioned' : 'auth.sso', null, { role: user.role }, c.ip);
    if ((c.header('accept') ?? '').includes('text/html')) {
      // A browser is sent back to the app with a code that works once. A session token must not sit in its address bar or history.
      const code = newId();
      ssoCodes.set(code, { token, user, expires: Date.now() + 60000 });
      return { status: 302, headers: { Location: `${config.baseUrl}/#/sso/${code}`, 'Cache-Control': 'no-store' } };
    }
    return { json: { token, user: publicUser(user) } };
  });

  router.post('/v1/auth/oidc/exchange', async (c) => {
    if (!loginLimiter.take(c.ip)) throw new HttpError(429, 'Too many sign-in attempts. Please wait a minute.', 'rate_limited');
    const { code } = await c.json<{ code?: string }>();
    const found = ssoCodes.get(code ?? '');
    ssoCodes.delete(code ?? '');
    for (const [k, v] of ssoCodes) if (v.expires < Date.now()) ssoCodes.delete(k);
    if (!found || found.expires < Date.now()) throw new HttpError(400, 'That sign-in has expired. Please try again.', 'expired');
    return { json: { token: found.token, user: publicUser(found.user) } };
  });

  router.get('/v1/tokens', (c) => ({ json: accounts.listApiTokens(needUser(c).id) }));

  router.post('/v1/tokens', async (c) => {
    const u = needUser(c);
    const { name, days } = await c.json<{ name?: string; days?: number }>();
    if (!name) throw new HttpError(400, 'Name the token', 'bad_request');
    const t = accounts.createApiToken(u.id, name, days);
    log(c, 'token.created', t.id, { name });
    return { status: 201, json: t };
  });

  router.delete('/v1/tokens/:id', (c) => {
    if (!accounts.revokeApiToken(needUser(c).id, c.params.id)) throw new HttpError(404, 'No such token', 'not_found');
    log(c, 'token.revoked', c.params.id);
    return { json: { ok: true } };
  });

  // ---------------------------------------------------------------- admin

  router.get('/v1/admin/users', (c) => {
    need(c, 'admin');
    return { json: accounts.list() };
  });

  router.post('/v1/admin/users', async (c) => {
    need(c, 'admin');
    const body = await c.json<{ email: string; name?: string; role?: string; password?: string }>();
    const u = accounts.create(body);
    log(c, 'user.created', u.email, { role: u.role });
    return { status: 201, json: publicUser(u) };
  });

  router.patch('/v1/admin/users/:id', async (c) => {
    const me = need(c, 'admin');
    const body = await c.json<{ role?: string; name?: string; disabled?: boolean; password?: string }>();
    if (c.params.id === me.id && (body.disabled || (body.role && body.role !== 'admin'))) throw new HttpError(400, 'You cannot remove your own administrator access', 'self_lockout');
    const u = accounts.update(c.params.id, body);
    log(c, 'user.updated', u.email, { role: body.role, disabled: body.disabled, passwordChanged: body.password !== undefined });
    return { json: publicUser(u) };
  });

  router.get('/v1/admin/audit', (c) => {
    need(c, 'admin');
    return { json: audit.list(Number(c.query.get('since') ?? 0), Math.min(Number(c.query.get('limit') ?? 500), 5000)) };
  });

  router.get('/v1/admin/audit/verify', (c) => {
    need(c, 'admin');
    return { json: audit.verify() };
  });

  router.get('/v1/admin/policy', (c) => {
    need(c, 'admin');
    return { json: policy };
  });

  router.put('/v1/admin/policy', async (c) => {
    need(c, 'admin');
    const body = await c.json<Partial<Policy>>();
    // A wrong type here would break every command that reads the setting.
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Expected a policy object', 'bad_policy');
    for (const [k, v] of Object.entries(body)) {
      if (!Object.hasOwn(DEFAULT_POLICY, k)) throw new HttpError(400, `Unknown policy setting: ${k}`, 'bad_policy');
      const expected = DEFAULT_POLICY[k as keyof Policy];
      if (Array.isArray(expected) ? !Array.isArray(v) || !v.every((x) => typeof x === 'string') : typeof v !== typeof expected || v === null || (typeof v === 'number' && !(Number.isFinite(v) && v >= 0))) throw new HttpError(400, `The value for ${k} is not usable`, 'bad_policy');
      if (k === 'roleCommands' && (Array.isArray(v) || Object.values(v).some((list) => !Array.isArray(list) || !list.every((s) => typeof s === 'string')))) throw new HttpError(400, 'Each role needs a list of command names', 'bad_policy');
    }
    policy = { ...policy, ...body };
    pool.setAllowlist(policy.networkAllowlist);
    audit.purge(policy.auditRetentionDays);
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('policy', JSON.stringify(policy));
    log(c, 'policy.changed', null, body);
    return { json: policy };
  });

  router.get('/v1/admin/outbox', (c) => {
    need(c, 'admin');
    return { json: db.prepare('SELECT id, recipient, subject, body, created_at, sent_at, attempts, error FROM outbox ORDER BY created_at DESC LIMIT 500').all() };
  });

  // ---------------------------------------------------------------- documents

  const docById = (id: string): DocRow => {
    const d = db.prepare('SELECT * FROM documents WHERE id = ? AND deleted_at IS NULL').get(id) as DocRow | undefined;
    if (!d) throw new HttpError(404, 'No such document', 'not_found');
    return d;
  };

  const accessOf = (u: User, d: DocRow): 'owner' | 'edit' | 'comment' | 'view' | null => {
    if (d.owner_id === u.id || u.role === 'admin') return 'owner';
    const s = db.prepare('SELECT access FROM shares WHERE doc_id = ? AND email = ?').get(d.id, u.email) as { access: 'edit' | 'comment' | 'view' } | undefined;
    if (s) return s.access;
    const inReview = db.prepare('SELECT 1 FROM reviews r JOIN review_members m ON m.review_id = r.id WHERE r.doc_id = ? AND m.email = ?').get(d.id, u.email);
    return inReview ? 'comment' : null;
  };

  /** The document, if this person has at least the given access. Others are told it does not exist. */
  const docFor = (c: C, id: string, level: 'view' | 'comment' | 'edit' | 'owner' = 'view'): DocRow => {
    const u = need(c, 'docs.read');
    const d = docById(id);
    const a = accessOf(u, d);
    const order = ['view', 'comment', 'edit', 'owner'];
    if (!a) throw new HttpError(404, 'No such document', 'not_found');
    if (order.indexOf(a) < order.indexOf(level)) throw new HttpError(403, `You have ${a} access to this document, and this needs ${level}`, 'forbidden');
    return d;
  };

  const addVersion = (docId: string, version: number, data: Uint8Array, authorId: string, message?: string): void => {
    db.prepare('INSERT INTO versions (doc_id, version, blob, size, sha256, author_id, message, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(docId, version, blobs.put(data), data.length, sha256Hex(data), authorId, message ?? null, nowIso());
  };

  // A document or its shares may change while an upload or a worker operation is in progress.
  const saveVersion = (c: C, original: DocRow, data: Uint8Array, message?: string, mergedReviewId?: string): number => transaction(() => {
    const u = need(c, 'docs.write');
    const current = docFor(c, original.id, 'edit');
    if (current.current_version !== original.current_version) throw new HttpError(409, `Version ${current.current_version} is now current, but this edit started from version ${original.current_version}`, 'conflict');
    const next = current.current_version + 1;
    addVersion(current.id, next, data, u.id, message);
    db.prepare('UPDATE documents SET current_version = ?, updated_at = ? WHERE id = ?').run(next, nowIso(), current.id);
    if (mergedReviewId) db.prepare("UPDATE reviews SET status = 'merged' WHERE id = ?").run(mergedReviewId);
    return next;
  });

  const blobOf = (docId: string, version: number): Uint8Array => {
    const v = db.prepare('SELECT blob FROM versions WHERE doc_id = ? AND version = ?').get(docId, version) as { blob: string } | undefined;
    if (!v) throw new HttpError(404, 'No such version', 'not_found');
    return blobs.get(v.blob);
  };

  const uploadOf = async (c: C): Promise<{ data: Uint8Array; name?: string; fields: Record<string, string>; form?: Form }> => {
    if ((c.header('content-type') ?? '').startsWith('multipart/')) {
      const form = await c.form();
      const f = form.files.find((x) => x.name === 'file') ?? form.files[0];
      if (!f) throw new HttpError(400, 'No file was sent', 'bad_request');
      return { data: f.data, name: f.filename, fields: form.fields, form };
    }
    return { data: await c.body(), name: c.query.get('name') ?? undefined, fields: {} };
  };

  /** A document store of PDFs: what is not one would only fail later, on whoever opens it. */
  const mustBePdf = (data: Uint8Array): void => {
    if (!Buffer.from(data.subarray(0, 1024)).includes('%PDF-')) throw new HttpError(415, 'That is not a PDF', 'not_pdf');
  };

  router.post('/v1/documents', async (c) => {
    const u = need(c, 'docs.write');
    const up = await uploadOf(c);
    mustBePdf(up.data);
    const id = newId();
    const name = up.fields.name ?? up.name ?? 'document.pdf';
    transaction(() => {
      db.prepare('INSERT INTO documents (id, owner_id, name, current_version, classification, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)').run(id, u.id, name, up.fields.classification ?? null, nowIso(), nowIso());
      addVersion(id, 1, up.data, u.id, 'Created');
    });
    log(c, 'document.created', id, { name, sha256: sha256Hex(up.data) });
    return { status: 201, json: docById(id) };
  });

  router.get('/v1/documents', (c) => {
    const u = need(c, 'docs.read');
    const rows = u.role === 'admin' ? db.prepare('SELECT * FROM documents WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1000').all() : db.prepare('SELECT DISTINCT d.* FROM documents d LEFT JOIN shares s ON s.doc_id = d.id AND s.email = ? WHERE d.deleted_at IS NULL AND (d.owner_id = ? OR s.email IS NOT NULL) ORDER BY d.updated_at DESC LIMIT 1000').all(u.email, u.id);
    return { json: rows };
  });

  router.get('/v1/documents/:id', (c) => {
    const d = docFor(c, c.params.id);
    return { json: { ...d, versions: db.prepare('SELECT version, size, sha256, author_id, message, created_at FROM versions WHERE doc_id = ? ORDER BY version').all(d.id), shares: db.prepare('SELECT email, access FROM shares WHERE doc_id = ?').all(d.id) } };
  });

  router.get('/v1/documents/:id/content', (c) => {
    const d = docFor(c, c.params.id);
    const v = Number(c.query.get('version') ?? d.current_version);
    log(c, 'document.read', d.id, { version: v });
    return { body: blobOf(d.id, v), type: 'application/pdf', headers: { 'Content-Disposition': `attachment; filename="${encodeURIComponent(d.name)}"` } };
  });

  router.post('/v1/documents/:id/versions', async (c) => {
    const d = docFor(c, c.params.id, 'edit');
    need(c, 'docs.write');
    const up = await uploadOf(c);
    mustBePdf(up.data);
    // A caller states which version it edited, so that a stale save cannot silently overwrite newer work.
    const base = c.query.get('base') ?? up.fields.base;
    if (base !== undefined && base !== null && Number(base) !== d.current_version) throw new HttpError(409, `Version ${d.current_version} is now current, but this edit started from version ${base}`, 'conflict');
    const next = saveVersion(c, d, up.data, up.fields.message ?? c.query.get('message') ?? undefined);
    log(c, 'document.versioned', d.id, { version: next, sha256: sha256Hex(up.data) });
    return { status: 201, json: docById(d.id) };
  });

  router.delete('/v1/documents/:id', (c) => {
    const d = docFor(c, c.params.id, 'owner');
    db.prepare('UPDATE documents SET deleted_at = ? WHERE id = ?').run(nowIso(), d.id);
    log(c, 'document.deleted', d.id);
    return { json: { ok: true } };
  });

  router.post('/v1/documents/:id/shares', async (c) => {
    const d = docFor(c, c.params.id, 'owner');
    need(c, 'docs.share');
    const { email, access } = await c.json<{ email?: string; access?: string }>();
    const to = String(email ?? '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+$/.test(to)) throw new HttpError(400, 'That is not an email address', 'bad_email');
    if (!['view', 'comment', 'edit'].includes(access ?? '')) throw new HttpError(400, 'Access is view, comment or edit', 'bad_request');
    if (policy.shareDomains.length && !policy.shareDomains.includes(to.split('@')[1])) throw new HttpError(403, 'Policy does not allow sharing outside the organization', 'policy');
    db.prepare('INSERT OR REPLACE INTO shares (doc_id, email, access, created_at) VALUES (?, ?, ?, ?)').run(d.id, to, access!, nowIso());
    db.prepare('INSERT INTO outbox (id, recipient, subject, body, created_at) VALUES (?, ?, ?, ?, ?)').run(newId(), to, `${c.user!.name} shared ${d.name} with you`, `${c.user!.name} shared "${d.name}" with you.\n\n${config.baseUrl}/#/documents/${d.id}\n`, nowIso());
    log(c, 'document.shared', d.id, { email: to, access });
    return { status: 201, json: db.prepare('SELECT email, access FROM shares WHERE doc_id = ?').all(d.id) };
  });

  router.post('/v1/documents/:id/email', async (c) => {
    const d = docFor(c, c.params.id, 'view');
    need(c, 'docs.share');
    const b = await c.json<{ to?: string; subject?: string; message?: string }>();
    const to = String(b.to ?? '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+$/.test(to)) throw new HttpError(400, 'That is not an email address', 'bad_email');
    if (policy.shareDomains.length && !policy.shareDomains.includes(to.split('@')[1])) throw new HttpError(403, 'Policy does not allow sending to that domain', 'policy');
    const data = blobOf(d.id, d.current_version);
    const limit = policy.mailMaxAttachmentMb * 1048576;
    if (data.length > limit) throw new HttpError(413, `This file is larger than the ${policy.mailMaxAttachmentMb} MB that can be sent by email. Share it instead.`, 'too_large');
    const name = /\.pdf$/i.test(d.name) ? d.name : `${d.name}.pdf`;
    db.prepare('INSERT INTO outbox (id, recipient, subject, body, created_at, attachment_name, attachment_type, attachment) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(newId(), to, String(b.subject ?? `${c.user!.name} sent you ${d.name}`).slice(0, 300), String(b.message ?? `${c.user!.name} sent you the attached document.`).slice(0, 20000), nowIso(), name, 'application/pdf', data);
    log(c, 'document.emailed', d.id, { to, size: data.length, sha256: sha256Hex(data) });
    return { status: 202, json: { queued: true, size: data.length } };
  });

  router.get('/v1/security-policies', (c) => {
    if (!c.user) throw new HttpError(401, 'Sign in first', 'auth');
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('securityPolicies') as { value: string } | undefined;
    return { json: row ? JSON.parse(row.value) : [] };
  });

  router.put('/v1/admin/security-policies', async (c) => {
    need(c, 'admin');
    const body = await c.json<unknown>();
    if (!Array.isArray(body) || !body.every((p) => p && typeof p === 'object' && typeof (p as { name?: unknown }).name === 'string')) throw new HttpError(400, 'Give a list of policies, each with a name', 'bad_policy');
    // A policy is what people apply over and over, so it holds settings and never passwords.
    if (body.some((p) => 'userPassword' in (p as object) || 'ownerPassword' in (p as object))) throw new HttpError(400, 'A security policy cannot hold passwords', 'bad_policy');
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('securityPolicies', JSON.stringify(body));
    log(c, 'securityPolicies.changed', null, { names: body.map((p) => (p as { name: string }).name) });
    return { json: body };
  });

  // ---------------------------------------------------------------- documents whose key the server holds
  //
  // The file is encrypted with a password nobody chose and nobody sees, held here under the master key. Folio asks for it each time
  // the file is opened, and gets it only for the people its owner names, until the owner withdraws the file or its date passes. Every
  // open, and every refusal, goes into the audit log. A program that has had the key once could keep it, which is the limit of any
  // scheme of this kind: withdrawing stops each open from then on, not a copy already taken out.

  interface RightsRow {
    id: string;
    owner_id: string;
    name: string;
    sealed_key: string;
    policy: string;
    revoked_at: string | null;
    revoke_note: string | null;
    created_at: string;
    updated_at: string;
  }
  interface RightsPolicy {
    users: string[];
    print: boolean;
    copy: boolean;
    modify: boolean;
    expiresAt: string | null;
  }

  const rightsPolicyOf = (input: Record<string, unknown>, base?: RightsPolicy): RightsPolicy => {
    const list = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;\s]+/) : []).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
    const users = input.users !== undefined ? list(input.users) : (base?.users ?? []);
    for (const who of users) if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$|^@[^@\s]+\.[^@\s]+$/.test(who)) throw new HttpError(400, `Not an address, or a domain such as @example.com: ${who}`, 'bad_request');
    const flag = (k: 'print' | 'copy' | 'modify', otherwise: boolean): boolean => (input[k] === undefined ? (base?.[k] ?? otherwise) : input[k] === true || input[k] === 'true');
    let expiresAt = input.expiresAt === undefined ? (base?.expiresAt ?? null) : input.expiresAt ? String(input.expiresAt) : null;
    if (expiresAt) {
      const t = Date.parse(expiresAt);
      if (Number.isNaN(t)) throw new HttpError(400, 'The date it runs out is not a date', 'bad_request');
      expiresAt = new Date(t).toISOString();
    }
    return { users, print: flag('print', true), copy: flag('copy', false), modify: flag('modify', false), expiresAt };
  };

  const rightsTarget = (id: string): string => `rights:${id}`;

  const rightsView = (r: RightsRow): Record<string, unknown> => {
    const policy = JSON.parse(r.policy) as RightsPolicy;
    const count = (action: string): number => (db.prepare('SELECT COUNT(*) AS n FROM audit WHERE target = ? AND action = ?').get(rightsTarget(r.id), action) as { n: number }).n;
    const status = r.revoked_at ? 'revoked' : policy.expiresAt && Date.parse(policy.expiresAt) <= Date.now() ? 'expired' : 'active';
    return { id: r.id, name: r.name, policy, status, revokedAt: r.revoked_at, revokeNote: r.revoke_note, createdAt: r.created_at, updatedAt: r.updated_at, opens: count('rights.opened'), refusals: count('rights.denied') };
  };

  /** A protected document, for its owner or an administrator. To anyone else it does not exist. */
  const rightsFor = (c: C, id: string): RightsRow => {
    const u = need(c, 'docs.read');
    const r = db.prepare('SELECT * FROM rights WHERE id = ?').get(id) as RightsRow | undefined;
    if (!r || (r.owner_id !== u.id && u.role !== 'admin')) throw new HttpError(404, 'No such protected document', 'not_found');
    return r;
  };

  router.post('/v1/rights', async (c) => {
    const u = need(c, 'docs.write');
    const up = await uploadOf(c);
    mustBePdf(up.data);
    let fields: Record<string, unknown> = up.fields;
    if (up.fields.policy) {
      try {
        fields = JSON.parse(up.fields.policy) as Record<string, unknown>;
      } catch {
        throw new HttpError(400, 'The policy is not JSON', 'bad_request');
      }
    }
    const policy = rightsPolicyOf(fields);
    const id = newId();
    const key = randomBytes(32).toString('base64url');
    let made: Uint8Array;
    try {
      const doc = PdfDocument.load(up.data);
      // The owner password is thrown away, so nobody opens it as its owner, and the limits written in it hold for every reader.
      doc.pendingSecurity = SecurityHandler.fromSpec({
        userPassword: key,
        ownerPassword: randomBytes(32).toString('base64url'),
        cipher: 'aes-256',
        permissions: { print: policy.print, printHighRes: policy.print, copy: policy.copy, modify: policy.modify, annotate: policy.modify, assemble: policy.modify, fillForms: true, extractForAccessibility: true },
        rights: { server: config.baseUrl, id },
      });
      made = saveDocument(doc);
    } catch (e) {
      throw new HttpError(422, `This file could not be protected: ${(e as Error).message}. A file with a password needs it taken off first.`, 'bad_pdf');
    }
    const now = nowIso();
    const name = String(fields.name ?? up.name ?? 'document.pdf');
    db.prepare('INSERT INTO rights (id, owner_id, name, sealed_key, policy, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, u.id, name, blobs.seal(key, rightsTarget(id)), JSON.stringify(policy), now, now);
    log(c, 'rights.protected', rightsTarget(id), { name, users: policy.users, expiresAt: policy.expiresAt, sha256: sha256Hex(made) });
    return { status: 201, body: made, type: 'application/pdf', headers: { 'Folio-Rights-Id': id, 'Content-Disposition': `attachment; filename="${encodeURIComponent(name)}"` } };
  });

  router.get('/v1/rights', (c) => {
    const u = need(c, 'docs.read');
    const rows = (u.role === 'admin' && c.query.get('all') === '1' ? db.prepare('SELECT * FROM rights ORDER BY created_at DESC LIMIT 1000').all() : db.prepare('SELECT * FROM rights WHERE owner_id = ? ORDER BY created_at DESC LIMIT 1000').all(u.id)) as unknown as RightsRow[];
    return { json: rows.map(rightsView) };
  });

  router.get('/v1/rights/:id', (c) => {
    const r = rightsFor(c, c.params.id);
    const events = db.prepare('SELECT at, actor, action, ip, detail FROM audit WHERE target = ? ORDER BY seq DESC LIMIT 500').all(rightsTarget(r.id)) as Array<{ detail: string | null }>;
    return { json: { ...rightsView(r), events: events.map((e) => ({ ...e, detail: e.detail ? JSON.parse(e.detail) : null })) } };
  });

  router.patch('/v1/rights/:id', async (c) => {
    const r = rightsFor(c, c.params.id);
    if (r.revoked_at) throw new HttpError(409, 'This document has been withdrawn, so it can no longer be changed', 'revoked');
    const policy = rightsPolicyOf(await c.json<Record<string, unknown>>(), JSON.parse(r.policy) as RightsPolicy);
    db.prepare('UPDATE rights SET policy = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(policy), nowIso(), r.id);
    log(c, 'rights.changed', rightsTarget(r.id), policy);
    return { json: rightsView(db.prepare('SELECT * FROM rights WHERE id = ?').get(r.id) as unknown as RightsRow) };
  });

  router.post('/v1/rights/:id/revoke', async (c) => {
    const r = rightsFor(c, c.params.id);
    const body = (await c.body()).length ? await c.json<{ note?: unknown }>() : {};
    const note = body.note ? String(body.note).slice(0, 500) : null;
    if (!r.revoked_at) {
      db.prepare('UPDATE rights SET revoked_at = ?, revoke_note = ?, updated_at = ? WHERE id = ?').run(nowIso(), note, nowIso(), r.id);
      log(c, 'rights.revoked', rightsTarget(r.id), { note });
    }
    return { json: rightsView(db.prepare('SELECT * FROM rights WHERE id = ?').get(r.id) as unknown as RightsRow) };
  });

  // Anyone signed in may ask. The answer is the key, for those allowed, and a reason for the rest. Both are logged.
  router.post('/v1/rights/:id/open', (c) => {
    const target = rightsTarget(c.params.id);
    const refuse = (message: string, code: string, status = 403): never => {
      log(c, 'rights.denied', target, { reason: code });
      throw new HttpError(status, message, code);
    };
    if (!c.user) return refuse('Sign in to open this document', 'auth', 401);
    const r = db.prepare('SELECT * FROM rights WHERE id = ?').get(c.params.id) as RightsRow | undefined;
    if (!r) return refuse('This server does not know that document', 'not_found', 404);
    const policy = JSON.parse(r.policy) as RightsPolicy;
    const owner = r.owner_id === c.user.id;
    if (r.revoked_at) return refuse(`Its owner has withdrawn this document${r.revoke_note ? `: ${r.revoke_note}` : ''}`, 'revoked');
    if (!owner && policy.expiresAt && Date.parse(policy.expiresAt) <= Date.now()) return refuse(`This document could be opened until ${policy.expiresAt.slice(0, 10)}`, 'expired');
    const email = c.user.email.toLowerCase();
    if (!owner && !policy.users.some((who) => who === email || (who.startsWith('@') && email.endsWith(who)))) return refuse('Its owner has not given you access to this document', 'not_allowed');
    log(c, 'rights.opened', target, { owner });
    return { json: { password: blobs.unseal(r.sealed_key, target), name: r.name, owner, permissions: owner ? { print: true, copy: true, modify: true } : { print: policy.print, copy: policy.copy, modify: policy.modify }, expiresAt: policy.expiresAt } };
  });

  router.delete('/v1/documents/:id/shares/:email', (c) => {
    const d = docFor(c, c.params.id, 'owner');
    db.prepare('DELETE FROM shares WHERE doc_id = ? AND email = ?').run(d.id, c.params.email.toLowerCase());
    log(c, 'document.unshared', d.id, { email: c.params.email });
    return { json: { ok: true } };
  });

  // ---------------------------------------------------------------- operations

  const roleAllows = (u: User, cmd: CommandDef): boolean => {
    const list = policy.roleCommands[u.role];
    return !list || list.includes(cmd.id) || list.includes(`${cmd.id.split('.')[0]}.*`);
  };

  const commandAllowed = (u: User, cmd: CommandDef): void => {
    if (policy.disabledCommands.includes(cmd.id)) throw new HttpError(403, `${cmd.title} is turned off by policy`, 'policy');
    if (!roleAllows(u, cmd)) throw new HttpError(403, `Your role may not run ${cmd.title}`, 'policy');
  };

  router.get('/v1/ops', (c) => {
    const u = need(c, 'docs.read');
    return { json: allCommands().filter((x) => !policy.disabledCommands.includes(x.id) && roleAllows(u, x)).map(({ id, title, group, summary, params, creates, mutates, needs }) => ({ id, title, group, summary, params, creates, mutates, needs })) };
  });

  router.post('/v1/ops/:id', async (c) => {
    const u = need(c, 'ops.run');
    const cmd = getCommand(c.params.id);
    if (!cmd) throw new HttpError(404, `Unknown command: ${c.params.id}`, 'not_found');
    commandAllowed(u, cmd);
    const params: Record<string, unknown> = {};
    let bytes: Uint8Array | undefined;
    let documentId: string | undefined;
    let fileName: string | undefined;
    let password: string | undefined;
    let save = false;
    if ((c.header('content-type') ?? '').startsWith('multipart/')) {
      const form = await c.form();
      Object.assign(params, form.fields.params ? JSON.parse(form.fields.params) : {});
      documentId = form.fields.documentId;
      password = form.fields.password;
      save = form.fields.save === 'true';
      for (const f of form.files) {
        if (f.name === 'input') {
          bytes = f.data;
          fileName = f.filename;
          continue;
        }
        const spec = cmd.params.find((p) => p.name === f.name);
        if (!spec) throw new HttpError(400, `${cmd.title} takes no file called ${f.name}`, 'bad_request');
        if (spec.type === 'files') {
          params[f.name] = [...((params[f.name] as Uint8Array[]) ?? []), f.data];
          if (cmd.params.some((p) => p.name === 'names')) params.names = [...((params.names as string[]) ?? []), f.filename ?? f.name];
        } else params[f.name] = f.data;
      }
    } else {
      const body = await c.json<{ params?: Record<string, unknown>; documentId?: string; password?: string; save?: boolean; inputBase64?: string; fileName?: string }>();
      Object.assign(params, body.params);
      documentId = body.documentId;
      password = body.password;
      save = !!body.save;
      fileName = body.fileName;
      if (body.inputBase64) bytes = new Uint8Array(Buffer.from(body.inputBase64, 'base64'));
      // JSON bodies carry files as {"base64": "..."}.
      for (const spec of cmd.params) {
        const v = params[spec.name] as { base64?: string } | Array<{ base64?: string }> | undefined;
        if (spec.type === 'file' && v && !Array.isArray(v) && v.base64) params[spec.name] = new Uint8Array(Buffer.from(v.base64, 'base64'));
        if (spec.type === 'files' && Array.isArray(v)) params[spec.name] = v.map((x) => new Uint8Array(Buffer.from(x.base64 ?? '', 'base64')));
      }
    }
    let doc: DocRow | undefined;
    if (save && !documentId) throw new HttpError(400, 'Saving a new version needs a documentId', 'bad_request');
    if (documentId) {
      doc = docFor(c, documentId, save ? 'edit' : 'view');
      bytes = blobOf(doc.id, doc.current_version);
      fileName = doc.name;
    }
    if (!cmd.creates && !bytes) throw new HttpError(400, `${cmd.title} needs an input PDF: send "input", or a documentId`, 'bad_request');
    // The steps of a workflow answer to the same rules as commands run directly.
    if (cmd.id === 'workflow.run') {
      const named = typeof params.builtin === 'string' ? BUILTIN_WORKFLOWS.find((w) => w.name === params.builtin) : params.workflow;
      for (const id of workflowCommands(named)) {
        const step = getCommand(id);
        if (step) commandAllowed(u, step);
        else if (policy.disabledCommands.includes(id)) throw new HttpError(403, `An administrator has turned off ${id}`, 'policy');
      }
    }
    if (policy.approvedAlgorithmsOnly) {
      try {
        assertApprovedAlgorithms(cmd.id, params);
      } catch (e) {
        throw new HttpError(403, (e as Error).message, 'policy');
      }
    }
    const started = Date.now();
    const out = await pool.run(cmd.id, { bytes: bytes && new Uint8Array(bytes), params, fileName, password, timeoutMs: policy.commandTimeoutMs });
    let savedVersion: number | undefined;
    if (save && doc && out.bytes && !out.failed) savedVersion = saveVersion(c, doc, out.bytes, cmd.title);
    log(c, 'op.run', cmd.id, { documentId, ms: Date.now() - started, failed: !!out.failed, savedVersion });
    if (c.header('accept')?.includes('application/pdf') && out.bytes) {
      return { body: out.bytes, type: 'application/pdf', headers: { 'X-Folio-Message': encodeURIComponent(out.message ?? ''), 'X-Folio-Report': encodeURIComponent(JSON.stringify(out.report ?? null).slice(0, 4000)) } };
    }
    return { json: { message: out.message, failed: !!out.failed, report: out.report, savedVersion, pdfBase64: out.bytes && !savedVersion ? Buffer.from(out.bytes).toString('base64') : undefined, files: out.files?.map((f) => ({ name: f.name, mime: f.mime, base64: Buffer.from(f.data).toString('base64') })) } };
  });

  // ---------------------------------------------------------------- shared reviews

  interface ReviewRow {
    id: string;
    doc_id: string;
    title: string;
    creator_id: string;
    deadline: string | null;
    status: string;
    kind: string;
  }

  const reviewFor = (c: C, id: string): { review: ReviewRow; manager: boolean; member: boolean } => {
    const u = need(c, 'reviews.participate');
    const review = db.prepare('SELECT * FROM reviews WHERE id = ?').get(id) as ReviewRow | undefined;
    if (!review) throw new HttpError(404, 'No such review', 'not_found');
    const manager = review.creator_id === u.id || u.role === 'admin';
    const member = !!db.prepare('SELECT 1 FROM review_members WHERE review_id = ? AND email = ?').get(id, u.email);
    if (!manager && !member) throw new HttpError(404, 'No such review', 'not_found');
    return { review, manager, member };
  };

  const closedByDeadline = (r: ReviewRow): boolean => !!r.deadline && new Date(r.deadline).getTime() < Date.now();

  router.post('/v1/reviews', async (c) => {
    const u = need(c, 'reviews.manage');
    const b = await c.json<{ documentId?: string; title?: string; members?: Array<string | { email: string; step?: number }>; deadline?: string; kind?: string }>();
    const d = docFor(c, b.documentId ?? '', 'edit');
    const kind = b.kind ?? 'review';
    if (!['review', 'approval'].includes(kind)) throw new HttpError(400, 'A review kind is review or approval', 'bad_request');
    if (!Array.isArray(b.members) || !b.members.length) throw new HttpError(400, 'A review needs at least one member', 'bad_request');
    if (b.deadline && !Number.isFinite(Date.parse(b.deadline))) throw new HttpError(400, 'Enter a valid deadline', 'bad_request');
    const id = newId();
    const members = new Map<string, number>();
    for (const m of b.members) {
      const address = typeof m === 'string' ? m : m?.email;
      const email = typeof address === 'string' ? address.trim().toLowerCase() : '';
      if (!/^[^@\s]+@[^@\s]+$/.test(email)) throw new HttpError(400, 'Each reviewer needs an email address', 'bad_email');
      if (policy.shareDomains.length && !policy.shareDomains.includes(email.split('@')[1])) throw new HttpError(403, 'Policy does not allow sharing outside the organization', 'policy');
      const step = typeof m === 'string' ? 0 : (m.step ?? 0);
      if (!Number.isSafeInteger(step) || step < 0) throw new HttpError(400, 'Use a non-negative whole number for each approval step', 'bad_request');
      if (members.has(email)) throw new HttpError(400, 'Include each reviewer only once', 'bad_request');
      members.set(email, step);
    }
    transaction(() => {
      db.prepare('INSERT INTO reviews (id, doc_id, title, creator_id, deadline, status, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, d.id, b.title ?? d.name, u.id, b.deadline ?? null, 'open', kind, nowIso());
      for (const [email, step] of members) {
        db.prepare('INSERT INTO review_members (review_id, email, status, step) VALUES (?, ?, ?, ?)').run(id, email, 'invited', step);
        db.prepare('INSERT INTO outbox (id, recipient, subject, body, created_at) VALUES (?, ?, ?, ?, ?)').run(newId(), email, `Please review ${b.title ?? d.name}`, `You have been asked to review "${b.title ?? d.name}"${b.deadline ? ` by ${b.deadline}` : ''}.\n\n${config.baseUrl}/#/reviews/${id}\n`, nowIso());
      }
    });
    const links = [...members.keys()];
    log(c, 'review.created', id, { documentId: d.id, members: links, kind });
    return { status: 201, json: { id, members: links } };
  });

  router.get('/v1/reviews', (c) => {
    const u = need(c, 'reviews.participate');
    return { json: db.prepare('SELECT DISTINCT r.id, r.doc_id, r.title, r.deadline, r.status, r.kind, r.created_at FROM reviews r LEFT JOIN review_members m ON m.review_id = r.id WHERE r.creator_id = ? OR m.email = ? ORDER BY r.created_at DESC').all(u.id, u.email) };
  });

  /** The tracker: who has opened, commented or finished. */
  router.get('/v1/reviews/:id', (c) => {
    const { review, member, manager } = reviewFor(c, c.params.id);
    if (member) db.prepare("UPDATE review_members SET last_seen = ?, status = CASE WHEN status = 'invited' THEN 'viewed' ELSE status END WHERE review_id = ? AND email = ?").run(nowIso(), review.id, c.user!.email);
    const members = db.prepare('SELECT email, status, decision, last_seen, step, (SELECT COUNT(*) FROM review_comments rc WHERE rc.review_id = m.review_id AND rc.author = m.email AND rc.deleted = 0) AS comments FROM review_members m WHERE review_id = ? ORDER BY step, email').all(review.id);
    return { json: { ...review, status: review.status === 'open' && closedByDeadline(review) ? 'closed' : review.status, members, manager, member } };
  });

  router.get('/v1/reviews/:id/comments', (c) => {
    const { review } = reviewFor(c, c.params.id);
    const since = Number(c.query.get('since') ?? 0);
    const rows = db.prepare('SELECT seq, id, author, data, deleted, updated_at FROM review_comments WHERE review_id = ? AND seq > ? ORDER BY seq').all(review.id, since) as Array<{ seq: number; id: string; author: string; data: string; deleted: number; updated_at: string }>;
    return { json: { cursor: rows.at(-1)?.seq ?? since, comments: rows.map((r) => ({ seq: r.seq, id: r.id, author: r.author, deleted: !!r.deleted, updated_at: r.updated_at, comment: JSON.parse(r.data) })) } };
  });

  router.post('/v1/reviews/:id/comments', async (c) => {
    const { review } = reviewFor(c, c.params.id);
    if (review.status !== 'open' || closedByDeadline(review)) throw new HttpError(409, 'This review is closed to new comments', 'closed');
    const comment = await c.json<Record<string, unknown>>();
    if (typeof comment.type !== 'string' || typeof comment.pageIndex !== 'number') throw new HttpError(400, 'A comment needs a type and a pageIndex', 'bad_request');
    const id = typeof comment.id === 'string' && comment.id.length <= 200 ? comment.id : newId();
    checkComment({ ...comment, id });
    if (db.prepare('SELECT 1 FROM review_comments WHERE review_id = ? AND id = ?').get(review.id, id)) throw new HttpError(409, 'This review already has a comment with that identifier', 'conflict');
    const r = db.prepare('INSERT INTO review_comments (id, review_id, author, data, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, review.id, c.user!.email, JSON.stringify({ ...comment, id, author: c.user!.name }), nowIso());
    db.prepare("UPDATE review_members SET status = 'commented' WHERE review_id = ? AND email = ? AND status != 'done'").run(review.id, c.user!.email);
    log(c, 'review.commented', review.id, { comment: id });
    return { status: 201, json: { id, seq: Number(r.lastInsertRowid) } };
  });

  // A comment comes from a member's own copy of the document, so it is checked before anyone else receives it.
  const checkComment = (comment: Record<string, unknown>): void => {
    try {
      annotationSpecFrom(comment as unknown as CommentData);
    } catch (e) {
      throw new HttpError(400, `This comment cannot be shared. ${(e as Error).message}`, 'bad_comment');
    }
  };

  // An edit moves the comment to a new sequence number, so that polling clients see it as a change.
  const touchComment = (reviewId: string, id: string, author: string | null, change: (old: Record<string, unknown>) => { data?: Record<string, unknown>; deleted?: boolean }): number => {
    const row = db.prepare('SELECT seq, author, data, deleted FROM review_comments WHERE id = ? AND review_id = ?').get(id, reviewId) as { seq: number; author: string; data: string; deleted: number } | undefined;
    if (!row || row.deleted) throw new HttpError(404, 'No such comment', 'not_found');
    if (author && row.author !== author) throw new HttpError(403, 'Only its author can change a comment', 'forbidden');
    const next = change(JSON.parse(row.data) as Record<string, unknown>);
    return transaction(() => {
      db.prepare('DELETE FROM review_comments WHERE seq = ?').run(row.seq);
      return Number(db.prepare('INSERT INTO review_comments (id, review_id, author, data, deleted, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, reviewId, row.author, JSON.stringify(next.data ?? JSON.parse(row.data)), next.deleted ? 1 : 0, nowIso()).lastInsertRowid);
    });
  };

  router.patch('/v1/reviews/:id/comments/:cid', async (c) => {
    const { review, manager } = reviewFor(c, c.params.id);
    if (review.status !== 'open' || closedByDeadline(review)) throw new HttpError(409, 'This review is closed', 'closed');
    const patch = await c.json<Record<string, unknown>>();
    const seq = touchComment(review.id, c.params.cid, manager ? null : c.user!.email, (old) => {
      const data = { ...old, ...patch, id: old.id, author: old.author };
      checkComment(data);
      return { data };
    });
    return { json: { ok: true, seq } };
  });

  router.delete('/v1/reviews/:id/comments/:cid', (c) => {
    const { review, manager } = reviewFor(c, c.params.id);
    if (review.status !== 'open' || closedByDeadline(review)) throw new HttpError(409, 'This review is closed', 'closed');
    const seq = touchComment(review.id, c.params.cid, manager ? null : c.user!.email, () => ({ deleted: true }));
    return { json: { ok: true, seq } };
  });

  router.post('/v1/reviews/:id/decision', async (c) => {
    const { review, member } = reviewFor(c, c.params.id);
    if (!member) throw new HttpError(403, 'Only members can record a decision', 'forbidden');
    if (review.status !== 'open' || closedByDeadline(review)) throw new HttpError(409, 'This review is closed', 'closed');
    const { decision } = await c.json<{ decision?: string }>();
    if (!['done', 'approved', 'rejected'].includes(decision ?? '')) throw new HttpError(400, 'A decision is done, approved or rejected', 'bad_request');
    const me = db.prepare('SELECT step FROM review_members WHERE review_id = ? AND email = ?').get(review.id, c.user!.email) as { step: number };
    if (review.kind === 'approval') {
      const earlier = db.prepare("SELECT COUNT(*) AS n FROM review_members WHERE review_id = ? AND step < ? AND decision IS NOT 'approved'").get(review.id, me.step) as { n: number };
      if (earlier.n) throw new HttpError(409, 'An earlier approver has not approved yet', 'not_your_turn');
    }
    db.prepare("UPDATE review_members SET status = 'done', decision = ? WHERE review_id = ? AND email = ?").run(decision!, review.id, c.user!.email);
    if (review.kind === 'approval') {
      const rows = db.prepare('SELECT decision FROM review_members WHERE review_id = ?').all(review.id) as Array<{ decision: string | null }>;
      if (decision === 'rejected') db.prepare("UPDATE reviews SET status = 'rejected' WHERE id = ?").run(review.id);
      else if (rows.every((r) => r.decision === 'approved')) db.prepare("UPDATE reviews SET status = 'approved' WHERE id = ?").run(review.id);
    }
    log(c, 'review.decision', review.id, { decision });
    return { json: db.prepare('SELECT status FROM reviews WHERE id = ?').get(review.id) };
  });

  /** Writes all live comments into a new version of the document, and closes the review. */
  router.post('/v1/reviews/:id/merge', async (c) => {
    const { review, manager } = reviewFor(c, c.params.id);
    if (!manager) throw new HttpError(403, 'Only the review owner can merge', 'forbidden');
    if (review.status === 'merged') throw new HttpError(409, 'This review has already been merged', 'closed');
    const d = docFor(c, review.doc_id, 'edit');
    const doc = PdfDocument.load(blobOf(d.id, d.current_version));
    const rows = db.prepare('SELECT data FROM review_comments WHERE review_id = ? AND deleted = 0 ORDER BY seq').all(review.id) as Array<{ data: string }>;
    const applied = applySharedComments(doc, rows.map((r) => JSON.parse(r.data) as CommentData));
    const merged = applied.created + applied.updated;
    const { errors } = applied;
    const next = saveVersion(c, d, saveDocument(doc, { incremental: true }), `Merged review ${review.title}`, review.id);
    log(c, 'review.merged', review.id, { merged, version: next });
    return { json: { merged, errors, version: next } };
  });

  router.get('/v1/reviews/:id/export', (c) => {
    const { review } = reviewFor(c, c.params.id);
    const d = docById(review.doc_id);
    const doc = PdfDocument.load(blobOf(d.id, d.current_version));
    applySharedComments(doc, (db.prepare('SELECT data FROM review_comments WHERE review_id = ? AND deleted = 0 ORDER BY seq').all(review.id) as Array<{ data: string }>).map((r) => JSON.parse(r.data) as CommentData));
    return { body: exportXfdf(doc, { fileName: d.name, annotations: true, fields: false }), type: 'application/vnd.adobe.xfdf', headers: { 'X-Comment-Count': String(commentThreads(doc).length) } };
  });

  // ---------------------------------------------------------------- envelopes

  const envelopeOwner = (c: C, id: string): void => {
    const u = need(c, 'envelopes.send');
    if (envelopes.get(id).sender_id !== u.id && u.role !== 'admin') throw new HttpError(404, 'No such envelope', 'not_found');
  };

  const envelopeDocument = async (c: C, b: { documentId?: string }, form?: Form): Promise<Uint8Array> => {
    if (form?.files[0]) return form.files[0].data;
    if (b.documentId) {
      const d = docFor(c, b.documentId);
      return blobOf(d.id, d.current_version);
    }
    throw new HttpError(400, 'Send a file, or a documentId', 'bad_request');
  };

  router.post('/v1/envelopes', async (c) => {
    const u = need(c, 'envelopes.send');
    let b: Record<string, unknown>;
    let form: Form | undefined;
    if ((c.header('content-type') ?? '').startsWith('multipart/')) {
      form = await c.form();
      b = JSON.parse(form.fields.envelope ?? '{}') as Record<string, unknown>;
    } else b = await c.json();
    let document = await envelopeDocument(c, b as { documentId?: string }, form);
    let recipients = (b.recipients as RecipientInput[] | undefined) ?? [];
    // Places can be typed into the document as text tags, which are taken out before anyone sees them.
    if (b.textTags) {
      const found = await pool.run('forms.textTags', { bytes: new Uint8Array(document), params: {}, fileName: 'document.pdf', timeoutMs: policy.commandTimeoutMs });
      const tags = (typeof found.report === 'string' ? JSON.parse(found.report) : found.report) as TextTagField[];
      if (!tags.length) throw new HttpError(400, 'This document has no text tags', 'no_tags');
      const highest = Math.max(...tags.map((t) => t.signer));
      if (highest > recipients.length) throw new HttpError(400, `The tags name signer ${highest}, but only ${recipients.length} are listed`, 'bad_tags');
      document = (await pool.run('forms.removeTextTags', { bytes: new Uint8Array(document), params: {}, fileName: 'document.pdf', timeoutMs: policy.commandTimeoutMs })).bytes!;
      recipients = recipients.map((r, i) => ({ ...r, fields: [...(r.fields ?? []), ...tags.filter((t) => t.signer === i + 1).map(({ signer: _signer, ...f }) => f)] }));
    }
    if (b.payment !== undefined && b.payment !== null && !config.payments) throw new HttpError(400, 'This server has no payment service set up, so an agreement here cannot collect a payment', 'no_payments');
    const paymentRequest = b.payment ? parsePaymentRequest(b.payment) : undefined;
    const e = envelopes.create({ senderId: u.id, name: String(b.name ?? 'Document'), document, recipients, message: b.message as string | undefined, branding: b.branding as never, expiresDays: b.expiresDays as number | undefined });
    log(c, 'envelope.created', e.id);
    if (paymentRequest) envelopes.requirePayment(e.id, paymentRequest);
    const links = b.send === false ? [] : envelopes.send(e.id, u.email).links;
    return { status: 201, json: { ...envelopes.view(e.id), links } };
  });

  // ---------------------------------------------------------------- agreement templates

  const templateOf = (c: C, id: string, change = false): { id: string; owner_id: string; name: string; blob: string; roles: string; message: string | null; shared: number } => {
    const u = need(c, 'envelopes.send');
    const t = db.prepare('SELECT * FROM templates WHERE id = ?').get(id) as ReturnType<typeof templateOf> | undefined;
    const mine = t && (t.owner_id === u.id || u.role === 'admin');
    if (!t || (!mine && (change || !t.shared))) throw new HttpError(404, 'No such template', 'not_found');
    return t;
  };

  router.post('/v1/templates', async (c) => {
    const u = need(c, 'envelopes.send');
    const form = await c.form();
    const b = JSON.parse(form.fields.template ?? '{}') as { name?: string; roles?: unknown[]; message?: string; shared?: boolean };
    const file = form.files[0];
    if (!file) throw new HttpError(400, 'Send the document as a file', 'bad_request');
    if (!b.name?.trim()) throw new HttpError(400, 'Give the template a name', 'bad_request');
    if (!Array.isArray(b.roles) || !b.roles.length) throw new HttpError(400, 'A template needs at least one signer role', 'bad_request');
    const pageCount = pagesOf(PdfDocument.load(file.data)).count;
    if (!pageCount) throw new HttpError(400, 'This document has no pages', 'bad_request');
    const id = newId();
    db.prepare('INSERT INTO templates (id, owner_id, name, blob, roles, message, shared, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, u.id, b.name.trim(), blobs.put(file.data), JSON.stringify(b.roles), b.message ?? null, b.shared ? 1 : 0, nowIso());
    log(c, 'template.created', id, { name: b.name });
    return { status: 201, json: { id } };
  });

  router.get('/v1/templates', (c) => {
    const u = need(c, 'envelopes.send');
    const rows = db.prepare('SELECT id, name, roles, message, shared, owner_id, created_at FROM templates WHERE owner_id = ? OR shared = 1 OR ? = 1 ORDER BY name').all(u.id, u.role === 'admin' ? 1 : 0) as Array<{ roles: string; owner_id: string }>;
    return { json: rows.map((r) => ({ ...r, roles: JSON.parse(r.roles), mine: r.owner_id === u.id })) };
  });

  router.get('/v1/templates/:id/document', (c) => ({ body: blobs.get(templateOf(c, c.params.id).blob), type: 'application/pdf' }));

  router.delete('/v1/templates/:id', (c) => {
    const t = templateOf(c, c.params.id, true);
    db.prepare('DELETE FROM templates WHERE id = ?').run(t.id);
    log(c, 'template.deleted', t.id, { name: t.name });
    return { json: { ok: true } };
  });

  router.post('/v1/envelopes/bulk', async (c) => {
    const u = need(c, 'envelopes.send');
    const form = await c.form();
    const b = JSON.parse(form.fields.envelope ?? '{}') as Record<string, unknown>;
    const pdf = form.files.find((f) => f.name === 'file');
    const csv = form.files.find((f) => f.name === 'recipients');
    if (!pdf || !csv) throw new HttpError(400, 'Send "file" and a "recipients" CSV', 'bad_request');
    const rows = parseDelimited(new TextDecoder().decode(csv.data), ',');
    if (!rows.length) throw new HttpError(400, 'The recipients file has no rows', 'bad_request');
    const r = envelopes.bulk({ senderId: u.id, name: String(b.name ?? 'Document'), document: pdf.data, rows, fields: b.fields as never, message: b.message as string | undefined, branding: b.branding as never });
    log(c, 'envelope.bulk', r.bulkId, { sent: r.envelopes.length, errors: r.errors.length });
    return { status: 201, json: r };
  });

  router.get('/v1/envelopes', (c) => {
    const u = need(c, 'envelopes.send');
    return { json: envelopes.list(u.id, u.role === 'admin') };
  });

  router.get('/v1/envelopes/:id', (c) => {
    envelopeOwner(c, c.params.id);
    return { json: envelopes.view(c.params.id) };
  });

  router.post('/v1/envelopes/:id/send', (c) => {
    envelopeOwner(c, c.params.id);
    return { json: envelopes.send(c.params.id, c.user!.email) };
  });

  router.post('/v1/envelopes/:id/void', async (c) => {
    envelopeOwner(c, c.params.id);
    const { reason } = await c.json<{ reason?: string }>();
    envelopes.void(c.params.id, c.user!.email, reason ?? '');
    return { json: { ok: true } };
  });

  router.post('/v1/envelopes/:id/remind', (c) => {
    envelopeOwner(c, c.params.id);
    return { json: { reminded: envelopes.remind(c.params.id, c.user!.email) } };
  });

  router.get('/v1/envelopes/:id/document', (c) => {
    envelopeOwner(c, c.params.id);
    log(c, 'envelope.downloaded', c.params.id);
    return { body: envelopes.finalDocument(c.params.id), type: 'application/pdf' };
  });

  // Signers need no account: the link is their authority.
  const signerLimit = (c: C): void => {
    if (!publicLimiter.take(`sign:${c.ip}`)) throw new HttpError(429, 'Too many requests. Please wait a minute.', 'rate_limited');
  };

  router.get('/v1/sign/:token', (c) => {
    signerLimit(c);
    return { json: envelopes.open(c.params.token, c.ip, c.header('x-access-code')) };
  });

  router.get('/v1/sign/:token/document', (c) => {
    signerLimit(c);
    return { body: envelopes.document(c.params.token, c.header('x-access-code')), type: 'application/pdf' };
  });

  router.post('/v1/sign/:token/complete', async (c) => {
    signerLimit(c);
    const b = await c.json<{ consent?: boolean; values?: Record<string, string | boolean>; typedName?: string; signatureImage?: string }>();
    return { json: await envelopes.complete(c.params.token, c.ip, c.header('user-agent') ?? '', { ...b, accessCode: c.header('x-access-code') }) };
  });

  router.post('/v1/sign/:token/decline', async (c) => {
    signerLimit(c);
    const { reason } = await c.json<{ reason?: string }>();
    envelopes.decline(c.params.token, c.ip, reason ?? '', c.header('x-access-code'));
    return { json: { ok: true } };
  });

  const html = (body: string, status = 200, headers: Record<string, string> = {}): Reply => ({ status, type: 'text/html; charset=utf-8', headers: { 'Cache-Control': 'no-store', ...headers }, body });

  const showSigningPage = (token: string, code: string | undefined, error?: string): Reply => {
    const info = envelopes.details(token, code);
    const doc = PdfDocument.load(envelopes.document(token, code));
    const tree = pagesOf(doc);
    const pages = tree.list().map((p) => {
      const box = tree.cropBox(p.dict);
      return { x0: box.x0, y0: box.y0, width: box.x1 - box.x0, height: box.y1 - box.y0, upright: tree.rotation(p.dict) === 0 };
    });
    return html(signingPage({ ...(info as unknown as Omit<SigningPageInput, 'token' | 'pages' | 'error'>), token, pages, error }), error ? 422 : 200);
  };

  // People following a link get a page that explains what went wrong, not an error from the API.
  const asSignerPage = async (token: string, fn: () => Promise<Reply> | Reply): Promise<Reply> => {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      if (e.code === 'identity_needed') return html(identityPage(envelopes.titleOf(token), token, e.message, config.identity?.name), 403);
      // The service being down is not the signer's doing, and they get a page that says so, not an error from the API.
      if (e.code === 'identity_service') return html(messagePage('The identity check could not start', `${e.message}. Please try again later.`), 502);
      if (e.code === 'bad_access_code') return html(accessCodePage(envelopes.titleOf(token), /wrong/.test(e.message) ? e.message : undefined, /text message/.test(e.message) ? e.message : /^The code/.test(e.message) ? 'Enter the code we sent you by text message.' : undefined), 403);
      if ([404, 409, 410, 429].includes(e.status)) return html(messagePage('This link cannot be used', e.message), e.status);
      throw e;
    }
  };

  // A signer who has given the access code keeps it, for this link only, while they read and sign.
  const accessCookie = (c: C): string | undefined => {
    const m = /(?:^|;\s*)folio_access=([^;]+)/.exec(c.header('cookie') ?? '');
    return m ? decodeURIComponent(m[1]) : undefined;
  };

  router.get('/sign-assets/pad.js', () => ({ body: PAD_SCRIPT, type: 'text/javascript; charset=utf-8', headers: { 'Cache-Control': 'public, max-age=3600' } }));

  router.get('/sign/:token', (c) => {
    signerLimit(c);
    const { token } = c.params;
    return asSignerPage(token, () => {
      const code = accessCookie(c);
      envelopes.open(token, c.ip, code);
      return showSigningPage(token, code);
    });
  });

  // Off to the identity service's own page. It sends the person back here, and its answer comes separately, signed.
  router.get('/sign/:token/identity', (c) => asSignerPage(c.params.token, async () => {
    signerLimit(c);
    const url = await envelopes.startIdentity(c.params.token, c.ip, accessCookie(c));
    return { status: 303, headers: { Location: url, 'Cache-Control': 'no-store' } };
  }));

  router.post('/v1/identity/result', async (c) => {
    signerLimit(c);
    if (!config.identity) throw new HttpError(404, 'This server has no identity service set up', 'no_identity');
    const raw = await c.body();
    const result = readIdentityResult(config.identity, raw, c.header('folio-signature'));
    return { json: envelopes.finishIdentity(result, c.ip) };
  });

  router.get('/sign/:token/page/:file', async (c) => {
    signerLimit(c);
    const page = Number(/^(\d+)\.png$/.exec(c.params.file)?.[1]);
    if (!page) throw new HttpError(404, 'Not found', 'not_found');
    const out = await pool.run('export.png', { bytes: new Uint8Array(envelopes.document(c.params.token, accessCookie(c))), params: { pages: String(page), dpi: 110 }, timeoutMs: policy.commandTimeoutMs });
    return { body: out.files![0].data, type: 'image/png', headers: { 'Cache-Control': 'private, max-age=300' } };
  });

  router.post('/sign/:token', (c) => asSignerPage(c.params.token, async () => {
    signerLimit(c);
    const { token } = c.params;
    const form = new URLSearchParams(new TextDecoder().decode(await c.body()));
    const action = form.get('action');
    if (action === 'unlock') {
      const code = form.get('accessCode') ?? '';
      envelopes.open(token, c.ip, code);
      const secure = config.baseUrl.startsWith('https:') ? '; Secure' : '';
      return { status: 303, headers: { Location: `/sign/${encodeURIComponent(token)}`, 'Cache-Control': 'no-store', 'Set-Cookie': `folio_access=${encodeURIComponent(code)}; Path=/sign/${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Max-Age=3600${secure}` } };
    }
    const code = accessCookie(c);
    if (action === 'decline') {
      envelopes.decline(token, c.ip, form.get('reason') ?? '', code);
      return html(messagePage('Declined', 'You declined to sign. The sender has been told.'));
    }
    const info = envelopes.details(token, code);
    const values: Record<string, string | boolean> = {};
    for (const f of info.fields as Array<{ id: string; kind: string }>) {
      const v = form.get(`field_${f.id}`);
      if (f.kind === 'checkbox') values[f.id] = v === 'on';
      else if (v !== null) values[f.id] = v;
    }
    try {
      const r = await envelopes.complete(token, c.ip, c.header('user-agent') ?? '', { accessCode: code, consent: form.get('consent') === 'on', typedName: form.get('typedName') ?? undefined, signatureImage: form.get('signatureImage') || undefined, values });
      if (r.payToken) return html(paymentPage(info.envelope as string, r.amount!, r.payToken));
      return html(messagePage('Signed', r.finished ? 'Thank you. Everyone has signed, and the sealed document is with the sender.' : 'Thank you. The next person has been asked to sign.'));
    } catch (e) {
      if (e instanceof HttpError && e.status === 400) return showSigningPage(token, code, e.message);
      throw e;
    }
  }));

  // ---------------------------------------------------------------- payments

  // Starts paying, on the provider's own page. A person following a link gets a page, not an API error.
  router.get('/pay/:token', (c) => asSignerPage(c.params.token, async () => {
    signerLimit(c);
    if (!config.payments) throw new HttpError(404, 'This server has no payment service set up', 'no_payments');
    const { token } = c.params;
    const { envelope, payment } = envelopes.paymentFor(token);
    const back = `${config.baseUrl}/pay/${encodeURIComponent(token)}`;
    const checkout = await createCheckout(config.payments, { envelopeId: envelope.id, title: envelope.name, payment, successUrl: `${back}/done`, cancelUrl: back, email: payment.payer });
    envelopes.rememberCheckout(envelope.id, checkout.session);
    // Only the provider's address can come from here, since it is the provider that names it.
    return { status: 303, headers: { Location: checkout.url, 'Cache-Control': 'no-store' } };
  }));

  router.get('/pay/:token/done', () => html(messagePage('Thank you', 'Your payment is being confirmed. The sender will be told when it arrives.')));

  // Signed by the provider. Anything else is refused before it is read.
  router.post('/v1/payments/webhook', async (c) => {
    if (!config.payments) throw new HttpError(404, 'Not found', 'not_found');
    if (!publicLimiter.take(`pay:${c.ip}`)) throw new HttpError(429, 'Too many requests', 'rate_limited');
    envelopes.recordPayment(readWebhook(config.payments, await c.body(), c.header('stripe-signature')));
    return { json: { received: true } };
  });

  // ---------------------------------------------------------------- time stamps and certificates

  router.post('/tsa', async (c) => {
    if (!publicLimiter.take(`tsa:${c.ip}`)) throw new HttpError(429, 'Too many requests', 'rate_limited');
    if ((c.header('content-type') ?? '') !== 'application/timestamp-query') throw new HttpError(415, 'Expected application/timestamp-query', 'bad_type');
    return { body: await seal.answerTsa(await c.body()), type: 'application/timestamp-reply' };
  });

  router.get('/v1/pki/ca.cer', async () => ({ body: (await seal.identity()).certificate, type: 'application/pkix-cert' }));

  // ---------------------------------------------------------------- web forms

  interface FormRow {
    id: string;
    slug: string;
    title: string;
    owner_id: string;
    blob: string;
    status: string;
  }

  const formBySlug = (slug: string): FormRow => {
    const f = db.prepare("SELECT * FROM webforms WHERE slug = ? AND status = 'open'").get(slug) as FormRow | undefined;
    if (!f) throw new HttpError(404, 'This form is not available', 'not_found');
    return f;
  };

  const schemaOf = (blob: Uint8Array) => {
    const doc = PdfDocument.load(blob);
    const visible = (flags: number): boolean => !(flags & (1 | 2 | 32)); // Invisible, Hidden, NoView
    return listFields(doc)
      .filter((f) => !['signature', 'pushbutton', 'unknown'].includes(f.type) && !f.readOnly && !f.password && !(f.flags & FF.NoExport))
      .filter((f) => f.widgets.some((w) => visible(doc.numberOf(w.dict.get('F'), 0))))
      .map((f) => {
        // Radio choices usually live on the individual widgets, with no field-level option list.
        const options = f.type !== 'radio' ? f.options : f.widgets.flatMap((w, i) => {
          if (!w.onState || !visible(doc.numberOf(w.dict.get('F'), 0))) return [];
          return [{ value: w.onState, label: f.options?.[i]?.label ?? w.onState }];
        });
        return {
          name: f.name, type: f.type, label: f.tooltip ?? f.name, required: f.required, options,
          maxLen: f.maxLen, multiline: f.multiline, value: f.value,
          multiple: f.type === 'list' && !!(f.flags & FF.MultiSelect),
          editable: f.type === 'combo' && !!(f.flags & FF.Edit),
        };
      });
  };

  router.post('/v1/webforms', async (c) => {
    const u = need(c, 'forms.manage');
    const b = await c.json<{ documentId?: string; title?: string }>();
    const d = docFor(c, b.documentId ?? '');
    const data = blobOf(d.id, d.current_version);
    if (!schemaOf(data).length) throw new HttpError(400, 'This document has no fields to fill. Add or detect fields first.', 'no_fields');
    const id = newId();
    const slug = newId().replace(/-/g, '').slice(0, 16);
    db.prepare('INSERT INTO webforms (id, slug, title, owner_id, blob, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, slug, b.title ?? d.name, u.id, blobs.put(data), 'open', nowIso());
    log(c, 'webform.published', id, { documentId: d.id });
    return { status: 201, json: { id, slug, url: `${config.baseUrl}/f/${slug}` } };
  });

  router.get('/v1/webforms', (c) => {
    const u = need(c, 'forms.manage');
    const rows = u.role === 'admin' ? db.prepare('SELECT id, slug, title, status, created_at, (SELECT COUNT(*) FROM form_responses r WHERE r.form_id = f.id) AS responses FROM webforms f ORDER BY created_at DESC').all() : db.prepare('SELECT id, slug, title, status, created_at, (SELECT COUNT(*) FROM form_responses r WHERE r.form_id = f.id) AS responses FROM webforms f WHERE owner_id = ? ORDER BY created_at DESC').all(u.id);
    return { json: (rows as Array<{ slug: string }>).map((r) => ({ ...r, url: `${config.baseUrl}/f/${r.slug}` })) };
  });

  const formOwned = (c: C, id: string): FormRow => {
    const u = need(c, 'forms.manage');
    const f = db.prepare('SELECT * FROM webforms WHERE id = ?').get(id) as FormRow | undefined;
    if (!f || (f.owner_id !== u.id && u.role !== 'admin')) throw new HttpError(404, 'No such form', 'not_found');
    return f;
  };

  router.post('/v1/webforms/:id/close', (c) => {
    const f = formOwned(c, c.params.id);
    db.prepare("UPDATE webforms SET status = 'closed' WHERE id = ?").run(f.id);
    log(c, 'webform.closed', f.id);
    return { json: { ok: true } };
  });

  router.get('/v1/webforms/:id/responses', (c) => {
    const f = formOwned(c, c.params.id);
    const rows = db.prepare('SELECT id, data, created_at FROM form_responses WHERE form_id = ? ORDER BY created_at').all(f.id) as Array<{ id: string; data: string; created_at: string }>;
    const parsed = rows.map((r) => ({ id: r.id, created_at: r.created_at, data: JSON.parse(r.data) as Record<string, unknown> }));
    if (c.query.get('format') === 'csv') {
      const names = schemaOf(blobs.get(f.blob)).map((x) => x.name);
      // A leading = or + in a cell would run as a formula when opened in a spreadsheet.
      const cell = (v: unknown): string => {
        const s = Array.isArray(v) ? v.join('; ') : String(v ?? '');
        const safe = /^(?:[\t\r\n]|\s*[=+\-@])/.test(s) ? `'${s}` : s;
        return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
      };
      const csv = [['submitted', ...names].map(cell).join(','), ...parsed.map((r) => [r.created_at, ...names.map((n) => r.data[n])].map(cell).join(','))].join('\n');
      return { body: csv, type: 'text/csv' };
    }
    return { json: parsed };
  });

  router.get('/v1/webforms/:id/responses/:rid/document', (c) => {
    const f = formOwned(c, c.params.id);
    const r = db.prepare('SELECT blob FROM form_responses WHERE id = ? AND form_id = ?').get(c.params.rid, f.id) as { blob: string | null } | undefined;
    if (!r?.blob) throw new HttpError(404, 'No such response', 'not_found');
    return { body: blobs.get(r.blob), type: 'application/pdf' };
  });

  router.get('/v1/public/forms/:slug', (c) => {
    if (!publicLimiter.take(`form:${c.ip}`)) throw new HttpError(429, 'Too many requests', 'rate_limited');
    const f = formBySlug(c.params.slug);
    return { json: { title: f.title, fields: schemaOf(blobs.get(f.blob)) } };
  });

  const submitForm = async (c: C, f: FormRow, values: Record<string, string | string[] | boolean>): Promise<{ id: string; rejected: Array<{ name: string; reason: string }> }> => {
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw new HttpError(400, 'Expected a set of form values', 'bad_request');
    const schema = schemaOf(blobs.get(f.blob));
    const rejected: Array<{ name: string; reason: string }> = [];
    const clean: Record<string, string | string[] | boolean> = Object.create(null);
    for (const field of schema) {
      const { name, options } = field;
      const v = Object.hasOwn(values, name) ? values[name] : undefined;
      const unchecked = field.type === 'checkbox' && (v === 'Off' || v === 'false');
      if (field.required && (v === undefined || v === false || unchecked || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length))) {
        rejected.push({ name, reason: 'This field is required' });
        continue;
      }
      if (v === undefined) continue;
      if (typeof v !== 'string' && !(field.type === 'checkbox' && typeof v === 'boolean') &&
          !(field.type === 'list' && Array.isArray(v) && (field.multiple || v.length <= 1) && v.every((s) => typeof s === 'string' && s))) {
        rejected.push({ name, reason: 'Unexpected value for this field' });
        continue;
      }
      if (typeof v === 'string' && field.maxLen && v.length > Number(field.maxLen)) rejected.push({ name, reason: `Use at most ${field.maxLen} characters` });
      const selected = Array.isArray(v) ? v : [v];
      if (!field.editable && options?.length && selected.some((s) => s && !options.some((o) => o.value === s))) rejected.push({ name, reason: 'That is not one of the choices' });
      clean[name] = v;
    }
    if (rejected.length) return { id: '', rejected };
    const out = await pool.run('forms.fill', { bytes: new Uint8Array(blobs.get(f.blob)), params: { values: clean }, fileName: `${f.title}.pdf`, timeoutMs: policy.commandTimeoutMs });
    const report = out.report as { rejected?: Array<{ name: string; reason: string }> };
    if (report?.rejected?.length) return { id: '', rejected: report.rejected };
    formBySlug(f.slug); // The owner may have closed the form while the worker ran.
    const id = newId();
    db.prepare('INSERT INTO form_responses (id, form_id, data, blob, created_at, ip) VALUES (?, ?, ?, ?, ?, ?)').run(id, f.id, JSON.stringify(clean), out.bytes ? blobs.put(out.bytes) : null, nowIso(), c.ip);
    audit.append('public', 'webform.submitted', f.id, { response: id }, c.ip);
    return { id, rejected: [] };
  };

  router.post('/v1/public/forms/:slug', async (c) => {
    if (!publicLimiter.take(`form:${c.ip}`)) throw new HttpError(429, 'Too many requests', 'rate_limited');
    const r = await submitForm(c, formBySlug(c.params.slug), await c.json());
    if (r.rejected.length) return { status: 422, json: { rejected: r.rejected } };
    return { status: 201, json: { id: r.id } };
  });

  /** The hosted form page, with no scripts: it works in any browser. */
  router.get('/f/:slug', (c) => {
    const f = formBySlug(c.params.slug);
    return { body: formPage(f.title, schemaOf(blobs.get(f.blob)), []), type: 'text/html; charset=utf-8' };
  });

  router.post('/f/:slug', async (c) => {
    if (!publicLimiter.take(`form:${c.ip}`)) throw new HttpError(429, 'Too many requests', 'rate_limited');
    const f = formBySlug(c.params.slug);
    const params = new URLSearchParams(new TextDecoder().decode(await c.body()));
    const schema = schemaOf(blobs.get(f.blob));
    const values: Record<string, string | string[] | boolean> = Object.create(null);
    for (const field of schema) {
      const name = String(field.name);
      if (field.type === 'checkbox') values[name] = params.get(name) === 'on';
      else if (field.multiple) values[name] = params.getAll(name);
      else if (params.has(name)) values[name] = params.get(name) ?? '';
    }
    const r = await submitForm(c, f, values);
    if (r.rejected.length) return { status: 422, body: formPage(f.title, schema.map((x) => ({ ...x, value: values[String(x.name)] ?? x.value })), r.rejected), type: 'text/html; charset=utf-8' };
    return { body: `<!doctype html><meta charset="utf-8"><title>${escapeHtml(f.title)}</title><style>${FORM_CSS}</style><main><h1>Thank you</h1><p>Your response to ${escapeHtml(f.title)} was received.</p></main>`, type: 'text/html; charset=utf-8' };
  });

  // ---------------------------------------------------------------- shared search

  interface SpaceRow { id: string; owner_id: string; name: string; created_at: string }

  const spaceFor = (c: C, id: string, owner = false): { space: SpaceRow; user: User } => {
    const u = need(c, 'docs.read');
    const space = db.prepare('SELECT id, owner_id, name, created_at FROM spaces WHERE id = ?').get(id) as SpaceRow | undefined;
    const member = space && (space.owner_id === u.id || u.role === 'admin' || !!db.prepare('SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?').get(id, u.id));
    if (!space || !member) throw new HttpError(404, 'No such space', 'not_found');
    if (owner && space.owner_id !== u.id && u.role !== 'admin') throw new HttpError(403, 'Only the person who made this space can do that', 'forbidden');
    return { space, user: u };
  };

  /** Reads a document's text in a worker, as any other untrusted file is, and keeps it encrypted like the document. */
  const indexForSpace = async (doc: DocRow): Promise<{ text: string; pages: number }> => {
    const out = await pool.run('doc.text', { bytes: new Uint8Array(blobOf(doc.id, doc.current_version)), params: {}, fileName: doc.name, timeoutMs: policy.commandTimeoutMs });
    const report = (typeof out.report === 'string' ? JSON.parse(out.report) : out.report) as { pages: string[] };
    const text = blobs.put(new TextEncoder().encode(JSON.stringify(report.pages)));
    return { text, pages: report.pages.length };
  };

  /** Refreshing the index must never transfer removal rights to the person searching, or restore a removed file. */
  const refreshSpace = async (spaceId: string): Promise<void> => {
    const stale = db.prepare(`SELECT d.* FROM space_documents sd JOIN documents d ON d.id = sd.doc_id
      WHERE sd.space_id = ? AND d.deleted_at IS NULL AND sd.indexed_version < d.current_version`).all(spaceId) as unknown as DocRow[];
    for (const doc of stale) {
      const { text, pages } = await indexForSpace(doc);
      db.prepare(`UPDATE space_documents SET indexed_version = ?, text_blob = ?, pages = ?
        WHERE space_id = ? AND doc_id = ? AND indexed_version < ?`).run(doc.current_version, text, pages, spaceId, doc.id, doc.current_version);
    }
  };

  router.post('/v1/spaces', async (c) => {
    const u = need(c, 'docs.write');
    const b = await c.json<{ name?: string }>();
    if (typeof b.name !== 'string' || !b.name.trim()) throw new HttpError(400, 'Give the space a name', 'bad_request');
    const id = newId();
    db.prepare('INSERT INTO spaces (id, owner_id, name, created_at) VALUES (?, ?, ?, ?)').run(id, u.id, b.name.trim(), nowIso());
    log(c, 'space.created', id, { name: b.name });
    return { status: 201, json: { id } };
  });

  router.get('/v1/spaces', (c) => {
    const u = need(c, 'docs.read');
    const rows = db.prepare(`SELECT s.id, s.name, s.owner_id, (SELECT COUNT(*) FROM space_documents sd JOIN documents d ON d.id = sd.doc_id WHERE sd.space_id = s.id AND d.deleted_at IS NULL) AS documents
      FROM spaces s WHERE s.owner_id = ? OR ? = 1 OR s.id IN (SELECT space_id FROM space_members WHERE user_id = ?) ORDER BY s.name`).all(u.id, u.role === 'admin' ? 1 : 0, u.id) as Array<{ owner_id: string }>;
    return { json: rows.map((r) => ({ ...r, mine: r.owner_id === u.id })) };
  });

  router.get('/v1/spaces/:id', (c) => {
    const { space, user } = spaceFor(c, c.params.id);
    return { json: {
      ...space,
      mine: space.owner_id === user.id,
      documents: db.prepare('SELECT d.id, d.name, sd.pages, sd.indexed_version, d.current_version FROM space_documents sd JOIN documents d ON d.id = sd.doc_id WHERE sd.space_id = ? AND d.deleted_at IS NULL ORDER BY d.name').all(space.id),
      members: db.prepare('SELECT u.id, u.email, u.name FROM space_members m JOIN users u ON u.id = m.user_id WHERE m.space_id = ? ORDER BY u.email').all(space.id),
    } };
  });

  router.delete('/v1/spaces/:id', (c) => {
    const { space } = spaceFor(c, c.params.id, true);
    db.prepare('DELETE FROM space_documents WHERE space_id = ?').run(space.id);
    db.prepare('DELETE FROM space_members WHERE space_id = ?').run(space.id);
    db.prepare('DELETE FROM spaces WHERE id = ?').run(space.id);
    log(c, 'space.deleted', space.id, { name: space.name });
    return { json: { ok: true } };
  });

  router.post('/v1/spaces/:id/members', async (c) => {
    const { space } = spaceFor(c, c.params.id, true);
    const { email } = await c.json<{ email?: string }>();
    const to = String(email ?? '').trim().toLowerCase();
    if (policy.shareDomains.length && !policy.shareDomains.includes(to.split('@')[1])) throw new HttpError(403, 'Policy does not allow sharing outside the organization', 'policy');
    const person = db.prepare('SELECT id FROM users WHERE email = ?').get(to) as { id: string } | undefined;
    if (!person) throw new HttpError(400, 'There is nobody with that address on this server', 'bad_request');
    db.prepare('INSERT OR IGNORE INTO space_members (space_id, user_id) VALUES (?, ?)').run(space.id, person.id);
    log(c, 'space.member_added', space.id, { email });
    return { status: 201, json: { ok: true } };
  });

  router.delete('/v1/spaces/:id/members/:userId', (c) => {
    const { space } = spaceFor(c, c.params.id, true);
    db.prepare('DELETE FROM space_members WHERE space_id = ? AND user_id = ?').run(space.id, c.params.userId);
    log(c, 'space.member_removed', space.id, { userId: c.params.userId });
    return { json: { ok: true } };
  });

  router.post('/v1/spaces/:id/documents', async (c) => {
    const { space, user } = spaceFor(c, c.params.id);
    const { documentId } = await c.json<{ documentId?: string }>();
    // Everyone in the space will be able to read this, so being able to view it is not enough to add it.
    const doc = docFor(c, String(documentId), 'edit');
    try {
      const { text, pages } = await indexForSpace(doc);
      spaceFor(c, space.id);
      docFor(c, doc.id, 'edit');
      db.prepare(`INSERT INTO space_documents (space_id, doc_id, added_by, indexed_version, text_blob, pages, added_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (space_id, doc_id) DO NOTHING`).run(space.id, doc.id, user.id, doc.current_version, text, pages, nowIso());
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(400, `The text of this document could not be read: ${(e as Error).message}`, 'bad_request');
    }
    log(c, 'space.document_added', space.id, { documentId: doc.id });
    return { status: 201, json: { ok: true } };
  });

  router.delete('/v1/spaces/:id/documents/:documentId', (c) => {
    const { space, user } = spaceFor(c, c.params.id);
    const row = db.prepare('SELECT added_by FROM space_documents WHERE space_id = ? AND doc_id = ?').get(space.id, c.params.documentId) as { added_by: string } | undefined;
    if (!row) throw new HttpError(404, 'That document is not in this space', 'not_found');
    if (row.added_by !== user.id && space.owner_id !== user.id && user.role !== 'admin') throw new HttpError(403, 'Only whoever added it, or the person who made the space, can take it out', 'forbidden');
    db.prepare('DELETE FROM space_documents WHERE space_id = ? AND doc_id = ?').run(space.id, c.params.documentId);
    log(c, 'space.document_removed', space.id, { documentId: c.params.documentId });
    return { json: { ok: true } };
  });

  router.post('/v1/spaces/:id/search', async (c) => {
    const { space } = spaceFor(c, c.params.id);
    const { query, limit = 20 } = await c.json<{ query?: string; limit?: number }>();
    if (typeof query !== 'string' || !query.trim()) throw new HttpError(400, 'Say what to look for', 'bad_request');
    if (query.length > 1024 || !Number.isInteger(limit) || limit < 1) throw new HttpError(400, 'Use up to 1024 characters and a positive result limit', 'bad_request');
    const phrase = query.trim().toLowerCase().replace(/\s+/g, ' ');
    const terms = [...new Set(phrase.match(/[\p{L}\p{N}]+/gu) ?? [])];
    const cap = Math.min(limit, 100);
    await refreshSpace(space.id);
    // Shares and documents can change while a worker is extracting the text.
    spaceFor(c, space.id);
    const rows = db.prepare(`SELECT d.id, d.name, sd.text_blob FROM space_documents sd JOIN documents d ON d.id = sd.doc_id
      WHERE sd.space_id = ? AND d.deleted_at IS NULL AND sd.indexed_version = d.current_version ORDER BY d.name, d.id`).all(space.id) as Array<{ id: string; name: string; text_blob: string }>;
    const hits: Array<{ score: number; document: string; documentId: string; page: number; snippet: string }> = [];
    // Keep just the best matches and one document in memory. Identical filenames are common.
    for (const row of rows) {
      const pages = JSON.parse(new TextDecoder().decode(blobs.get(row.text_blob))) as string[];
      for (const [i, page] of pages.entries()) {
        const text = page.replace(/\s+/g, ' ');
        const lower = text.toLowerCase();
        let at = lower.indexOf(phrase);
        let score = at >= 0 ? terms.length + 1 : 0;
        if (!score) for (const term of terms) {
          const pos = lower.indexOf(term);
          if (pos < 0) continue;
          if (at < 0 || pos < at) at = pos;
          score++;
        }
        if (!score || (hits.length === cap && hits[cap - 1].score >= score)) continue;
        const snippet = text.slice(Math.max(0, at - 60), at + 140).trim();
        hits.push({ score, document: row.name, documentId: row.id, page: i + 1, snippet });
        hits.sort((a, b) => b.score - a.score);
        if (hits.length > cap) hits.pop();
      }
    }
    return { json: hits.map(({ score, ...hit }) => hit) };
  });

  // ---------------------------------------------------------------- health

  router.get('/healthz', () => ({ json: { ok: true } }));

  router.get('/readyz', () => {
    db.prepare('SELECT 1').get();
    return { json: { ok: true, queue: pool.queued } };
  });

  router.get('/metrics', (c) => {
    need(c, 'admin');
    const lines = [
      `folio_requests_total ${metrics.requests}`, `folio_request_errors_total ${metrics.errors}`, `folio_uptime_seconds ${Math.round((Date.now() - metrics.started) / 1000)}`,
      `folio_ops_completed_total ${pool.completed}`, `folio_ops_failed_total ${pool.failed}`, `folio_ops_timed_out_total ${pool.timedOut}`, `folio_ops_crashed_total ${pool.crashed}`, `folio_ops_queue_depth ${pool.queued}`,
      `folio_audit_forward_errors_total ${audit.forwardErrors}`,
      `folio_mail_sent_total ${mailQueue.sent}`, `folio_mail_failed_total ${mailQueue.failed}`,
    ];
    return { body: `${lines.join('\n')}\n`, type: 'text/plain; version=0.0.4' };
  });

  // ---------------------------------------------------------------- dispatch

  function serveUi(path: string): Reply | null {
    if (!config.uiDir) return null;
    const root = resolve(config.uiDir);
    const target = normalize(join(root, path === '/' ? 'index.html' : decodeURIComponent(path)));
    // Refuse anything that resolves outside the UI folder.
    if (target !== root && !target.startsWith(root + sep)) return null;
    if (existsSync(target) && statSync(target).isFile()) return { body: new Uint8Array(readFileSync(target)), type: MIME[extname(target)] ?? 'application/octet-stream', headers: { 'Cache-Control': path === '/' ? 'no-cache' : 'public, max-age=3600' } };
    return null;
  }

  /**
   * The Office add-in. Office shows these pages in a frame of its own, and loads its library from
   * Microsoft, which is what Office requires, so these alone get a policy that allows both.
   */
  function serveAddin(path: string): Reply | null {
    if (!config.addinDir || !path.startsWith('/addin/')) return null;
    const root = resolve(config.addinDir);
    const target = normalize(join(root, decodeURIComponent(path.slice('/addin/'.length))));
    if (!target.startsWith(root + sep) || !existsSync(target) || !statSync(target).isFile()) return null;
    const headers = {
      'Content-Security-Policy': "default-src 'self'; script-src 'self' https://appsforoffice.microsoft.com; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors https://*.office.com https://*.office365.com https://*.officeapps.live.com https://*.sharepoint.com https://*.microsoft365.com",
      'X-Frame-Options': '',
      'Cross-Origin-Opener-Policy': '',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Cache-Control': 'no-cache',
    };
    if (target.endsWith('manifest.xml')) {
      // The address it was installed from is the address it must load from, so it comes from configuration, not the request.
      const text = readFileSync(target, 'utf8').replaceAll('{{BASE}}', config.baseUrl.replace(/\/$/, ''));
      return { body: text, type: 'application/xml; charset=utf-8', headers };
    }
    return { body: new Uint8Array(readFileSync(target)), type: MIME[extname(target)] ?? 'application/octet-stream', headers };
  }

  const server = createServer((req, res) => {
    void (async () => {
      metrics.requests++;
      const url = URL.parse(req.url ?? '/', 'http://localhost');
      const respond = (r: Reply): void => {
        const headers: Record<string, string> = { ...SECURITY_HEADERS, ...r.headers };
        // A route can take a header away by setting it empty.
        for (const k of Object.keys(headers)) if (headers[k] === '') delete headers[k];
        let body: Uint8Array | string | undefined = r.body;
        let type = r.type;
        if (r.json !== undefined) {
          body = JSON.stringify(r.json, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
          type = 'application/json; charset=utf-8';
        }
        if (type) headers['Content-Type'] = type;
        res.writeHead(r.status ?? 200, headers);
        res.end(body);
      };
      try {
        if (!url) throw new HttpError(400, 'The request URL is invalid', 'bad_request');
        const c: C = new Ctx<User>(req, url, policy.maxUploadMb * 1048576, !!config.trustProxy);
        c.user = accounts.authenticate(bearer(c));
        const found = router.match(req.method ?? 'GET', url.pathname);
        if (found === 'wrong-method') throw new HttpError(405, 'That method is not allowed here', 'wrong_method');
        if (!found) {
          const ui = req.method === 'GET' ? (serveAddin(url.pathname) ?? serveUi(url.pathname)) : null;
          if (ui) return respond(ui);
          throw new HttpError(404, 'Not found', 'not_found');
        }
        c.params = found.params;
        const reply = await found.handler(c);
        respond(reply ?? { status: 204 });
      } catch (e) {
        metrics.errors++;
        const http = e instanceof HttpError ? e : e instanceof URIError ? new HttpError(400, 'Invalid URL encoding', 'bad_request') : null;
        if (!http) console.error(`${req.method} ${url?.pathname}:`, (e as Error).stack ?? e);
        if (!res.headersSent) respond({ status: http?.status ?? 500, json: { error: http?.code ?? 'internal', message: http?.message ?? 'Something went wrong on the server' } });
        else res.end();
      }
    })();
  });
  server.requestTimeout = 600000;
  server.headersTimeout = 30000;

  return {
    server, db, audit, accounts, pool, envelopes, seal, mail: mailQueue,
    policy: () => policy,
    listen: (port, host) => new Promise((ok) => server.listen(port, host, () => ok((server.address() as { port: number }).port))),
    close: async () => {
      mailQueue.stop();
      clearInterval(retention);
      await new Promise<void>((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      });
      await pool.close();
      db.close();
    },
  };
}

const bearer = (c: { header(n: string): string | undefined }): string | undefined => /^Bearer\s+(\S+)$/i.exec(c.header('authorization') ?? '')?.[1];
const needUser = (c: C): User => {
  if (!c.user) throw new HttpError(401, 'Sign in first', 'unauthenticated');
  return c.user;
};
const publicUser = (u: User): Record<string, unknown> => ({ id: u.id, email: u.email, name: u.name, role: u.role, disabled: !!u.disabled });


function formPage(title: string, fields: Array<Record<string, unknown>>, rejected: Array<{ name: string; reason: string }>): string {
  const controls = fields.map((f) => {
    const name = escapeHtml(f.name);
    const label = `<label for="${name}">${escapeHtml(f.label)}${f.required ? ' <span class="req">*</span>' : ''}</label>`;
    const err = rejected.filter((r) => r.name === f.name).map((r) => `<p class="err">${escapeHtml(r.reason)}</p>`).join('');
    const value = Array.isArray(f.value) ? f.value.join(', ') : f.value === true ? 'on' : String(f.value ?? '');
    const options = (f.options as Array<{ value: string; label: string }> | undefined) ?? [];
    const required = f.required ? ' required' : '';
    switch (f.type) {
      case 'checkbox':
        return `<label><input type="checkbox" name="${name}"${value && value !== 'Off' && value !== 'false' ? ' checked' : ''}${required}> ${escapeHtml(f.label)}${f.required ? ' <span class="req">*</span>' : ''}</label>${err}`;
      case 'combo':
      case 'radio':
      case 'list': {
        const selected = Array.isArray(f.value) ? f.value : [value];
        const choices = options.map((o) => `<option value="${escapeHtml(o.value)}"${selected.includes(o.value) ? ' selected' : ''}>${escapeHtml(o.label)}</option>`).join('');
        if (f.editable) return `${label}<input type="text" id="${name}" name="${name}" list="${name}-choices" value="${escapeHtml(value)}"${required}><datalist id="${name}-choices">${choices}</datalist>${err}`;
        return `${label}<select id="${name}" name="${name}"${f.multiple ? ' multiple' : ''}${required}>${f.multiple ? '' : '<option value=""></option>'}${choices}</select>${err}`;
      }
      default:
        return f.multiline ? `${label}<textarea id="${name}" name="${name}" rows="4"${required}>${escapeHtml(value)}</textarea>${err}` : `${label}<input type="text" id="${name}" name="${name}" value="${escapeHtml(value)}"${f.maxLen ? ` maxlength="${Number(f.maxLen)}"` : ''}${required}>${err}`;
    }
  }).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${FORM_CSS}</style></head><body><main><h1>${escapeHtml(title)}</h1><form method="post">${controls}<button type="submit">Submit</button></form></main></body></html>`;
}

