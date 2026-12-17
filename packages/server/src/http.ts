// A small HTTP layer: routing, size-limited bodies, multipart parsing, and consistent errors.
import { IncomingMessage } from 'node:http';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code = 'error',
  ) {
    super(message);
  }
}

export interface UploadedFile {
  name: string;
  filename?: string;
  type?: string;
  data: Uint8Array;
}

export interface Form {
  fields: Record<string, string>;
  files: UploadedFile[];
}

export interface Reply {
  status?: number;
  json?: unknown;
  body?: Uint8Array | string;
  type?: string;
  headers?: Record<string, string>;
}

export class Ctx<U = unknown> {
  params: Record<string, string> = {};
  user: U | null = null;
  private cached: Uint8Array | null = null;

  constructor(
    readonly req: IncomingMessage,
    readonly url: URL,
    readonly maxBody: number,
    readonly trustProxy: boolean,
  ) {}

  get query(): URLSearchParams {
    return this.url.searchParams;
  }

  get ip(): string {
    const forwarded = this.trustProxy ? String(this.req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '';
    return forwarded || this.req.socket.remoteAddress || 'unknown';
  }

  header(name: string): string | undefined {
    const v = this.req.headers[name.toLowerCase()];
    return Array.isArray(v) ? v[0] : v;
  }

  async body(): Promise<Uint8Array> {
    if (this.cached) return this.cached;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of this.req) {
      size += (chunk as Buffer).length;
      if (size > this.maxBody) throw new HttpError(413, `The request is larger than the ${Math.round(this.maxBody / 1048576)} MB limit`, 'too_large');
      chunks.push(chunk as Buffer);
    }
    this.cached = new Uint8Array(Buffer.concat(chunks));
    return this.cached;
  }

  async json<T = Record<string, unknown>>(): Promise<T> {
    const raw = await this.body();
    if (!raw.length) return {} as T;
    try {
      return JSON.parse(new TextDecoder().decode(raw)) as T;
    } catch {
      throw new HttpError(400, 'The request body is not valid JSON', 'bad_json');
    }
  }

  async form(): Promise<Form> {
    const type = this.header('content-type') ?? '';
    const m = /multipart\/form-data;.*boundary=(?:"([^"]+)"|([^;]+))/i.exec(type);
    if (!m) throw new HttpError(415, 'Expected multipart/form-data', 'bad_type');
    return parseMultipart(await this.body(), m[1] ?? m[2]);
  }
}

export function parseMultipart(body: Uint8Array, boundary: string): Form {
  const buf = Buffer.from(body.buffer, body.byteOffset, body.length);
  const delim = Buffer.from(`--${boundary}`);
  const out: Form = { fields: {}, files: [] };
  let pos = buf.indexOf(delim);
  while (pos >= 0) {
    pos += delim.length;
    if (buf[pos] === 45 && buf[pos + 1] === 45) break;
    const headerEnd = buf.indexOf('\r\n\r\n', pos);
    if (headerEnd < 0) break;
    const head = buf.toString('utf8', pos, headerEnd);
    const next = buf.indexOf(delim, headerEnd + 4);
    if (next < 0) break;
    const data = body.subarray(headerEnd + 4, next - 2);
    const name = /name="([^"]*)"/i.exec(head)?.[1];
    const filename = /filename="([^"]*)"/i.exec(head)?.[1];
    const type = /content-type:\s*([^\r\n]+)/i.exec(head)?.[1];
    if (name !== undefined) {
      if (filename !== undefined) out.files.push({ name, filename, type, data });
      else out.fields[name] = new TextDecoder().decode(data);
    }
    pos = next;
  }
  return out;
}

export type Handler<U> = (c: Ctx<U>) => Promise<Reply | void> | Reply | void;

interface Route<U> {
  method: string;
  parts: string[];
  handler: Handler<U>;
}

export class Router<U> {
  private readonly routes: Route<U>[] = [];

  add(method: string, pattern: string, handler: Handler<U>): void {
    this.routes.push({ method, parts: pattern.split('/').filter(Boolean), handler });
  }
  get(p: string, h: Handler<U>): void {
    this.add('GET', p, h);
  }
  post(p: string, h: Handler<U>): void {
    this.add('POST', p, h);
  }
  put(p: string, h: Handler<U>): void {
    this.add('PUT', p, h);
  }
  patch(p: string, h: Handler<U>): void {
    this.add('PATCH', p, h);
  }
  delete(p: string, h: Handler<U>): void {
    this.add('DELETE', p, h);
  }

  match(method: string, path: string): { handler: Handler<U>; params: Record<string, string> } | 'wrong-method' | null {
    const parts = path.split('/').filter(Boolean);
    let pathMatched = false;
    for (const r of this.routes) {
      if (r.parts.length !== parts.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < parts.length; i++) {
        if (r.parts[i].startsWith(':')) {
          try {
            params[r.parts[i].slice(1)] = decodeURIComponent(parts[i]);
          } catch {
            ok = false;
            break;
          }
        } else if (r.parts[i] !== parts[i]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      pathMatched = true;
      if (r.method === method) return { handler: r.handler, params };
    }
    return pathMatched ? 'wrong-method' : null;
  }
}

/** A token bucket per key, for sign-in and public endpoints. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly perMinute: number,
    private readonly burst = perMinute,
  ) {}

  take(key: string): boolean {
    const now = Date.now();
    const b = this.buckets.get(key) ?? { tokens: this.burst, at: now };
    b.tokens = Math.min(this.burst, b.tokens + ((now - b.at) / 60000) * this.perMinute);
    b.at = now;
    if (this.buckets.size > 50000) this.buckets.clear();
    if (b.tokens < 1) {
      this.buckets.set(key, b);
      return false;
    }
    b.tokens -= 1;
    this.buckets.set(key, b);
    return true;
  }
}

export const escapeHtml = (s: unknown): string => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src blob:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
