import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PdfDocument, saveDocument, pagesOf, stampText, addField, setFieldValue, createAnnotation, getField, summarize,
  generateIdentity, parseCertificate, writePkcs12, parsePkcs12, WrongPasswordError, pfxSigner, signPdf, validateSignatures, signedRevision, docMdpLevel, addDocumentTimestamp, writeDss,
  issueTimestampToken, buildTimestampRequest, parseTimestampToken, SecurityHandler, applyCertificateSecurity, openWithCertificate, algorithmOfCert,
  der, signRaw, OID, toPem, Signer, DigitalIdentity, verifyCertSignature, X509Certificate, extractPageText, findText,
} from '@folio/core';
import { openPdf, pageText } from '../src/index';

const { seq, oid, integer, nullDer, ctx, bitString, encodeUtcTime } = der;

const sampleDoc = (): Uint8Array => {
  const d = PdfDocument.create();
  pagesOf(d).addPage();
  pagesOf(d).addPage();
  stampText(d, 0, { text: 'Proposal body text', fontSize: 14, anchor: 'top-left', offsetX: 72, offsetY: 72 });
  addField(d, { name: 'amount', type: 'text', pageIndex: 0, rect: { x0: 72, y0: 600, x1: 200, y1: 624 } });
  addField(d, { name: 'approver', type: 'signature', pageIndex: 1, rect: { x0: 72, y0: 100, x1: 300, y1: 160 } });
  return saveDocument(d);
};

async function makeSigner(alg: 'RSA-2048' | 'ECDSA-P256' | 'ECDSA-P384' = 'RSA-2048', cn = 'Jane Signer'): Promise<{ signer: Signer; cert: X509Certificate; pfx: Uint8Array; id: DigitalIdentity }> {
  const gen = await generateIdentity({ name: { commonName: cn, organization: 'Folio QA', email: 'qa@example.com', country: 'US' }, algorithm: alg });
  const pfx = writePkcs12({ privateKeyPkcs8: gen.privateKeyPkcs8, certificate: gen.certificate, friendlyName: cn }, 'pw');
  const id = parsePkcs12(pfx, 'pw');
  return { signer: pfxSigner(id), cert: id.certificate, pfx, id };
}

const OPENSSL = 'C:/Program Files/Git/usr/bin/openssl.exe';
const hasOpenssl = existsSync(OPENSSL);
const PYDEPS = process.env.FOLIO_PYDEPS;

describe('digital identities', () => {
  it('generates and parses RSA and ECDSA certificates', async () => {
    for (const alg of ['RSA-2048', 'ECDSA-P256', 'ECDSA-P384'] as const) {
      const g = await generateIdentity({ name: { commonName: 'A', organization: 'Org', country: 'us', email: 'a@b.c' }, algorithm: alg });
      const c = parseCertificate(g.certificate);
      expect(c.subject.CN).toBe('A');
      expect(c.subject.C).toBe('US');
      expect(c.isCA).toBe(false);
      expect(c.keyUsage).toContain('digitalSignature');
      expect(algorithmOfCert(c)).toBe(alg);
      expect(c.emails).toContain('a@b.c');
      expect(await verifyCertSignature(c, c)).toBe(true);
    }
  });

  it('round trips PKCS#12 and rejects a wrong password', async () => {
    const { pfx, cert } = await makeSigner();
    expect(parsePkcs12(pfx, 'pw').certificate.sha1Fingerprint).toBe(cert.sha1Fingerprint);
    expect(() => parsePkcs12(pfx, 'wrong')).toThrow(WrongPasswordError);
  });

  it('issues certificates from a CA', async () => {
    const ca = await generateIdentity({ name: { commonName: 'Root CA' }, isCA: true, algorithm: 'RSA-2048' });
    const caCert = parseCertificate(ca.certificate);
    expect(caCert.isCA).toBe(true);
    const leaf = await generateIdentity({ name: { commonName: 'Leaf' }, algorithm: 'ECDSA-P256', issuer: { cert: caCert, privateKeyPkcs8: ca.privateKeyPkcs8, algorithm: ca.algorithm } });
    const lc = parseCertificate(leaf.certificate);
    expect(lc.issuerDN).toBe(caCert.subjectDN);
    expect(await verifyCertSignature(lc, caCert)).toBe(true);
    expect(lc.authorityKeyId).toBe(caCert.subjectKeyId);
  });

  describe.skipIf(!hasOpenssl)('interoperates with OpenSSL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'folio-ssl-'));
    const run = (...a: string[]): void => {
      execFileSync(OPENSSL, a, { cwd: dir, stdio: 'pipe' });
    };
    const base = ['-subj', '/CN=OpenSSL Person/O=Interop', '-nodes', '-days', '30'];
    beforeAll(() => {
      run('req', '-x509', '-newkey', 'rsa:2048', '-keyout', 'k.pem', '-out', 'c.pem', ...base);
      run('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-keyout', 'ek.pem', '-out', 'ec.pem', ...base);
    });
    it('reads modern AES PFX files', () => {
      run('pkcs12', '-export', '-inkey', 'k.pem', '-in', 'c.pem', '-out', 'modern.pfx', '-passout', 'pass:secret', '-name', 'Modern');
      const id = parsePkcs12(readFileSync(join(dir, 'modern.pfx')), 'secret');
      expect(id.certificate.subject.CN).toBe('OpenSSL Person');
      expect(id.friendlyName).toBe('Modern');
    });
    it('reads EC key PFX files', () => {
      run('pkcs12', '-export', '-inkey', 'ek.pem', '-in', 'ec.pem', '-out', 'ec.pfx', '-passout', 'pass:secret');
      const id = parsePkcs12(readFileSync(join(dir, 'ec.pfx')), 'secret');
      expect(id.algorithm).toBe('ECDSA-P256');
    });
    it('reads legacy 3DES and RC2 PFX files', () => {
      const r = spawnSync(OPENSSL, ['pkcs12', '-export', '-inkey', 'k.pem', '-in', 'c.pem', '-out', 'legacy.pfx', '-passout', 'pass:secret', '-keypbe', 'PBE-SHA1-3DES', '-certpbe', 'PBE-SHA1-3DES', '-macalg', 'sha1'], { cwd: dir });
      expect(r.status).toBe(0);
      expect(parsePkcs12(readFileSync(join(dir, 'legacy.pfx')), 'secret').certificate.subject.CN).toBe('OpenSSL Person');
      const rc2 = spawnSync(OPENSSL, ['pkcs12', '-export', '-legacy', '-inkey', 'k.pem', '-in', 'c.pem', '-out', 'rc2.pfx', '-passout', 'pass:secret'], { cwd: dir });
      if (rc2.status === 0) expect(parsePkcs12(readFileSync(join(dir, 'rc2.pfx')), 'secret').certificate.subject.CN).toBe('OpenSSL Person');
    });
    it('writes PFX files OpenSSL can read', async () => {
      const { pfx } = await makeSigner();
      writeFileSync(join(dir, 'ours.pfx'), pfx);
      const out = execFileSync(OPENSSL, ['pkcs12', '-in', 'ours.pfx', '-nokeys', '-passin', 'pass:pw', '-clcerts'], { cwd: dir }).toString();
      expect(out).toContain('Jane Signer');
    });
    it('produces detached CMS that openssl cms -verify accepts', async () => {
      const { signer, cert } = await makeSigner('RSA-2048');
      const signed = await signPdf(sampleDoc(), { signer, fieldName: 'approver', reason: 'Approve' });
      const [v] = await validateSignatures(signed);
      expect(v.integrityOk).toBe(true);
      // Pull the container and signed bytes out of the file, then let OpenSSL judge them.
      const text = Buffer.from(signed).toString('latin1');
      const m = /\/ByteRange \[0 (\d+) (\d+) (\d+)\]/.exec(text.slice(text.lastIndexOf('/ByteRange')))!;
      const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
      const hex = text.slice(a + 1, b - 1);
      writeFileSync(join(dir, 'sig.der'), Buffer.from(hex.replace(/(00)+$/, ''), 'hex'));
      writeFileSync(join(dir, 'content.bin'), Buffer.concat([Buffer.from(signed.subarray(0, a)), Buffer.from(signed.subarray(b, b + c))]));
      writeFileSync(join(dir, 'ours.pem'), toPem('CERTIFICATE', cert.raw));
      const r = spawnSync(OPENSSL, ['cms', '-verify', '-binary', '-inform', 'DER', '-in', 'sig.der', '-content', 'content.bin', '-CAfile', 'ours.pem', '-purpose', 'any', '-out', 'nul'], { cwd: dir });
      expect(r.status, r.stderr.toString()).toBe(0);
      expect(r.stderr.toString()).toContain('Verification successful');
    });
  });
});

describe('signing and validation', () => {
  it.each(['RSA-2048', 'ECDSA-P256', 'ECDSA-P384'] as const)('signs with %s and validates', async (alg) => {
    const { signer, cert } = await makeSigner(alg);
    const base = sampleDoc();
    const signed = await signPdf(base, { signer, fieldName: 'approver', reason: 'I approve', location: 'NYC', contactInfo: 'a@b.c', signingTime: new Date() });
    // The incremental update must leave prior bytes untouched.
    expect(Buffer.from(signed.subarray(0, base.length)).equals(Buffer.from(base))).toBe(true);
    const [v] = await validateSignatures(signed);
    expect(v.integrityOk).toBe(true);
    expect(v.coversWholeDocument).toBe(true);
    expect(v.verdict).toBe('valid-unknown-identity');
    expect(v.identity).toBe('unknown');
    expect(v.signerName).toBe('Jane Signer');
    expect(v.reason).toBe('I approve');
    const [t] = await validateSignatures(signed, { trustAnchors: [cert] });
    expect(t.verdict).toBe('valid');
    expect(t.identity).toBe('trusted');
    const o = await openPdf(signed);
    const objs = await o.doc.getFieldObjects();
    await o.close();
    expect(objs?.get('approver')?.[0]).toMatchObject({ type: 'signature' });
    expect(summarize(PdfDocument.load(signed)).signatureCount).toBe(1);
  });

  it('detects tampering with a signed byte', async () => {
    const { signer } = await makeSigner();
    const signed = await signPdf(sampleDoc(), { signer, fieldName: 'approver' });
    const t = signed.slice();
    const idx = Buffer.from(t).indexOf('Proposal', 0, 'latin1');
    const pos = idx > 0 ? idx : 200;
    t[pos] ^= 1;
    const [v] = await validateSignatures(t);
    expect(v.integrityOk).toBe(false);
    expect(v.verdict).toBe('invalid');
  });

  it('detects tampering with the signature itself', async () => {
    const { signer } = await makeSigner();
    const signed = await signPdf(sampleDoc(), { signer, fieldName: 'approver' });
    const text = Buffer.from(signed).toString('latin1');
    const m = /\/ByteRange \[0 (\d+)/.exec(text.slice(text.lastIndexOf('/ByteRange')))!;
    const a = Number(m[1]);
    const t = signed.slice();
    // Flip a hex digit deep inside the CMS, where the signature value lives.
    const hexEnd = text.indexOf('00000000', a);
    const victim = hexEnd - 40;
    t[victim] = t[victim] === 0x30 ? 0x31 : 0x30;
    const [v] = await validateSignatures(t);
    expect(v.verdict).toBe('invalid');
  });

  it('allows form fill after an approval signature, but reports it', async () => {
    const { signer, cert } = await makeSigner();
    const signed = await signPdf(sampleDoc(), { signer, fieldName: 'approver' });
    const d = PdfDocument.load(signed);
    setFieldValue(d, 'amount', '100.00');
    const after = saveDocument(d, { incremental: true });
    const [v] = await validateSignatures(after, { trustAnchors: [cert] });
    expect(v.integrityOk).toBe(true);
    expect(v.coversWholeDocument).toBe(false);
    expect(v.modifications.formFill).toBeGreaterThan(0);
    expect(v.modifications.contentChanged).toBe(0);
    expect(v.verdict).toBe('valid');
    const rev = PdfDocument.load(signedRevision(after, v));
    expect(getField(rev, 'amount')!.value).toBe('');
  });

  it('flags content changes after signing', async () => {
    const { signer, cert } = await makeSigner();
    const signed = await signPdf(sampleDoc(), { signer, fieldName: 'approver' });
    const d = PdfDocument.load(signed);
    stampText(d, 0, { text: 'Injected clause', fontSize: 12, anchor: 'center' });
    const after = saveDocument(d, { incremental: true });
    const [v] = await validateSignatures(after, { trustAnchors: [cert] });
    expect(v.modifications.contentChanged).toBeGreaterThan(0);
    expect(v.verdict).toBe('modified');
  });

  it('enforces certification levels', async () => {
    const { signer, cert } = await makeSigner();
    const certifiedForms = await signPdf(sampleDoc(), { signer, fieldName: 'approver', certify: 2, reason: 'Certified' });
    const parsed = PdfDocument.load(certifiedForms);
    expect(docMdpLevel(parsed)).toBe(2);
    const [c0] = await validateSignatures(certifiedForms, { trustAnchors: [cert] });
    expect(c0.kind).toBe('certification');
    expect(c0.certificationLevel).toBe(2);
    expect(c0.verdict).toBe('valid');
    // Filling a form is allowed at level 2; adding a comment is not.
    const filled = PdfDocument.load(certifiedForms);
    setFieldValue(filled, 'amount', '5');
    const [c1] = await validateSignatures(saveDocument(filled, { incremental: true }), { trustAnchors: [cert] });
    expect(c1.verdict).toBe('valid');
    const annotated = PdfDocument.load(certifiedForms);
    createAnnotation(annotated, { type: 'Text', pageIndex: 0, rect: { x0: 10, y0: 10, x1: 30, y1: 30 }, contents: 'x' });
    const [c2] = await validateSignatures(saveDocument(annotated, { incremental: true }), { trustAnchors: [cert] });
    expect(c2.verdict).toBe('modified');
    // Level 1 forbids even further signatures.
    const locked = await signPdf(sampleDoc(), { signer, fieldName: 'approver', certify: 1 });
    await expect(signPdf(locked, { signer })).rejects.toThrow(/does not allow further changes/);
    await expect(signPdf(certifiedForms, { signer, certify: 2 })).rejects.toThrow(/only be certified once/);
  });

  it('supports several signatures in sequence', async () => {
    const a = await makeSigner('RSA-2048', 'First');
    const b = await makeSigner('ECDSA-P256', 'Second');
    let bytes = await signPdf(sampleDoc(), { signer: a.signer, fieldName: 'approver' });
    bytes = await signPdf(bytes, { signer: b.signer, pageIndex: 0, rect: { x0: 300, y0: 100, x1: 500, y1: 160 }, reason: 'Countersign' });
    const res = await validateSignatures(bytes, { trustAnchors: [a.cert, b.cert] });
    expect(res).toHaveLength(2);
    expect(res.map((r) => r.signerName).sort()).toEqual(['First', 'Second']);
    expect(res.every((r) => r.verdict === 'valid')).toBe(true);
    const first = res.find((r) => r.signerName === 'First')!;
    expect(first.coversWholeDocument).toBe(false);
    expect(first.modifications.signatures).toBeGreaterThan(0);
  });

  it('locks fields with FieldMDP and draws a visible appearance', async () => {
    const { signer } = await makeSigner();
    const signed = await signPdf(sampleDoc(), { signer, fieldName: 'approver', lock: { action: 'Include', fields: ['amount'] }, reason: 'Lock it' });
    const d = PdfDocument.load(signed);
    const sig = d.dictOf(getField(d, 'approver')!.dict.get('V'))!;
    const ref = d.dictOf(d.arrayOf(sig.get('Reference'))![0])!;
    expect(d.nameOf(ref.get('TransformMethod'))).toBe('FieldMDP');
    const o = await openPdf(signed);
    expect(o.numPages).toBe(2);
    await o.close();
  });

  it('time-stamps with an RFC 3161 authority, embedded and as a document time-stamp', async () => {
    const tsaKey = await generateIdentity({ name: { commonName: 'Folio TSA' }, algorithm: 'ECDSA-P256', extKeyUsage: [OID.ekuTimeStamping] });
    const tsaId = { certificate: parseCertificate(tsaKey.certificate), chain: [], privateKeyPkcs8: tsaKey.privateKeyPkcs8, algorithm: tsaKey.algorithm };
    const tsaSigner = pfxSigner(tsaId);
    const tsa = (imprint: Uint8Array, alg: string): Promise<Uint8Array> => issueTimestampToken(imprint, alg, { signer: tsaSigner });
    const { signer, cert } = await makeSigner();
    const signed = await signPdf(sampleDoc(), { signer, fieldName: 'approver', timestamp: tsa });
    const [v] = await validateSignatures(signed, { trustAnchors: [cert] });
    expect(v.timestamp?.valid).toBe(true);
    expect(v.timestamp?.tsa).toBe('Folio TSA');
    expect(v.timeSource).toBe('timestamp');
    const req = buildTimestampRequest(new Uint8Array(32), 'SHA-256');
    expect(der.der(req).children).toHaveLength(4);
    const token = await tsa(new Uint8Array(32).fill(7), 'SHA-256');
    const info = parseTimestampToken(token);
    expect(info.imprint[0]).toBe(7);
    const withDoc = await addDocumentTimestamp(signed, tsa);
    const res = await validateSignatures(withDoc, { trustAnchors: [cert] });
    const ts = res.find((r) => r.kind === 'timestamp')!;
    expect(ts.integrityOk).toBe(true);
    expect(ts.timestamp?.valid).toBe(true);
    const appr = res.find((r) => r.kind === 'approval')!;
    expect(appr.verdict).toBe('valid');
  });

  it('honours revocation data: embedded CRLs and the DSS', async () => {
    const ca = await generateIdentity({ name: { commonName: 'Issuing CA' }, isCA: true });
    const caCert = parseCertificate(ca.certificate);
    const leaf = await generateIdentity({ name: { commonName: 'Revocable' }, algorithm: 'ECDSA-P256', issuer: { cert: caCert, privateKeyPkcs8: ca.privateKeyPkcs8, algorithm: ca.algorithm } });
    const leafCert = parseCertificate(leaf.certificate);
    const signer = pfxSigner({ certificate: leafCert, chain: [caCert], privateKeyPkcs8: leaf.privateKeyPkcs8, algorithm: leaf.algorithm });
    const makeCrl = async (revoked: boolean): Promise<Uint8Array> => {
      const sigAlg = seq(oid(OID.sha256WithRSA), nullDer());
      const now = new Date();
      const entries = revoked ? [seq(seq(integer(leafCert.serialBytes), encodeUtcTime(now)))] : [];
      const tbs = seq(integer(1), sigAlg, caCert.subjectRaw, encodeUtcTime(now), ...entries);
      const sig = await signRaw(ca.privateKeyPkcs8, ca.algorithm, tbs);
      return seq(tbs, sigAlg, bitString(sig));
    };
    void ctx;
    const good = await signPdf(sampleDoc(), { signer, fieldName: 'approver', revocation: { crls: [await makeCrl(false)] } });
    const [g] = await validateSignatures(good, { trustAnchors: [caCert] });
    expect(g.revocation.status).toBe('good');
    expect(g.revocation.source).toBe('embedded-crl');
    expect(g.verdict).toBe('valid');
    const bad = await signPdf(sampleDoc(), { signer, fieldName: 'approver' });
    const d = PdfDocument.load(bad);
    writeDss(d, { certs: [caCert.raw], ocsps: [], crls: [await makeCrl(true)] });
    const [r] = await validateSignatures(saveDocument(d, { incremental: true }), { trustAnchors: [caCert] });
    expect(r.revocation.status).toBe('revoked');
    expect(r.revocation.source).toBe('dss');
    expect(r.identity).toBe('revoked');
    expect(r.verdict).toBe('invalid');
    expect(r.modifications.dss).toBeGreaterThan(0);
  });

  it('signs encrypted documents', async () => {
    const d = PdfDocument.load(sampleDoc());
    d.pendingSecurity = SecurityHandler.fromSpec({ userPassword: 'open', ownerPassword: 'own', cipher: 'aes-256' });
    const enc = saveDocument(d);
    const { signer } = await makeSigner();
    const signed = await signPdf(enc, { signer, fieldName: 'approver', password: 'own', reason: 'Encrypted \u00e9' });
    const [v] = await validateSignatures(signed, { password: 'open' });
    expect(v.integrityOk).toBe(true);
    expect(v.reason).toBe('Encrypted \u00e9');
    const re = PdfDocument.load(signed, { password: 'open' });
    expect(extractPageText(re, pagesOf(re).page(0).dict, 0).text).toContain('Proposal body');
  });

  describe.skipIf(!PYDEPS)('validated independently by pyHanko', () => {
    const dir = mkdtempSync(join(tmpdir(), 'folio-pyhanko-'));
    const check = (bytes: Uint8Array, cert?: X509Certificate): Array<Record<string, unknown>> => {
      const p = join(dir, `t${Math.random().toString(36).slice(2)}.pdf`);
      writeFileSync(p, bytes);
      const args = [join(process.cwd(), 'tools', 'pyhanko_check.py'), PYDEPS!, p];
      if (cert) {
        const c = `${p}.der`;
        writeFileSync(c, cert.raw);
        args.push(c);
      }
      const out = execFileSync('python', args, { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
      return JSON.parse(out.trim().split('\n').pop()!);
    };
    it('agrees about what a field lock covers', async () => {
      const { signer, cert } = await makeSigner('RSA-2048');
      const doc = PdfDocument.load(sampleDoc());
      addField(doc, { name: 'note', type: 'text', pageIndex: 0, rect: { x0: 72, y0: 560, x1: 272, y1: 580 } });
      const signed = await signPdf(saveDocument(doc), { signer, fieldName: 'approver', lock: { action: 'Include', fields: ['amount'] } });
      const change = (name: string): Uint8Array => {
        const d = PdfDocument.load(signed);
        setFieldValue(d, name, 'changed');
        return saveDocument(d, { incremental: true });
      };
      const free = change('note');
      const [fine] = check(free, cert);
      expect(fine.intact, JSON.stringify(fine)).toBe(true);
      expect(String(fine.modification), JSON.stringify(fine)).toBe('ModificationLevel.FORM_FILLING');
      const locked = change('amount');
      const [broken] = check(locked, cert);
      expect(String(broken.modification), JSON.stringify(broken)).toBe('ModificationLevel.OTHER');
      expect((await validateSignatures(free, { trustAnchors: [cert] }))[0].modifications.allowedByCertification).toBe(true);
      expect((await validateSignatures(locked, { trustAnchors: [cert] }))[0].modifications.allowedByCertification).toBe(false);
    }, 60000);

    it('accepts RSA and ECDSA PAdES signatures', async () => {
      for (const alg of ['RSA-2048', 'ECDSA-P256'] as const) {
        const { signer, cert } = await makeSigner(alg);
        const signed = await signPdf(sampleDoc(), { signer, fieldName: 'approver', reason: 'Interop' });
        const [r] = check(signed, cert);
        expect(r.intact, JSON.stringify(r)).toBe(true);
        expect(r.valid, JSON.stringify(r)).toBe(true);
        expect(r.trusted, JSON.stringify(r)).toBe(true);
        expect(String(r.coverage)).toContain('ENTIRE');
      }
    });
    it('accepts certification and sees modification levels', async () => {
      const { signer, cert } = await makeSigner();
      const signed = await signPdf(sampleDoc(), { signer, fieldName: 'approver', certify: 2 });
      const [r] = check(signed, cert);
      expect(r.valid).toBe(true);
      expect(r.docmdp_ok).toBe(true);
      const d = PdfDocument.load(signed);
      setFieldValue(d, 'amount', '42');
      const [f] = check(saveDocument(d, { incremental: true }), cert);
      expect(f.intact).toBe(true);
      expect(String(f.modification)).toContain('FORM_FILLING');
      expect(f.docmdp_ok).toBe(true);
    });
  });
});

describe('certificate security', () => {
  it('encrypts for recipients only', async () => {
    const alice = await makeSigner('RSA-2048', 'Alice');
    const bob = await makeSigner('RSA-2048', 'Bob');
    const eve = await makeSigner('RSA-2048', 'Eve');
    const d = PdfDocument.load(sampleDoc());
    applyCertificateSecurity(d, [{ certificate: alice.cert }, { certificate: bob.cert, permissions: { print: false } }]);
    const bytes = saveDocument(d);
    expect(() => PdfDocument.load(bytes)).toThrow(/specific recipients/);
    const openAs = (who: { cert: X509Certificate; id: DigitalIdentity }): PdfDocument =>
      PdfDocument.load(bytes, { certificateKey: (h, r) => openWithCertificate(h, { certificate: who.cert, privateKeyPkcs8: who.id.privateKeyPkcs8 }, r) });
    for (const who of [alice, bob]) {
      const re = openAs(who);
      expect(findText(re, { query: 'Proposal body' })).toHaveLength(1);
    }
    expect(openAs(bob).security!.permissions.print).toBe(false);
    expect(openAs(alice).security!.permissions.print).toBe(true);
    expect(() => openAs(eve)).toThrow(/specific recipients/);
    void pageText;
  });
});
