/** ASN.1 DER reader and writer (X.690). */

export const TAG = {
  BOOLEAN: 0x01, INTEGER: 0x02, BIT_STRING: 0x03, OCTET_STRING: 0x04, NULL: 0x05, OID: 0x06, UTF8: 0x0c, PRINTABLE: 0x13, T61: 0x14, IA5: 0x16, UTC_TIME: 0x17, GEN_TIME: 0x18, BMP: 0x1e, SEQUENCE: 0x30, SET: 0x31,
} as const;

export interface Asn1 {
  tag: number;
  /** Value bytes. */
  value: Uint8Array;
  /** Whole element, tag and length included. */
  raw: Uint8Array;
  children?: Asn1[];
}

export function parseDer(b: Uint8Array, offset = 0): { node: Asn1; next: number } {
  let p = offset;
  if (p >= b.length) throw new Error('ASN.1: unexpected end of data');
  const tag = b[p++];
  let len = b[p++];
  let indefinite = false;
  if (len === 0x80) indefinite = true;
  else if (len & 0x80) {
    const n = len & 0x7f;
    if (n > 6) throw new Error('ASN.1: length too large');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + b[p++];
  }
  const constructed = !!(tag & 0x20);
  if (indefinite) {
    // BER indefinite lengths occur in the wild (CMS from some tokens): read until end-of-contents.
    const start = p;
    const children: Asn1[] = [];
    while (!(b[p] === 0 && b[p + 1] === 0)) {
      const c = parseDer(b, p);
      children.push(c.node);
      p = c.next;
      if (p >= b.length) throw new Error('ASN.1: unterminated indefinite length');
    }
    return { node: { tag, value: b.subarray(start, p), raw: b.subarray(offset, p + 2), children }, next: p + 2 };
  }
  if (p + len > b.length) throw new Error('ASN.1: length exceeds data');
  const value = b.subarray(p, p + len);
  const node: Asn1 = { tag, value, raw: b.subarray(offset, p + len) };
  if (constructed) {
    node.children = [];
    let q = p;
    const end = p + len;
    while (q < end) {
      const c = parseDer(b, q);
      node.children.push(c.node);
      q = c.next;
    }
  }
  return { node, next: p + len };
}

export const der = (b: Uint8Array): Asn1 => parseDer(b).node;

export function oidToString(v: Uint8Array): string {
  const parts: number[] = [];
  const first = v[0];
  parts.push(first < 80 ? Math.floor(first / 40) : 2, first < 80 ? first % 40 : first - 80);
  let n = 0;
  for (let i = 1; i < v.length; i++) {
    n = n * 128 + (v[i] & 0x7f);
    if (!(v[i] & 0x80)) {
      parts.push(n);
      n = 0;
    }
  }
  return parts.join('.');
}

export function oidOf(n: Asn1 | undefined): string {
  return n && n.tag === TAG.OID ? oidToString(n.value) : '';
}

export function encodeLength(n: number): Uint8Array {
  if (n < 0x80) return Uint8Array.of(n);
  const bytes: number[] = [];
  let v = n;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function tlv(tag: number, ...content: Uint8Array[]): Uint8Array {
  const body = concat(...content);
  return concat(Uint8Array.of(tag), encodeLength(body.length), body);
}

export const seq = (...c: Uint8Array[]): Uint8Array => tlv(TAG.SEQUENCE, ...c);
export const set = (...c: Uint8Array[]): Uint8Array => tlv(TAG.SET, ...c);
export const ctx = (n: number, ...c: Uint8Array[]): Uint8Array => tlv(0xa0 | n, ...c);
export const ctxPrim = (n: number, v: Uint8Array): Uint8Array => tlv(0x80 | n, v);
export const octets = (v: Uint8Array): Uint8Array => tlv(TAG.OCTET_STRING, v);
export const nullDer = (): Uint8Array => Uint8Array.of(0x05, 0x00);
export const utf8 = (s: string): Uint8Array => tlv(TAG.UTF8, new TextEncoder().encode(s));
export const printable = (s: string): Uint8Array => tlv(TAG.PRINTABLE, new TextEncoder().encode(s));
export const ia5 = (s: string): Uint8Array => tlv(TAG.IA5, new TextEncoder().encode(s));
export const bool = (v: boolean): Uint8Array => Uint8Array.of(0x01, 0x01, v ? 0xff : 0x00);
export const bitString = (v: Uint8Array, unused = 0): Uint8Array => tlv(TAG.BIT_STRING, Uint8Array.of(unused), v);

export function oid(s: string): Uint8Array {
  const parts = s.split('.').map(Number);
  const out: number[] = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    const stack = [v & 0x7f];
    v = Math.floor(v / 128);
    while (v > 0) {
      stack.unshift((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    out.push(...stack);
  }
  return tlv(TAG.OID, Uint8Array.from(out));
}

export function integer(v: number | bigint | Uint8Array): Uint8Array {
  let bytes: number[];
  if (v instanceof Uint8Array) {
    bytes = [...v];
    while (bytes.length > 1 && bytes[0] === 0 && !(bytes[1] & 0x80)) bytes.shift();
    if (bytes[0] & 0x80) bytes.unshift(0);
  } else {
    let n = BigInt(v);
    bytes = [];
    if (n === 0n) bytes = [0];
    while (n > 0n) {
      bytes.unshift(Number(n & 0xffn));
      n >>= 8n;
    }
    if (bytes[0] & 0x80) bytes.unshift(0);
  }
  return tlv(TAG.INTEGER, Uint8Array.from(bytes));
}

export function bytesToBigInt(b: Uint8Array): bigint {
  let v = 0n;
  for (const x of b) v = (v << 8n) | BigInt(x);
  return v;
}

export function bigIntToBytes(v: bigint, len?: number): Uint8Array {
  const out: number[] = [];
  let n = v;
  while (n > 0n) {
    out.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  if (len !== undefined) while (out.length < len) out.unshift(0);
  return Uint8Array.from(out);
}

export function parseTime(n: Asn1): Date {
  const s = new TextDecoder().decode(n.value);
  if (n.tag === TAG.UTC_TIME) {
    const y = parseInt(s.slice(0, 2), 10);
    const year = y >= 50 ? 1900 + y : 2000 + y;
    return new Date(Date.UTC(year, parseInt(s.slice(2, 4), 10) - 1, parseInt(s.slice(4, 6), 10), parseInt(s.slice(6, 8), 10), parseInt(s.slice(8, 10), 10), parseInt(s.slice(10, 12), 10) || 0));
  }
  return new Date(Date.UTC(parseInt(s.slice(0, 4), 10), parseInt(s.slice(4, 6), 10) - 1, parseInt(s.slice(6, 8), 10), parseInt(s.slice(8, 10), 10), parseInt(s.slice(10, 12), 10), parseInt(s.slice(12, 14), 10) || 0));
}

export function encodeUtcTime(d: Date): Uint8Array {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const s = `${pad(d.getUTCFullYear() % 100)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  return tlv(TAG.UTC_TIME, new TextEncoder().encode(s));
}

export function encodeGeneralizedTime(d: Date): Uint8Array {
  const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
  const s = `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  return tlv(TAG.GEN_TIME, new TextEncoder().encode(s));
}

export function stringValue(n: Asn1): string {
  if (n.tag === TAG.BMP) {
    let s = '';
    for (let i = 0; i + 1 < n.value.length; i += 2) s += String.fromCharCode((n.value[i] << 8) | n.value[i + 1]);
    return s;
  }
  if (n.tag === TAG.T61) {
    let s = '';
    for (const c of n.value) s += String.fromCharCode(c);
    return s;
  }
  return new TextDecoder().decode(n.value);
}

export function toPem(label: string, derBytes: Uint8Array): string {
  let bin = '';
  for (const b of derBytes) bin += String.fromCharCode(b);
  const b64 = btoa(bin);
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

export function fromPem(pem: string): Array<{ label: string; der: Uint8Array }> {
  const out: Array<{ label: string; der: Uint8Array }> = [];
  const re = /-----BEGIN ([^-]+)-----([\s\S]*?)-----END \1-----/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(pem))) {
    const bin = atob(m[2].replace(/\s+/g, ''));
    const b = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
    out.push({ label: m[1], der: b });
  }
  return out;
}
