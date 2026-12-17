import { PdfDocument } from '../document';
import { N, PdfDict, PdfString, concatBytes, isArr, isDict } from '../objects';
import { concat, ctx, der, integer, octets, oid, oidOf, seq, set, tlv } from '../sign/der';
import { rsaPkcs1Decrypt, rsaPkcs1Encrypt, eqBytes } from '../sign/cms';
import { OID, X509Certificate } from '../sign/x509';
import { aesCbcEncrypt, randomBytes, sha1, sha256 } from './primitives';
import { aesCbcDecrypt } from './primitives';
import { ALL_PERMISSIONS, Permissions, SecurityHandler, permissionsToFlags } from './security';

/** ISO 32000 §7.6.5: public-key ("certificate") security. Each recipient gets the seed wrapped to their key. */

export interface CertSecurityRecipient {
  certificate: X509Certificate;
  permissions?: Partial<Permissions>;
}

function envelope(seed: Uint8Array, perms: number, cert: X509Certificate): Uint8Array {
  const contentKey = randomBytes(32);
  const permBytes = Uint8Array.of(perms & 0xff, (perms >> 8) & 0xff, (perms >> 16) & 0xff, (perms >> 24) & 0xff);
  const plain = concat(seed, permBytes);
  const enc = aesCbcEncrypt(contentKey, plain);
  const iv = enc.subarray(0, 16);
  const body = enc.subarray(16);
  const wrapped = rsaPkcs1Encrypt(cert.spki, contentKey);
  const ri = seq(integer(0), seq(cert.issuerRaw, integer(cert.serialBytes)), seq(oid(OID.rsaEncryption), Uint8Array.of(5, 0)), octets(wrapped));
  const eci = seq(oid(OID.data), seq(oid(OID.aes256cbc), octets(iv)), tlv(0x80, body));
  return seq(oid(OID.envelopedData), ctx(0, seq(integer(0), set(ri), eci)));
}

/** Applies certificate security: on the next full save only listed recipients can open the file. */
export function applyCertificateSecurity(doc: PdfDocument, recipients: CertSecurityRecipient[]): void {
  const seed = randomBytes(20);
  const blobs = recipients.map((r) => {
    const flags = permissionsToFlags({ ...ALL_PERMISSIONS, ...r.permissions });
    return envelope(seed, flags, r.certificate);
  });
  const fileKey = sha256(concatBytes([seed, ...blobs]));
  const h = new SecurityHandler();
  h.filterName = 'Adobe.PubSec';
  h.subFilter = 'adbe.pkcs7.s5';
  h.version = 5;
  h.revision = 6;
  h.keyBytes = 32;
  h.stmCipher = 'aes256';
  h.strCipher = 'aes256';
  h.fileKey = fileKey;
  h.authenticatedAs = 'owner';
  h.rawDict = new PdfDict({
    Filter: N('Adobe.PubSec'),
    SubFilter: N('adbe.pkcs7.s5'),
    V: 5,
    Length: 256,
    CF: new PdfDict({
      DefaultCryptFilter: new PdfDict({
        CFM: N('AESV3'),
        Length: 32,
        Recipients: blobs.map((b) => PdfString.hexOf(b)),
      }),
    }),
    StmF: N('DefaultCryptFilter'),
    StrF: N('DefaultCryptFilter'),
  });
  doc.pendingSecurity = h;
}

export interface CertIdentity {
  certificate: X509Certificate;
  privateKeyPkcs8: Uint8Array;
}

/** Recovers the file key for a certificate-secured file. Returns false if this identity is not a recipient. */
export function openWithCertificate(handler: SecurityHandler, identity: CertIdentity, resolve: (o: unknown) => unknown): boolean {
  const d = handler.rawDict;
  if (!d) return false;
  const cf = resolve(d.get('CF'));
  let recipients = isDict(cf) ? resolve((resolve(cf.get('DefaultCryptFilter')) as PdfDict | undefined)?.get('Recipients')) : undefined;
  if (!recipients) recipients = resolve(d.get('Recipients'));
  if (!isArr(recipients)) return false;
  const blobs = recipients.map((r) => (resolve(r) as PdfString).bytes);
  for (const blob of blobs) {
    const ci = der(blob);
    if (oidOf(ci.children?.[0]) !== OID.envelopedData) continue;
    const ed = ci.children![1].children![0];
    const riSet = ed.children!.find((c) => c.tag === 0x31);
    const eci = ed.children!.find((c, i) => c.tag === 0x30 && i > 0);
    if (!riSet || !eci) continue;
    for (const ri of riSet.children ?? []) {
      const rid = ri.children![1];
      if (rid.tag !== 0x30) continue;
      const serial = rid.children![1].value;
      if (!eqBytes(rid.children![0].raw, identity.certificate.issuerRaw) || !eqBytes(trimInt(serial), trimInt(identity.certificate.serialBytes))) continue;
      const encKey = ri.children![3].value;
      const contentKey = rsaPkcs1Decrypt(identity.privateKeyPkcs8, encKey);
      const algo = eci.children![1];
      const iv = algo.children![1].value;
      const body = eci.children![2].value;
      const plain = aesCbcDecrypt(contentKey, concat(iv, body));
      const seed = plain.subarray(0, 20);
      const p = plain.subarray(20, 24);
      handler.P = p[0] | (p[1] << 8) | (p[2] << 16) | (p[3] << 24);
      const mat = concatBytes([seed, ...blobs]);
      handler.fileKey = handler.revision >= 5 || handler.version >= 5 ? sha256(mat) : sha1(mat).subarray(0, handler.keyBytes);
      handler.authenticatedAs = 'user';
      return true;
    }
  }
  return false;
}

const trimInt = (b: Uint8Array): Uint8Array => {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  return b.subarray(i);
};

