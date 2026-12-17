// Checking who a signer is, through a service that does it: a government ID held up to a camera, or questions only that person could
// answer. The person goes to the provider's own page, so what they show it never reaches this server. The server tells the provider who
// to expect, in a request it signs, and the provider says what it found in a message it signs back, with a secret the two share. The
// protocol is Folio's own and small, so that an adapter between it and any provider's API is a page of code.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { HttpError } from './http';

export interface IdentityConfig {
  /** Where the server asks the provider to start a check. */
  url: string;
  /** Shared with the provider, for signing in both directions. */
  secret: string;
  /** What signers are told the service is called. */
  name?: string;
}

const signatureOf = (secret: string, stamp: number, body: string | Uint8Array): string => createHmac('sha256', secret).update(`${stamp}.`).update(body).digest('hex');

/** Tells the provider who to expect, and gets back the page to send them to. Nothing about the person goes in an address. */
export async function startIdentityCheck(cfg: IdentityConfig, o: { reference: string; name: string; email: string; callbackUrl: string; returnUrl: string }, now = Date.now()): Promise<string> {
  const body = JSON.stringify({ reference: o.reference, person: { name: o.name, email: o.email }, callback: o.callbackUrl, return: o.returnUrl });
  const stamp = Math.floor(now / 1000);
  let res: Response;
  try {
    res = await fetch(cfg.url, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', 'Folio-Signature': `t=${stamp},v1=${signatureOf(cfg.secret, stamp, body)}` }, body });
  } catch (e) {
    throw new HttpError(502, `The identity service could not be reached: ${(e as Error).message}`, 'identity_service');
  }
  const data = (await res.json().catch(() => ({}))) as { url?: unknown; message?: unknown };
  if (!res.ok || typeof data.url !== 'string' || !/^https?:\/\//i.test(data.url)) throw new HttpError(502, `The identity service did not start a check: ${typeof data.message === 'string' ? data.message : res.status}`, 'identity_service');
  return data.url;
}

export interface IdentityResult {
  reference: string;
  verified: boolean;
  /** How, in the provider's words, such as government_id or knowledge. */
  method: string;
  /** The name the provider found, on an ID or in records. */
  name?: string;
  reason?: string;
}

/** Reads the provider's answer. Anyone can post to the address, so nothing is believed without a good signature on a recent message. */
export function readIdentityResult(cfg: IdentityConfig, raw: Uint8Array, header: string | undefined, now = Date.now()): IdentityResult {
  const refuse = (): never => {
    throw new HttpError(400, 'This message could not be verified', 'bad_signature');
  };
  const parts = new Map<string, string[]>();
  for (const piece of (header ?? '').split(',')) {
    const at = piece.indexOf('=');
    if (at > 0) parts.set(piece.slice(0, at).trim(), [...(parts.get(piece.slice(0, at).trim()) ?? []), piece.slice(at + 1).trim()]);
  }
  const stamp = Number(parts.get('t')?.[0]);
  if (!stamp || Math.abs(now / 1000 - stamp) > 300) refuse();
  const expected = Buffer.from(signatureOf(cfg.secret, stamp, raw), 'hex');
  if (!(parts.get('v1') ?? []).some((hex) => /^[0-9a-f]{64}$/i.test(hex) && timingSafeEqual(Buffer.from(hex, 'hex'), expected))) refuse();
  let body: { reference?: unknown; status?: unknown; method?: unknown; name?: unknown; reason?: unknown };
  try {
    body = JSON.parse(new TextDecoder().decode(raw)) as typeof body;
  } catch {
    return refuse();
  }
  if (typeof body.reference !== 'string' || !body.reference) refuse();
  return {
    reference: body.reference as string,
    verified: body.status === 'verified',
    method: typeof body.method === 'string' ? body.method.slice(0, 40) : 'unknown',
    name: typeof body.name === 'string' ? body.name.slice(0, 200) : undefined,
    reason: typeof body.reason === 'string' ? body.reason.slice(0, 200) : undefined,
  };
}

/**
 * Whether the name a provider found could be the person the sender named. Names are written many ways, so this asks only that they
 * share a word, such as a family name, once accents, case and punctuation are set aside. Both names go on the record either way.
 */
export function namesAgree(expected: string, found: string): boolean {
  const words = (s: string): Set<string> => new Set(s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1));
  const a = words(expected);
  return [...words(found)].some((w) => a.has(w));
}
