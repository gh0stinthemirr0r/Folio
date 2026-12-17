import { describe, it, expect } from 'vitest';
import zlib from 'node:zlib';
import { PdfDocument, Str, saveDocument, pagesOf, SecurityHandler, PasswordError, PdfStream, encodeLzw, decodeLzw, encodeAscii85, decodeAscii85, inflateRobust } from '@folio/core';

const TITLE = 'Round trip ✓ test';

function makeDoc(): PdfDocument {
  const doc = PdfDocument.create();
  const tree = pagesOf(doc);
  const p1 = tree.addPage([612, 792]);
  tree.addPage([300, 400]);
  tree.setContentBytes(p1.dict, new TextEncoder().encode('0 0 1 rg 10 10 100 100 re f\n'.repeat(20)));
  doc.info.set('Title', Str(TITLE));
  return doc;
}

describe('document round trip', () => {
  it('creates, saves and reloads', () => {
    const bytes = saveDocument(makeDoc());
    const re = PdfDocument.load(bytes);
    expect(re.report.recovered).toBe(false);
    const tree = pagesOf(re);
    expect(tree.count).toBe(2);
    expect(tree.mediaBox(tree.page(1).dict).x1).toBe(300);
    expect(re.textOf(re.info.get('Title'))).toBe(TITLE);
    expect(new TextDecoder().decode(tree.contentBytes(tree.page(0).dict))).toContain('10 10 100 100 re');
  });

  it('writes and reads object streams', () => {
    const bytes = saveDocument(makeDoc(), { objectStreams: true });
    expect(new TextDecoder('latin1').decode(bytes)).toContain('/ObjStm');
    const re = PdfDocument.load(bytes);
    expect(re.report.recovered).toBe(false);
    expect(pagesOf(re).count).toBe(2);
    expect(re.textOf(re.info.get('Title'))).toBe(TITLE);
  });

  it('appends incremental updates that preserve prior bytes', () => {
    const base = saveDocument(makeDoc());
    const doc = PdfDocument.load(base);
    doc.info.set('Author', Str('Folio'));
    const next = saveDocument(doc, { incremental: true });
    expect(next.length).toBeGreaterThan(base.length);
    expect(Buffer.from(next.subarray(0, base.length)).equals(Buffer.from(base))).toBe(true);
    const re = PdfDocument.load(next);
    expect(re.report.revisions).toBe(2);
    expect(re.textOf(re.info.get('Author'))).toBe('Folio');
    expect(re.textOf(re.info.get('Title'))).toBe(TITLE);
  });

  it('detects in-place edits without explicit dirty marking', () => {
    const doc = PdfDocument.load(saveDocument(makeDoc()));
    pagesOf(doc).list();
    expect(doc.dirtyObjects().length).toBe(0);
    pagesOf(doc).page(0).dict.set('Rotate', 90);
    expect(doc.dirtyObjects().length).toBe(1);
  });

  it('recovers from a corrupted startxref and truncated tail', () => {
    const bytes = saveDocument(makeDoc());
    const s = Buffer.from(bytes).toString('latin1').replace(/startxref\s+\d+/, 'startxref\n999999');
    const re = PdfDocument.load(Buffer.from(s, 'latin1'));
    expect(re.report.recovered).toBe(true);
    expect(pagesOf(re).count).toBe(2);
    const cut = bytes.subarray(0, bytes.length - 200);
    const re2 = PdfDocument.load(cut);
    expect(pagesOf(re2).count).toBe(2);
  });

  it('survives wrong /Length on a stream', () => {
    const doc = makeDoc();
    const ref = pagesOf(doc).page(0).dict.get('Contents');
    const s = doc.resolve<PdfStream>(ref)!;
    const bytes = saveDocument(doc);
    const text = Buffer.from(bytes).toString('latin1').replace(`/Length ${s.raw.length}`, '/Length 3');
    const re = PdfDocument.load(Buffer.from(text, 'latin1'));
    const content = pagesOf(re).contentBytes(pagesOf(re).page(0).dict);
    expect(new TextDecoder().decode(content)).toContain('10 10 100 100 re');
  });

  it('handles reorder, delete and insert', () => {
    const doc = makeDoc();
    const tree = pagesOf(doc);
    tree.addPage([100, 100]);
    tree.reorder([2, 0, 1]);
    expect(tree.mediaBox(tree.page(0).dict).x1).toBe(100);
    tree.removePages([1]);
    const re = PdfDocument.load(saveDocument(doc));
    expect(pagesOf(re).count).toBe(2);
    expect(pagesOf(re).mediaBox(pagesOf(re).page(1).dict).x1).toBe(300);
  });

  it('builds a balanced tree for many pages', () => {
    const doc = PdfDocument.create();
    const tree = pagesOf(doc);
    for (let i = 0; i < 500; i++) tree.addPage([100 + i, 100]);
    const re = PdfDocument.load(saveDocument(doc));
    expect(pagesOf(re).count).toBe(500);
    expect(pagesOf(re).mediaBox(pagesOf(re).page(499).dict).x1).toBe(599);
  });
});

describe.each(['rc4-40', 'rc4-128', 'aes-128', 'aes-256'] as const)('encryption %s', (cipher) => {
  const encrypted = (): Uint8Array => {
    const doc = makeDoc();
    doc.pendingSecurity = SecurityHandler.fromSpec({ userPassword: 'open', ownerPassword: 'owner', cipher, permissions: { print: false, copy: false } });
    return saveDocument(doc);
  };
  it('rejects a wrong password', () => {
    expect(() => PdfDocument.load(encrypted(), { password: 'nope' })).toThrow(PasswordError);
  });
  it('opens with user and owner passwords, decrypting content and strings', () => {
    const b = encrypted();
    for (const [pw, role] of [['open', 'user'], ['owner', 'owner']] as const) {
      const re = PdfDocument.load(b, { password: pw });
      expect(re.security?.authenticatedAs).toBe(role);
      expect(re.security?.permissions.print).toBe(false);
      expect(re.security?.permissions.annotate).toBe(true);
      expect(re.textOf(re.info.get('Title'))).toBe(TITLE);
      expect(new TextDecoder().decode(pagesOf(re).contentBytes(pagesOf(re).page(0).dict))).toContain('10 10 100 100 re');
    }
  });
  it('removes security on a full save', () => {
    const re = PdfDocument.load(encrypted(), { password: 'owner' });
    re.pendingSecurity = null;
    const plain = saveDocument(re);
    const again = PdfDocument.load(plain);
    expect(again.security).toBeNull();
    expect(again.textOf(again.info.get('Title'))).toBe(TITLE);
  });
  it('re-saves encrypted documents incrementally and in full', () => {
    const b = encrypted();
    const d1 = PdfDocument.load(b, { password: 'owner' });
    d1.info.set('Subject', Str('edited é'));
    const inc = saveDocument(d1, { incremental: true });
    const r1 = PdfDocument.load(inc, { password: 'open' });
    expect(r1.textOf(r1.info.get('Subject'))).toBe('edited é');
    const d2 = PdfDocument.load(inc, { password: 'owner' });
    const full = saveDocument(d2);
    const r2 = PdfDocument.load(full, { password: 'open' });
    expect(r2.textOf(r2.info.get('Subject'))).toBe('edited é');
    expect(new TextDecoder().decode(pagesOf(r2).contentBytes(pagesOf(r2).page(0).dict))).toContain('10 10 100 100 re');
  });
});

describe('filters', () => {
  it('LZW round trips', () => {
    const src = new TextEncoder().encode('TOBEORNOTTOBEORTOBEORNOT'.repeat(500));
    expect(Buffer.from(decodeLzw(encodeLzw(src))).equals(Buffer.from(src))).toBe(true);
  });
  it('ASCII85 round trips', () => {
    const src = Uint8Array.from({ length: 1001 }, (_, i) => (i * 7) & 0xff);
    expect(Buffer.from(decodeAscii85(encodeAscii85(src))).equals(Buffer.from(src))).toBe(true);
  });
});

describe('tolerant inflate', () => {
  const data = new TextEncoder().encode('tolerant inflate keeps what it can '.repeat(400));
  it('reads a stream that ends in a sync flush with no final block', () => {
    const flushed = new Uint8Array(zlib.deflateSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH }));
    expect([...flushed.subarray(-4)]).toEqual([0, 0, 255, 255]);
    expect(inflateRobust(flushed)).toEqual(data);
  });
  it('keeps the decoded part of a truncated stream', () => {
    const whole = new Uint8Array(zlib.deflateSync(data));
    const partial = inflateRobust(whole.subarray(0, whole.length >> 1));
    expect(partial.length).toBeGreaterThan(0);
    expect(new TextDecoder().decode(partial).startsWith('tolerant inflate')).toBe(true);
  });
  it('reads a stream with a bad checksum and raw deflate', () => {
    const whole = new Uint8Array(zlib.deflateSync(data));
    whole[whole.length - 1] ^= 0xff;
    expect(inflateRobust(whole)).toEqual(data);
    expect(inflateRobust(new Uint8Array(zlib.deflateRawSync(data)))).toEqual(data);
  });
});
