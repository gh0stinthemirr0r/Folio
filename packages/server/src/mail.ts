// Sends the messages the server queues: signing links, review invitations and notices. Messages wait
// in the outbox and are retried, so a mail server being down delays them but does not lose them.
import { createHmac, randomBytes } from 'node:crypto';
import { connect as netConnect, Socket } from 'node:net';
import { connect as tlsConnect, TLSSocket } from 'node:tls';
import { DatabaseSync } from 'node:sqlite';

export interface MailConfig {
  /** The sender's address, as "Name <address>" or just the address. */
  from: string;
  smtp?: {
    host: string;
    port?: number;
    /** Connect with TLS from the start, usually port 465. Otherwise STARTTLS is used. */
    secure?: boolean;
    user?: string;
    password?: string;
    /** Allows sending without encryption. Only for a relay on a trusted network. */
    allowPlaintext?: boolean;
    /** Extra certificates to trust, in PEM form, for a private mail server. */
    ca?: string;
    /** Name to give in EHLO. */
    hostname?: string;
  };
  /** Posts each message as JSON instead, for mail services with an HTTP interface. */
  webhook?: { url: string; secret?: string };
}

export interface Attachment {
  name: string;
  mime: string;
  data: Uint8Array;
}

export interface Message {
  to: string;
  subject: string;
  body: string;
  attachment?: Attachment;
}

const ADDRESS = /^[^\s<>@,;:"\\]+@[^\s<>@,;:"\\]+$/;

const bareAddress = (v: string): string => /<([^>]+)>\s*$/.exec(v)?.[1] ?? v.trim();

/** Header values can come from document titles, so a line break in one must not start a new header. */
function headerText(v: string): string {
  const flat = v.replace(/[\r\n]+/g, ' ').trim();
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(flat)) return flat;
  return `=?UTF-8?B?${Buffer.from(flat, 'utf8').toString('base64')}?=`;
}

export function buildMessage(from: string, m: Message, now = new Date()): string {
  const to = bareAddress(m.to);
  if (/[\r\n]/.test(m.to) || !ADDRESS.test(to)) throw new Error(`${m.to} is not an email address`);
  const domain = bareAddress(from).split('@')[1] ?? 'folio.local';
  const base64 = (b: Uint8Array | string): string => Buffer.from(b as Uint8Array).toString('base64').replace(/(.{76})/g, '$1\r\n');
  const body = base64(Buffer.from(m.body, 'utf8'));
  const head = [`From: ${from.replace(/[\r\n]+/g, ' ')}`, `To: ${to}`, `Subject: ${headerText(m.subject)}`, `Date: ${now.toUTCString().replace('GMT', '+0000')}`, `Message-ID: <${randomBytes(12).toString('hex')}@${domain}>`, 'MIME-Version: 1.0'];
  const text = ['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64'];
  if (!m.attachment) return [...head, ...text, '', body, ''].join('\r\n');
  const boundary = `folio-${randomBytes(16).toString('hex')}`;
  // A file name comes from whoever named the document, so it stays inside its quotes.
  const name = headerText(m.attachment.name).replace(/["\\]/g, '_');
  const mime = /^[\w.+-]+\/[\w.+-]+$/.test(m.attachment.mime) ? m.attachment.mime : 'application/octet-stream';
  return [
    ...head,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    ...text,
    '',
    body,
    `--${boundary}`,
    `Content-Type: ${mime}; name="${name}"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename="${name}"`,
    '',
    base64(m.attachment.data),
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

class SmtpConnection {
  private buffer = '';
  private waiting: { ok: (lines: string[]) => void; no: (e: Error) => void } | null = null;
  private failure: Error | null = null;

  constructor(
    public socket: Socket | TLSSocket,
    private readonly timeoutMs: number,
  ) {
    this.watch(socket);
  }

  private watch(socket: Socket | TLSSocket): void {
    socket.setTimeout(this.timeoutMs, () => this.fail(new Error('The mail server stopped answering')));
    socket.on('data', (d: Buffer) => {
      this.buffer += d.toString('latin1');
      this.deliver();
    });
    socket.on('error', (e) => this.fail(e));
    socket.on('close', () => this.fail(new Error('The mail server closed the connection')));
  }

  private fail(e: Error): void {
    this.failure ??= e;
    this.waiting?.no(this.failure);
    this.waiting = null;
  }

  private deliver(): void {
    if (!this.waiting) return;
    const lines = this.buffer.split('\r\n');
    for (let i = 0; i < lines.length - 1; i++) {
      // The last line of a reply has a space after its code.
      if (/^\d{3} /.test(lines[i]) || /^\d{3}$/.test(lines[i])) {
        const reply = lines.slice(0, i + 1);
        this.buffer = lines.slice(i + 1).join('\r\n');
        const w = this.waiting;
        this.waiting = null;
        w.ok(reply);
        return;
      }
    }
  }

  reply(): Promise<string[]> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((ok, no) => {
      this.waiting = { ok, no };
      this.deliver();
    });
  }

  async expect(codes: number[], line?: string, hide = false): Promise<string[]> {
    if (line !== undefined) this.socket.write(`${line}\r\n`, 'latin1');
    const r = await this.reply();
    const code = Number(r.at(-1)!.slice(0, 3));
    if (!codes.includes(code)) throw new Error(`The mail server refused ${hide ? 'the sign-in' : (line ?? 'the connection').split(' ')[0]}: ${r.at(-1)}`);
    return r;
  }

  upgrade(options: { host: string; ca?: string }): Promise<void> {
    return new Promise((ok, no) => {
      const plain = this.socket;
      // Anything already received came unencrypted, so it must not pass for an encrypted reply.
      this.buffer = '';
      plain.removeAllListeners('data');
      plain.removeAllListeners('close');
      plain.removeAllListeners('error');
      const secure = tlsConnect({ socket: plain, servername: options.host, ca: options.ca, minVersion: 'TLSv1.2' }, () => ok());
      secure.once('error', no);
      this.socket = secure;
      this.watch(secure);
      secure.once('timeout', () => no(new Error('The mail server stopped answering during the encrypted handshake')));
    });
  }
}

/** Delivers one message over SMTP. Credentials and mail never cross the network unencrypted, unless allowPlaintext says so. */
export async function sendSmtp(config: MailConfig, m: Message, timeoutMs = 30000): Promise<void> {
  const s = config.smtp;
  if (!s) throw new Error('No SMTP server is configured');
  const data = buildMessage(config.from, m);
  const port = s.port ?? (s.secure ? 465 : 587);
  const socket = await new Promise<Socket | TLSSocket>((ok, no) => {
    const c: Socket | TLSSocket = s.secure ? tlsConnect({ host: s.host, port, servername: s.host, ca: s.ca, minVersion: 'TLSv1.2' }, () => ok(c)) : netConnect({ host: s.host, port }, () => ok(c));
    c.once('error', no);
    c.setTimeout(timeoutMs, () => no(new Error('The mail server could not be reached')));
  });
  const conn = new SmtpConnection(socket, timeoutMs);
  try {
    await conn.expect([220]);
    const name = s.hostname ?? 'folio.local';
    let ehlo = await conn.expect([250], `EHLO ${name}`);
    const offers = (word: string): boolean => ehlo.some((l) => l.slice(4).toUpperCase().startsWith(word));
    if (!s.secure) {
      if (offers('STARTTLS')) {
        await conn.expect([220], 'STARTTLS');
        await conn.upgrade({ host: s.host, ca: s.ca });
        ehlo = await conn.expect([250], `EHLO ${name}`);
      } else if (!s.allowPlaintext) throw new Error('The mail server does not offer encryption, so nothing was sent. An administrator can set allowPlaintext for a trusted relay.');
    }
    if (s.user) {
      const auth = ehlo.find((l) => l.slice(4).toUpperCase().startsWith('AUTH'))?.toUpperCase() ?? '';
      if (auth.includes('PLAIN')) await conn.expect([235], `AUTH PLAIN ${Buffer.from(`\0${s.user}\0${s.password ?? ''}`, 'utf8').toString('base64')}`, true);
      else if (auth.includes('LOGIN')) {
        await conn.expect([334], 'AUTH LOGIN', true);
        await conn.expect([334], Buffer.from(s.user, 'utf8').toString('base64'), true);
        await conn.expect([235], Buffer.from(s.password ?? '', 'utf8').toString('base64'), true);
      } else throw new Error('The mail server offers no sign-in method that Folio supports');
    }
    await conn.expect([250], `MAIL FROM:<${bareAddress(config.from)}>`);
    await conn.expect([250, 251], `RCPT TO:<${bareAddress(m.to)}>`);
    await conn.expect([354], 'DATA');
    // A line that starts with a dot gets a second one, so that it does not end the message early.
    conn.socket.write(`${data.replace(/^\./gm, '..')}\r\n.\r\n`, 'latin1');
    await conn.expect([250]);
    conn.socket.write('QUIT\r\n');
  } finally {
    conn.socket.destroy();
  }
}

export async function sendWebhook(config: MailConfig, m: Message): Promise<void> {
  const hook = config.webhook;
  if (!hook) throw new Error('No mail webhook is configured');
  const body = JSON.stringify({ from: config.from, to: m.to, subject: m.subject, text: m.body, attachments: m.attachment ? [{ name: m.attachment.name, type: m.attachment.mime, base64: Buffer.from(m.attachment.data).toString('base64') }] : undefined });
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (hook.secret) headers['X-Folio-Signature'] = createHmac('sha256', hook.secret).update(body).digest('hex');
  const res = await fetch(hook.url, { method: 'POST', headers, body, redirect: 'error' });
  if (!res.ok) throw new Error(`The mail webhook answered ${res.status}`);
}

const MAX_ATTEMPTS = 10;

/** Works through the outbox. Sent messages lose their text and any file, since they can hold a signing link or the document itself. */
export class MailQueue {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  sent = 0;
  failed = 0;

  constructor(
    private readonly db: DatabaseSync,
    private readonly config: MailConfig | undefined,
    private readonly deliver: (m: Message) => Promise<void> = (m) => (config?.webhook ? sendWebhook(config, m) : sendSmtp(config!, m)),
  ) {}

  start(everyMs = 5000): void {
    if (!this.config || this.timer) return;
    this.timer = setInterval(() => void this.drain(), everyMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Sends what is due. Returns how many went out. */
  async drain(now = Date.now()): Promise<number> {
    if (!this.config || this.running) return 0;
    this.running = true;
    let count = 0;
    try {
      const due = this.db.prepare('SELECT id, recipient, subject, body, attempts, attachment_name, attachment_type, attachment FROM outbox WHERE sent_at IS NULL AND attempts < ? AND (next_attempt IS NULL OR next_attempt <= ?) ORDER BY created_at LIMIT 50').all(MAX_ATTEMPTS, now) as Array<{ id: string; recipient: string; subject: string; body: string; attempts: number; attachment_name: string | null; attachment_type: string | null; attachment: Uint8Array | null }>;
      for (const m of due) {
        try {
          await this.deliver({ to: m.recipient, subject: m.subject, body: m.body, attachment: m.attachment ? { name: m.attachment_name ?? 'document.pdf', mime: m.attachment_type ?? 'application/pdf', data: new Uint8Array(m.attachment) } : undefined });
          this.db.prepare("UPDATE outbox SET sent_at = ?, body = '', attachment = NULL, error = NULL WHERE id = ?").run(new Date(now).toISOString(), m.id);
          this.sent++;
          count++;
        } catch (e) {
          const attempts = m.attempts + 1;
          // Waits grow from one minute to about eight hours.
          this.db.prepare('UPDATE outbox SET attempts = ?, next_attempt = ?, error = ? WHERE id = ?').run(attempts, now + 60000 * 2 ** (attempts - 1), String((e as Error).message).slice(0, 500), m.id);
          this.failed++;
        }
      }
    } finally {
      this.running = false;
    }
    return count;
  }
}
