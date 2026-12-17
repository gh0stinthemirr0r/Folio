// Collecting a payment with a signature. People pay on the provider's own page, so card details never
// reach this server, and a payment counts only when the provider says so in a message signed with a
// secret that the server and the provider share. Stripe's API is what this speaks. Other providers
// would need their own version of these two functions.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { HttpError } from './http';

export interface PaymentConfig {
  provider: 'stripe';
  secretKey: string;
  webhookSecret: string;
  /** For tests. Defaults to Stripe's own address. */
  apiBase?: string;
}

export interface PaymentRequest {
  /** In the currency's smallest unit, such as cents. */
  amount: number;
  currency: string;
  description?: string;
}

export interface PaymentState extends PaymentRequest {
  status: 'due' | 'paid';
  session?: string;
  paidAt?: string;
  /** Who signed last, and so pays. */
  payer?: string;
}

/** What a sender asked for, or a refusal that says what is wrong with it. */
export function parsePaymentRequest(v: unknown): PaymentRequest {
  const p = (v ?? {}) as Partial<PaymentRequest>;
  if (typeof p.amount !== 'number' || !Number.isInteger(p.amount) || p.amount <= 0 || p.amount > 99_999_999) throw new HttpError(400, 'A payment needs an amount, in the smallest unit of its currency, such as cents', 'bad_payment');
  const currency = String(p.currency ?? '').toLowerCase();
  if (!/^[a-z]{3}$/.test(currency)) throw new HttpError(400, 'A payment needs a three-letter currency code, such as usd', 'bad_payment');
  return { amount: p.amount, currency, description: p.description ? String(p.description).slice(0, 200) : undefined };
}

export function describeAmount(p: PaymentRequest): string {
  // Most currencies have two decimal places. Those that do not are close enough for a sentence.
  const noDecimals = ['jpy', 'krw', 'vnd', 'clp', 'isk', 'huf'].includes(p.currency);
  return `${p.currency.toUpperCase()} ${noDecimals ? p.amount : (p.amount / 100).toFixed(2)}`;
}

export async function createCheckout(cfg: PaymentConfig, o: { envelopeId: string; title: string; payment: PaymentRequest; successUrl: string; cancelUrl: string; email?: string }): Promise<{ session: string; url: string }> {
  const form = new URLSearchParams({
    mode: 'payment',
    success_url: o.successUrl,
    cancel_url: o.cancelUrl,
    client_reference_id: o.envelopeId,
    'metadata[envelope]': o.envelopeId,
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': o.payment.currency,
    'line_items[0][price_data][unit_amount]': String(o.payment.amount),
    'line_items[0][price_data][product_data][name]': (o.payment.description ?? o.title).slice(0, 200) || 'Payment',
  });
  if (o.email) form.set('customer_email', o.email);
  const res = await fetch(`${cfg.apiBase ?? 'https://api.stripe.com'}/v1/checkout/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.secretKey}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form,
  });
  const body = (await res.json().catch(() => ({}))) as { id?: string; url?: string; error?: { message?: string } };
  if (!res.ok || !body.id || !body.url) throw new HttpError(502, `The payment service refused: ${body.error?.message ?? res.status}`, 'payment_service');
  return { session: body.id, url: body.url };
}

export interface PaymentEvent {
  type: string;
  envelopeId?: string;
  session?: string;
  paid: boolean;
  amount?: number;
  currency?: string;
}

/** Checks a message from the provider. Anyone can post to this address, so nothing is believed without the signature. */
export function readWebhook(cfg: PaymentConfig, raw: Uint8Array, header: string | undefined, now = Date.now()): PaymentEvent {
  const parts = new Map<string, string[]>();
  for (const piece of (header ?? '').split(',')) {
    const at = piece.indexOf('=');
    if (at > 0) parts.set(piece.slice(0, at).trim(), [...(parts.get(piece.slice(0, at).trim()) ?? []), piece.slice(at + 1).trim()]);
  }
  const stamp = Number(parts.get('t')?.[0]);
  const refuse = (): never => {
    throw new HttpError(400, 'This message could not be verified', 'bad_signature');
  };
  if (!stamp) refuse();
  // An old message played back is still correctly signed, so age counts too.
  if (Math.abs(now / 1000 - stamp) > 300) refuse();
  const expected = createHmac('sha256', cfg.webhookSecret).update(`${stamp}.`).update(raw).digest();
  const matches = (parts.get('v1') ?? []).some((hex) => {
    if (!/^[0-9a-f]{64}$/i.test(hex)) return false;
    return timingSafeEqual(Buffer.from(hex, 'hex'), expected);
  });
  if (!matches) refuse();
  const event = JSON.parse(new TextDecoder().decode(raw)) as { type?: string; data?: { object?: { id?: string; client_reference_id?: string; metadata?: { envelope?: string }; payment_status?: string; amount_total?: number; currency?: string } } };
  const o = event.data?.object ?? {};
  return { type: event.type ?? '', envelopeId: o.metadata?.envelope ?? o.client_reference_id, session: o.id, paid: event.type === 'checkout.session.completed' && o.payment_status === 'paid', amount: o.amount_total, currency: o.currency };
}
