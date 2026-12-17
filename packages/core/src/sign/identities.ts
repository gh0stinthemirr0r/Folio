// Trusted identities a person already has elsewhere, brought in as certificates. Acrobat keeps them in its own address
// book (addressbook.acrodata, in PDF syntax) and exports them as .fdf, .cer, .p7c and security settings files; other
// programs give .cer, .crt, .pem, .p7b. The layouts of Acrobat's own files are not published, so nothing here depends on
// them: every certificate the file holds is found wherever it is, in a string, a stream, base64 text or plain DER, and
// each is checked to be a whole certificate before it is offered.
//
// Adobe's Approved Trust List is Adobe's, for Adobe's software only, by Adobe's statement, so an identity a file marks
// as having come from it, or from the EU's list, is left out: the EU's list can be imported directly from the EU.
import { decompressSync } from 'fflate';
import { parseCertificate, X509Certificate } from './x509';
import { parseSignedData } from './cms';
import { sha256 } from '../crypto/primitives';

export interface FoundIdentity {
  der: Uint8Array;
  subject: string;
  issuer: string;
  sha256: string;
  notBefore: string;
  notAfter: string;
  /** A certificate authority's certificate, which vouches for others. */
  ca: boolean;
  selfSigned: boolean;
}

export interface IdentityHarvest {
  identities: FoundIdentity[];
  /** Certificates found and left out, with why. */
  skipped: Array<{ subject: string; reason: string }>;
  format: string;
}

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const latin = (b: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768));
  return s;
};

function tryCert(der: Uint8Array): X509Certificate | null {
  try {
    const c = parseCertificate(der);
    return c.subjectDN ? c : null;
  } catch {
    return null;
  }
}

/** The length of a DER element starting here, or -1. */
function derLength(b: Uint8Array, at: number): number {
  if (b[at] !== 0x30) return -1;
  const first = b[at + 1];
  if (first === undefined) return -1;
  if (first < 0x80) return 2 + first;
  const n = first & 0x7f;
  if (n < 1 || n > 4 || at + 2 + n > b.length) return -1;
  let len = 0;
  for (let k = 0; k < n; k++) len = len * 256 + b[at + 2 + k];
  return 2 + n + len;
}

/** Certificates lying as plain DER in a run of bytes, with where each starts. */
function scanDer(b: Uint8Array, out: Array<{ der: Uint8Array; at: number }>): void {
  for (let i = 0; i + 4 < b.length; i++) {
    if (b[i] !== 0x30 || b[i + 1] !== 0x82) continue;
    const len = derLength(b, i);
    if (len < 256 || len > 20000 || i + len > b.length) continue;
    // A certificate begins with a sequence holding a sequence (the TBS part).
    if (b[i + 4] !== 0x30) continue;
    const slice = b.subarray(i, i + len);
    if (tryCert(slice)) {
      out.push({ der: slice, at: i });
      i += len - 1;
    }
  }
}

function fromBase64(text: string): Uint8Array | null {
  try {
    const clean = text.replace(/[^A-Za-z0-9+/=]/g, '');
    if (clean.length < 340) return null;
    const bin = atob(clean.slice(0, clean.length - (clean.length % 4)));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** PDF literal string bytes, with its escapes undone. */
function literal(s: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c !== 0x5c) {
      out.push(c & 0xff);
      continue;
    }
    const n = s[++i];
    if (n === undefined) break;
    const map: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 };
    if (n in map) out.push(map[n]);
    else if (/[0-7]/.test(n)) {
      let oct = n;
      while (oct.length < 3 && /[0-7]/.test(s[i + 1] ?? '')) oct += s[++i];
      out.push(parseInt(oct, 8) & 0xff);
    } else if (n === '\r' || n === '\n') {
      if (n === '\r' && s[i + 1] === '\n') i++;
    } else out.push(n.charCodeAt(0) & 0xff);
  }
  return Uint8Array.from(out);
}

/** A run of bytes that could hold certificates, and the text around where it lies in the file, by offset within it. */
interface Piece {
  data: Uint8Array;
  context: (at: number) => string;
}

/** Everything in a file that could hold a certificate: the bytes themselves, strings, streams (inflated where compressed) and base64 runs. */
function pieces(bytes: Uint8Array): Piece[] {
  const text = latin(bytes);
  const around = (at: number): string => text.slice(Math.max(0, at - 600), Math.min(text.length, at + 200));
  const fixed = (at: number) => (): string => around(at);
  // The file itself, where plain DER is placed by its offset.
  const out: Piece[] = [{ data: bytes, context: around }];
  // Hex strings.
  for (const m of text.matchAll(/<([0-9A-Fa-f\s]{500,})>/g)) {
    const h = m[1].replace(/\s+/g, '');
    const b = new Uint8Array(h.length >> 1);
    for (let i = 0; i < b.length; i++) b[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
    out.push({ data: b, context: fixed(m.index ?? 0) });
  }
  // Literal strings long enough to be certificates, balanced the simple way.
  for (const m of text.matchAll(/\((0\\202|0\x82)([\s\S]{250,20000}?)\)\s*(?=\/|>>|\])/g)) out.push({ data: literal(m[1] + m[2]), context: fixed(m.index ?? 0) });
  // Streams, inflated. A stream kept plain is already read with the file itself.
  for (const m of text.matchAll(/stream\r?\n/g)) {
    const start = (m.index ?? 0) + m[0].length;
    const end = text.indexOf('endstream', start);
    if (end < 0) continue;
    // The end of line before endstream is not part of the data.
    let stop = end;
    while (stop > start && (bytes[stop - 1] === 0x0a || bytes[stop - 1] === 0x0d)) stop--;
    const raw = bytes.subarray(start, stop);
    let data: Uint8Array | undefined;
    try {
      // Flate streams are zlib-wrapped; decompressSync tells zlib, gzip and bare deflate apart.
      data = decompressSync(raw);
    } catch {
      data = undefined;
    }
    if (!data?.length) continue;
    const where = m.index ?? 0;
    out.push({ data, context: fixed(where) });
    const inner = latin(data);
    for (const b of inner.matchAll(/[A-Za-z0-9+/=\s]{340,}/g)) {
      const decoded = fromBase64(b[0]);
      const at = b.index ?? 0;
      if (decoded) out.push({ data: decoded, context: () => `${around(where)} ${inner.slice(Math.max(0, at - 400), at + 50)}` });
    }
  }
  // Base64 in the file itself, as in XML settings and PEM.
  for (const m of text.matchAll(/[A-Za-z0-9+/=\r\n]{340,}/g)) {
    const decoded = fromBase64(m[0]);
    if (decoded) out.push({ data: decoded, context: fixed(m.index ?? 0) });
  }
  return out;
}

/** Marks that an identity came from a list Folio leaves out: Adobe's own, or the EU's, which is imported from the EU. */
const FROM_LIST = /Adobe Approved Trust List|\bAATL\b|tl12\.acrobatsecuritysettings|trustlist\.adobe\.com|\bEUTL\b|European Union Trusted Lists/i;

/** The certificates a file of trusted identities holds, as Acrobat or another program wrote it. */
export async function harvestIdentities(bytes: Uint8Array, name = ''): Promise<IdentityHarvest> {
  const found: Array<{ der: Uint8Array; context: string }> = [];
  let format = 'unknown';
  const head = latin(bytes.subarray(0, 64));
  if (/-----BEGIN /.test(latin(bytes.subarray(0, Math.min(bytes.length, 4096))))) format = 'PEM';
  else if (/^%FDF/.test(head)) format = 'FDF';
  else if (/^%PDF|^%ADF|\d+ 0 obj/.test(head) || /\.acrodata$/i.test(name)) format = 'Acrobat address book';
  else if (/^<\?xml|^\s*</.test(head)) format = 'XML';
  else if (bytes[0] === 0x30) format = 'DER';
  // A PKCS#7 bundle, as .p7b and .p7c files are.
  if (bytes[0] === 0x30) {
    try {
      const sd = parseSignedData(bytes);
      if (sd.certificates.length) {
        format = 'PKCS#7';
        for (const c of sd.certificates) found.push({ der: c.raw, context: '' });
      }
    } catch {
      // Not a bundle.
    }
    if (!found.length && tryCert(bytes)) found.push({ der: bytes, context: '' });
  }
  if (!found.length) {
    for (const piece of pieces(bytes)) {
      const hits: Array<{ der: Uint8Array; at: number }> = [];
      if (tryCert(piece.data)) hits.push({ der: piece.data, at: 0 });
      else scanDer(piece.data, hits);
      for (const h of hits) found.push({ der: h.der, context: piece.context(h.at) });
    }
  }
  // One certificate can turn up more than once: it is left out if any place it was found marks it as from a list.
  const byDigest = new Map<string, { der: Uint8Array; cert: X509Certificate; marked: boolean }>();
  for (const f of found) {
    const digest = hex(sha256(f.der));
    const known = byDigest.get(digest);
    if (known) {
      known.marked ||= FROM_LIST.test(f.context);
      continue;
    }
    const cert = tryCert(f.der);
    if (cert) byDigest.set(digest, { der: f.der, cert, marked: FROM_LIST.test(f.context) });
  }
  const identities: FoundIdentity[] = [];
  const skipped: IdentityHarvest['skipped'] = [];
  for (const [digest, { der, cert, marked }] of byDigest) {
    const subject = cert.subject.CN ?? cert.subjectDN;
    if (marked) {
      skipped.push({ subject, reason: "It came from Adobe's Approved Trust List or the EU's list, which Folio does not take from another program." });
      continue;
    }
    identities.push({
      der: new Uint8Array(der),
      subject: cert.subjectDN,
      issuer: cert.issuerDN,
      sha256: digest,
      notBefore: cert.notBefore.toISOString(),
      notAfter: cert.notAfter.toISOString(),
      ca: !!cert.isCA,
      selfSigned: cert.subjectDN === cert.issuerDN,
    });
  }
  return { identities, skipped, format };
}

/** Certificates as a PEM bundle, which the command line takes with --trust. */
export function certificatesToPem(ders: Uint8Array[]): string {
  return ders
    .map((d) => {
      let b = '';
      for (let i = 0; i < d.length; i += 32768) b += String.fromCharCode(...d.subarray(i, i + 32768));
      const lines = btoa(b).match(/.{1,64}/g) ?? [];
      return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
    })
    .join('');
}
