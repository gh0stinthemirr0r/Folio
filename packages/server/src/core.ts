// Foundations: configuration and policy, the database, encrypted blob storage, and the audit log.
import type { MailConfig } from './mail';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createSocket } from 'node:dgram';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';

export interface Policy {
  /** Commands nobody may run, such as ["sanitize.remove"]. */
  disabledCommands: string[];
  /** Refuses to produce anything with algorithms outside the approved set, such as RC4 and SHA-1. */
  approvedAlgorithmsOnly: boolean;
  /** Commands each role may run. A role not listed may run everything its permissions allow. */
  roleCommands: Record<string, string[]>;
  /** Largest upload, in megabytes. */
  maxUploadMb: number;
  commandTimeoutMs: number;
  /** Hosts that server-side commands may contact, for revocation data and timestamps. Empty means none. */
  networkAllowlist: string[];
  /** Lets people share documents with addresses outside these domains, when any are listed. */
  shareDomains: string[];
  /** How long to keep audit records. Zero keeps them forever. */
  auditRetentionDays: number;
  /** Largest file to send by email, in megabytes. Zero sends none, and sharing is the way instead. */
  mailMaxAttachmentMb: number;
}

export const DEFAULT_POLICY: Policy = {
  approvedAlgorithmsOnly: false,
  disabledCommands: [],
  roleCommands: {},
  maxUploadMb: 200,
  commandTimeoutMs: 300000,
  networkAllowlist: [],
  shareDomains: [],
  auditRetentionDays: 2555,
  mailMaxAttachmentMb: 20,
};

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  /** Claim holding group names, mapped to roles below. */
  groupsClaim?: string;
  groupRoles?: Record<string, string>;
  defaultRole?: string;
  /** Accept this discovery document instead of fetching it. For tests and air-gapped sites. */
  discovery?: Record<string, string>;
}

export interface ServerConfig {
  dataDir: string;
  baseUrl: string;
  /** 32 bytes, hex. Encrypts stored documents. */
  masterKey?: string;
  bootstrapAdmin?: { email: string; password: string };
  oidc?: OidcConfig;
  uiDir?: string;
  /** The Office add-in's files. Served at /addin/ when set. */
  addinDir?: string;
  workers?: number;
  workerPath?: string;
  trustProxy?: boolean;
  allowLocalPasswords?: boolean;
  audit?: { webhook?: string; syslog?: { host: string; port: number } };
  policy?: Partial<Policy>;
  langPath?: string;
  /** Where to send signing links, invitations and notices. Without it, messages wait in the outbox for an administrator. */
  mail?: MailConfig;
  /** A service that sends text messages, for checking who a signer is. Folio posts {"to","text"} to it as JSON. */
  sms?: { webhook: string; token?: string };
  /** A service that checks who a signer is by a government ID or by questions, on its own page. See identity.ts for what passes between them. */
  identity?: import('./identity').IdentityConfig;
  /** A payment service, for agreements that collect a payment. People pay on its own page. */
  payments?: import('./payments').PaymentConfig;
}

export const nowIso = (): string => new Date().toISOString();
export const newId = (): string => randomUUID();
export const sha256Hex = (d: Uint8Array | string): string => createHash('sha256').update(d).digest('hex');

const MIGRATIONS = [
  `CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, password_hash TEXT, oidc_sub TEXT UNIQUE, disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, last_login TEXT);
   CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL, created_at TEXT NOT NULL);
   CREATE TABLE api_tokens (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), token_hash TEXT UNIQUE NOT NULL, name TEXT NOT NULL, expires_at INTEGER, created_at TEXT NOT NULL, last_used TEXT, revoked INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE documents (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, current_version INTEGER NOT NULL, classification TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT);
   CREATE TABLE versions (doc_id TEXT NOT NULL REFERENCES documents(id), version INTEGER NOT NULL, blob TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, author_id TEXT NOT NULL, message TEXT, created_at TEXT NOT NULL, PRIMARY KEY (doc_id, version));
   CREATE TABLE shares (doc_id TEXT NOT NULL REFERENCES documents(id), email TEXT NOT NULL, access TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (doc_id, email));
   CREATE TABLE reviews (id TEXT PRIMARY KEY, doc_id TEXT NOT NULL REFERENCES documents(id), title TEXT NOT NULL, creator_id TEXT NOT NULL, deadline TEXT, status TEXT NOT NULL, kind TEXT NOT NULL, created_at TEXT NOT NULL);
   CREATE TABLE review_members (review_id TEXT NOT NULL REFERENCES reviews(id), email TEXT NOT NULL, status TEXT NOT NULL, decision TEXT, last_seen TEXT, step INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (review_id, email));
   CREATE TABLE review_comments (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, review_id TEXT NOT NULL REFERENCES reviews(id), author TEXT NOT NULL, data TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
   CREATE TABLE envelopes (id TEXT PRIMARY KEY, name TEXT NOT NULL, sender_id TEXT NOT NULL, status TEXT NOT NULL, message TEXT, branding TEXT, original_blob TEXT NOT NULL, working_blob TEXT NOT NULL, final_blob TEXT, bulk_id TEXT, expires_at TEXT, created_at TEXT NOT NULL, completed_at TEXT);
   CREATE TABLE recipients (id TEXT PRIMARY KEY, envelope_id TEXT NOT NULL REFERENCES envelopes(id), step INTEGER NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL, status TEXT NOT NULL, token_hash TEXT UNIQUE, access_code_hash TEXT, fields TEXT NOT NULL, values_json TEXT, signed_at TEXT);
   CREATE TABLE envelope_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, envelope_id TEXT NOT NULL REFERENCES envelopes(id), at TEXT NOT NULL, actor TEXT NOT NULL, event TEXT NOT NULL, ip TEXT, detail TEXT);
   CREATE TABLE webforms (id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, title TEXT NOT NULL, owner_id TEXT NOT NULL, blob TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
   CREATE TABLE form_responses (id TEXT PRIMARY KEY, form_id TEXT NOT NULL REFERENCES webforms(id), data TEXT NOT NULL, blob TEXT, created_at TEXT NOT NULL, ip TEXT);
   CREATE TABLE audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT, ip TEXT, detail TEXT, prev_hash TEXT NOT NULL, hash TEXT NOT NULL);
   CREATE TABLE outbox (id TEXT PRIMARY KEY, recipient TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL, sent_at TEXT, error TEXT);
   CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE webhooks (id TEXT PRIMARY KEY, url TEXT NOT NULL, secret TEXT NOT NULL, events TEXT NOT NULL, created_at TEXT NOT NULL);
   CREATE INDEX idx_comments_review ON review_comments(review_id, seq);
   CREATE INDEX idx_recipients_envelope ON recipients(envelope_id, step);
   CREATE INDEX idx_shares_email ON shares(email);`,
  // A comment's identifier comes from the document, so the same one can appear in two reviews of it.
  `CREATE TABLE review_comments_new (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, review_id TEXT NOT NULL REFERENCES reviews(id), author TEXT NOT NULL, data TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, UNIQUE (review_id, id));
   INSERT INTO review_comments_new SELECT seq, id, review_id, author, data, deleted, updated_at FROM review_comments;
   DROP TABLE review_comments;
   ALTER TABLE review_comments_new RENAME TO review_comments;
   CREATE INDEX idx_comments_review ON review_comments(review_id, seq);`,
  `ALTER TABLE outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE outbox ADD COLUMN next_attempt INTEGER;
   CREATE INDEX idx_outbox_due ON outbox(sent_at, next_attempt);`,
  `ALTER TABLE recipients ADD COLUMN phone TEXT;
   ALTER TABLE recipients ADD COLUMN sms_hash TEXT;
   ALTER TABLE recipients ADD COLUMN sms_until TEXT;`,
  `CREATE TABLE spaces (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, created_at TEXT NOT NULL);
   CREATE TABLE space_members (space_id TEXT NOT NULL REFERENCES spaces(id), user_id TEXT NOT NULL REFERENCES users(id), PRIMARY KEY (space_id, user_id));
   CREATE TABLE space_documents (space_id TEXT NOT NULL REFERENCES spaces(id), doc_id TEXT NOT NULL REFERENCES documents(id), added_by TEXT NOT NULL, indexed_version INTEGER NOT NULL, text_blob TEXT NOT NULL, pages INTEGER NOT NULL, added_at TEXT NOT NULL, PRIMARY KEY (space_id, doc_id));`,
  `CREATE TABLE templates (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, blob TEXT NOT NULL, roles TEXT NOT NULL, message TEXT, shared INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);`,
  `ALTER TABLE envelopes ADD COLUMN payment TEXT;
   ALTER TABLE envelopes ADD COLUMN pay_token_hash TEXT;`,
  `ALTER TABLE outbox ADD COLUMN attachment_name TEXT;
   ALTER TABLE outbox ADD COLUMN attachment_type TEXT;
   ALTER TABLE outbox ADD COLUMN attachment BLOB;`,
  // Documents whose key the server holds, to give to those allowed, until revoked or out of date. What happens to each is in the audit log.
  `CREATE TABLE rights (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, sealed_key TEXT NOT NULL, policy TEXT NOT NULL, revoked_at TEXT, revoke_note TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
   CREATE INDEX idx_rights_owner ON rights(owner_id, created_at);
   CREATE INDEX idx_audit_target ON audit(target, seq);`,
  // Signers whose identity a service checks before they may open the document.
  `ALTER TABLE recipients ADD COLUMN id_check INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE recipients ADD COLUMN id_ref_hash TEXT;
   ALTER TABLE recipients ADD COLUMN id_ref_until TEXT;
   ALTER TABLE recipients ADD COLUMN id_verified_at TEXT;
   ALTER TABLE recipients ADD COLUMN id_failures INTEGER NOT NULL DEFAULT 0;
   CREATE INDEX idx_recipients_idref ON recipients(id_ref_hash);`,
];

export function openDatabase(dir: string): DatabaseSync {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'folio.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;');
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT version FROM schema_version').get() as { version: number } | undefined;
  let version = row?.version ?? 0;
  if (!row) db.exec('INSERT INTO schema_version VALUES (0)');
  for (; version < MIGRATIONS.length; version++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[version]);
      db.prepare('UPDATE schema_version SET version = ?').run(version + 1);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return db;
}

/** Documents on disk: named by content, optionally encrypted, integrity-checked when read. */
export class BlobStore {
  private readonly key: Buffer | null;

  constructor(
    private readonly dir: string,
    masterKey?: string,
  ) {
    mkdirSync(dir, { recursive: true });
    if (masterKey) {
      if (!/^[0-9a-f]{64}$/i.test(masterKey)) throw new Error('The master key must be 64 hex digits');
      this.key = Buffer.from(masterKey, 'hex');
    } else this.key = null;
  }

  private idOf(data: Uint8Array): string {
    // Keyed naming keeps someone with the disk from testing whether a known file is stored.
    return this.key ? createHmac('sha256', this.key).update(data).digest('hex') : sha256Hex(data);
  }

  private pathOf(id: string): string {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('Bad blob id');
    return join(this.dir, id.slice(0, 2), id);
  }

  put(data: Uint8Array): string {
    const id = this.idOf(data);
    const path = this.pathOf(id);
    if (existsSync(path)) return id;
    mkdirSync(dirname(path), { recursive: true });
    let out: Uint8Array = data;
    if (this.key) {
      const nonce = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', this.key, nonce);
      c.setAAD(Buffer.from(id));
      const body = Buffer.concat([c.update(data), c.final()]);
      out = Buffer.concat([nonce, c.getAuthTag(), body]);
    }
    // Write then rename, so a crash cannot leave half a document under its final name.
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, out);
    renameSync(tmp, path);
    return id;
  }

  /**
   * A small secret kept under the master key, bound to what it is for, so that it cannot be moved to stand for something else.
   * With no master key it is kept as it is, as documents are, and the server says so when it starts.
   */
  seal(secret: string, label: string): string {
    if (!this.key) return `plain:${secret}`;
    const nonce = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, nonce);
    c.setAAD(Buffer.from(label));
    const body = Buffer.concat([c.update(secret, 'utf8'), c.final()]);
    return `gcm:${Buffer.concat([nonce, c.getAuthTag(), body]).toString('base64')}`;
  }

  unseal(sealed: string, label: string): string {
    if (sealed.startsWith('plain:')) return sealed.slice(6);
    if (!this.key || !sealed.startsWith('gcm:')) throw new Error('This secret was sealed with a master key that is not set');
    const raw = Buffer.from(sealed.slice(4), 'base64');
    const d = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    d.setAAD(Buffer.from(label));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  }

  get(id: string): Uint8Array {
    const raw = readFileSync(this.pathOf(id));
    if (!this.key) {
      const data = new Uint8Array(raw);
      if (sha256Hex(data) !== id) throw new Error(`Stored data for ${id} failed its integrity check`);
      return data;
    }
    const d = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    d.setAAD(Buffer.from(id));
    return new Uint8Array(Buffer.concat([d.update(raw.subarray(28)), d.final()]));
  }
}

export interface AuditEntry {
  seq: number;
  at: string;
  actor: string;
  action: string;
  target: string | null;
  ip: string | null;
  detail: string | null;
  prev_hash: string;
  hash: string;
}

const hashEntry = (prev: string, e: { at: string; actor: string; action: string; target: string | null; ip: string | null; detail: string | null }): string => sha256Hex(`${prev}\n${JSON.stringify([e.at, e.actor, e.action, e.target, e.ip, e.detail])}`);

/** An append-only log in which each record's hash covers the one before, so edits are detectable. */
export class AuditLog {
  private readonly socket = createSocket('udp4');
  forwardErrors = 0;

  constructor(
    private readonly db: DatabaseSync,
    private readonly forward?: ServerConfig['audit'],
  ) {
    this.socket.unref();
  }

  /** Where the chain starts: the beginning, or the last record removed by retention. */
  private checkpoint(): { seq: number; hash: string } {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'audit.checkpoint'").get() as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as { seq: number; hash: string }) : { seq: 0, hash: '0'.repeat(64) };
  }

  /**
   * Removes records past their retention period. Zero or less keeps everything. The chain stays checkable,
   * starting from the last record removed, and the removal is itself a record, which goes to any forwarding.
   */
  purge(days: number, now = Date.now()): number {
    if (!(days > 0)) return 0;
    const cutoff = new Date(now - days * 86400000).toISOString();
    const last = this.db.prepare('SELECT seq, hash FROM audit WHERE at < ? ORDER BY seq DESC LIMIT 1').get(cutoff) as { seq: number; hash: string } | undefined;
    if (!last) return 0;
    const { removed } = this.db.prepare('SELECT COUNT(*) AS removed FROM audit WHERE seq <= ?').get(last.seq) as { removed: number };
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM audit WHERE seq <= ?').run(last.seq);
      this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('audit.checkpoint', ?)").run(JSON.stringify({ seq: last.seq, hash: last.hash }));
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    this.append('system', 'audit.purged', null, { removed, upTo: last.seq, chainFrom: last.hash, days });
    return removed;
  }

  append(actor: string, action: string, target?: string | null, detail?: unknown, ip?: string | null): AuditEntry {
    const last = this.db.prepare('SELECT hash FROM audit ORDER BY seq DESC LIMIT 1').get() as { hash: string } | undefined;
    const prev = last?.hash ?? this.checkpoint().hash;
    const e = { at: nowIso(), actor, action, target: target ?? null, ip: ip ?? null, detail: detail === undefined ? null : JSON.stringify(detail) };
    const hash = hashEntry(prev, e);
    const r = this.db.prepare('INSERT INTO audit (at, actor, action, target, ip, detail, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(e.at, e.actor, e.action, e.target, e.ip, e.detail, prev, hash);
    const entry: AuditEntry = { seq: Number(r.lastInsertRowid), ...e, prev_hash: prev, hash };
    this.send(entry);
    return entry;
  }

  private send(entry: AuditEntry): void {
    if (this.forward?.syslog) {
      const { host, port } = this.forward.syslog;
      // RFC 5424: facility local0, severity info.
      const line = `<134>1 ${entry.at} ${hostname()} folio ${process.pid} ${entry.action} - ${JSON.stringify(entry)}`;
      this.socket.send(line, port, host, (err) => {
        if (err) this.forwardErrors++;
      });
    }
    if (this.forward?.webhook) {
      fetch(this.forward.webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(entry) }).catch(() => {
        this.forwardErrors++;
      });
    }
  }

  list(since = 0, limit = 500): AuditEntry[] {
    return this.db.prepare('SELECT * FROM audit WHERE seq > ? ORDER BY seq LIMIT ?').all(since, limit) as unknown as AuditEntry[];
  }

  /** Recomputes the whole chain. Any changed, removed or reordered record breaks it. */
  verify(): { ok: boolean; records: number; head: string; firstBad?: number; reason?: string } {
    const start = this.checkpoint();
    let prev = start.hash;
    let count = 0;
    let lastSeq = start.seq;
    for (const e of this.db.prepare('SELECT * FROM audit ORDER BY seq').all() as unknown as AuditEntry[]) {
      count++;
      if (e.seq !== lastSeq + 1) return { ok: false, records: count, head: prev, firstBad: e.seq, reason: 'A record is missing' };
      if (e.prev_hash !== prev) return { ok: false, records: count, head: prev, firstBad: e.seq, reason: 'The chain is broken here' };
      if (hashEntry(prev, e) !== e.hash) return { ok: false, records: count, head: prev, firstBad: e.seq, reason: 'This record was changed' };
      prev = e.hash;
      lastSeq = e.seq;
    }
    return { ok: true, records: count, head: prev };
  }
}
