// Windows metafiles, built record by record here so the tests can run anywhere. tools/metafile-check.ps1 makes
// real ones with Windows' own GDI and GDI+ for comparison against what Windows and Word draw.
import { describe, it, expect } from 'vitest';
import { zlibSync, zipSync } from 'fflate';
import { convertToPdf, docxToPdf, extractPageText, officeMetafileBlip, pagesOf, saveDocument, sniffMetafile, PdfDocument } from '@folio/core';
import { openPdf, renderPage } from '../src/index';

class Emf {
  private readonly records: Uint8Array[] = [];

  add(type: number, words: number[], tail?: Uint8Array): this {
    const size = 8 + words.length * 4 + (tail ? tail.length + ((4 - (tail.length % 4)) % 4) : 0);
    const out = new Uint8Array(size);
    const v = new DataView(out.buffer);
    v.setUint32(0, type, true);
    v.setUint32(4, size, true);
    words.forEach((w, i) => v.setInt32(8 + i * 4, w | 0, true));
    if (tail) out.set(tail, 8 + words.length * 4);
    this.records.push(out);
    return this;
  }

  float(type: number, values: Array<['f' | 'i', number]>): this {
    const out = new Uint8Array(8 + values.length * 4);
    const v = new DataView(out.buffer);
    v.setUint32(0, type, true);
    v.setUint32(4, out.length, true);
    values.forEach(([k, x], i) => (k === 'f' ? v.setFloat32(8 + i * 4, x, true) : v.setInt32(8 + i * 4, x, true)));
    this.records.push(out);
    return this;
  }

  bytes(): Uint8Array {
    // A picture of 100 by 100 units on a device of 100 units to the 100 millimeters: one unit, one millimeter.
    const header = new Uint8Array(88);
    const v = new DataView(header.buffer);
    v.setUint32(0, 1, true);
    v.setUint32(4, 88, true);
    [0, 0, 100, 100].forEach((n, i) => v.setInt32(8 + i * 4, n, true));
    [0, 0, 10000, 10000].forEach((n, i) => v.setInt32(24 + i * 4, n, true));
    v.setUint32(40, 0x464d4520, true);
    v.setUint32(44, 0x10000, true);
    v.setInt32(72, 100, true);
    v.setInt32(76, 100, true);
    v.setInt32(80, 100, true);
    v.setInt32(84, 100, true);
    const eof = new Uint8Array(20);
    new DataView(eof.buffer).setUint32(0, 14, true);
    new DataView(eof.buffer).setUint32(4, 20, true);
    const all = [header, ...this.records, eof];
    const total = all.reduce((a, b) => a + b.length, 0);
    const whole = new Uint8Array(total);
    let at = 0;
    for (const r of all) {
      whole.set(r, at);
      at += r.length;
    }
    new DataView(whole.buffer).setUint32(48, total, true);
    new DataView(whole.buffer).setUint32(52, all.length, true);
    return whole;
  }
}

const rgb = (r: number, g: number, b: number): number => r | (g << 8) | (b << 16);
const STOCK_NULL_PEN = 0x80000008;
const STOCK_NULL_BRUSH = 0x80000005;
const brush = (e: Emf, id: number, color: number): Emf => e.add(39, [id, 0, color, 0]).add(37, [id]);
const noPen = (e: Emf): Emf => e.add(37, [STOCK_NULL_PEN]);

async function picture(bytes: Uint8Array, name = 'x.emf'): Promise<{ at: (x: number, y: number) => [number, number, number]; size: [number, number] }> {
  const doc = convertToPdf(name, bytes);
  const pdf = await openPdf(saveDocument(doc));
  const page = await pdf.doc.getPage(1);
  const box = page.getViewport({ scale: 1 });
  const dpi = (72 * 200) / box.width;
  const r = await renderPage(pdf, 0, dpi);
  const scale = r.width / 100;
  return {
    size: [box.width, box.height],
    at: (x, y) => {
      const i = (Math.round(y * scale) * r.width + Math.round(x * scale)) * 4;
      return [r.data[i], r.data[i + 1], r.data[i + 2]];
    },
  };
}

describe('EMF', () => {
  it('knows the file by its signature, at its stated size', async () => {
    const e = noPen(brush(new Emf(), 1, rgb(255, 0, 0))).add(43, [10, 10, 50, 50]);
    expect(sniffMetafile(e.bytes())).toBe('emf');
    expect(sniffMetafile(new Uint8Array(200))).toBe(null);
    const { size } = await picture(e.bytes());
    // A hundred millimeters is 283.46 points.
    expect(size[0]).toBeCloseTo(283.46, 1);
    expect(size[1]).toBeCloseTo(283.46, 1);
  });

  it('draws shapes with their fill and pen, top down', async () => {
    const e = new Emf();
    e.add(38, [2, 0, 4, 0, rgb(0, 0, 255)]).add(37, [2]);
    brush(e, 1, rgb(255, 0, 0)).add(43, [10, 10, 50, 50]);
    const { at } = await picture(e.bytes());
    expect(at(30, 30)).toEqual([255, 0, 0]);
    expect(at(10, 30)).toEqual([0, 0, 255]);
    expect(at(30, 50)).toEqual([0, 0, 255]);
    expect(at(70, 70)).toEqual([255, 255, 255]);
  });

  it('follows the window and viewport, and a turned world', async () => {
    const e = new Emf();
    // Logical units of a thousand across the whole picture.
    e.add(17, [8]).add(9, [1000, 1000]).add(11, [100, 100]);
    noPen(brush(e, 1, rgb(0, 200, 0))).add(43, [500, 500, 1000, 1000]);
    const a = await picture(e.bytes());
    expect(a.at(75, 75)).toEqual([0, 200, 0]);
    expect(a.at(25, 25)).toEqual([255, 255, 255]);

    const t = new Emf();
    noPen(brush(t, 1, rgb(0, 0, 200)));
    t.float(35, [['f', 0], ['f', 1], ['f', -1], ['f', 0], ['f', 80], ['f', 10]]);
    t.add(43, [0, 0, 20, 40]);
    const b = await picture(t.bytes());
    // Twenty across, forty down, turned a quarter to the right from (80, 10): x from 40 to 80, y from 10 to 30.
    expect(b.at(60, 20)).toEqual([0, 0, 200]);
    expect(b.at(85, 20)).toEqual([255, 255, 255]);
    expect(b.at(60, 40)).toEqual([255, 255, 255]);
  });

  it('clips to rectangles, and takes rectangles out', async () => {
    const e = new Emf();
    noPen(brush(e, 1, rgb(200, 0, 0)));
    e.add(30, [20, 20, 80, 80]).add(29, [40, 40, 60, 60]).add(43, [0, 0, 100, 100]);
    const { at } = await picture(e.bytes());
    expect(at(10, 10)).toEqual([255, 255, 255]);
    expect(at(30, 30)).toEqual([200, 0, 0]);
    expect(at(50, 50)).toEqual([255, 255, 255]);
    expect(at(70, 70)).toEqual([200, 0, 0]);
    expect(at(90, 90)).toEqual([255, 255, 255]);
  });

  it('restores what was saved, clip and all', async () => {
    const e = new Emf();
    noPen(brush(e, 1, rgb(0, 0, 200)));
    e.add(33, []).add(30, [0, 0, 10, 10]).add(34, [-1]).add(43, [40, 40, 60, 60]);
    const { at } = await picture(e.bytes());
    expect(at(50, 50)).toEqual([0, 0, 200]);
  });

  it('fills by the even-odd rule when asked, and by winding otherwise', async () => {
    const square = (x0: number, y0: number, x1: number, y1: number): number[] => [x0, y0, x1, y0, x1, y1, x0, y1];
    const poly = (mode: number): Emf => {
      const e = new Emf();
      noPen(brush(e, 1, rgb(0, 150, 0)));
      e.add(19, [mode]);
      return e.add(8, [0, 0, 100, 100, 2, 8, 4, 4, ...square(10, 10, 90, 90), ...square(30, 30, 70, 70)]);
    };
    expect((await picture(poly(1).bytes())).at(50, 50)).toEqual([255, 255, 255]);
    expect((await picture(poly(2).bytes())).at(50, 50)).toEqual([0, 150, 0]);
  });

  it('runs a path through to its fill and to a clip', async () => {
    const e = new Emf();
    noPen(brush(e, 1, rgb(0, 0, 200)));
    e.add(59, []).add(27, [10, 10]).add(54, [50, 10]).add(54, [50, 50]).add(54, [10, 50]).add(61, []).add(60, []).add(62, [0, 0, 100, 100]);
    e.add(59, []).add(42, [60, 60, 100, 100]).add(60, []).add(67, [5]);
    brush(e, 3, rgb(200, 0, 0)).add(43, [0, 0, 100, 100]);
    const { at } = await picture(e.bytes());
    expect(at(30, 30)).toEqual([0, 0, 200]);
    expect(at(80, 80)).toEqual([200, 0, 0]);
    // Outside the ellipse, the corner of its box.
    expect(at(61, 61)).toEqual([255, 255, 255]);
  });

  it('paints bitmaps the right way up, from a chosen part', async () => {
    // Two pixels wide, two tall, in rows from the bottom: red and green, under blue and white.
    const bits = new Uint8Array([0, 0, 255, 0, 255, 0, 0, 0, 255, 0, 0, 255, 255, 255, 0, 0]);
    const bmi = new Uint8Array(40);
    const v = new DataView(bmi.buffer);
    v.setUint32(0, 40, true);
    v.setInt32(4, 2, true);
    v.setInt32(8, 2, true);
    v.setUint16(12, 1, true);
    v.setUint16(14, 24, true);
    const tail = new Uint8Array(bmi.length + bits.length);
    tail.set(bmi);
    tail.set(bits, bmi.length);
    const off = 80;
    const e = new Emf();
    e.add(81, [0, 0, 100, 100, 0, 0, 0, 0, 2, 2, off, 40, off + 40, 16, 0, 0xcc0020, 100, 100], tail);
    const { at } = await picture(e.bytes());
    expect(at(25, 75)).toEqual([255, 0, 0]);
    expect(at(75, 75)).toEqual([0, 255, 0]);
    expect(at(25, 25)).toEqual([0, 0, 255]);
    expect(at(75, 25)).toEqual([255, 255, 255]);
  });

  it('reads gradient fills', async () => {
    const vertex = (x: number, y: number, r: number, g: number, b: number): number[] => [x, y, (g << 16) | r, b];
    const e = new Emf();
    e.add(118, [0, 0, 100, 100, 2, 1, 0, ...vertex(0, 0, 0xff00, 0, 0), ...vertex(100, 100, 0, 0, 0xff00), 0, 1]);
    const { at } = await picture(e.bytes());
    expect(at(5, 50)[0]).toBeGreaterThan(220);
    expect(at(95, 50)[2]).toBeGreaterThan(220);
    expect(at(50, 50)[0]).toBeGreaterThan(90);
    expect(at(50, 50)[0]).toBeLessThan(160);
  });

  it('writes text that can be found, with its gaps and font', async () => {
    const word = 'Hello';
    const face = new Uint8Array(92);
    const fv = new DataView(face.buffer);
    fv.setInt32(0, -10, true);
    fv.setInt32(16, 400, true);
    [...'Arial'].forEach((c, i) => fv.setUint16(28 + i * 2, c.charCodeAt(0), true));
    const text = new Uint8Array(word.length * 2 + word.length * 4);
    const tv = new DataView(text.buffer);
    [...word].forEach((c, i) => {
      tv.setUint16(i * 2, c.charCodeAt(0), true);
      tv.setInt32(word.length * 2 + i * 4, 8, true);
    });
    const e = new Emf();
    e.add(82, [1], face).add(37, [1]).add(18, [1]).add(24, [rgb(0, 0, 0)]);
    const offString = 76;
    e.add(84, [0, 0, 100, 100, 1, 0, 0, 10, 50, word.length, offString, 0, 0, 0, 100, 100, offString + word.length * 2], text);
    const doc = convertToPdf('x.emf', e.bytes());
    expect(extractPageText(doc, pagesOf(doc).page(0).dict, 0).text.replace(/\s/g, '')).toContain('Hello');
    const { at } = await picture(e.bytes());
    let dark = 0;
    for (let x = 10; x < 60; x++) for (let y = 50; y < 60; y++) if (at(x, y)[0] < 128) dark++;
    expect(dark).toBeGreaterThan(5);
  });

  it('survives damage: short records and offsets that point nowhere', () => {
    const e = new Emf();
    e.add(84, [0, 0, 100, 100, 1, 0, 0, 10, 50, 500000, 2000000, 0, 0, 0, 0, 0, 2000000]);
    e.add(81, [0, 0, 100, 100, 0, 0, 0, 0, 2, 2, 2000000, 40, 2000000, 16, 0, 0xcc0020, 100, 100]);
    e.add(8, [0, 0, 100, 100, 1000000, 1000000]);
    const doc = convertToPdf('x.emf', e.bytes());
    expect(doc).toBeInstanceOf(PdfDocument);
    const bytes = e.bytes();
    new DataView(bytes.buffer).setUint32(92, 0xffffffff, true);
    expect(convertToPdf('x.emf', bytes)).toBeInstanceOf(PdfDocument);
  });
});

/** EMF+ records inside comments of an EMF. */
function plusComment(records: Array<[number, number, Uint8Array]>): [number, number[], Uint8Array] {
  const size = records.reduce((a, r) => a + 12 + r[2].length, 0);
  const data = new Uint8Array(4 + size);
  const v = new DataView(data.buffer);
  v.setUint32(0, 0x2b464d45, true);
  let at = 4;
  for (const [type, flags, body] of records) {
    v.setUint16(at, type, true);
    v.setUint16(at + 2, flags, true);
    v.setUint32(at + 4, 12 + body.length, true);
    v.setUint32(at + 8, body.length, true);
    data.set(body, at + 12);
    at += 12 + body.length;
  }
  return [70, [data.length], data];
}

const le = (...items: Array<['u' | 'f', number]>): Uint8Array => {
  const out = new Uint8Array(items.length * 4);
  const v = new DataView(out.buffer);
  items.forEach(([k, x], i) => (k === 'u' ? v.setUint32(i * 4, x >>> 0, true) : v.setFloat32(i * 4, x, true)));
  return out;
};

const PLUS_HEADER: [number, number, Uint8Array] = [0x4001, 0, le(['u', 0xdbc01002], ['u', 0], ['u', 96], ['u', 96])];

describe('EMF+', () => {
  it('fills rectangles with transparency, skipping the older copy of the same picture', async () => {
    const fill: [number, number, Uint8Array] = [0x400a, 0x8000, le(['u', 0x800000ff], ['u', 1], ['f', 20], ['f', 20], ['f', 60], ['f', 60])];
    const e = new Emf();
    const [t, words, tail] = plusComment([PLUS_HEADER, fill]);
    e.add(t, words, tail);
    // What a reader without EMF+ would draw instead, which this must not.
    noPen(brush(e, 1, rgb(255, 0, 0))).add(43, [0, 0, 100, 100]);
    const { at } = await picture(e.bytes());
    expect(at(5, 5)).toEqual([255, 255, 255]);
    const [r, g, b] = at(50, 50);
    expect(b).toBe(255);
    expect(r).toBeGreaterThan(110);
    expect(r).toBeLessThan(145);
    expect(g).toBe(r);
  });

  it('follows its world transform and page units', async () => {
    const scale: [number, number, Uint8Array] = [0x402e, 0, le(['f', 2], ['f', 2])];
    const fill: [number, number, Uint8Array] = [0x400a, 0x8000, le(['u', 0xff00c800], ['u', 1], ['f', 10], ['f', 10], ['f', 20], ['f', 20])];
    const e = new Emf();
    const [t, words, tail] = plusComment([PLUS_HEADER, scale, fill]);
    e.add(t, words, tail);
    const { at } = await picture(e.bytes());
    expect(at(40, 40)).toEqual([0, 200, 0]);
    expect(at(70, 70)).toEqual([255, 255, 255]);
    expect(at(15, 15)).toEqual([255, 255, 255]);
  });

  it('plays the older records again after it asks for them', async () => {
    const e = new Emf();
    const [t1, w1, tail1] = plusComment([PLUS_HEADER, [0x4004, 0, new Uint8Array(0)]]);
    e.add(t1, w1, tail1);
    noPen(brush(e, 1, rgb(255, 0, 0))).add(43, [0, 0, 50, 50]);
    const { at } = await picture(e.bytes());
    expect(at(25, 25)).toEqual([255, 0, 0]);
  });
});

/** A small placeable WMF. */
function wmf(records: number[][]): Uint8Array {
  const body = records.flat();
  const size = 22 + 18 + body.length * 2 + 6;
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x9ac6cdd7, true);
  v.setInt16(6, 0, true);
  v.setInt16(8, 0, true);
  v.setInt16(10, 100, true);
  v.setInt16(12, 100, true);
  v.setUint16(14, 96, true);
  v.setUint16(22, 1, true);
  v.setUint16(24, 9, true);
  v.setUint16(26, 0x300, true);
  v.setUint32(28, (size - 22) / 2, true);
  body.forEach((w, i) => v.setUint16(40 + i * 2, w & 0xffff, true));
  v.setUint32(40 + body.length * 2, 3, true);
  return out;
}

const wr = (fn: number, ...params: number[]): number[] => [(3 + params.length) & 0xffff, ((3 + params.length) >>> 16) & 0xffff, fn, ...params];

describe('WMF', () => {
  it('draws shapes through objects it creates, in the lowest free slots', async () => {
    const data = wmf([
      wr(0x020b, 0, 0),
      wr(0x020c, 100, 100),
      wr(0x02fc, 0, 0x00ff, 0x0000, 0), // A red brush, slot 0.
      wr(0x02fa, 5, 0, 0, 0, 0), // No pen, slot 1.
      wr(0x012d, 0),
      wr(0x012d, 1),
      wr(0x041b, 50, 50, 10, 10), // Rectangle: bottom, right, top, left.
      wr(0x01f0, 0),
      wr(0x02fc, 0, 0xff00, 0x0000, 0), // Green, back in slot 0.
      wr(0x012d, 0),
      wr(0x0418, 90, 90, 60, 60), // Ellipse.
    ]);
    expect(sniffMetafile(data)).toBe('wmf');
    const { at, size } = await picture(data, 'x.wmf');
    expect(size[0]).toBeCloseTo(75, 1);
    expect(at(30, 30)).toEqual([255, 0, 0]);
    expect(at(75, 75)).toEqual([0, 255, 0]);
    expect(at(55, 30)).toEqual([255, 255, 255]);
  });

  it('writes text from its own character set', async () => {
    const name = [...'Arial'].map((c) => c.charCodeAt(0));
    const face = [(name[1] << 8) | name[0], (name[3] << 8) | name[2], name[4]];
    const data = wmf([
      wr(0x020b, 0, 0),
      wr(0x020c, 100, 100),
      wr(0x02fb, 0xfff0, 0, 0, 0, 400, 0, 0, 0, 0, ...face, ...new Array(13).fill(0)),
      wr(0x012d, 0),
      wr(0x0102, 1),
      wr(0x0521, 2, 0x6948, 50, 10),
    ]);
    const doc = convertToPdf('x.wmf', data);
    expect(extractPageText(doc, pagesOf(doc).page(0).dict, 0).text).toContain('Hi');
  });
});

describe('metafiles inside Office files', () => {
  it('a picture in a Word file comes through as drawing, with no image to be seen', async () => {
    const e = noPen(brush(new Emf(), 1, rgb(0, 128, 255))).add(43, [0, 0, 100, 100]);
    const encode = (s: string): Uint8Array => new TextEncoder().encode(s);
    const zip = zipSync({
      '[Content_Types].xml': encode('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="emf" ContentType="image/x-emf"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
      '_rels/.rels': encode('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
      'word/_rels/document.xml.rels': encode('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.emf"/></Relationships>'),
      'word/media/image1.emf': e.bytes(),
      'word/document.xml': encode('<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body><w:p><w:r><w:drawing><wp:inline><wp:extent cx="1270000" cy="1270000"/><wp:docPr id="1" name="p"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="p"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId9"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1270000" cy="1270000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p><w:sectPr><w:pgSz w:w="4000" w:h="4000"/><w:pgMar w:top="400" w:right="400" w:bottom="400" w:left="400" w:header="0" w:footer="0" w:gutter="0"/></w:sectPr></w:body></w:document>'),
    });
    const doc = docxToPdf(zip);
    const pdf = await openPdf(saveDocument(doc));
    const r = await renderPage(pdf, 0, 72);
    const i = (Math.round(60) * r.width + Math.round(60)) * 4;
    expect([r.data[i], r.data[i + 1], r.data[i + 2]]).toEqual([0, 128, 255]);
    const page = await pdf.doc.getPage(1);
    const ops = await page.getOperatorList();
    // Nothing was turned into pixels: the only painted things are paths.
    const OPS = await import('pdfjs-dist/legacy/build/pdf.mjs');
    expect(ops.fnArray).not.toContain(OPS.OPS.paintImageXObject);
  });

  it('unpacks one as the old binary files store it', () => {
    const inner = new Uint8Array(100).fill(7);
    const packed = zlibSync(inner);
    const header = new Uint8Array(34 + packed.length);
    const v = new DataView(header.buffer);
    v.setUint32(0, inner.length, true);
    v.setUint32(20, 1270000, true);
    v.setUint32(24, 635000, true);
    v.setUint32(28, packed.length, true);
    header[32] = 0;
    header[33] = 0xfe;
    header.set(packed, 34);
    const m = officeMetafileBlip(header);
    expect(m?.bytes).toEqual(inner);
    expect(m?.size).toEqual([100, 50]);
  });
});
