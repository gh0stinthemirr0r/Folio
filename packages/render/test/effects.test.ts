// Shape effects, by what they leave on the page, and soft masks in headless rendering, which they depend on.
import { describe, it, expect } from 'vitest';
import { zipSync } from 'fflate';
import { N, PdfDict, PdfDocument, newStream, pagesOf, readPptx, saveDocument } from '@folio/core';
import { openPdf, pageText, renderPage } from '../src/index';
import { createNodeHost } from '../../cli/src/host';

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const EMU = 12700;

function deck(shapes: string, theme = ''): Uint8Array {
  const slide = `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shapes}</p:spTree></p:cSld></p:sld>`;
  const rels = (items: Array<[string, string, string]>): Uint8Array => encode(`<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`).join('')}</Relationships>`);
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': encode('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>'),
    '_rels/.rels': rels([['rId1', 'officeDocument', 'ppt/presentation.xml']]),
    'ppt/presentation.xml': encode(`<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="${REL}"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="${400 * EMU}" cy="${300 * EMU}"/></p:presentation>`),
    'ppt/_rels/presentation.xml.rels': rels([['rId1', 'slide', 'slides/slide1.xml']]),
    'ppt/slides/slide1.xml': encode(slide),
    'ppt/slides/_rels/slide1.xml.rels': rels([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml']]),
    'ppt/slideLayouts/slideLayout1.xml': encode('<?xml version="1.0"?><p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sldLayout>'),
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': rels([['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml']]),
    'ppt/slideMasters/slideMaster1.xml': encode('<?xml version="1.0"?><p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sldMaster>'),
  };
  if (theme) {
    files['ppt/slideMasters/_rels/slideMaster1.xml.rels'] = rels([['rId1', 'theme', '../theme/theme1.xml']]);
    files['ppt/theme/theme1.xml'] = encode(theme);
  }
  return zipSync(files);
}

/** A 100 by 100 point blue square at (100, 100), with what else its properties say. */
const square = (extra: string, kind = 'rect'): string =>
  `<p:sp><p:nvSpPr><p:cNvPr id="2" name="s"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${100 * EMU}" y="${100 * EMU}"/><a:ext cx="${100 * EMU}" cy="${100 * EMU}"/></a:xfrm><a:prstGeom prst="${kind}"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="0000FF"/></a:solidFill><a:ln><a:noFill/></a:ln>${extra}</p:spPr></p:sp>`;

async function picture(zip: Uint8Array): Promise<(x: number, y: number) => [number, number, number]> {
  const pdf = await openPdf(saveDocument(readPptx(zip).doc));
  const r = await renderPage(pdf, 0, 72);
  await pdf.close();
  return (x, y) => {
    const i = (y * r.width + x) * 4;
    return [r.data[i], r.data[i + 1], r.data[i + 2]];
  };
}

const WHITE = [255, 255, 255];

describe('shape effects', () => {
  it('a blurred shadow falls off from the edge, on the side it points to', async () => {
    const at = await picture(deck(square('<a:effectLst><a:outerShdw blurRad="127000" dist="127000" dir="0"><a:srgbClr val="000000"/></a:outerShdw></a:effectLst>')));
    expect(at(150, 150)).toEqual([0, 0, 255]);
    const [near, far] = [at(205, 150)[0], at(216, 150)[0]];
    expect(near).toBeLessThan(120);
    expect(far).toBeGreaterThan(near);
    expect(at(240, 150)).toEqual(WHITE);
    expect(at(90, 150)).toEqual(WHITE);
  });

  it('a hard shadow has an edge, and takes its color and opacity from the file', async () => {
    const at = await picture(deck(square('<a:effectLst><a:outerShdw dist="127000" dir="5400000"><a:srgbClr val="FF0000"><a:alpha val="50000"/></a:srgbClr></a:outerShdw></a:effectLst>')));
    const [r, g, b] = at(150, 205);
    expect(r).toBe(255);
    expect(g).toBeGreaterThan(115);
    expect(g).toBeLessThan(140);
    expect(b).toBe(g);
    expect(at(150, 215)).toEqual(WHITE);
  });

  it('a glow shows all around, in its color', async () => {
    const at = await picture(deck(square('<a:effectLst><a:glow rad="127000"><a:srgbClr val="00FF00"/></a:glow></a:effectLst>')));
    for (const [x, y] of [[96, 150], [204, 150], [150, 96], [150, 204]]) {
      const [r, g] = at(x, y);
      expect(g).toBeGreaterThan(200);
      expect(r).toBeLessThan(160);
    }
    expect(at(150, 150)).toEqual([0, 0, 255]);
    expect(at(150, 125 - 40)).toEqual(WHITE);
  });

  it('a soft edge leaves the outline bare and the middle solid', async () => {
    const at = await picture(deck(square('<a:effectLst><a:softEdge rad="127000"/></a:effectLst>')));
    expect(at(101, 150)).toEqual(WHITE);
    expect(at(150, 150)).toEqual([0, 0, 255]);
    const middle = at(108, 150);
    expect(middle[0]).toBeGreaterThan(20);
    expect(middle[0]).toBeLessThan(250);
  });

  it('an inner shadow darkens the side it points to, inside the shape only', async () => {
    const at = await picture(deck(square('<a:effectLst><a:innerShdw blurRad="63500" dist="127000" dir="10800000"><a:srgbClr val="000000"/></a:innerShdw></a:effectLst>')));
    expect(at(102, 150)[2]).toBeLessThan(120);
    expect(at(198, 150)).toEqual([0, 0, 255]);
    expect(at(95, 150)).toEqual(WHITE);
  });

  it('a reflection hangs below, and fades', async () => {
    const at = await picture(deck(square('<a:effectLst><a:reflection stA="50000" endA="0" endPos="50000" dir="5400000" sy="-100000" algn="bl" rotWithShape="0"/></a:effectLst>')));
    const [near, mid, far] = [at(150, 203)[0], at(150, 225)[0], at(150, 260)[0]];
    expect(near).toBeGreaterThan(100);
    expect(near).toBeLessThan(150);
    expect(mid).toBeGreaterThan(near);
    expect(far).toBeGreaterThan(250);
    expect(at(150, 150)).toEqual([0, 0, 255]);
  });

  it('turns only where the file says a shadow turns with its shape', async () => {
    const turned = (with_: string): string => square(`<a:effectLst><a:outerShdw dist="254000" dir="0" rotWithShape="${with_}"><a:srgbClr val="000000"/></a:outerShdw></a:effectLst>`).replace('<a:xfrm>', '<a:xfrm rot="5400000">');
    const staying = await picture(deck(turned('0')));
    const going = await picture(deck(turned('1')));
    // With the shape, a shadow to the right goes to the bottom when the shape turns a quarter to the right.
    expect(going(150, 210)[0]).toBeLessThan(40);
    expect(going(210, 150)).toEqual(WHITE);
    expect(staying(210, 150)[0]).toBeLessThan(40);
    expect(staying(150, 210)).toEqual(WHITE);
  });

  it('a shape with only an outline casts the shadow of its outline', async () => {
    const shape = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="s"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${100 * EMU}" y="${100 * EMU}"/><a:ext cx="${100 * EMU}" cy="${100 * EMU}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln w="${6 * EMU}"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln><a:effectLst><a:outerShdw dist="${10 * EMU}" dir="0"><a:srgbClr val="000000"/></a:outerShdw></a:effectLst></p:spPr></p:sp>`;
    const at = await picture(deck(shape));
    expect(at(110, 150)[0]).toBeLessThan(60);
    expect(at(150, 150)).toEqual(WHITE);
  });

  it('text can carry a shadow of its own', async () => {
    const shape = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="s"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${20 * EMU}" y="${20 * EMU}"/><a:ext cx="${360 * EMU}" cy="${100 * EMU}"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:rPr sz="4000"><a:solidFill><a:srgbClr val="0000FF"/></a:solidFill><a:effectLst><a:outerShdw dist="${4 * EMU}" dir="0"><a:srgbClr val="FF0000"/></a:outerShdw></a:effectLst></a:rPr><a:t>HHHH</a:t></a:r></a:p></p:txBody></p:sp>`;
    const at = await picture(deck(shape));
    let red = 0;
    for (let y = 20; y < 100; y++) for (let x = 20; x < 300; x++) if (at(x, y)[0] > 200 && at(x, y)[2] < 80) red++;
    expect(red).toBeGreaterThan(40);
    // Only once for someone reading or searching it, though it is on the page twice, in a font that is really in the file.
    await createNodeHost();
    const pdf = await openPdf(saveDocument(readPptx(deck(shape)).doc));
    const words = (await pageText(pdf, 0)).replace(/\s+/g, ' ').trim();
    await pdf.close();
    expect(words).toBe('HHHH');
  });

  it('a style reference takes its effect from the theme', async () => {
    const theme = `<?xml version="1.0"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="c"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1></a:clrScheme><a:fontScheme name="f"><a:majorFont><a:latin typeface="Arial"/></a:majorFont><a:minorFont><a:latin typeface="Arial"/></a:minorFont></a:fontScheme><a:fmtScheme name="m"><a:fillStyleLst/><a:lnStyleLst/><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst><a:outerShdw dist="${10 * EMU}" dir="0"><a:srgbClr val="000000"/></a:outerShdw></a:effectLst></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst/></a:fmtScheme></a:themeElements></a:theme>`;
    const styled = (idx: number): string => square('').replace('</p:spPr>', `</p:spPr><p:style><a:lnRef idx="0"><a:schemeClr val="dk1"/></a:lnRef><a:fillRef idx="0"><a:schemeClr val="dk1"/></a:fillRef><a:effectRef idx="${idx}"><a:schemeClr val="dk1"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="dk1"/></a:fontRef></p:style>`);
    const none = await picture(deck(styled(1), theme));
    const shadowed = await picture(deck(styled(2), theme));
    expect(none(205, 150)).toEqual(WHITE);
    expect(shadowed(205, 150)[0]).toBeLessThan(40);
  });
});

describe('soft masks when rendering without a browser', () => {
  it('a mask made of brightness lets through as much as it is bright', async () => {
    const doc = PdfDocument.create();
    const tree = pagesOf(doc);
    const page = tree.addPage([100, 100]);
    const shading = new PdfDict({ ShadingType: 2, ColorSpace: N('DeviceGray'), Coords: [0, 0, 100, 0], Function: new PdfDict({ FunctionType: 2, Domain: [0, 1], N: 1, C0: [0], C1: [1] }), Extend: [true, true] });
    const form = doc.alloc(newStream(encode('/S0 sh'), new PdfDict({ Type: N('XObject'), Subtype: N('Form'), BBox: [0, 0, 100, 100], Group: new PdfDict({ S: N('Transparency'), CS: N('DeviceGray') }), Resources: new PdfDict({ Shading: new PdfDict({ S0: shading }) }) })));
    page.dict.set('Resources', new PdfDict({ ExtGState: new PdfDict({ G0: new PdfDict({ Type: N('ExtGState'), SMask: new PdfDict({ Type: N('Mask'), S: N('Luminosity'), G: form }) }) }) }));
    tree.setContentBytes(page.dict, encode('q /G0 gs 0 0 0 rg 0 0 100 100 re f Q'));
    const pdf = await openPdf(saveDocument(doc));
    const r = await renderPage(pdf, 0, 72);
    await pdf.close();
    const at = (x: number): number => r.data[(50 * r.width + x) * 4];
    expect(at(5)).toBeGreaterThan(225);
    expect(at(50)).toBeGreaterThan(110);
    expect(at(50)).toBeLessThan(145);
    expect(at(95)).toBeLessThan(30);
  });

  it('comes out of a mask in the color that was in force before it', async () => {
    const doc = PdfDocument.create();
    const tree = pagesOf(doc);
    const page = tree.addPage([100, 100]);
    const form = doc.alloc(newStream(encode('1 g 0 0 100 100 re f'), new PdfDict({ Type: N('XObject'), Subtype: N('Form'), BBox: [0, 0, 100, 100], Group: new PdfDict({ S: N('Transparency'), CS: N('DeviceGray') }) })));
    page.dict.set('Resources', new PdfDict({ ExtGState: new PdfDict({ G0: new PdfDict({ Type: N('ExtGState'), SMask: new PdfDict({ Type: N('Mask'), S: N('Luminosity'), G: form }) }) }) }));
    // Red is set, a black square goes through a mask, and what comes after the Q is red again.
    tree.setContentBytes(page.dict, encode('1 0 0 rg q 0 0 0 rg /G0 gs 0 0 100 50 re f Q 0 50 100 50 re f'));
    const pdf = await openPdf(saveDocument(doc));
    const r = await renderPage(pdf, 0, 72);
    await pdf.close();
    const pixel = (y: number): number[] => [...r.data.subarray((y * r.width + 50) * 4, (y * r.width + 50) * 4 + 3)];
    expect(pixel(25)).toEqual([255, 0, 0]);
    expect(pixel(75)).toEqual([0, 0, 0]);
  });
});
