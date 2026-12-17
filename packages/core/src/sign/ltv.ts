// Long-term validation: gathers everything a future verifier needs (certificate chains and
// revocation answers) and stores it in the document's security store, so that a signature can
// still be checked after its certificates expire and their responders disappear.
import { PdfDocument, indexOfBytes } from '../document';
import { PdfString, bytesToHex } from '../objects';
import { saveDocument } from '../writer';
import { X509Certificate, parseCertificate, verifyCertSignature } from './x509';
import { DigestAlg, digest, eqBytes, parseSignedData } from './cms';
import { DssData, addDocumentTimestamp, buildOcspRequest, readDss, writeDss } from './pades';
import { signatureFields } from './validate';

export interface LtvOptions {
  /** Network access is the host's: it decides what may be contacted, and how. */
  fetcher: (url: string, body?: Uint8Array, contentType?: string) => Promise<Uint8Array>;
  /** Intermediates and roots that the signature itself does not carry. */
  extraCertificates?: Uint8Array[];
  /** Adds a document timestamp over the result, giving PAdES B-LTA. */
  timestamp?: (imprint: Uint8Array, alg: DigestAlg) => Promise<Uint8Array>;
  password?: string;
}

export interface LtvOutcome {
  bytes: Uint8Array;
  signatures: number;
  certificates: number;
  ocsps: number;
  crls: number;
  /** Certificates for which no revocation answer could be found. Empty means LTV is complete. */
  missing: string[];
  complete: boolean;
}

const hexKey = (b: Uint8Array): string => bytesToHex(digest('SHA-1', b)).toUpperCase();

// id-pkix-ocsp-nocheck: an OCSP responder's own certificate does not need a revocation answer.
const OCSP_NOCHECK = Uint8Array.of(0x06, 0x09, 0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x30, 0x01, 0x05);
const containsOid = (haystack: Uint8Array, needle: Uint8Array): boolean => indexOfBytes(haystack, needle) >= 0;

function nameOf(c: X509Certificate): string {
  return c.subject.CN ?? c.subjectDN;
}

/** Embeds validation data for every signature in the file, as an incremental update. */
export async function enableLtv(bytes: Uint8Array, o: LtvOptions): Promise<LtvOutcome> {
  const doc = PdfDocument.load(bytes, { password: o.password });
  const pool: X509Certificate[] = [];
  const addCert = (c: X509Certificate): void => {
    if (!pool.some((p) => eqBytes(p.raw, c.raw))) pool.push(c);
  };
  for (const raw of o.extraCertificates ?? []) addCert(parseCertificate(raw));
  for (const raw of readDss(doc).certs) addCert(parseCertificate(raw));

  const issuerOf = async (cert: X509Certificate): Promise<X509Certificate | undefined> => {
    for (const c of pool) {
      if (eqBytes(c.subjectRaw, cert.issuerRaw) && (await verifyCertSignature(cert, c))) return c;
    }
    for (const url of cert.caIssuerUrls) {
      try {
        const c = parseCertificate(await o.fetcher(url));
        if (await verifyCertSignature(cert, c)) {
          addCert(c);
          return c;
        }
      } catch {
        /* try the next location */
      }
    }
    return undefined;
  };

  const out: DssData = { certs: [], ocsps: [], crls: [], vri: {} };
  const done = new Map<string, { ocsp?: Uint8Array; crl?: Uint8Array }>();
  const missing: string[] = [];

  const answerFor = async (cert: X509Certificate, issuer: X509Certificate): Promise<{ ocsp?: Uint8Array; crl?: Uint8Array } | null> => {
    const k = bytesToHex(cert.raw.subarray(-32));
    if (done.has(k)) return done.get(k)!;
    for (const url of cert.ocspUrls) {
      try {
        const r = await o.fetcher(url, buildOcspRequest(cert.serialBytes, issuer.subjectRaw, issuer.spki), 'application/ocsp-request');
        const answer = { ocsp: r };
        done.set(k, answer);
        return answer;
      } catch {
        /* try the next responder */
      }
    }
    for (const url of cert.crlUrls) {
      try {
        const answer = { crl: await o.fetcher(url) };
        done.set(k, answer);
        return answer;
      } catch {
        /* try the next distribution point */
      }
    }
    return null;
  };

  const collect = async (cms: Uint8Array, entry: { certs: Uint8Array[]; ocsps: Uint8Array[]; crls: Uint8Array[] }): Promise<void> => {
    const parsed = parseSignedData(cms);
    for (const c of parsed.certificates) addCert(c);
    let cert = parsed.signers[0]?.certificate;
    const seen = new Set<string>();
    while (cert && !seen.has(bytesToHex(cert.spki))) {
      seen.add(bytesToHex(cert.spki));
      entry.certs.push(cert.raw);
      if (eqBytes(cert.subjectRaw, cert.issuerRaw)) break;
      const issuer = await issuerOf(cert);
      if (!issuer) {
        missing.push(`${nameOf(cert)}: its issuer certificate could not be found`);
        break;
      }
      const answer = await answerFor(cert, issuer);
      if (answer?.ocsp) entry.ocsps.push(answer.ocsp);
      else if (answer?.crl) entry.crls.push(answer.crl);
      else if (!containsOid(cert.tbs, OCSP_NOCHECK)) missing.push(`${nameOf(cert)}: no revocation answer`);
      cert = issuer;
    }
    const token = parsed.signers[0]?.timestampToken;
    if (token) await collect(token, entry);
  };

  const fields = signatureFields(doc);
  let signatures = 0;
  for (const { sig } of fields) {
    const contents = doc.resolve(sig.get('Contents'));
    if (!(contents instanceof PdfString)) continue;
    signatures++;
    const entry = { certs: [] as Uint8Array[], ocsps: [] as Uint8Array[], crls: [] as Uint8Array[] };
    await collect(contents.bytes, entry);
    out.vri![hexKey(contents.bytes)] = entry;
    out.certs.push(...entry.certs);
    out.ocsps.push(...entry.ocsps);
    out.crls.push(...entry.crls);
  }
  const unique = (list: Uint8Array[]): Uint8Array[] => {
    const seen = new Set<string>();
    return list.filter((b) => {
      const k = hexKey(b);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };
  out.certs = unique(out.certs);
  out.ocsps = unique(out.ocsps);
  out.crls = unique(out.crls);
  writeDss(doc, out);
  let result = saveDocument(doc, { incremental: true });
  if (o.timestamp) result = await addDocumentTimestamp(result, o.timestamp, { password: o.password });
  return { bytes: result, signatures, certificates: out.certs.length, ocsps: out.ocsps.length, crls: out.crls.length, missing, complete: missing.length === 0 };
}

