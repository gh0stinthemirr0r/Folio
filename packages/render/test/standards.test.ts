// PDF/A, PDF/UA and Content Credentials, judged by reference tools that share no code with Folio. Each
// group runs when its tool is named, and is skipped otherwise:
//   FOLIO_VERAPDF   "<java>|<greenfield-apps.jar>", for veraPDF
//   FOLIO_C2PA      a folder holding the c2pa-python package
//   FOLIO_PYDEPS    a folder holding Pillow and fontTools
import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PdfDocument, saveDocument, pagesOf, stampText, stampImage, addField, createAnnotation, addAttachment, encodePng, cmykIccProfile, textToPdf, CffProgram, CFF_STANDARD_STRINGS, MAC_GLYPH_NAMES,
  newStream, N, PdfDict, generateIdentity, parseCertificate, writePkcs12, OID, addProvenance, readProvenance, parsePkcs12, standardFontFile, checkConformance, repairConformance,
  issueTimestampToken, pfxSigner, extractPageText,
} from '@folio/core';
import { HostCapabilities, runCommand } from '@folio/commands';
import { createNodeHost } from '../../cli/src/host';
import { bundledFontPath, imageDifference, openPdf, renderPage } from '../src/index';

const work = mkdtempSync(join(tmpdir(), 'folio-standards-'));
let host: HostCapabilities;
beforeAll(async () => {
  host = await createNodeHost();
});

const png = encodePng({ width: 8, height: 8, components: 3, data: new Uint8Array(192).fill(90) });

/** A page with a little of everything that the standards have something to say about. */
function everything(): Uint8Array {
  const d = PdfDocument.create();
  const t = pagesOf(d);
  t.addPage();
  t.addPage();
  stampText(d, 0, { text: 'A heading in Helvetica', fontSize: 22, bold: true, anchor: 'top-left', offsetX: 60, offsetY: 60 });
  stampText(d, 0, { text: 'Body text in a font the file does not carry, with accents: café, naïve.', fontSize: 11, anchor: 'top-left', offsetX: 60, offsetY: 100 });
  stampImage(d, 0, { image: png, width: 60, anchor: 'bottom-left', offsetX: 60, offsetY: 60 });
  stampText(d, 1, { text: 'A second page', fontSize: 11, anchor: 'top-left', offsetX: 60, offsetY: 60 });
  addField(d, { name: 'name', type: 'text', pageIndex: 0, rect: { x0: 60, y0: 300, x1: 300, y1: 324 }, value: 'Ada' });
  addField(d, { name: 'agree', type: 'checkbox', pageIndex: 0, rect: { x0: 60, y0: 260, x1: 78, y1: 278 } });
  createAnnotation(d, { type: 'Text', pageIndex: 0, rect: { x0: 10, y0: 10, x1: 30, y1: 30 }, contents: 'A note', author: 'Reviewer' });
  createAnnotation(d, { type: 'Square', pageIndex: 1, rect: { x0: 100, y0: 100, x1: 200, y1: 200 }, color: [1, 0, 0], contents: 'A box' });
  addAttachment(d, 'data.txt', new TextEncoder().encode('attached'));
  return saveDocument(d);
}

/** CMYK and RGB side by side, in every place a device color can hide. */
function colorful(): Uint8Array {
  const d = PdfDocument.create();
  const t = pagesOf(d);
  const { dict: page } = t.addPage();
  const res = t.resources(page);
  const form = newStream(new TextEncoder().encode('0 1 1 0 k 0 0 40 40 re f\n'), new PdfDict({ Type: N('XObject'), Subtype: N('Form'), BBox: [0, 0, 40, 40], Resources: new PdfDict() }));
  res.set('XObject', new PdfDict({ F0: d.alloc(form) }));
  res.set('ColorSpace', new PdfDict({ Spot: [N('Separation'), N('Brand Blue'), N('DeviceCMYK'), new PdfDict({ FunctionType: 2, Domain: [0, 1], N: 1, C0: [0, 0, 0, 0], C1: [1, 0.5, 0, 0] })] }));
  res.set('Shading', new PdfDict({ S0: new PdfDict({ ShadingType: 2, ColorSpace: N('DeviceCMYK'), Coords: [0, 0, 100, 0], Function: new PdfDict({ FunctionType: 2, Domain: [0, 1], N: 1, C0: [0, 0, 0, 0], C1: [0, 1, 0, 0] }) }) }));
  t.setContentBytes(page, new TextEncoder().encode('q 1 0 0 0 k 50 50 100 100 re f Q q 0 1 0 rg 200 50 100 100 re f Q q 0.2 0.4 0.6 0 K 2 w 50 200 100 100 re S Q /Spot cs 1 scn 200 200 100 100 re f q 1 0 0 1 350 50 cm /F0 Do Q q 100 0 0 100 350 200 cm /S0 sh Q\n'));
  return saveDocument(d);
}

const VERAPDF = process.env.FOLIO_VERAPDF?.split('|');

function veraPdf(flavour: string, file: string): { compliant: boolean; failed: string[] } {
  const r = spawnSync(VERAPDF![0], ['-cp', VERAPDF![1], 'org.verapdf.apps.GreenfieldCliWrapper', '--format', 'mrr', '--maxfailuresdisplayed', '1', '--flavour', flavour, file], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const compliant = /isCompliant="true"/.test(r.stdout);
  const failed = [...r.stdout.matchAll(/clause="([^"]+)" testNumber="(\d+)" status="failed"/g)].map((m) => `${m[1]}-${m[2]}`);
  return { compliant, failed };
}

describe.skipIf(!VERAPDF)('veraPDF, the reference validator', () => {
  const flavours: Array<{ id: string; part: string; conformance: string }> = [
    { id: '1b', part: '1', conformance: 'B' },
    { id: '2b', part: '2', conformance: 'B' },
    { id: '2u', part: '2', conformance: 'U' },
    { id: '3b', part: '3', conformance: 'B' },
    { id: '3u', part: '3', conformance: 'U' },
    { id: '2a', part: '2', conformance: 'A' },
    { id: '3a', part: '3', conformance: 'A' },
  ];
  it.each(flavours)('accepts what Folio calls PDF/A-$id', async ({ id, part, conformance }) => {
    for (const [name, input] of [['everything', everything()], ['color', colorful()], ['text', saveDocument(textToPdf('A plain document.\n\nWith two paragraphs of text in it.'))]] as const) {
      const r = await runCommand('standards.pdfa', { bytes: input, params: { part, conformance }, host });
      const report = r.report as { passed: boolean; remaining: Array<{ ruleId: string; message: string }> };
      const file = join(work, `${name}-${id}.pdf`);
      writeFileSync(file, r.bytes!);
      const judged = veraPdf(id, file);
      // Folio must never claim more than the validator grants, and here nothing should stop either. The
      // accessible level does ask for alternate text on pictures, which Folio holds it to and veraPDF does not check.
      const holds = conformance === 'A' && name === 'everything' ? ['ua.figure-no-alt'] : [];
      expect({ name, id, failed: judged.failed, folio: report.remaining.map((x) => x.ruleId) }).toEqual({ name, id, failed: [], folio: holds });
      expect(report.passed).toBe(!holds.length);
      expect(judged.compliant).toBe(true);
    }
  }, 180000);

  it('accepts what Folio calls PDF/UA-1', async () => {
    const input = saveDocument(textToPdf('# A heading\n\nA plain document with a heading.\n\nAnd another paragraph.'));
    const r = await runCommand('standards.pdfua', { bytes: input, params: { title: 'A test', language: 'en-US' }, host });
    const report = r.report as { passed: boolean; remaining: Array<{ ruleId: string; message: string }> };
    const file = join(work, 'ua.pdf');
    writeFileSync(file, r.bytes!);
    const judged = veraPdf('ua1', file);
    expect({ failed: judged.failed, folio: report.remaining.map((x) => x.message) }).toEqual({ failed: [], folio: [] });
    expect(judged.compliant).toBe(true);
  }, 120000);

  it('says a picture needs alternate text, as the validator does', async () => {
    const d = PdfDocument.create();
    pagesOf(d).addPage();
    stampImage(d, 0, { image: png, width: 60, anchor: 'bottom-left', offsetX: 60, offsetY: 60 });
    const r = await runCommand('standards.pdfua', { bytes: saveDocument(d), params: { title: 'A test', language: 'en-US' }, host });
    const report = r.report as { passed: boolean; remaining: Array<{ ruleId: string }> };
    expect(report.passed).toBe(false);
    expect(report.remaining.map((x) => x.ruleId)).toContain('ua.figure-no-alt');
    const file = join(work, 'ua-figure.pdf');
    writeFileSync(file, r.bytes!);
    expect(veraPdf('ua1', file).failed).toContain('7.3-1');
  }, 120000);

  it('agrees that Folio itself gets to the file on disk', async () => {
    const r = await runCommand('standards.pdfa', { bytes: everything(), params: { part: '2', conformance: 'B' }, host });
    const again = PdfDocument.load(r.bytes!);
    expect(checkConformance(again, { part: 2, conformance: 'B' })).toEqual([]);
  });
});

describe('what the check and the repair share', () => {
  it('finds nothing to repair twice', () => {
    const doc = PdfDocument.load(everything());
    const first = repairConformance(doc, { part: 2, conformance: 'B' });
    expect(first.applied.length).toBeGreaterThan(0);
    const again = PdfDocument.load(saveDocument(doc));
    expect(repairConformance(again, { part: 2, conformance: 'B' }).applied.filter((a) => !/operators/.test(a))).toEqual([]);
  });

  it('leaves text where it was, drawn the same, when a font is swapped for one with other widths', async () => {
    const input = everything();
    const r = await runCommand('standards.pdfa', { bytes: input, params: { part: '2', conformance: 'B' }, host });
    const [a, b] = [await openPdf(input), await openPdf(r.bytes!)];
    const [x, y] = [await renderPage(a, 0, 72, { annotations: false }), await renderPage(b, 0, 72, { annotations: false })];
    expect(imageDifference(x, y)).toBeLessThan(0.02);
    await a.close();
    await b.close();
  });

  it('keeps text extractable through a re-encoding', async () => {
    const r = await runCommand('standards.pdfa', { bytes: everything(), params: { part: '2', conformance: 'U' }, host });
    const text = await runCommand('doc.text', { bytes: r.bytes!, params: {}, host });
    expect(JSON.stringify(text.report)).toContain('café');
  });

  it('reports what it cannot fix', () => {
    const d = PdfDocument.create();
    const { dict: page } = pagesOf(d).addPage();
    const res = pagesOf(d).resources(page);
    // A composite font, not embedded, whose codes say nothing about what they stand for.
    const cid = new PdfDict({ Type: N('Font'), Subtype: N('CIDFontType2'), BaseFont: N('Mystery'), FontDescriptor: d.alloc(new PdfDict({ Type: N('FontDescriptor'), FontName: N('Mystery'), Flags: 4 })) });
    const font = new PdfDict({ Type: N('Font'), Subtype: N('Type0'), BaseFont: N('Mystery'), Encoding: N('Identity-H'), DescendantFonts: [d.alloc(cid)] });
    res.set('Font', new PdfDict({ F0: d.alloc(font) }));
    pagesOf(d).setContentBytes(page, new TextEncoder().encode('BT /F0 12 Tf 72 700 Td <0041> Tj ET\n'));
    const out = repairConformance(d, { part: 2, conformance: 'B' });
    expect(out.findings.map((f) => f.ruleId)).toContain('font.not-embedded');
    expect(out.findings.find((f) => f.ruleId === 'font.not-embedded')!.fixable).toBe(false);
  });
});

describe.skipIf(!process.env.FOLIO_PYDEPS)('font programs and color, against independent readers', () => {
  const py = (code: string, ...args: string[]): string => execFileSync('python', ['-c', code, process.env.FOLIO_PYDEPS!, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });

  it('reads CFF widths and names as fontTools does', () => {
    for (const name of ['Times-Roman', 'Times-BoldItalic', 'Courier', 'Symbol', 'ZapfDingbats'] as const) {
      const file = bundledFontPath(standardFontFile(name));
      const expected = JSON.parse(py(`
import sys, json
sys.path.insert(0, sys.argv[1])
from fontTools.cffLib import CFFFontSet
c = CFFFontSet()
c.decompile(open(sys.argv[2], 'rb'), None)
top = c[c.fontNames[0]]
out = {}
for g in top.charset:
    cs = top.CharStrings[g]
    cs.decompile()
    width = None
    try:
        from fontTools.pens.basePen import NullPen
        cs.draw(NullPen())
        width = cs.width
    except Exception:
        pass
    out[g] = width
print(json.dumps(out))
`, file)) as Record<string, number>;
      const cff = new CffProgram(new Uint8Array(readFileSync(file)));
      expect(cff.glyphNames.length).toBe(Object.keys(expected).length);
      for (const [g, w] of Object.entries(expected)) {
        const gid = cff.gidOfName(g)!;
        expect(gid, `${name} ${g}`).toBeDefined();
        expect(Math.round(cff.widthOfGid(gid)!), `${name} ${g}`).toBe(Math.round(w));
      }
    }
  });

  it('has the same standard tables as fontTools', () => {
    const tables = JSON.parse(py(`
import sys, json
sys.path.insert(0, sys.argv[1])
from fontTools.cffLib import cffStandardStrings
from fontTools.ttLib.standardGlyphOrder import standardGlyphOrder
print(json.dumps({'cff': cffStandardStrings, 'mac': standardGlyphOrder}))
`)) as { cff: string[]; mac: string[] };
    expect([...CFF_STANDARD_STRINGS]).toEqual(tables.cff);
    expect([...MAC_GLYPH_NAMES]).toEqual(tables.mac);
  });

  it('makes a CMYK profile that Little CMS reads, and that means what it says', () => {
    const file = join(work, 'folio-cmyk.icc');
    writeFileSync(file, cmykIccProfile());
    const out = JSON.parse(py(`
import sys, json
sys.path.insert(0, sys.argv[1])
from PIL import Image, ImageCms
src = ImageCms.ImageCmsProfile(sys.argv[2])
dst = ImageCms.createProfile('sRGB')
t = ImageCms.buildTransform(src, dst, 'CMYK', 'RGB', renderingIntent=1)
out = {}
for name, c in {'paper': (0,0,0,0), 'black': (0,0,0,255), 'cyan': (255,0,0,0), 'magenta': (0,255,0,0), 'yellow': (0,0,255,0), 'mid': (0,0,0,128)}.items():
    im = Image.new('CMYK', (1, 1), c)
    out[name] = ImageCms.applyTransform(im, t).getpixel((0, 0))
back = ImageCms.buildTransform(dst, src, 'RGB', 'CMYK', renderingIntent=1)
out['white_back'] = ImageCms.applyTransform(Image.new('RGB', (1, 1), (255, 255, 255)), back).getpixel((0, 0))
out['class'] = ImageCms.getProfileName(src).strip()
print(json.dumps(out))
`, file)) as Record<string, number[]> & { class: string };
    expect(out.class).toContain('Folio');
    expect(Math.min(...out.paper)).toBeGreaterThan(245);
    expect(Math.max(...out.black)).toBeLessThan(70);
    expect(out.cyan[0]).toBeLessThan(out.cyan[1]);
    expect(out.cyan[0]).toBeLessThan(out.cyan[2]);
    expect(out.magenta[1]).toBeLessThan(out.magenta[0]);
    expect(out.yellow[2]).toBeLessThan(out.yellow[0]);
    expect(out.mid[0]).toBeGreaterThan(out.black[0]);
    expect(Math.max(...out.white_back)).toBeLessThan(16);
  });
});

describe.skipIf(!process.env.FOLIO_PYDEPS)('comments put into a Word file, as python-docx reads them', () => {
  it('finds them, on the right paragraph', async () => {
    const base = await runCommand('create.fromFile', { params: { file: new TextEncoder().encode('First paragraph here.\n\nThe second paragraph is the one to mark.\n'), fileName: 'a.txt' }, host });
    const marked = await runCommand('comments.markText', { bytes: base.bytes!, params: { find: 'second paragraph', type: 'Highlight', contents: 'Look here' }, host });
    const docx = await runCommand('export.docx', { bytes: base.bytes!, params: {}, host });
    const out = await runCommand('comments.toWord', { bytes: marked.bytes!, params: { word: docx.files![0].data }, host });
    const file = join(work, 'with-comments.docx');
    writeFileSync(file, out.files![0].data);
    const seen = JSON.parse(execFileSync('python', ['-c', `
import sys, json
sys.path.insert(0, sys.argv[1])
import docx
d = docx.Document(sys.argv[2])
marked = [p.text for p in d.paragraphs if p._p.xpath('.//w:commentRangeStart')]
print(json.dumps({'comments': [c.text for c in d.comments], 'marked': marked}))
`, process.env.FOLIO_PYDEPS!, file], { encoding: 'utf8' })) as { comments: string[]; marked: string[] };
    expect(seen.comments).toEqual(['Look here']);
    expect(seen.marked.join(' ')).toContain('second paragraph');
  });
});

async function issuedSigner(): Promise<{ pfx: Uint8Array; root: Uint8Array }> {
  const ca = await generateIdentity({ name: { commonName: 'Test Root', organization: 'Folio Test' }, isCA: true, algorithm: 'ECDSA-P256' });
  const leaf = await generateIdentity({ name: { commonName: 'Test Signer', organization: 'Folio Test' }, algorithm: 'ECDSA-P256', usage: 'signing', extKeyUsage: [OID.ekuEmailProtection], issuer: { cert: parseCertificate(ca.certificate), privateKeyPkcs8: ca.privateKeyPkcs8, algorithm: ca.algorithm } });
  return { pfx: writePkcs12({ privateKeyPkcs8: leaf.privateKeyPkcs8, certificate: leaf.certificate, chain: [ca.certificate], friendlyName: 'Test Signer' } as never, 'pw'), root: ca.certificate };
}

const GS = process.env.FOLIO_GS;
describe.skipIf(!GS)('PostScript, through Ghostscript', () => {
  const PS = `%!PS-Adobe-3.0
/Times-Roman findfont 24 scalefont setfont
72 700 moveto (Distilled by a full interpreter) show
<< /ShadingType 2 /ColorSpace /DeviceRGB /Coords [72 0 540 0] /Function << /FunctionType 2 /Domain [0 1] /C0 [1 0 0] /C1 [0 0 1] /N 1 >> >> shfill
showpage
`;

  it('runs Ghostscript when asked for it, and takes a settings file', async () => {
    const host = await createNodeHost();
    expect(host.distill).toBeTruthy();
    const out = await runCommand('create.distill', { params: { file: new TextEncoder().encode(PS), engine: 'ghostscript' }, fileName: 'in.ps', host });
    expect((out.report as { engine: string }).engine).toBe('external');
    const doc = PdfDocument.load(out.bytes!);
    expect(extractPageText(doc, pagesOf(doc).page(0).dict, 0).lines.map((l) => l.text).join(' ')).toContain('Distilled by a full interpreter');
    // A picture of 600 dpi, and settings that bring it down to 72.
    const image = `%!PS-Adobe-3.0\n72 72 scale 0 0 translate 1 1 scale /picstr 1800 string def 600 600 8 [600 0 0 -600 0 600] {currentfile picstr readhexstring pop} false 3 colorimage\n${'AA5533'.repeat(360000)}\nshowpage\n`;
    const plain = await runCommand('create.distill', { params: { file: new TextEncoder().encode(image), engine: 'ghostscript' }, fileName: 'in.ps', host });
    const settings = '<< /DownsampleColorImages true /ColorImageDownsampleType /Average /ColorImageResolution 72 /ColorImageDownsampleThreshold 1.0 /AutoFilterColorImages false /ColorImageFilter /FlateEncode >> setdistillerparams';
    const lower = await runCommand('create.distill', { params: { file: new TextEncoder().encode(image), jobOptions: new TextEncoder().encode(settings), engine: 'ghostscript' }, fileName: 'in.ps', host });
    const widthOf = (bytes: Uint8Array): number => {
      const d = PdfDocument.load(bytes);
      const xo = d.dictOf(pagesOf(d).resources(pagesOf(d).page(0).dict).get('XObject'))!;
      const image0 = d.resolve([...xo.map.values()][0]) as unknown as { dict: PdfDict };
      return d.numberOf(image0.dict.get('Width'), 0);
    };
    expect(widthOf(plain.bytes!)).toBe(600);
    expect(widthOf(lower.bytes!)).toBe(72);
  }, 180000);

  it('reads PostScript and EPS that Folio writes, to the same picture', async () => {
    const host = await createNodeHost();
    const doc = PdfDocument.create();
    const tree = pagesOf(doc);
    const p = tree.addPage([300, 200]);
    tree.setContentBytes(p.dict, new TextEncoder().encode('1 0 0 rg 20 20 120 80 re f 0 0 1 rg 160 100 120 80 re f'));
    const source = saveDocument(doc);
    const ps = await runCommand('export.ps', { bytes: source, params: { dpi: 144 }, fileName: 'x.pdf', host });
    const eps = await runCommand('export.eps', { bytes: source, params: { dpi: 144 }, fileName: 'x.pdf', host });
    const original = await renderPage(await openPdf(source), 0, 72);
    for (const [name, data, flags] of [['x.ps', ps.files![0].data, []], ['x.eps', eps.files![0].data, ['-dEPSCrop']]] as Array<[string, Uint8Array, string[]]>) {
      const file = join(work, name);
      writeFileSync(file, data);
      const out = join(work, `${name}.pdf`);
      execFileSync(GS!, ['-q', '-dSAFER', '-dBATCH', '-dNOPAUSE', '-sDEVICE=pdfwrite', ...flags, `-sOutputFile=${out}`, file]);
      const back = await renderPage(await openPdf(new Uint8Array(readFileSync(out))), 0, 72);
      expect([back.width, back.height]).toEqual([original.width, original.height]);
      expect(imageDifference(original as never, back as never)).toBeLessThan(0.03);
    }
  }, 180000);
});

const C2PA = process.env.FOLIO_C2PA;
describe.skipIf(!C2PA)('Content Credentials, by the C2PA reference library', () => {
  const check = (anchors: string, file: string): { state: string; failures: string[]; manifests: number } => {
    const r = spawnSync('python', ['-I', join(process.cwd(), 'tools', 'c2pa_check.py'), C2PA!, anchors, file], { encoding: 'utf8', maxBuffer: 1 << 26 });
    return JSON.parse(r.stdout.slice(0, r.stdout.lastIndexOf('}') + 1));
  };
  const pem = (der: Uint8Array): string => `-----BEGIN CERTIFICATE-----\n${Buffer.from(der).toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;

  it('accepts a time stamp on the signature', async () => {
    const ca = await generateIdentity({ name: { commonName: 'Stamp Root', organization: 'Folio Test' }, isCA: true, algorithm: 'ECDSA-P256' });
    const issuer = { cert: parseCertificate(ca.certificate), privateKeyPkcs8: ca.privateKeyPkcs8, algorithm: ca.algorithm };
    const leaf = await generateIdentity({ name: { commonName: 'Test Signer', organization: 'Folio Test' }, algorithm: 'ECDSA-P256', usage: 'signing', extKeyUsage: [OID.ekuEmailProtection], issuer });
    const tsa = await generateIdentity({ name: { commonName: 'Test Time Stamps', organization: 'Folio Test' }, algorithm: 'ECDSA-P256', usage: 'signing', extKeyUsage: [OID.ekuTimeStamping], issuer });
    const anchors = join(work, 'stamp-anchors.pem');
    writeFileSync(anchors, pem(ca.certificate));
    const signer = { certificate: parseCertificate(leaf.certificate), chain: [parseCertificate(ca.certificate)], privateKeyPkcs8: leaf.privateKeyPkcs8, algorithm: leaf.algorithm };
    const tsaSigner = pfxSigner({ certificate: parseCertificate(tsa.certificate), chain: [parseCertificate(ca.certificate)], privateKeyPkcs8: tsa.privateKeyPkcs8, algorithm: tsa.algorithm } as never);
    const { bytes } = await addProvenance(everything(), { signer, title: 'Stamped', timestamp: (imprint, alg) => issueTimestampToken(imprint, alg, { signer: tsaSigner }) });
    const file = join(work, 'c2pa-stamped.pdf');
    writeFileSync(file, bytes);
    const judged = check(anchors, file) as unknown as { state: string; failures: string[]; successes: string[] };
    expect(judged.failures).toEqual([]);
    expect(judged.state).toBe('Trusted');
    expect(judged.successes.join()).toMatch(/timeStamp.validated/);
    expect(judged.successes.join()).toMatch(/timeStamp.trusted/);
    const seen = await readProvenance(bytes, { trustAnchors: [parseCertificate(ca.certificate)] });
    expect(seen.status).toBe('valid');
    expect(seen.active?.timeStamp?.authority).toBe('Test Time Stamps');
  }, 120000);

  it('trusts what Folio signs, through a chain of changes, and catches tampering', async () => {
    const { pfx, root } = await issuedSigner();
    const anchors = join(work, 'anchors.pem');
    writeFileSync(anchors, pem(root));
    const id = parsePkcs12(pfx, 'pw');
    const signer = { certificate: id.certificate, chain: id.chain, privateKeyPkcs8: id.privateKeyPkcs8, algorithm: id.algorithm };
    const first = await addProvenance(everything(), { signer, title: 'A document' });
    expect(first.warnings).toEqual([]);
    const file1 = join(work, 'c2pa-1.pdf');
    writeFileSync(file1, first.bytes);
    const judged1 = check(anchors, file1);
    expect(judged1.failures).toEqual([]);
    expect(judged1.state).toBe('Trusted');
    expect((await readProvenance(first.bytes, { trustAnchors: [parseCertificate(root)] })).status).toBe('valid');

    const second = await addProvenance(first.bytes, { signer, actions: ['c2pa.edited'] });
    const file2 = join(work, 'c2pa-2.pdf');
    writeFileSync(file2, second.bytes);
    const judged2 = check(anchors, file2);
    expect(judged2.failures).toEqual([]);
    expect(judged2.manifests).toBe(2);

    const tampered = second.bytes.slice();
    tampered[300] ^= 1;
    const file3 = join(work, 'c2pa-3.pdf');
    writeFileSync(file3, tampered);
    expect(check(anchors, file3).failures).toContain('assertion.dataHash.mismatch');
    expect((await readProvenance(tampered)).status).toBe('changed');
  }, 120000);
});
