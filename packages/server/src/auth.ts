// Identities: local accounts, sessions, API tokens, single sign-on (OIDC), and roles.
import { createHash, createPublicKey, createVerify, randomBytes, scryptSync, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { OidcConfig, newId, nowIso, sha256Hex } from './core';
import { HttpError } from './http';

export type Permission = 'ops.run' | 'docs.read' | 'docs.write' | 'docs.share' | 'reviews.manage' | 'reviews.participate' | 'envelopes.send' | 'forms.manage' | 'admin';

export const ROLES: Record<string, Permission[]> = {
  admin: ['admin', 'ops.run', 'docs.read', 'docs.write', 'docs.share', 'reviews.manage', 'reviews.participate', 'envelopes.send', 'forms.manage'],
  editor: ['ops.run', 'docs.read', 'docs.write', 'docs.share', 'reviews.manage', 'reviews.participate', 'envelopes.send', 'forms.manage'],
  reviewer: ['docs.read', 'reviews.participate'],
  viewer: ['docs.read'],
};

export interface User {
  id: string;
  email: string;
  name: string;
  role: string;
  disabled: number;
  oidc_sub?: string | null;
}

export function can(user: User | null, permission: Permission): boolean {
  return !!user && !user.disabled && (ROLES[user.role] ?? []).includes(permission);
}

export function require(user: User | null, permission: Permission): User {
  if (!user) throw new HttpError(401, 'Sign in first', 'unauthenticated');
  if (!can(user, permission)) throw new HttpError(403, `Your role does not allow ${permission}`, 'forbidden');
  return user;
}

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function checkPassword(password: string, stored: string | null | undefined): boolean {
  // Unknown accounts take the same time as wrong passwords, so sign-in does not reveal who exists.
  const parts = (stored ?? `scrypt$${SCRYPT.N}$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=`).split('$');
  const N = Number(parts[1]);
  const hash = scryptSync(password, Buffer.from(parts[2], 'base64'), 32, { ...SCRYPT, N });
  return timingSafeEqual(hash, Buffer.from(parts[3], 'base64')) && !!stored;
}

const newToken = (prefix: string): string => `${prefix}_${randomBytes(32).toString('base64url')}`;
const SESSION_MS = 12 * 3600 * 1000;

export class Accounts {
  constructor(private readonly db: DatabaseSync) {}

  create(o: { email: string; name?: string; role?: string; password?: string; oidcSub?: string }): User {
    const email = o.email.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+$/.test(email)) throw new HttpError(400, 'That is not an email address', 'bad_email');
    const role = o.role ?? 'viewer';
    if (!ROLES[role]) throw new HttpError(400, `Roles are: ${Object.keys(ROLES).join(', ')}`, 'bad_role');
    if (o.password !== undefined && o.password.length < 10) throw new HttpError(400, 'Passwords need at least 10 characters', 'weak_password');
    if (this.byEmail(email)) throw new HttpError(409, 'That email address already has an account', 'exists');
    const id = newId();
    this.db.prepare('INSERT INTO users (id, email, name, role, password_hash, oidc_sub, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, email, o.name ?? email, role, o.password ? hashPassword(o.password) : null, o.oidcSub ?? null, nowIso());
    return this.get(id)!;
  }

  get(id: string): User | undefined {
    return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as unknown as User | undefined;
  }

  byEmail(email: string): (User & { password_hash?: string }) | undefined {
    return this.db.prepare('SELECT * FROM users WHERE email = ?').get(email.trim().toLowerCase()) as never;
  }

  list(): User[] {
    return this.db.prepare('SELECT id, email, name, role, disabled, created_at, last_login FROM users ORDER BY email').all() as unknown as User[];
  }

  update(id: string, p: { role?: string; name?: string; disabled?: boolean; password?: string }): User {
    const u = this.get(id);
    if (!u) throw new HttpError(404, 'No such user', 'not_found');
    if (p.role !== undefined) {
      if (!ROLES[p.role]) throw new HttpError(400, `Roles are: ${Object.keys(ROLES).join(', ')}`, 'bad_role');
      this.db.prepare('UPDATE users SET role = ? WHERE id = ?').run(p.role, id);
    }
    if (p.name !== undefined) this.db.prepare('UPDATE users SET name = ? WHERE id = ?').run(p.name, id);
    if (p.disabled !== undefined) {
      this.db.prepare('UPDATE users SET disabled = ? WHERE id = ?').run(p.disabled ? 1 : 0, id);
      if (p.disabled) this.revokeAll(id);
    }
    if (p.password !== undefined) {
      if (p.password.length < 10) throw new HttpError(400, 'Passwords need at least 10 characters', 'weak_password');
      this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(p.password), id);
      this.revokeAll(id);
    }
    return this.get(id)!;
  }

  revokeAll(userId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    this.db.prepare('UPDATE api_tokens SET revoked = 1 WHERE user_id = ?').run(userId);
  }

  login(email: string, password: string): { token: string; user: User } {
    const u = this.byEmail(email);
    if (!checkPassword(password, u?.password_hash) || !u || u.disabled) throw new HttpError(401, 'The email or password is wrong', 'bad_credentials');
    return { token: this.startSession(u.id), user: u };
  }

  startSession(userId: string): string {
    const token = newToken('fs');
    this.db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)').run(sha256Hex(token), userId, Date.now() + SESSION_MS, nowIso());
    this.db.prepare('UPDATE users SET last_login = ? WHERE id = ?').run(nowIso(), userId);
    this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    return token;
  }

  endSession(token: string): void {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256Hex(token));
  }

  createApiToken(userId: string, name: string, days?: number): { id: string; token: string } {
    const id = newId();
    const token = newToken('fk');
    this.db.prepare('INSERT INTO api_tokens (id, user_id, token_hash, name, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, userId, sha256Hex(token), name, days ? Date.now() + days * 86400000 : null, nowIso());
    return { id, token };
  }

  listApiTokens(userId: string): unknown[] {
    return this.db.prepare('SELECT id, name, expires_at, created_at, last_used, revoked FROM api_tokens WHERE user_id = ?').all(userId);
  }

  revokeApiToken(userId: string, id: string): boolean {
    return Number(this.db.prepare('UPDATE api_tokens SET revoked = 1 WHERE id = ? AND user_id = ?').run(id, userId).changes) > 0;
  }

  /** The user behind a bearer token, or null. Stored tokens are hashes, so a stolen database does not unlock accounts. */
  authenticate(token: string | undefined): User | null {
    if (!token) return null;
    const h = sha256Hex(token);
    if (token.startsWith('fs_')) {
      const s = this.db.prepare('SELECT user_id, expires_at FROM sessions WHERE token_hash = ?').get(h) as { user_id: string; expires_at: number } | undefined;
      if (!s || s.expires_at < Date.now()) return null;
      const u = this.get(s.user_id);
      return u && !u.disabled ? u : null;
    }
    if (token.startsWith('fk_')) {
      const t = this.db.prepare('SELECT id, user_id, expires_at, revoked FROM api_tokens WHERE token_hash = ?').get(h) as { id: string; user_id: string; expires_at: number | null; revoked: number } | undefined;
      if (!t || t.revoked || (t.expires_at && t.expires_at < Date.now())) return null;
      this.db.prepare('UPDATE api_tokens SET last_used = ? WHERE id = ?').run(nowIso(), t.id);
      const u = this.get(t.user_id);
      return u && !u.disabled ? u : null;
    }
    return null;
  }
}

// ------------------------------------------------------------------ OIDC

const b64url = (s: string): Buffer => Buffer.from(s, 'base64url');

interface Jwk {
  kid?: string;
  kty: string;
  alg?: string;
  use?: string;
  [k: string]: unknown;
}

/** Checks an ID token's signature, issuer, audience, time and nonce. */
export function verifyIdToken(token: string, jwks: Jwk[], expect: { issuer: string; audience: string; nonce: string }): Record<string, unknown> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new HttpError(401, 'The identity token is malformed', 'bad_token');
  const header = JSON.parse(b64url(parts[0]).toString()) as { alg: string; kid?: string };
  const claims = JSON.parse(b64url(parts[1]).toString()) as Record<string, unknown>;
  // Only asymmetric algorithms: "none" and HS256 tokens are never accepted.
  const hash = { RS256: 'sha256', RS384: 'sha384', RS512: 'sha512', ES256: 'sha256', ES384: 'sha384', PS256: 'sha256' }[header.alg];
  if (!hash) throw new HttpError(401, `The identity token uses ${header.alg}, which is not accepted`, 'bad_token');
  const jwk = jwks.find((k) => (header.kid ? k.kid === header.kid : k.kty === (header.alg.startsWith('ES') ? 'EC' : 'RSA')));
  if (!jwk) throw new HttpError(401, 'The identity provider key is unknown', 'bad_token');
  const key = createPublicKey({ key: jwk as never, format: 'jwk' });
  const data = Buffer.from(`${parts[0]}.${parts[1]}`);
  const sig = b64url(parts[2]);
  let ok: boolean;
  if (header.alg.startsWith('ES')) ok = cryptoVerify(hash, data, { key, dsaEncoding: 'ieee-p1363' }, sig);
  else if (header.alg === 'PS256') ok = cryptoVerify(hash, data, { key, padding: 6, saltLength: 32 }, sig);
  else ok = createVerify(hash).update(data).verify(key, sig);
  if (!ok) throw new HttpError(401, 'The identity token signature is invalid', 'bad_token');
  const now = Date.now() / 1000;
  const skew = 60;
  if (claims.iss !== expect.issuer) throw new HttpError(401, 'The identity token has the wrong issuer', 'bad_token');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(expect.audience)) throw new HttpError(401, 'The identity token is for another application', 'bad_token');
  if (typeof claims.exp !== 'number' || claims.exp + skew < now) throw new HttpError(401, 'The identity token has expired', 'bad_token');
  if (typeof claims.nbf === 'number' && claims.nbf - skew > now) throw new HttpError(401, 'The identity token is not yet valid', 'bad_token');
  if (claims.nonce !== expect.nonce) throw new HttpError(401, 'The identity token does not answer this sign-in', 'bad_token');
  return claims;
}

interface PendingLogin {
  verifier: string;
  nonce: string;
  at: number;
}

export class OidcClient {
  private discovery: Record<string, string> | null = null;
  private readonly pending = new Map<string, PendingLogin>();

  constructor(
    private readonly cfg: OidcConfig,
    private readonly redirectUri: string,
    private readonly accounts: Accounts,
  ) {
    this.discovery = cfg.discovery ?? null;
  }

  private async meta(): Promise<Record<string, string>> {
    if (!this.discovery) {
      const res = await fetch(`${this.cfg.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
      if (!res.ok) throw new HttpError(502, 'The identity provider could not be reached', 'idp_unreachable');
      this.discovery = (await res.json()) as Record<string, string>;
    }
    return this.discovery;
  }

  async start(): Promise<string> {
    const meta = await this.meta();
    const state = randomBytes(24).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    const nonce = randomBytes(24).toString('base64url');
    for (const [k, v] of this.pending) if (Date.now() - v.at > 600000) this.pending.delete(k);
    this.pending.set(state, { verifier, nonce, at: Date.now() });
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const q = new URLSearchParams({ response_type: 'code', client_id: this.cfg.clientId, redirect_uri: this.redirectUri, scope: 'openid email profile', state, nonce, code_challenge: challenge, code_challenge_method: 'S256' });
    return `${meta.authorization_endpoint}?${q}`;
  }

  async finish(code: string, state: string): Promise<{ token: string; user: User; created: boolean }> {
    const p = this.pending.get(state);
    if (!p) throw new HttpError(400, 'This sign-in link has expired. Please try again.', 'bad_state');
    this.pending.delete(state);
    const meta = await this.meta();
    const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: this.redirectUri, client_id: this.cfg.clientId, code_verifier: p.verifier });
    if (this.cfg.clientSecret) body.set('client_secret', this.cfg.clientSecret);
    const res = await fetch(meta.token_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    if (!res.ok) throw new HttpError(401, 'The identity provider refused the sign-in', 'idp_refused');
    const tokens = (await res.json()) as { id_token?: string };
    if (!tokens.id_token) throw new HttpError(401, 'The identity provider sent no identity token', 'idp_refused');
    const jwks = (await (await fetch(meta.jwks_uri)).json()) as { keys: Jwk[] };
    const claims = verifyIdToken(tokens.id_token, jwks.keys, { issuer: this.cfg.issuer, audience: this.cfg.clientId, nonce: p.nonce });
    const email = String(claims.email ?? '').toLowerCase();
    if (!email) throw new HttpError(401, 'The identity provider sent no email address', 'idp_refused');
    if (claims.email_verified === false) throw new HttpError(401, 'That email address is not verified', 'idp_refused');
    const role = this.roleFor(claims);
    let user = this.accounts.byEmail(email) as User | undefined;
    let created = false;
    if (!user) {
      user = this.accounts.create({ email, name: String(claims.name ?? email), role, oidcSub: String(claims.sub) });
      created = true;
    } else if (this.cfg.groupRoles && role !== user.role) user = this.accounts.update(user.id, { role });
    if (user.disabled) throw new HttpError(403, 'This account is disabled', 'disabled');
    return { token: this.accounts.startSession(user.id), user, created };
  }

  private roleFor(claims: Record<string, unknown>): string {
    const groups = claims[this.cfg.groupsClaim ?? 'groups'];
    for (const g of Array.isArray(groups) ? groups : []) {
      const role = this.cfg.groupRoles?.[String(g)];
      if (role) return role;
    }
    return this.cfg.defaultRole ?? 'viewer';
  }
}
