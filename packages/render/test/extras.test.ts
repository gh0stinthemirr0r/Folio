import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PdfDocument, saveDocument, pagesOf, stampText, analyzePage, extractPageText, setDefaultFontProvider, listFields, getField, setFieldValue, addField, documentInventory, convertToPdfA, CMap, loadPredefinedCMap, fontInventory, readDss,
  generateIdentity, parseCertificate, pfxSigner, signPdf, validateSignatures, buildCrl, enableLtv, issueTimestampToken,
  listPageTemplates, addPageTemplate, setPageTemplateHidden, spawnPageFromTemplate, removePageTemplate,
  postScriptToPdf, rasterPagesToPostScript, rasterPageToEps, parseType1Program,
} from '@folio/core';
import { addBarcodeField, encodeBarcode, recomputeBarcodes, stampBarcode } from '../../core/src/barcode';
import { openPdf, pageText, renderPage, imageDifference, bundledFontPath } from '../src/index';

const text = async (b: Uint8Array, pg = 0): Promise<string> => {
  const o = await openPdf(b);
  const t = await pageText(o, pg);
  await o.close();
  return t;
};
const px = (r: { data: Uint8ClampedArray; width: number }, x: number, y: number): number[] => {
  const i = (y * r.width + x) * 4;
  return [r.data[i], r.data[i + 1], r.data[i + 2]];
};
const PYDEPS = process.env.FOLIO_PYDEPS;

describe('long-term validation', () => {
  it('embeds chains and revocation data, and validates offline afterwards', async () => {
    const root = await generateIdentity({ name: { commonName: 'Folio Test Root' }, isCA: true, algorithm: 'ECDSA-P256' });
    const rootCert = parseCertificate(root.certificate);
    const rootIssuer = { cert: rootCert, privateKeyPkcs8: root.privateKeyPkcs8, algorithm: root.algorithm };
    const inter = await generateIdentity({ name: { commonName: 'Folio Issuing CA' }, isCA: true, algorithm: 'ECDSA-P256', issuer: rootIssuer, crlUrls: ['http://pki.test/root.crl'], caIssuerUrls: ['http://pki.test/root.cer'] });
    const interCert = parseCertificate(inter.certificate);
    const interIssuer = { cert: interCert, privateKeyPkcs8: inter.privateKeyPkcs8, algorithm: inter.algorithm };
    const leaf = await generateIdentity({ name: { commonName: 'Long Lived Signer' }, algorithm: 'ECDSA-P256', issuer: interIssuer, crlUrls: ['http://pki.test/inter.crl'], caIssuerUrls: ['http://pki.test/inter.cer'] });
    const leafCert = parseCertificate(leaf.certificate);
    expect(leafCert.crlUrls).toEqual(['http://pki.test/inter.crl']);
    expect(leafCert.caIssuerUrls).toEqual(['http://pki.test/inter.cer']);
    const tsaId = await generateIdentity({ name: { commonName: 'Folio TSA' }, algorithm: 'ECDSA-P256', extKeyUsage: ['1.3.6.1.5.5.7.3.8'], issuer: rootIssuer, crlUrls: ['http://pki.test/root.crl'] });
    const tsaSigner = pfxSigner({ certificate: parseCertificate(tsaId.certificate), chain: [rootCert], privateKeyPkcs8: tsaId.privateKeyPkcs8, algorithm: tsaId.algorithm });
    const tsa = (imprint: Uint8Array, alg: string): Promise<Uint8Array> => issueTimestampToken(imprint, alg, { signer: tsaSigner, serial: 1n, policy: '1.2.3.4' });

    const src = PdfDocument.create();
    pagesOf(src).addPage();
    stampText(src, 0, { text: 'Keep this valid for decades', fontSize: 14 });
    const signer = pfxSigner({ certificate: leafCert, chain: [], privateKeyPkcs8: leaf.privateKeyPkcs8, algorithm: leaf.algorithm });
    const signed = await signPdf(saveDocument(src), { signer, fieldName: 'sig', timestamp: tsa as never });

    const urls: string[] = [];
    const responses: Record<string, Uint8Array> = {
      'http://pki.test/root.cer': root.certificate,
      'http://pki.test/inter.cer': inter.certificate,
      'http://pki.test/root.crl': await buildCrl({ issuer: rootIssuer }),
      'http://pki.test/inter.crl': await buildCrl({ issuer: interIssuer }),
    };
    const fetcher = async (url: string): Promise<Uint8Array> => {
      urls.push(url);
      if (!responses[url]) throw new Error(`no such url ${url}`);
      return responses[url];
    };
    const r = await enableLtv(signed, { fetcher });
    expect(r.missing).toEqual([]);
    expect(r.complete).toBe(true);
    expect(r.signatures).toBe(1);
    expect(r.certificates).toBeGreaterThanOrEqual(3);
    expect(r.crls).toBeGreaterThanOrEqual(1);
    expect(urls).toContain('http://pki.test/inter.cer');
    const dss = readDss(PdfDocument.load(r.bytes));
    expect(dss.certs.length).toBe(r.certificates);
    expect(Object.keys(dss.vri ?? {})).toHaveLength(1);
    // Offline, with no fetcher: everything needed is in the file.
    const [v] = await validateSignatures(r.bytes, { trustAnchors: [rootCert] });
    expect(v.identity).toBe('trusted');
    expect(v.revocation).toMatchObject({ status: 'good', source: 'dss' });
    expect(v.ltvEnabled).toBe(true);
    expect(v.verdict).toBe('valid');
    expect(v.modifications.other).toBe(0);
    // Revoked now? The stored answer would say so.
    const revokedCrl = await buildCrl({ issuer: interIssuer, revoked: [{ serial: leafCert.serialBytes, at: new Date() }] });
    const bad = await enableLtv(signed, { fetcher: async (u) => (u === 'http://pki.test/inter.crl' ? revokedCrl : fetcher(u)) });
    const [rv] = await validateSignatures(bad.bytes, { trustAnchors: [rootCert] });
    expect(rv.revocation.status).toBe('revoked');
    // Unreachable responders are reported, never hidden.
    const partial = await enableLtv(signed, { fetcher: async () => {
      throw new Error('offline');
    }, extraCertificates: [inter.certificate, root.certificate] });
    expect(partial.complete).toBe(false);
    expect(partial.missing.join(' ')).toContain('Long Lived Signer');
    // Adding a document timestamp gives B-LTA.
    const lta = await enableLtv(signed, { fetcher, timestamp: tsa as never });
    const all = await validateSignatures(lta.bytes, { trustAnchors: [rootCert] });
    expect(all.map((x) => x.kind).sort()).toEqual(['approval', 'timestamp']);
    expect(all.find((x) => x.kind === 'approval')!.verdict).toBe('valid');
  }, 120000);
});

describe('PDF/A colour', () => {
  it('converts process CMYK when the output intent is RGB', () => {
    setDefaultFontProvider(() => new Uint8Array(readFileSync(bundledFontPath('LiberationSans-Regular.ttf'))));
    const d = PdfDocument.create();
    pagesOf(d).addPage();
    pagesOf(d).addContent(pagesOf(d).page(0).dict, new TextEncoder().encode('1 0 0 0 k 10 10 50 50 re f\n'));
    const re = PdfDocument.load(saveDocument(d));
    const r = convertToPdfA(re, { part: 2, conformance: 'B' });
    setDefaultFontProvider(null);
    expect(r.remaining.map((f) => f.ruleId)).not.toContain('color.device-cmyk');
    expect(r.passed).toBe(true);
    // Device colors become the output intent's own, which is what PDF/A asks of them.
    expect(documentInventory(PdfDocument.load(saveDocument(re))).colorSpaces.map((c) => c.family)).toEqual(['ICCBased']);
  });
});

describe('CJK CMaps', () => {
  it('reads the compact predefined tables', () => {
    const gbk = loadPredefinedCMap('GBK-EUC-H')!;
    expect(gbk).toBeInstanceOf(CMap);
    expect(gbk.readCode(Uint8Array.of(0xb0, 0xa1), 0).len).toBe(2);
    expect(gbk.readCode(Uint8Array.of(0x41), 0).len).toBe(1);
    const cid = gbk.toCid(0xb0a1);
    expect(cid).toBeGreaterThan(0);
    expect(loadPredefinedCMap('Adobe-GB1-UCS2')!.toUnicode(cid)).toBe('啊');
    const vertical = loadPredefinedCMap('GBK-EUC-V')!;
    expect(vertical.wmode).toBe(1);
    expect(vertical.toCid(0xb0a1)).toBe(cid);
    const jp = loadPredefinedCMap('UniJIS-UTF16-H')!;
    expect(loadPredefinedCMap('Adobe-Japan1-UCS2')!.toUnicode(jp.toCid(0x3042))).toBe('あ');
    expect(loadPredefinedCMap('../../etc/passwd')).toBeNull();
    expect(loadPredefinedCMap('No-Such-CMap')).toBeNull();
  });
});

describe('page templates', () => {
  it('names, hides, shows and spawns pages', async () => {
    const d = PdfDocument.create();
    const t = pagesOf(d);
    t.addPage();
    t.addPage([300, 300]);
    stampText(d, 1, { text: 'Template page', fontSize: 14 });
    addField(d, { name: 'item', type: 'text', pageIndex: 1, rect: { x0: 10, y0: 10, x1: 200, y1: 40 }, value: 'first' });
    addPageTemplate(d, 'Sheet', 1, { hidden: true });
    expect(pagesOf(d).count).toBe(1);
    expect(listPageTemplates(d)).toMatchObject([{ name: 'Sheet', hidden: true, pageIndex: null }]);
    expect(() => addPageTemplate(d, 'Sheet', 0)).toThrow(/already exists/);
    const at = spawnPageFromTemplate(d, 'Sheet');
    expect(at).toBe(1);
    const second = spawnPageFromTemplate(d, 'Sheet', { at: 1 });
    expect(second).toBe(1);
    const b = saveDocument(d);
    const re = PdfDocument.load(b);
    expect(pagesOf(re).count).toBe(3);
    expect(pagesOf(re).mediaBox(pagesOf(re).page(2).dict).x1).toBe(300);
    expect(await text(b, 1)).toContain('Template page');
    const names = listFields(re).map((f) => f.name).sort();
    expect(names).toContain('P1.Sheet.item');
    expect(names).toContain('item');
    setFieldValue(re, 'P1.Sheet.item', 'second');
    expect(getField(re, 'P1.Sheet.item')!.value).toBe('second');
    expect(getField(re, 'item')!.value).toBe('first');
    expect(listPageTemplates(re)[0].hidden).toBe(true);
    setPageTemplateHidden(re, 'Sheet', false, { at: 0 });
    expect(pagesOf(re).count).toBe(4);
    expect(listPageTemplates(re)[0]).toMatchObject({ hidden: false, pageIndex: 0 });
    removePageTemplate(re, 'Sheet');
    expect(listPageTemplates(re)).toEqual([]);
    expect(pagesOf(PdfDocument.load(saveDocument(re))).count).toBe(4);
  });
});

describe('barcodes', () => {
  it('encodes each family', () => {
    const qr = encodeBarcode('QRCode', 'hello');
    expect(qr.rows).toBe(qr.columns);
    expect(qr.modules.some((v) => v)).toBe(true);
    const pdf417 = encodeBarcode('PDF417', 'hello world');
    expect(pdf417.rows).toBeGreaterThan(2);
    const dm = encodeBarcode('DataMatrix', 'hello');
    expect(dm.rows).toBeGreaterThan(5);
    const c128 = encodeBarcode('Code128', 'ABC-123');
    expect(c128.rows).toBe(1);
    expect(c128.columns).toBeGreaterThan(40);
  });

  it('draws fields that update from their sources', async () => {
    const d = PdfDocument.create();
    pagesOf(d).addPage();
    addField(d, { name: 'first', type: 'text', pageIndex: 0, rect: { x0: 10, y0: 700, x1: 200, y1: 730 }, value: 'Ada' });
    addBarcodeField(d, { name: 'code', pageIndex: 0, rect: { x0: 100, y0: 100, x1: 300, y1: 300 }, symbology: 'QRCode', value: 'seed', sources: ['first'] });
    const blank = await openPdf(saveDocument(d));
    const before = await renderPage(blank, 0, 72);
    await blank.close();
    expect(recomputeBarcodes(d)).toBe(1);
    expect(getField(d, 'code')!.value).toBe('Ada');
    const o = await openPdf(saveDocument(d));
    const after = await renderPage(o, 0, 72);
    await o.close();
    expect(imageDifference(before, after)).toBeGreaterThan(0.001);
    let dark = 0;
    for (let y = 792 - 300; y < 792 - 100; y++) for (let x = 100; x < 300; x++) if (px(after, x, y)[0] < 100) dark++;
    expect(dark).toBeGreaterThan(5000);
    const re = PdfDocument.load(saveDocument(d));
    expect(listFields(re).map((f) => f.name)).toEqual(['first', 'code']);
    setFieldValue(re, 'first', 'Grace');
    recomputeBarcodes(re);
    expect(getField(re, 'code')!.value).toBe('Grace');
  });

  it('stamps static barcodes', async () => {
    const d = PdfDocument.create();
    pagesOf(d).addPage();
    stampBarcode(d, 0, 'Code128', 'SHIP-42', { rect: { x0: 72, y0: 600, x1: 372, y1: 680 } });
    const o = await openPdf(saveDocument(d));
    const r = await renderPage(o, 0, 72);
    await o.close();
    let transitions = 0;
    for (let x = 72; x < 372; x++) if ((px(r, x, 792 - 640)[0] < 128) !== (px(r, x + 1, 792 - 640)[0] < 128)) transitions++;
    expect(transitions).toBeGreaterThan(15);
  });
});

/** A minimal real Type 1 font: encrypted private dictionary, and hand-assembled charstrings. */
function buildType1Font(): Uint8Array {
  const encrypt = (data: number[], key: number, lead: number[]): number[] => {
    let r = key;
    return [...lead, ...data].map((p) => {
      const c = p ^ (r >> 8);
      r = ((c + r) * 52845 + 22719) & 0xffff;
      return c;
    });
  };
  const n = (v: number): number[] => {
    if (v >= -107 && v <= 107) return [v + 139];
    if (v >= 108 && v <= 1131) {
      const x = v - 108;
      return [(x >> 8) + 247, x & 255];
    }
    if (v <= -108 && v >= -1131) {
      const x = -v - 108;
      return [(x >> 8) + 251, x & 255];
    }
    return [255, (v >> 24) & 255, (v >> 16) & 255, (v >> 8) & 255, v & 255];
  };
  const box = (width: number, w: number, h: number): number[] => [...n(0), ...n(width), 13, ...n(50), ...n(0), 21, ...n(w), 6, ...n(h), 7, ...n(-w), 6, 9, 14];
  const latin = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
  const glyph = (name: string, code: number[]): number[] => {
    const enc = encrypt(code, 4330, [0, 0, 0, 0]);
    return [...latin(`/${name} ${enc.length} RD `), ...enc, ...latin(' ND\n')];
  };
  const priv = [
    ...latin('dup /Private 8 dict dup begin\n/RD {string currentfile exch readstring pop} executeonly def\n/ND {noaccess def} executeonly def\n/NP {noaccess put} executeonly def\n/BlueValues [] def\n/lenIV 4 def\n/password 5839 def\n2 index /CharStrings 3 dict dup begin\n'),
    ...glyph('.notdef', [...n(0), ...n(250), 13, 14]),
    ...glyph('A', box(700, 600, 700)),
    ...glyph('B', box(500, 400, 700)),
    ...latin('end\nend\nreadonly put\nnoaccess put\ndup /FontName get exch definefont pop\nmark currentfile closefile\n'),
  ];
  const clear = `%!FontType1-1.0: FolioTestBlock\n12 dict begin\n/FontName /FolioTestBlock def\n/FontType 1 def\n/PaintType 0 def\n/FontMatrix [0.001 0 0 0.001 0 0] readonly def\n/Encoding 256 array 0 1 255 {1 index exch /.notdef put} for\ndup 65 /A put\ndup 66 /B put\nreadonly def\n/FontBBox {0 0 1000 1000} readonly def\ncurrentdict end\ncurrentfile eexec\n`;
  const cipher = encrypt(priv, 55665, [0, 0, 0, 0]);
  const trailer = '\n' + '0'.repeat(64) + '\ncleartomark\n';
  return Uint8Array.from([...latin(clear), ...cipher, ...latin(trailer)]);
}

describe('PostScript', () => {
  const ps = (s: string): Uint8Array => new TextEncoder().encode(s);
  const render = async (doc: PdfDocument, page = 0): Promise<Awaited<ReturnType<typeof renderPage>>> => {
    const o = await openPdf(saveDocument(doc));
    const r = await renderPage(o, page, 72);
    await o.close();
    return r;
  };

  it('runs the language core: stack, math, procedures, loops, dictionaries', async () => {
    const r = postScriptToPdf(ps(`%!PS-Adobe-3.0
/box { % x y size box
  /s exch def /y exch def /x exch def
  newpath x y moveto s 0 rlineto 0 s rlineto s neg 0 rlineto closepath fill
} bind def
1 0 0 setrgbcolor 100 100 50 box
0 1 0 setrgbcolor 200 100 50 box
0 0 1 setrgbcolor
0 1 2 { 60 mul 100 add 300 50 box } for
<< /a 7 /b 3 >> begin a b mul 10 add end /v exch def
v 31 eq { 0 setgray 400 400 20 box } if
[1 2 3] { pop } forall
3 { 0.5 setgray 500 500 20 box } repeat
false { 0 } { 1 } ifelse pop
gsave 50 600 translate 2 2 scale 0 0 10 box grestore
showpage`));
    expect(r.pages).toBe(1);
    const img = await render(r.doc);
    const at = (x: number, y: number): number[] => px(img, x, 792 - y);
    expect(at(125, 125)).toEqual([255, 0, 0]);
    expect(at(225, 125)).toEqual([0, 255, 0]);
    expect(at(125, 325)).toEqual([0, 0, 255]);
    expect(at(245, 325)).toEqual([0, 0, 255]);
    expect(at(410, 410)).toEqual([0, 0, 0]);
    expect(at(510, 510)[0]).toBeGreaterThan(110);
    expect(at(60, 610)).toEqual([128, 128, 128].map(() => at(60, 610)[0]));
    expect(at(65, 615)[0]).toBeLessThan(200);
    expect(at(90, 640)[0]).toBe(255);
  });

  it('draws paths, curves, clips, dashes and rotated marks', async () => {
    const r = postScriptToPdf(ps(`%!PS
newpath 300 400 80 0 360 arc closepath 0.2 0.6 0.9 setrgbcolor fill
gsave newpath 100 100 100 100 rectclip 1 0 0 setrgbcolor 0 0 150 150 rectfill grestore
0 0 1 0 setcmykcolor 400 100 50 50 rectfill
0 setgray 5 setlinewidth [10 5] 0 setdash 100 600 moveto 500 600 lineto stroke
gsave 300 700 translate 45 rotate 0 setgray 0 0 40 40 rectfill grestore
showpage
100 100 moveto 200 200 lineto stroke
showpage`));
    expect(r.pages).toBe(2);
    const img = await render(r.doc);
    const at = (x: number, y: number): number[] => px(img, x, 792 - y);
    expect(at(300, 400)[2]).toBeGreaterThan(200);
    expect(at(300, 490)).toEqual([255, 255, 255]);
    expect(at(125, 125)[0]).toBeGreaterThan(200);
    expect(at(125, 125)[1]).toBeLessThan(40);
    expect(at(175, 175)).toEqual([255, 255, 255]);
    expect(at(50, 50)).toEqual([255, 255, 255]);
    expect(at(425, 125)[2]).toBeLessThan(100);
    const page1 = (y: number, x: number): number => px(img, x, 792 - y)[0];
    expect(page1(600, 105)).toBeLessThan(120);
    expect(page1(600, 113)).toBe(255);
    expect(at(300, 720)[0]).toBeLessThan(40);
  });

  it('shows text, with a real reencoded font and correct advances', async () => {
    const r = postScriptToPdf(ps(`%!PS
/Helvetica-Bold findfont 24 scalefont setfont
72 700 moveto (Hello PostScript) show
/Times-Roman 14 selectfont
72 660 moveto (Second line of text) show
(measure) stringwidth pop /w exch def
72 620 moveto (A) show w 0 rmoveto (B) show
/Helvetica findfont dup length dict begin {1 index /FID ne {def} {pop pop} ifelse} forall
/Encoding ISOLatin1Encoding def currentdict end /H-L exch definefont pop
/H-L 12 selectfont 72 580 moveto (caf\\351) show
showpage`));
    const b = saveDocument(r.doc);
    const t = await text(b);
    expect(t).toContain('Hello PostScript');
    expect(t).toContain('Second line of text');
    expect(t).toContain('café');
    const re = PdfDocument.load(b);
    const lines = extractPageText(re, pagesOf(re).page(0).dict, 0).lines;
    expect(lines[0].text).toBe('Hello PostScript');
    expect(lines[0].rect.x0).toBeCloseTo(72, 0);
    const c = analyzePage(re, pagesOf(re).page(0).dict);
    expect(c.texts.some((x) => x.font.baseFont?.includes('Helvetica-Bold'))).toBe(true);
  });

  it('reads images in hex, ASCII85 and procedure form', async () => {
    const r = postScriptToPdf(ps(`%!PS
gsave 100 100 translate 64 64 scale
2 2 8 [2 0 0 -2 0 2] { <00FF80C0> } image grestore
gsave 200 100 translate 64 64 scale
1 1 8 [1 0 0 -1 0 1] {<FF0000>} false 3 colorimage grestore
gsave 300 100 translate 64 64 scale
/DeviceRGB setcolorspace
<< /ImageType 1 /Width 1 /Height 1 /BitsPerComponent 8 /Decode [0 1 0 1 0 1] /ImageMatrix [1 0 0 -1 0 1]
/DataSource currentfile /ASCIIHexDecode filter >> image
00FF00>
grestore
gsave 400 100 translate 64 64 scale 0 0 1 setrgbcolor
8 8 true [8 0 0 -8 0 8] {<FF00FF00FF00FF00>} imagemask grestore
showpage`));
    const img = await render(r.doc);
    const at = (x: number, y: number): number[] => px(img, x, 792 - y);
    expect(at(115, 150)[0]).toBeLessThan(20);
    expect(at(150, 150)[0]).toBeGreaterThan(240);
    expect(at(115, 115)[0]).toBeGreaterThan(100);
    expect(at(230, 130)).toEqual([255, 0, 0]);
    expect(at(330, 130)).toEqual([0, 255, 0]);
    expect(at(430, 160)[2]).toBeGreaterThan(200);
    expect(at(430, 160)[0]).toBeLessThan(30);
    expect(at(430, 155)[0]).toBeGreaterThan(200);
  });

  it('runs Type 3 fonts', async () => {
    const r = postScriptToPdf(ps(`%!PS
10 dict begin
/FontType 3 def /FontMatrix [0.01 0 0 0.01 0 0] def /FontBBox [0 0 100 100] def
/Encoding 256 array def 0 1 255 { Encoding exch /.notdef put } for Encoding 65 /sq put
/CharProcs 2 dict def CharProcs begin /.notdef {} def /sq { 0 0 80 80 rectfill } def end
/BuildChar { 100 0 0 0 100 100 setcachedevice exch begin Encoding exch get CharProcs exch get exec end } def
currentdict end /Squares exch definefont pop
/Squares findfont 50 scalefont setfont 0 0 1 setrgbcolor 100 100 moveto (AA) show
showpage`));
    const img = await render(r.doc);
    const at = (x: number, y: number): number[] => px(img, x, 792 - y);
    expect(at(120, 120)).toEqual([0, 0, 255]);
    expect(at(170, 120)).toEqual([0, 0, 255]);
    expect(at(145, 120)).toEqual([255, 255, 255]);
  });

  it('embeds Type 1 programs and sizes EPS pages from the bounding box', async () => {
    const t1 = parseType1Program(buildType1Font())!;
    expect(t1.widths.get('A')).toBe(700);
    expect(t1.name).toBe('FolioTestBlock');
    const wrap = new TextEncoder().encode(`%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 100 100 400 300\n%%BeginResource: font ${t1.name}\n`);
    const tail = new TextEncoder().encode(`\n%%EndResource\n/${t1.name} findfont 30 scalefont setfont 110 200 moveto (ABA) show\n0 setgray 100 100 20 20 rectfill\nshowpage\n`);
    const source = new Uint8Array(wrap.length + t1.file.length + tail.length);
    source.set(wrap);
    source.set(t1.file, wrap.length);
    source.set(tail, wrap.length + t1.file.length);
    const r = postScriptToPdf(source);
    const b = saveDocument(r.doc);
    const re = PdfDocument.load(b);
    const page = pagesOf(re).page(0).dict;
    expect(pagesOf(re).mediaBox(page).x1).toBe(300);
    expect(pagesOf(re).mediaBox(page).y1).toBe(200);
    expect(fontInventory(re)[0]).toMatchObject({ embedded: true });
    const img = await render(r.doc);
    expect(px(img, 5, 195)[0]).toBeLessThan(40);
    let dark = 0;
    for (let y = 60; y < 120; y++) for (let x = 0; x < 300; x++) if (px(img, x, y)[0] < 128) dark++;
    expect(dark).toBeGreaterThan(400);
    expect(r.warnings).toEqual([]);
    expect(extractPageText(re, page, 0).lines[0].text).toBe('ABA');
    // The two widths are honoured: B starts where the 700-unit A ends, at 30 points.
    const lefts = analyzePage(re, page).texts[0].glyphs.map((g) => g.x);
    expect(lefts[1] - lefts[0]).toBeCloseTo(21, 3);
    expect(lefts[2] - lefts[1]).toBeCloseTo(15, 3);
  });

  it('warns on what it skips and stops runaway programs', () => {
    const r = postScriptToPdf(ps('%!PS\n1 2 mysteryoperator pop pop\nshowpage'));
    expect(r.warnings.join()).toContain('mysteryoperator');
    expect(() => postScriptToPdf(ps('%!PS\n{ 1 pop } loop'), { maxOperations: 1000 })).toThrow(/too long/);
    const caught = postScriptToPdf(ps('%!PS\n{ pop } stopped { 0 setgray 0 0 10 10 rectfill } if showpage'));
    expect(caught.pages).toBe(1);
  });

  it('round-trips its own PostScript and EPS output', async () => {
    const w = 40;
    const h = 40;
    const data = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        data[i] = y < h / 2 ? 255 : 0;
        data[i + 1] = 0;
        data[i + 2] = y < h / 2 ? 0 : 255;
        data[i + 3] = 255;
      }
    }
    const page = { width: w, height: h, data, widthPt: 200, heightPt: 200 };
    const out = rasterPagesToPostScript([page, page], { title: 'Round trip' });
    const head = new TextDecoder('latin1').decode(out.subarray(0, 200));
    expect(head.startsWith('%!PS-Adobe-3.0')).toBe(true);
    expect(head).toContain('%%Pages: 2');
    const r = postScriptToPdf(out);
    expect(r.pages).toBe(2);
    const img = await render(r.doc, 1);
    expect(img.width).toBe(200);
    expect(px(img, 100, 50)).toEqual([255, 0, 0]);
    expect(px(img, 100, 150)).toEqual([0, 0, 255]);
    const eps = rasterPageToEps(page);
    expect(new TextDecoder('latin1').decode(eps.subarray(0, 40))).toContain('EPSF-3.0');
    const e = postScriptToPdf(eps);
    const ei = await render(e.doc);
    expect(ei.width).toBe(200);
    expect(px(ei, 100, 50)).toEqual([255, 0, 0]);
  });
});

describe.skipIf(!PYDEPS)('LTV interop', () => {
  it('passes pyHanko validation of a long-term signature', async () => {
    const root = await generateIdentity({ name: { commonName: 'Interop Root' }, isCA: true, algorithm: 'ECDSA-P256' });
    const rootCert = parseCertificate(root.certificate);
    const issuer = { cert: rootCert, privateKeyPkcs8: root.privateKeyPkcs8, algorithm: root.algorithm };
    const leaf = await generateIdentity({ name: { commonName: 'Interop Signer' }, algorithm: 'ECDSA-P256', issuer, crlUrls: ['http://pki.test/root.crl'] });
    const src = PdfDocument.create();
    pagesOf(src).addPage();
    const signer = pfxSigner({ certificate: parseCertificate(leaf.certificate), chain: [rootCert], privateKeyPkcs8: leaf.privateKeyPkcs8, algorithm: leaf.algorithm });
    const signed = await signPdf(saveDocument(src), { signer, fieldName: 'sig' });
    const crl = await buildCrl({ issuer });
    const { bytes } = await enableLtv(signed, { fetcher: async () => crl });
    const dir = mkdtempSync(join(tmpdir(), 'folio-ltv-'));
    writeFileSync(join(dir, 'a.pdf'), bytes);
    writeFileSync(join(dir, 'root.cer'), root.certificate);
    const out = execFileSync('python', [join(process.cwd(), 'tools/pyhanko_check.py'), PYDEPS!, join(dir, 'a.pdf'), join(dir, 'root.cer')], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    expect(out).toMatch(/intact.*true|bottom_line.*true/i);
  }, 120000);
});
