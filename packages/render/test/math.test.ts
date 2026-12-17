// Equations in Word and PowerPoint files, checked by what ends up where on the page. Runs with whatever math font
// this machine has, or none. The measured comparison with Word itself is in tools/office_compare.py's samples.
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { zipSync } from 'fflate';
import { TrueTypeFont, docxToPdf, extractPageText, pagesOf, pptxToPdf, saveDocument, setNamedFontProvider } from '@folio/core';
import { openPdf, renderPage } from '../src/index';

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);
const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"';

function word(body: string): Uint8Array {
  return zipSync({
    '[Content_Types].xml': encode('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': encode('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': encode(`<?xml version="1.0"?><w:document ${NS}><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="0" w:footer="0" w:gutter="0"/></w:sectPr></w:body></w:document>`),
  });
}

const r = (t: string): string => `<m:r><m:t>${t}</m:t></m:r>`;
const display = (inner: string): string => `<w:p><m:oMathPara><m:oMath>${inner}</m:oMath></m:oMathPara></w:p>`;

interface Spot {
  x: number;
  y: number;
  size: number;
}

/** Where each character was put, by reading the finished file with an independent reader. */
async function charactersOf(bytes: Uint8Array): Promise<Map<string, Spot[]>> {
  const pdf = await openPdf(bytes);
  const page = await pdf.doc.getPage(1);
  const content = await page.getTextContent();
  const out = new Map<string, Spot[]>();
  for (const item of content.items as Array<{ str: string; transform: number[] }>) {
    const s = item.str;
    if (!s.trim()) continue;
    const key = [...s].map(plainLetter).join('');
    const spot = { x: item.transform[4], y: item.transform[5], size: Math.hypot(item.transform[2], item.transform[3]) };
    out.set(key, [...(out.get(key) ?? []), spot]);
  }
  await pdf.close();
  return out;
}

/** Math italic letters read as the letters they are. */
function plainLetter(c: string): string {
  const cp = c.codePointAt(0)!;
  if (cp >= 0x1d434 && cp <= 0x1d44d) return String.fromCharCode(0x41 + cp - 0x1d434);
  if (cp >= 0x1d44e && cp <= 0x1d467) return String.fromCharCode(0x61 + cp - 0x1d44e);
  if (cp === 0x210e) return 'h';
  return c;
}

const allText = (doc: ReturnType<typeof docxToPdf>): string => [...extractPageText(doc, pagesOf(doc).page(0).dict, 0).text].map(plainLetter).join('');

for (const mode of ['with a math font if this machine has one', 'with no math font'] as const) {
  describe(`equations ${mode}`, () => {
    beforeAll(() => {
      if (mode === 'with no math font') setNamedFontProvider(null);
      else {
        const path = 'C:/Windows/Fonts/cambria.ttc';
        setNamedFontProvider((family) => (family === 'Cambria Math' && existsSync(path) ? TrueTypeFont.singleFromCollection(new Uint8Array(readFileSync(path)), 'Cambria Math') : null));
      }
    });

    it('a fraction puts its top above its bottom, centered on the same spot', async () => {
      const doc = docxToPdf(word(display(`<m:f><m:num>${r('a')}</m:num><m:den>${r('b')}</m:den></m:f>`)));
      const at = await charactersOf(saveDocument(doc));
      const [a, b] = [at.get('a')![0], at.get('b')![0]];
      expect(a.y).toBeGreaterThan(b.y + 8);
      expect(Math.abs(a.x - b.x)).toBeLessThan(2);
      // On its own line, in the middle of a column 468 points wide that starts at 72.
      expect(a.x).toBeGreaterThan(280);
      expect(a.x).toBeLessThan(330);
    });

    it('scripts sit above and below, and smaller', async () => {
      const doc = docxToPdf(word(display(`<m:sSubSup><m:e>${r('x')}</m:e><m:sub>${r('i')}</m:sub><m:sup>${r('n')}</m:sup></m:sSubSup>`)));
      const at = await charactersOf(saveDocument(doc));
      const [x, i, n] = [at.get('x')![0], at.get('i')![0], at.get('n')![0]];
      expect(n.y).toBeGreaterThan(x.y);
      expect(i.y).toBeLessThan(x.y);
      expect(n.x).toBeGreaterThan(x.x);
      expect(i.size).toBeLessThan(x.size);
      expect(n.size).toBeLessThan(x.size);
    });

    it('an equation in a line of text sits on that line, between the words', async () => {
      const doc = docxToPdf(word(`<w:p><w:r><w:t xml:space="preserve">before </w:t></w:r><m:oMath><m:sSup><m:e>${r('x')}</m:e><m:sup>${r('2')}</m:sup></m:sSup></m:oMath><w:r><w:t xml:space="preserve"> after</w:t></w:r></w:p>`));
      const text = allText(doc);
      expect(text).toContain('before');
      expect(text).toContain('after');
      const at = await charactersOf(saveDocument(doc));
      const x = at.get('x')![0];
      const words = [...at.entries()].flatMap(([k, v]) => (/before|after/.test(k) ? v : []));
      for (const w of words) expect(Math.abs(w.y - x.y)).toBeLessThan(1);
    });

    it('sets the bracket, the radical and the matrix around what they hold', async () => {
      const m = `<m:m>${['a', 'b'].map((c) => `<m:mr><m:e>${r(c)}</m:e><m:e>${r(`${c}${c}`)}</m:e></m:mr>`).join('')}</m:m>`;
      const doc = docxToPdf(word(display(`<m:d><m:e>${m}</m:e></m:d>`) + display(`<m:rad><m:deg>${r('3')}</m:deg><m:e>${r('z')}</m:e></m:rad>`)));
      const at = await charactersOf(saveDocument(doc));
      // A reader may join neighbours into one string, so each is found by what it contains.
      const starting = (c: string): Spot => [...at.entries()].find(([k]) => k.includes(c))![1][0];
      const a = starting('a');
      const b = starting('b');
      expect(a.y).toBeGreaterThan(b.y + 8);
      expect(Math.abs(a.x - b.x)).toBeLessThan(2);
      const three = starting('3');
      const z = starting('z');
      expect(three.size).toBeLessThan(z.size);
      expect(three.x).toBeLessThan(z.x);
      expect(three.y).toBeGreaterThan(z.y);
    });

    it('draws something where a fraction bar and a tall bracket should be', async () => {
      const f = `<m:f><m:num>${r('a')}</m:num><m:den>${r('b')}</m:den></m:f>`;
      const doc = docxToPdf(word(display(`<m:d><m:e>${f}</m:e></m:d>`)));
      const pdf = await openPdf(saveDocument(doc));
      const raster = await renderPage(pdf, 0, 144);
      const width = raster.width;
      let dark = 0;
      for (let i = 0; i < width * raster.height; i++) if (raster.data[i * 4] < 100) dark++;
      expect(dark).toBeGreaterThan(50);
      await pdf.close();
    });

    it('keeps a long equation within its column by breaking it before an operator', async () => {
      const terms = Array.from({ length: 60 }, (_, i) => r(`x${i}`) + r('+')).join('');
      const doc = docxToPdf(word(display(`${terms}${r('y')}`)));
      const at = await charactersOf(saveDocument(doc));
      const spots = [...at.values()].flat();
      expect(Math.max(...spots.map((s) => s.x))).toBeLessThan(560);
      expect(new Set(spots.map((s) => Math.round(s.y))).size).toBeGreaterThan(1);
    });

    it('reads every kind of structure without giving up', () => {
      const kinds = [
        `<m:nary><m:naryPr><m:chr m:val="∑"/><m:limLoc m:val="undOvr"/></m:naryPr><m:sub>${r('i')}</m:sub><m:sup>${r('n')}</m:sup><m:e>${r('x')}</m:e></m:nary>`,
        `<m:func><m:fName><m:r><m:rPr><m:sty m:val="p"/></m:rPr><m:t>sin</m:t></m:r></m:fName><m:e>${r('x')}</m:e></m:func>`,
        `<m:acc><m:accPr><m:chr m:val="\u0302"/></m:accPr><m:e>${r('x')}</m:e></m:acc>`,
        `<m:bar><m:barPr><m:pos m:val="top"/></m:barPr><m:e>${r('x')}</m:e></m:bar>`,
        `<m:limLow><m:e>${r('lim')}</m:e><m:lim>${r('n')}</m:lim></m:limLow>`,
        `<m:limUpp><m:e>${r('x')}</m:e><m:lim>${r('n')}</m:lim></m:limUpp>`,
        `<m:groupChr><m:e>${r('abc')}</m:e></m:groupChr>`,
        `<m:borderBox><m:e>${r('x')}</m:e></m:borderBox>`,
        `<m:box><m:e>${r('x')}</m:e></m:box>`,
        `<m:eqArr><m:e>${r('x&amp;=1')}</m:e><m:e>${r('y&amp;=2')}</m:e></m:eqArr>`,
        `<m:phant><m:e>${r('x')}</m:e></m:phant>`,
        `<m:sPre><m:sub>${r('1')}</m:sub><m:sup>${r('2')}</m:sup><m:e>${r('X')}</m:e></m:sPre>`,
        `<m:f><m:fPr><m:type m:val="skw"/></m:fPr><m:num>${r('a')}</m:num><m:den>${r('b')}</m:den></m:f>`,
        `<m:f><m:fPr><m:type m:val="lin"/></m:fPr><m:num>${r('a')}</m:num><m:den>${r('b')}</m:den></m:f>`,
        `<m:f><m:fPr><m:type m:val="noBar"/></m:fPr><m:num>${r('a')}</m:num><m:den>${r('b')}</m:den></m:f>`,
        `<m:r><m:rPr><m:nor/></m:rPr><m:t>text</m:t></m:r>`,
        `<m:r><m:rPr><m:scr m:val="double-struck"/></m:rPr><m:t>R</m:t></m:r>`,
        '<m:unknownThing/>',
        '<m:f/>',
        '<m:d/>',
        '<m:rad/>',
        '<m:m/>',
      ];
      for (const k of kinds) {
        const doc = docxToPdf(word(display(k)));
        expect(saveDocument(doc).length, k).toBeGreaterThan(100);
      }
    });
  });
}

describe('equations in PowerPoint', () => {
  it('reads the equation itself rather than the picture of it kept for older readers', async () => {
    const eq = `<a14:m xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main"><m:oMathPara xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:oMath><m:sSup><m:e><m:r><a:rPr lang="en-US" sz="2400" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"/><m:t>x</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup></m:oMath></m:oMathPara></a14:m>`;
    const shape = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="t"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="4572000" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p>${eq}</a:p></p:txBody></p:sp>`;
    const alternate = `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" Requires="a14">${shape}</mc:Choice><mc:Fallback><p:sp><p:nvSpPr><p:cNvPr id="3" name="f"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>FALLBACK</a:t></a:r></a:p></p:txBody></p:sp></mc:Fallback></mc:AlternateContent>`;
    const slide = `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${alternate}</p:spTree></p:cSld></p:sld>`;
    const zip = zipSync({
      '[Content_Types].xml': encode('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>'),
      '_rels/.rels': encode('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>'),
      'ppt/presentation.xml': encode('<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>'),
      'ppt/_rels/presentation.xml.rels': encode('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>'),
      'ppt/slides/slide1.xml': encode(slide),
      'ppt/slides/_rels/slide1.xml.rels': encode('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>'),
      'ppt/slideLayouts/slideLayout1.xml': encode('<?xml version="1.0"?><p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sldLayout>'),
      'ppt/slideLayouts/_rels/slideLayout1.xml.rels': encode('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>'),
      'ppt/slideMasters/slideMaster1.xml': encode('<?xml version="1.0"?><p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sldMaster>'),
    });
    const doc = pptxToPdf(zip);
    const text = allText(doc);
    expect(text).toContain('x');
    expect(text).toContain('2');
    expect(text).not.toContain('FALLBACK');
  });
});
