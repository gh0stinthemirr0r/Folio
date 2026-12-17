// E-signature envelopes: send a document to people in order, collect their signatures, and finish
// with a sealed PDF carrying an audit report. Sealing uses the organization's own certificate.
import { IdentityConfig, IdentityResult, namesAgree, startIdentityCheck } from './identity';
import { randomBytes, randomInt } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { TagCondition, TagValidation, checkTagValue, formatTagDate, tagConditionMet, PdfDocument, generateIdentity, insertPages, markdownToPdf, pagesOf, parseCertificate, pfxSigner, saveDocument, signPdf, stampImage, stampText, sniffImage, answerTimestampRequest, issueTimestampToken } from '@folio/core';
import { AuditLog, BlobStore, newId, nowIso, sha256Hex } from './core';
import { hashPassword, checkPassword } from './auth';
import { HttpError } from './http';

import { PaymentEvent, PaymentRequest, PaymentState, describeAmount } from './payments';

export type FieldKind = 'signature' | 'initials' | 'date' | 'text' | 'checkbox';

export interface SignField {
  id: string;
  kind: FieldKind;
  page: number;
  rect: { x0: number; y0: number; x1: number; y1: number };
  label?: string;
  required?: boolean;
  value?: string;
  /** What other fields call this one in their conditions. */
  name?: string;
  validate?: TagValidation;
  when?: TagCondition;
  dateFormat?: string;
}

export interface RecipientInput {
  name: string;
  email: string;
  /** Lower steps sign first. People on the same step sign in any order. */
  step?: number;
  accessCode?: string;
  /** Checks the signer by a code sent to this number, instead of an access code. */
  phone?: string;
  /** Has an identity service check who the signer is, by a government ID or questions, before they may open the document. */
  idCheck?: boolean;
  fields?: Array<Omit<SignField, 'id'> & { id?: string }>;
}

interface RecipientRow {
  id: string;
  envelope_id: string;
  step: number;
  name: string;
  email: string;
  status: string;
  token_hash: string | null;
  access_code_hash: string | null;
  phone: string | null;
  sms_hash: string | null;
  sms_until: string | null;
  id_check: number;
  id_ref_hash: string | null;
  id_ref_until: string | null;
  id_verified_at: string | null;
  id_failures: number;
  fields: string;
  values_json: string | null;
  signed_at: string | null;
}

export interface EnvelopeRow {
  id: string;
  name: string;
  sender_id: string;
  status: string;
  message: string | null;
  branding: string | null;
  original_blob: string;
  working_blob: string;
  final_blob: string | null;
  bulk_id: string | null;
  expires_at: string | null;
  created_at: string;
  completed_at: string | null;
  payment: string | null;
}

export interface Branding {
  company?: string;
  color?: string;
  /** A small PNG or JPEG, as base64. It is kept with the envelope, so signers' pages fetch nothing from elsewhere. */
  logo?: string;
  /** Replaces the default consent wording. */
  consentText?: string;
}

const CONSENT = 'I agree to sign this document electronically, and that my electronic signature has the same effect as a handwritten one.';

interface StoredIdentity {
  key: string;
  cert: string;
  alg: string;
}

/**
 * The organization's certificates: an internal CA, and under it a document seal and a time-stamping
 * authority. Created on first use, and kept encrypted with the documents. Relying parties trust the CA.
 */
export class SealService {
  private cached: { ca: Uint8Array; seal: ReturnType<typeof pfxSigner>; tsa: ReturnType<typeof pfxSigner> } | null = null;
  private serial = BigInt(Date.now()) * 1000n;

  constructor(
    private readonly db: DatabaseSync,
    private readonly blobs: BlobStore,
  ) {}

  private load(key: string): StoredIdentity | undefined {
    const v = (this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value;
    return v ? (JSON.parse(v) as StoredIdentity) : undefined;
  }

  private store(key: string, id: { privateKeyPkcs8: Uint8Array; certificate: Uint8Array; algorithm: string }): StoredIdentity {
    const stored = { key: this.blobs.put(id.privateKeyPkcs8), cert: this.blobs.put(id.certificate), alg: id.algorithm };
    this.db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, JSON.stringify(stored));
    return stored;
  }

  private async identities(): Promise<NonNullable<SealService['cached']>> {
    if (this.cached) return this.cached;
    let ca = this.load('pki.ca');
    let seal = this.load('pki.seal');
    let tsa = this.load('pki.tsa');
    if (!ca) ca = this.store('pki.ca', await generateIdentity({ name: { commonName: 'Folio Internal CA', organization: 'Folio' }, isCA: true, algorithm: 'ECDSA-P256', validYears: 20 }));
    const caCert = this.blobs.get(ca.cert);
    const issuer = { cert: parseCertificate(caCert), privateKeyPkcs8: this.blobs.get(ca.key), algorithm: ca.alg };
    if (!seal) seal = this.store('pki.seal', await generateIdentity({ name: { commonName: 'Folio Document Seal', organization: 'Folio' }, issuer, algorithm: 'ECDSA-P256', validYears: 10, usage: 'signing', extKeyUsage: ['1.3.6.1.5.5.7.3.4'] }));
    if (!tsa) tsa = this.store('pki.tsa', await generateIdentity({ name: { commonName: 'Folio Time-Stamp Authority', organization: 'Folio' }, issuer, algorithm: 'ECDSA-P256', validYears: 10, usage: 'signing', extKeyUsage: ['1.3.6.1.5.5.7.3.8'], extKeyUsageCritical: true }));
    const signer = (id: StoredIdentity): ReturnType<typeof pfxSigner> => pfxSigner({ certificate: parseCertificate(this.blobs.get(id.cert)), chain: [issuer.cert], privateKeyPkcs8: this.blobs.get(id.key), algorithm: id.alg });
    this.cached = { ca: caCert, seal: signer(seal), tsa: signer(tsa) };
    return this.cached;
  }

  async identity(): Promise<{ signer: ReturnType<typeof pfxSigner>; certificate: Uint8Array }> {
    const { seal, ca } = await this.identities();
    return { signer: seal, certificate: ca };
  }

  /** Replaces the seal with a certificate and key from the organization's own CA. */
  install(role: 'seal' | 'tsa', id: { certificate: Uint8Array; privateKeyPkcs8: Uint8Array; algorithm: string }): void {
    this.store(`pki.${role}`, id);
    this.cached = null;
  }

  async timestamp(imprint: Uint8Array, alg: string): Promise<Uint8Array> {
    return issueTimestampToken(imprint, alg, { signer: (await this.identities()).tsa, serial: this.serial++ });
  }

  async answerTsa(request: Uint8Array): Promise<Uint8Array> {
    return answerTimestampRequest(request, { signer: (await this.identities()).tsa, serial: this.serial++ });
  }
}

export class EnvelopeService {
  private readonly wrongCodes = new Map<string, { count: number; until: number }>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly blobs: BlobStore,
    private readonly audit: AuditLog,
    private readonly seal: SealService,
    private readonly baseUrl: string,
    private readonly sendText?: (to: string, text: string) => Promise<void>,
    private readonly identity?: IdentityConfig,
  ) {}

  private event(envelopeId: string, actor: string, event: string, ip?: string | null, detail?: unknown): void {
    this.db.prepare('INSERT INTO envelope_events (envelope_id, at, actor, event, ip, detail) VALUES (?, ?, ?, ?, ?, ?)').run(envelopeId, nowIso(), actor, event, ip ?? null, detail === undefined ? null : JSON.stringify(detail));
  }

  private mail(to: string, subject: string, body: string): void {
    this.db.prepare('INSERT INTO outbox (id, recipient, subject, body, created_at) VALUES (?, ?, ?, ?, ?)').run(newId(), to, subject, body, nowIso());
  }

  create(o: { senderId: string; name: string; document: Uint8Array; recipients: RecipientInput[]; message?: string; branding?: Branding; expiresDays?: number; bulkId?: string }): EnvelopeRow {
    if (!o.recipients.length) throw new HttpError(400, 'An envelope needs at least one recipient', 'bad_request');
    let pageCount: number;
    try {
      pageCount = pagesOf(PdfDocument.load(o.document)).count;
    } catch {
      throw new HttpError(400, 'The document could not be read as a PDF', 'bad_document');
    }
    if (o.branding?.logo) {
      const logo = Buffer.from(o.branding.logo, 'base64');
      if (logo.length > 256 * 1024) throw new HttpError(413, 'A logo can be at most 256 KB', 'too_large');
      const kind = sniffImage(new Uint8Array(logo));
      if (kind !== 'png' && kind !== 'jpeg') throw new HttpError(400, 'A logo must be a PNG or JPEG', 'bad_image');
    }
    const id = newId();
    const blob = this.blobs.put(o.document);
    const expires = o.expiresDays ? new Date(Date.now() + o.expiresDays * 86400000).toISOString() : null;
    this.db.prepare('INSERT INTO envelopes (id, name, sender_id, status, message, branding, original_blob, working_blob, bulk_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, o.name, o.senderId, 'draft', o.message ?? null, o.branding ? JSON.stringify(o.branding) : null, blob, blob, o.bulkId ?? null, expires, nowIso());
    o.recipients.forEach((r, i) => {
      if (!/^[^@\s]+@[^@\s]+$/.test(r.email ?? '')) throw new HttpError(400, `${r.email} is not an email address`, 'bad_email');
      if (r.idCheck && !this.identity) throw new HttpError(400, 'No identity service is set up on this server', 'no_identity');
      if (r.phone) {
        if (!this.sendText) throw new HttpError(400, 'No text message service is set up on this server', 'no_sms');
        if (r.accessCode) throw new HttpError(400, 'A signer can have an access code or a phone number, but not both', 'bad_request');
        if (!/^\+?[0-9][0-9 ()-]{6,19}$/.test(r.phone)) throw new HttpError(400, `${r.phone} is not a phone number`, 'bad_phone');
      }
      const fields: SignField[] = (r.fields ?? []).map((f) => {
        if (f.page < 1 || f.page > pageCount) throw new HttpError(400, `A field is on page ${f.page}, but the document has ${pageCount}`, 'bad_field');
        if (!['signature', 'initials', 'date', 'text', 'checkbox'].includes(f.kind)) throw new HttpError(400, `Unknown field kind ${f.kind}`, 'bad_field');
        return { ...f, id: f.id ?? newId(), required: f.required ?? (f.kind === 'signature' || f.kind === 'initials') };
      });
      if (!fields.some((f) => f.kind === 'signature')) fields.push({ id: newId(), kind: 'signature', page: pageCount, rect: { x0: 72, y0: 72 + i * 56, x1: 292, y1: 120 + i * 56 }, required: true });
      this.db.prepare('INSERT INTO recipients (id, envelope_id, step, name, email, status, access_code_hash, phone, fields, id_check) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(newId(), id, r.step ?? i + 1, r.name, r.email.toLowerCase(), 'waiting', r.accessCode ? hashPassword(r.accessCode) : null, r.phone?.replace(/[ ()-]/g, '') ?? null, JSON.stringify(fields), r.idCheck ? 1 : 0);
    });
    this.event(id, o.senderId, 'created', null, { documentHash: sha256Hex(o.document) });
    return this.get(id);
  }

  get(id: string): EnvelopeRow {
    const e = this.db.prepare('SELECT * FROM envelopes WHERE id = ?').get(id) as EnvelopeRow | undefined;
    if (!e) throw new HttpError(404, 'No such envelope', 'not_found');
    return e;
  }

  recipients(envelopeId: string): RecipientRow[] {
    return this.db.prepare('SELECT * FROM recipients WHERE envelope_id = ? ORDER BY step, email').all(envelopeId) as unknown as RecipientRow[];
  }

  paymentOf(e: EnvelopeRow): PaymentState | null {
    return e.payment ? (JSON.parse(e.payment) as PaymentState) : null;
  }

  /** Asks for a payment along with the signatures. Recorded before the envelope goes out. */
  requirePayment(id: string, request: PaymentRequest): void {
    const state: PaymentState = { ...request, status: 'due' };
    this.db.prepare('UPDATE envelopes SET payment = ? WHERE id = ?').run(JSON.stringify(state), id);
    this.event(id, 'system', 'payment.requested', null, { amount: request.amount, currency: request.currency });
  }

  /**
   * The link to pay with, once everyone has signed. A signing link stops working when it is used, so this
   * is a token of its own, which does nothing but start this one payment.
   */
  private invitePayment(e: EnvelopeRow, payer: RecipientRow): string | undefined {
    const payment = this.paymentOf(e);
    if (!payment || payment.status !== 'due') return undefined;
    const token = `pay_${randomBytes(24).toString('base64url')}`;
    payment.payer = payer.email;
    this.db.prepare('UPDATE envelopes SET payment = ?, pay_token_hash = ? WHERE id = ?').run(JSON.stringify(payment), sha256Hex(token), e.id);
    this.mail(payer.email, `Payment for ${e.name}`, `Everyone has signed "${e.name}". It asks for a payment of ${describeAmount(payment)}:\n\n${this.baseUrl}/pay/${token}`);
    return token;
  }

  paymentFor(token: string): { envelope: EnvelopeRow; payment: PaymentState } {
    if (!/^pay_[\w-]+$/.test(token)) throw new HttpError(404, 'This payment link is not valid', 'bad_link');
    const e = this.db.prepare('SELECT * FROM envelopes WHERE pay_token_hash = ?').get(sha256Hex(token)) as EnvelopeRow | undefined;
    const payment = e && this.paymentOf(e);
    if (!e || !payment) throw new HttpError(404, 'This payment link is not valid', 'bad_link');
    if (payment.status === 'paid') throw new HttpError(409, 'This has already been paid. Thank you.', 'already_paid');
    if (e.status !== 'completed') throw new HttpError(410, `This agreement is ${e.status}, so nothing is due`, 'closed');
    return { envelope: e, payment };
  }

  rememberCheckout(id: string, session: string): void {
    const e = this.get(id);
    const payment = this.paymentOf(e);
    if (!payment) return;
    payment.session = session;
    this.db.prepare('UPDATE envelopes SET payment = ? WHERE id = ?').run(JSON.stringify(payment), id);
    this.event(id, 'system', 'payment.checkout');
  }

  /**
   * What a verified message from the payment service says. The amount has to be the one asked for, so
   * that a mix-up at the service cannot mark an agreement paid for a different sum.
   */
  recordPayment(event: PaymentEvent): void {
    if (!event.paid || !event.envelopeId) return;
    const row = this.db.prepare('SELECT * FROM envelopes WHERE id = ?').get(event.envelopeId) as EnvelopeRow | undefined;
    const payment = row && this.paymentOf(row);
    if (!row || !payment || payment.status === 'paid') return;
    if (event.amount !== payment.amount || event.currency?.toLowerCase() !== payment.currency) {
      this.event(row.id, 'system', 'payment.mismatch', null, { expected: payment.amount, got: event.amount, currency: event.currency });
      this.audit.append('system', 'envelope.payment_mismatch', row.id, { expected: payment.amount, got: event.amount });
      return;
    }
    payment.status = 'paid';
    payment.paidAt = nowIso();
    this.db.prepare('UPDATE envelopes SET payment = ? WHERE id = ?').run(JSON.stringify(payment), row.id);
    this.event(row.id, 'system', 'payment.received', null, { amount: payment.amount, currency: payment.currency, session: event.session });
    this.audit.append('system', 'envelope.paid', row.id, { amount: payment.amount, currency: payment.currency });
    const sender = this.db.prepare('SELECT email FROM users WHERE id = ?').get(row.sender_id) as { email: string } | undefined;
    if (sender) this.mail(sender.email, `Payment received: ${row.name}`, `The payment of ${describeAmount(payment)} for "${row.name}" has been received.`);
  }

  view(id: string): Record<string, unknown> {
    const e = this.get(id);
    return {
      payment: this.paymentOf(e),
      id: e.id, name: e.name, status: e.status, message: e.message, created_at: e.created_at, completed_at: e.completed_at, expires_at: e.expires_at, bulk_id: e.bulk_id,
      recipients: this.recipients(id).map((r) => ({ id: r.id, name: r.name, email: r.email, step: r.step, status: r.status, signed_at: r.signed_at })),
      events: this.events(id),
    };
  }

  events(id: string): unknown[] {
    return this.db.prepare('SELECT at, actor, event, ip, detail FROM envelope_events WHERE envelope_id = ? ORDER BY seq').all(id);
  }

  list(senderId: string, all: boolean): unknown[] {
    const columns = 'id, name, status, created_at, completed_at, bulk_id, payment';
    const rows = (all ? this.db.prepare(`SELECT ${columns} FROM envelopes ORDER BY created_at DESC LIMIT 500`).all() : this.db.prepare(`SELECT ${columns} FROM envelopes WHERE sender_id = ? ORDER BY created_at DESC LIMIT 500`).all(senderId)) as Array<Record<string, unknown>>;
    return rows.map((r) => ({ ...r, payment: r.payment ? JSON.parse(r.payment as string) : null }));
  }

  send(id: string, actor: string): { links: Array<{ email: string; url: string }> } {
    const e = this.get(id);
    if (e.status !== 'draft') throw new HttpError(409, `This envelope is already ${e.status}`, 'bad_state');
    this.db.prepare("UPDATE envelopes SET status = 'out' WHERE id = ?").run(id);
    this.event(id, actor, 'sent');
    this.audit.append(actor, 'envelope.sent', id);
    return { links: this.inviteNextStep(this.get(id)) };
  }

  private inviteNextStep(e: EnvelopeRow): Array<{ email: string; url: string }> {
    const all = this.recipients(e.id);
    const open = all.filter((r) => r.status !== 'signed');
    if (!open.length) return [];
    const step = Math.min(...open.map((r) => r.step));
    if (open.some((r) => r.step === step && r.status === 'invited')) return [];
    const links: Array<{ email: string; url: string }> = [];
    for (const r of open.filter((x) => x.step === step)) {
      const token = `es_${randomBytes(32).toString('base64url')}`;
      this.db.prepare("UPDATE recipients SET status = 'invited', token_hash = ? WHERE id = ?").run(sha256Hex(token), r.id);
      const url = `${this.baseUrl}/sign/${token}`;
      links.push({ email: r.email, url });
      const brand = e.branding ? (JSON.parse(e.branding) as Branding) : {};
      this.mail(r.email, `${brand.company ? `${brand.company}: ` : ''}Please sign ${e.name}`, `${r.name},\n\n${e.message ?? 'Please review and sign this document.'}\n\nOpen the document: ${url}\n`);
      this.event(e.id, 'system', 'invited', null, { email: r.email, step });
    }
    return links;
  }

  /** The recipient and envelope behind a signing link, or a clear refusal. */
  private byToken(token: string): { r: RecipientRow; e: EnvelopeRow } {
    if (!/^es_[\w-]+$/.test(token)) throw new HttpError(404, 'This signing link is not valid', 'bad_link');
    const r = this.db.prepare('SELECT * FROM recipients WHERE token_hash = ?').get(sha256Hex(token)) as RecipientRow | undefined;
    if (!r) throw new HttpError(404, 'This signing link is not valid', 'bad_link');
    const e = this.get(r.envelope_id);
    if (e.expires_at && new Date(e.expires_at).getTime() < Date.now() && e.status === 'out') {
      this.db.prepare("UPDATE envelopes SET status = 'expired' WHERE id = ?").run(e.id);
      this.event(e.id, 'system', 'expired');
      e.status = 'expired';
    }
    return { r, e };
  }

  private requireOpen(r: RecipientRow, e: EnvelopeRow, accessCode: string | undefined, skipIdentity = false): void {
    if (e.status !== 'out') throw new HttpError(410, `This envelope is ${e.status}`, 'closed');
    if (r.status === 'signed') throw new HttpError(409, 'You have already signed this document', 'already_signed');
    if (r.status === 'declined') throw new HttpError(409, 'You declined this document', 'declined');
    if (r.access_code_hash) {
      // Access codes are short, so wrong guesses are limited for each signer, wherever they come from.
      const tried = this.wrongCodes.get(r.id);
      if (tried && tried.until > Date.now()) throw new HttpError(429, 'Too many wrong access codes. Please try again later.', 'locked');
      if (!checkPassword(accessCode ?? '', r.access_code_hash)) {
        if (accessCode) {
          const count = (tried?.count ?? 0) + 1;
          this.wrongCodes.set(r.id, { count, until: count >= 5 ? Date.now() + 900000 : 0 });
          if (count >= 5) this.audit.append(r.email, 'envelope.locked', e.id, { wrongCodes: count });
        }
        throw new HttpError(403, accessCode ? 'The access code is wrong' : 'An access code is needed', 'bad_access_code');
      }
      this.wrongCodes.delete(r.id);
    }
    if (r.phone) this.requireTextedCode(r, e, accessCode);
    if (r.id_check && !r.id_verified_at && !skipIdentity) throw new HttpError(403, `${this.identity?.name ?? 'An identity service'} needs to confirm who you are before you can open this document`, 'identity_needed');
  }

  /**
   * Sends the signer to the identity service. The reference that comes back with the answer is random, kept here only as a hash, and
   * good for half an hour. After three failed checks the signer has to ask the sender.
   */
  async startIdentity(token: string, ip: string, accessCode?: string): Promise<string> {
    const { r, e } = this.byToken(token);
    this.requireOpen(r, e, accessCode, true);
    if (!r.id_check || !this.identity) throw new HttpError(404, 'This signer has no identity check', 'not_found');
    if (r.id_verified_at) return `${this.baseUrl}/sign/${encodeURIComponent(token)}`;
    if (r.id_failures >= 3) throw new HttpError(429, 'Your identity could not be confirmed after three tries. Please ask the sender.', 'locked');
    const reference = randomBytes(32).toString('base64url');
    this.db.prepare('UPDATE recipients SET id_ref_hash = ?, id_ref_until = ? WHERE id = ?').run(sha256Hex(reference), new Date(Date.now() + 1800000).toISOString(), r.id);
    const url = await startIdentityCheck(this.identity, { reference, name: r.name, email: r.email, callbackUrl: `${this.baseUrl}/v1/identity/result`, returnUrl: `${this.baseUrl}/sign/${encodeURIComponent(token)}` });
    this.event(e.id, r.email, 'identity_started', ip, { provider: this.identity.name ?? new URL(this.identity.url).host });
    return url;
  }

  /** The service's answer, already checked for its signature. Each reference is answered once. */
  finishIdentity(result: IdentityResult, ip: string): { verified: boolean } {
    const r = this.db.prepare('SELECT * FROM recipients WHERE id_ref_hash = ?').get(sha256Hex(result.reference)) as RecipientRow | undefined;
    if (!r || !r.id_ref_until || Date.parse(r.id_ref_until) < Date.now()) throw new HttpError(404, 'No check is waiting for that reference', 'not_found');
    const provider = this.identity?.name ?? (this.identity ? new URL(this.identity.url).host : 'identity service');
    const sameName = !result.name || namesAgree(r.name, result.name);
    const verified = result.verified && sameName;
    if (verified) {
      this.db.prepare('UPDATE recipients SET id_ref_hash = NULL, id_ref_until = NULL, id_verified_at = ? WHERE id = ?').run(nowIso(), r.id);
      this.event(r.envelope_id, r.email, 'identity_verified', ip, { provider, method: result.method, name: result.name });
    } else {
      this.db.prepare('UPDATE recipients SET id_ref_hash = NULL, id_ref_until = NULL, id_failures = id_failures + 1 WHERE id = ?').run(r.id);
      this.event(r.envelope_id, r.email, 'identity_failed', ip, { provider, method: result.method, name: result.name, reason: sameName ? (result.reason ?? 'not confirmed') : `the name found, ${result.name}, is not the signer's` });
    }
    return { verified };
  }

  /** A code sent by text message, good for as long as it takes to read and sign. A new one goes only when the last has run out. */
  private requireTextedCode(r: RecipientRow, e: EnvelopeRow, code: string | undefined): void {
    const tried = this.wrongCodes.get(r.id);
    if (tried && tried.until > Date.now()) throw new HttpError(429, 'Too many wrong codes. Please try again later.', 'locked');
    const live = !!r.sms_hash && !!r.sms_until && Date.parse(r.sms_until) > Date.now();
    if (live && code && checkPassword(code, r.sms_hash!)) {
      this.wrongCodes.delete(r.id);
      return;
    }
    if (code && live) {
      const count = (tried?.count ?? 0) + 1;
      this.wrongCodes.set(r.id, { count, until: count >= 5 ? Date.now() + 900000 : 0 });
      if (count >= 5) this.audit.append(r.email, 'envelope.locked', e.id, { wrongCodes: count });
      throw new HttpError(403, 'The code is wrong', 'bad_access_code');
    }
    const ending = r.phone!.slice(-4);
    if (!live) {
      const fresh = String(randomInt(0, 1000000)).padStart(6, '0');
      this.db.prepare('UPDATE recipients SET sms_hash = ?, sms_until = ? WHERE id = ?').run(hashPassword(fresh), new Date(Date.now() + 1800000).toISOString(), r.id);
      this.event(e.id, 'system', 'code_sent', null, { email: r.email, ending });
      void this.sendText!(r.phone!, `Your code to sign "${e.name}" is ${fresh}. It works for 30 minutes.`).catch((err: Error) => this.audit.append('system', 'sms.failed', e.id, { ending, error: err.message }));
    }
    throw new HttpError(403, `We sent a code by text message to the number ending ${ending}`, 'bad_access_code');
  }

  open(token: string, ip: string, accessCode?: string): Record<string, unknown> {
    const { r, e } = this.byToken(token);
    this.requireOpen(r, e, accessCode);
    this.event(e.id, r.email, 'viewed', ip);
    const brand = e.branding ? (JSON.parse(e.branding) as Branding) : {};
    return { envelope: e.name, message: e.message, signer: { name: r.name, email: r.email }, fields: this.fieldsFor(e, r), consent: brand.consentText ?? CONSENT, branding: brand };
  }

  /** What open gives, for the signing page after the first view: it records no new view. */
  details(token: string, accessCode?: string): Record<string, unknown> {
    const { r, e } = this.byToken(token);
    this.requireOpen(r, e, accessCode);
    const brand = e.branding ? (JSON.parse(e.branding) as Branding) : {};
    return { envelope: e.name, message: e.message, signer: { name: r.name, email: r.email }, fields: this.fieldsFor(e, r), consent: brand.consentText ?? CONSENT, branding: brand };
  }

  /**
   * This person's fields, with conditions that go by what someone else filled in already settled, since they cannot change
   * now. Conditions on this person's own fields are left for the page and for signing to work out.
   */
  private fieldsFor(e: EnvelopeRow, r: RecipientRow): SignField[] {
    const own = JSON.parse(r.fields) as SignField[];
    const mine = new Set(own.map((f) => f.name).filter(Boolean));
    const others = this.valuesByName(e, r);
    return own.filter((f) => !f.when || mine.has(f.when.field) || tagConditionMet(f.when, (n) => others.get(n))).map((f) => (f.when && !mine.has(f.when.field) ? { ...f, when: undefined } : f));
  }

  /** What the other people in this envelope entered, by the names their fields go by. */
  private valuesByName(e: EnvelopeRow, r: RecipientRow): Map<string, string | boolean> {
    const known = new Map<string, string | boolean>();
    for (const other of this.recipients(e.id)) {
      if (other.id === r.id || !other.values_json) continue;
      const values = JSON.parse(other.values_json) as Record<string, string | boolean>;
      for (const f of JSON.parse(other.fields) as SignField[]) if (f.name && values[f.id] !== undefined) known.set(f.name, values[f.id]);
    }
    return known;
  }

  /** The name of the envelope behind a link, shown when asking for its access code. */
  titleOf(token: string): string {
    return this.byToken(token).e.name;
  }

  document(token: string, accessCode?: string): Uint8Array {
    const { r, e } = this.byToken(token);
    this.requireOpen(r, e, accessCode);
    return this.blobs.get(e.working_blob);
  }

  decline(token: string, ip: string, reason: string, accessCode?: string): void {
    const { r, e } = this.byToken(token);
    this.requireOpen(r, e, accessCode);
    this.db.prepare("UPDATE recipients SET status = 'declined' WHERE id = ?").run(r.id);
    this.db.prepare("UPDATE envelopes SET status = 'declined' WHERE id = ?").run(e.id);
    this.event(e.id, r.email, 'declined', ip, { reason });
    this.audit.append(r.email, 'envelope.declined', e.id, { reason }, ip);
    const sender = this.db.prepare('SELECT email FROM users WHERE id = ?').get(e.sender_id) as { email: string } | undefined;
    if (sender) this.mail(sender.email, `${r.name} declined ${e.name}`, `${r.name} declined to sign.\n\nReason: ${reason || 'none given'}\n`);
  }

  /** Applies one person's signature. When the last person signs, the document is sealed. */
  async complete(token: string, ip: string, ua: string, input: { consent?: boolean; values?: Record<string, string | boolean>; typedName?: string; signatureImage?: string; accessCode?: string }): Promise<{ finished: boolean; next: Array<{ email: string; url: string }>; payToken?: string; amount?: string }> {
    const { r, e } = this.byToken(token);
    this.requireOpen(r, e, input.accessCode);
    if (!input.consent) throw new HttpError(400, 'Consent to sign electronically is required', 'no_consent');
    const earlier = this.recipients(e.id).filter((x) => x.step < r.step && x.status !== 'signed');
    if (earlier.length) throw new HttpError(409, 'Someone earlier in the signing order has not signed yet', 'not_your_turn');
    const fields = this.fieldsFor(e, r);
    const doc = PdfDocument.load(this.blobs.get(e.working_blob));
    // What this person's own fields hold, for the conditions that go by them.
    const answers = new Map<string, string | boolean>();
    for (const f of fields) if (f.name && input.values?.[f.id] !== undefined) answers.set(f.name, input.values[f.id]);
    const image = input.signatureImage ? Buffer.from(input.signatureImage, 'base64') : null;
    if (image) {
      if (image.length > 2 * 1048576) throw new HttpError(413, 'The signature image is too large', 'too_large');
      if (!sniffImage(new Uint8Array(image))) throw new HttpError(400, 'The signature image could not be read', 'bad_image');
    }
    const typed = (input.typedName ?? r.name).trim();
    const initials = typed.split(/\s+/).map((w) => w[0]).join('').toUpperCase();
    const recorded: Record<string, string | boolean> = {};
    for (const f of fields) {
      // A field its condition hides is not asked for, and leaves no mark.
      if (f.when && !tagConditionMet(f.when, (n) => answers.get(n))) {
        recorded[f.id] = '';
        continue;
      }
      const provided = input.values?.[f.id];
      const page = f.page - 1;
      const size = pagesOf(doc).mediaBox(pagesOf(doc).page(page).dict);
      const h = f.rect.y1 - f.rect.y0;
      const place = { anchor: 'bottom-left' as const, offsetX: f.rect.x0 - size.x0, offsetY: f.rect.y0 - size.y0 };
      switch (f.kind) {
        case 'signature':
          if (image) stampImage(doc, page, { image: new Uint8Array(image), width: f.rect.x1 - f.rect.x0, height: h, ...place });
          else stampText(doc, page, { text: typed, fontSize: Math.min(h * 0.6, 22), fontFamily: 'Times-Italic', ...place, offsetY: place.offsetY + h * 0.2 });
          recorded[f.id] = image ? '(drawn)' : typed;
          break;
        case 'initials':
          stampText(doc, page, { text: initials, fontSize: Math.min(h * 0.6, 18), fontFamily: 'Times-Italic', ...place, offsetY: place.offsetY + h * 0.2 });
          recorded[f.id] = initials;
          break;
        case 'date': {
          const when = formatTagDate(new Date(), f.dateFormat);
          stampText(doc, page, { text: when, fontSize: Math.min(h * 0.6, 11), ...place, offsetY: place.offsetY + h * 0.2 });
          recorded[f.id] = when;
          break;
        }
        case 'text': {
          const text = String(provided ?? '').trim();
          if (!text && f.required) throw new HttpError(400, `"${f.label ?? 'A text field'}" is required`, 'missing_field');
          const wrong = f.validate ? checkTagValue(f.validate, text) : null;
          if (wrong) throw new HttpError(400, `"${f.label ?? 'A text field'}": ${wrong}`, 'bad_field');
          if (text) stampText(doc, page, { text, fontSize: Math.min(h * 0.6, 11), ...place, offsetY: place.offsetY + h * 0.2 });
          recorded[f.id] = text;
          break;
        }
        case 'checkbox': {
          const checked = provided === true || provided === 'true';
          if (!checked && f.required) throw new HttpError(400, `"${f.label ?? 'A check box'}" must be checked`, 'missing_field');
          if (checked) stampText(doc, page, { text: 'X', fontSize: Math.min(h * 0.8, 12), ...place, offsetY: place.offsetY + h * 0.1 });
          recorded[f.id] = checked;
          break;
        }
      }
    }
    const working = this.blobs.put(saveDocument(doc));
    const at = nowIso();
    this.db.prepare("UPDATE recipients SET status = 'signed', signed_at = ?, values_json = ?, token_hash = NULL WHERE id = ?").run(at, JSON.stringify(recorded), r.id);
    this.db.prepare('UPDATE envelopes SET working_blob = ? WHERE id = ?').run(working, e.id);
    this.event(e.id, r.email, 'signed', ip, { name: typed, userAgent: ua, drawn: !!image, consent: true });
    this.audit.append(r.email, 'envelope.signed', e.id, { name: typed }, ip);
    const fresh = this.get(e.id);
    if (this.recipients(e.id).every((x) => x.status === 'signed')) {
      await this.finish(fresh);
      return { finished: true, next: [], payToken: this.invitePayment(fresh, r), amount: this.paymentOf(fresh) ? describeAmount(this.paymentOf(fresh)!) : undefined };
    }
    return { finished: false, next: this.inviteNextStep(fresh) };
  }

  /** Adds the audit report, then applies a certified, timestamped seal so that any later change shows. */
  private async finish(e: EnvelopeRow): Promise<void> {
    const original = this.blobs.get(e.original_blob);
    const people = this.recipients(e.id);
    this.event(e.id, 'system', 'completed');
    const brand = e.branding ? (JSON.parse(e.branding) as Branding) : {};
    const events = this.events(e.id) as Array<{ at: string; actor: string; event: string; ip: string | null; detail: string | null }>;
    const md = [
      `# ${brand.company ? `${brand.company} ` : ''}Signature audit report`, '',
      `**Document:** ${e.name}`, '', `**Envelope:** ${e.id}`, '', `**Original SHA-256:** ${sha256Hex(original)}`, '', `**Completed:** ${nowIso()}`, '',
      '## Signers', '',
      ...people.map((p) => `- ${p.name} <${p.email}>, step ${p.step}, signed ${p.signed_at}`), '',
      '## Events', '',
      ...events.map((v) => `- ${v.at}: ${v.event} by ${v.actor}${v.ip ? ` from ${v.ip}` : ''}${identityNote(v.event, v.detail)}`),
    ].join('\n');
    const doc = PdfDocument.load(this.blobs.get(e.working_blob));
    const report = PdfDocument.load(saveDocument(markdownToPdf(md)));
    insertPages(doc, report, pagesOf(doc).count);
    const body = saveDocument(doc);
    const { signer } = await this.seal.identity();
    const sealed = await signPdf(body, { signer, fieldName: 'FolioSeal', reason: 'Signature envelope completed', location: this.baseUrl, certify: 1, timestamp: ((imprint: Uint8Array, alg: string) => this.seal.timestamp(imprint, alg)) as never, signerName: brand.company ?? 'Folio Document Seal' });
    const finalBlob = this.blobs.put(sealed);
    this.db.prepare("UPDATE envelopes SET status = 'completed', final_blob = ?, completed_at = ? WHERE id = ?").run(finalBlob, nowIso(), e.id);
    this.audit.append('system', 'envelope.completed', e.id, { finalHash: sha256Hex(sealed) });
    const sender = this.db.prepare('SELECT email FROM users WHERE id = ?').get(e.sender_id) as { email: string } | undefined;
    for (const to of new Set([sender?.email, ...people.map((p) => p.email)].filter(Boolean) as string[])) this.mail(to, `Completed: ${e.name}`, `All parties have signed ${e.name}. The sealed document is available from the sender.\n`);
  }

  void(id: string, actor: string, reason: string): void {
    const e = this.get(id);
    if (e.status !== 'out' && e.status !== 'draft') throw new HttpError(409, `This envelope is already ${e.status}`, 'bad_state');
    this.db.prepare("UPDATE envelopes SET status = 'voided' WHERE id = ?").run(id);
    this.db.prepare('UPDATE recipients SET token_hash = NULL WHERE envelope_id = ?').run(id);
    this.event(id, actor, 'voided', null, { reason });
    this.audit.append(actor, 'envelope.voided', id, { reason });
  }

  remind(id: string, actor: string): number {
    const e = this.get(id);
    if (e.status !== 'out') throw new HttpError(409, `This envelope is ${e.status}`, 'bad_state');
    const invited = this.recipients(id).filter((r) => r.status === 'invited');
    // Links are stored only as hashes, so a reminder issues a fresh link and retires the old one.
    for (const r of invited) {
      const token = `es_${randomBytes(32).toString('base64url')}`;
      this.db.prepare('UPDATE recipients SET token_hash = ? WHERE id = ?').run(sha256Hex(token), r.id);
      this.mail(r.email, `Reminder: please sign ${e.name}`, `${r.name},\n\nThis document is still waiting for your signature.\n\nOpen the document: ${this.baseUrl}/sign/${token}\n`);
    }
    this.event(id, actor, 'reminded', null, { count: invited.length });
    return invited.length;
  }

  /** Send in bulk: one envelope per row, each with its own signer. */
  bulk(o: { senderId: string; name: string; document: Uint8Array; rows: Array<Record<string, string>>; fields?: RecipientInput['fields']; message?: string; branding?: Branding }): { bulkId: string; envelopes: Array<{ id: string; email: string; url?: string }>; errors: Array<{ row: number; error: string }> } {
    const bulkId = newId();
    const envelopes: Array<{ id: string; email: string; url?: string }> = [];
    const errors: Array<{ row: number; error: string }> = [];
    o.rows.forEach((row, i) => {
      try {
        const email = row.email ?? row.Email;
        const name = row.name ?? row.Name ?? email;
        const e = this.create({ senderId: o.senderId, name: `${o.name} - ${name}`, document: o.document, recipients: [{ name, email, fields: o.fields }], message: (o.message ?? '').replace(/\{\{(\w+)\}\}/g, (_m, k: string) => row[k] ?? ''), branding: o.branding, bulkId });
        const { links } = this.send(e.id, o.senderId);
        envelopes.push({ id: e.id, email, url: links[0]?.url });
      } catch (err) {
        errors.push({ row: i + 1, error: (err as Error).message });
      }
    });
    return { bulkId, envelopes, errors };
  }

  finalDocument(id: string): Uint8Array {
    const e = this.get(id);
    if (!e.final_blob) throw new HttpError(409, 'This envelope is not finished yet', 'not_finished');
    return this.blobs.get(e.final_blob);
  }
}

/** What an identity check found, for the audit report: how, by whom, and under what name. */
function identityNote(event: string, detail: string | null): string {
  if (!detail || !event.startsWith('identity_')) return '';
  const d = JSON.parse(detail) as { provider?: string; method?: string; name?: string; reason?: string };
  return ` (${[d.method, d.provider && `by ${d.provider}`, d.name && `as ${d.name}`, d.reason].filter(Boolean).join(', ')})`;
}
