// Print production: plates and overprinting, the object inspector, trapping, flattening and PostScript.
// Ghostscript checks all of these from outside: see tools/separations_check.py and tools/postscript_check.py.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CMap, parseColorSpace, DEFAULT_TRAP_PRESET, N, PdfDict, PdfDocument, PlateRaster, PROCESS_INKS, addCutPage, addPlatePages, analyzePage, analyzeTransparency, applyFlatten, compositePlates, documentToPostScript, findText,
  flattenAnnotations, fontsOf, inspectPoint, newStream, pagesOf, planFlatten, saveDocument, tileFromPlates, trapDocument,
} from '@folio/core';
import { bundledFontPath, openPdf, pageText, renderPage } from '../src/index';

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);

function page(content: string, extra: (d: PdfDocument, res: PdfDict) => void = () => undefined): PdfDocument {
  const d = PdfDocument.create();
  const tree = pagesOf(d);
  const p = tree.addPage([200, 200]).dict;
  const res = tree.resources(p);
  res.set('ExtGState', new PdfDict({
    OP: new PdfDict({ Type: N('ExtGState'), OP: true, op: true, OPM: 1 }),
    A50: new PdfDict({ Type: N('ExtGState'), ca: 0.5, CA: 0.5 }),
  }));
  res.set('Font', new PdfDict({ F1: fontsOf(d).standard('Helvetica').ref }));
  extra(d, res);
  tree.addContent(p, encode(content));
  return d;
}

const spotSpace = (d: PdfDocument, res: PdfDict): void => {
  const fn = new PdfDict({ FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: [0, 0.6, 1, 0], N: 1 });
  res.set('ColorSpace', new PdfDict({ Sp: [N('Separation'), N('Orange'), N('DeviceCMYK'), d.alloc(fn)] }));
};

/** Draws a page's plates, as the commands do, for reading ink values by point. */
async function platesOf(d: PdfDocument, dpi = 72, index = 0): Promise<{ width: number; height: number; plates: PlateRaster[]; at: (ink: string, x: number, y: number) => number }> {
  const copy = PdfDocument.load(saveDocument(d));
  const inks = [...PROCESS_INKS.map((name) => ({ name, kind: 'process' as const }))];
  const made = addPlatePages(copy, index, inks);
  const pdf = await openPdf(saveDocument(copy));
  const plates: PlateRaster[] = [];
  let width = 0;
  let height = 0;
  for (const plate of made.plates) {
    const picture = await renderPage(pdf, plate.page, dpi, { annotations: false });
    width = picture.width;
    height = picture.height;
    const data = new Uint8Array(width * height);
    for (let i = 0; i < data.length; i++) data[i] = 255 - picture.data[i * 4];
    plates.push({ name: plate.name, kind: plate.kind, alternate: plate.alternate, data });
  }
  await pdf.close();
  const k = dpi / 72;
  return {
    width,
    height,
    plates,
    at: (ink, x, y) => {
      const plate = plates.find((p) => p.name === ink);
      if (!plate) return 0;
      return plate.data[Math.floor((200 - y) * k) * width + Math.floor(x * k)] / 255;
    },
  };
}

describe('plates', () => {
  it('shows what knocks out and what overprints', async () => {
    const d = page(`1 0 0 0 k 10 10 180 180 re f
0 0 1 0 k 20 120 40 40 re f
/OP gs 0 0 1 0 k 120 120 40 40 re f
`);
    const { at } = await platesOf(d);
    // The plain yellow box clears the cyan plate under it.
    expect(at('Cyan', 40, 140)).toBe(0);
    expect(at('Yellow', 40, 140)).toBe(1);
    // The overprinting one leaves it.
    expect(at('Cyan', 140, 140)).toBe(1);
    expect(at('Yellow', 140, 140)).toBe(1);
    expect(at('Cyan', 100, 60)).toBe(1);
    expect(at('Yellow', 100, 60)).toBe(0);
  });

  it('keeps a spot ink on a plate of its own, and leaves it alone where process colors overprint', async () => {
    const d = page(`/Sp cs 0.5 scn 10 10 180 180 re f
0 0 0 1 k 20 120 40 40 re f
/OP gs 0 0 0 1 k 120 120 40 40 re f
`, spotSpace);
    const copy = PdfDocument.load(saveDocument(d));
    const made = addPlatePages(copy, 0, [{ name: 'Orange', kind: 'spot' }]);
    const pdf = await openPdf(saveDocument(copy));
    const picture = await renderPage(pdf, made.plates[0].page, 72);
    await pdf.close();
    const ink = (x: number, y: number): number => (255 - picture.data[((200 - y) * picture.width + x) * 4]) / 255;
    expect(ink(100, 60)).toBeCloseTo(0.5, 1);
    expect(ink(40, 140)).toBe(0);
    expect(ink(140, 140)).toBeCloseTo(0.5, 1);
  });

  it('separates images by their own samples', async () => {
    const d = page('q 100 0 0 100 50 50 cm /I Do Q\n', (doc, res) => {
      const data = new Uint8Array(4).fill(0);
      data.set([51, 102, 153, 204]);
      res.set('XObject', new PdfDict({ I: doc.alloc(newStream(data, new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: 1, Height: 1, BitsPerComponent: 8, ColorSpace: N('DeviceCMYK') }))) }));
    });
    const { at } = await platesOf(d);
    expect(at('Cyan', 100, 100)).toBeCloseTo(0.2, 2);
    expect(at('Magenta', 100, 100)).toBeCloseTo(0.4, 2);
    expect(at('Yellow', 100, 100)).toBeCloseTo(0.6, 2);
    expect(at('Black', 100, 100)).toBeCloseTo(0.8, 2);
  });

  it('blends transparency as CMYK does', async () => {
    const d = page(`1 0 0 0 k 10 10 180 180 re f
/A50 gs 0 1 0 0 k 50 50 100 100 re f
`);
    const { at } = await platesOf(d);
    expect(at('Magenta', 100, 100)).toBeCloseTo(0.5, 1);
    expect(at('Cyan', 100, 100)).toBeCloseTo(0.5, 1);
    expect(at('Cyan', 20, 20)).toBe(1);
  });

  it('takes the look of a gradient apart too', async () => {
    const d = page('q 0 0 200 200 re W n /A sh Q\n', (doc, res) => {
      res.set('Shading', new PdfDict({ A: new PdfDict({ ShadingType: 2, ColorSpace: N('DeviceCMYK'), Coords: [0, 0, 200, 0], Function: new PdfDict({ FunctionType: 2, Domain: [0, 1], C0: [1, 0, 0, 0], C1: [0, 0, 1, 0], N: 1 }) }) }));
    });
    const { at } = await platesOf(d);
    expect(at('Cyan', 20, 100)).toBeCloseTo(0.9, 1);
    expect(at('Yellow', 20, 100)).toBeCloseTo(0.1, 1);
    expect(at('Yellow', 180, 100)).toBeCloseTo(0.9, 1);
  });

  it('shows overprinting when plates are put together', async () => {
    const d = page(`1 0 0 0 k 10 10 180 180 re f
/OP gs 0 0 1 0 k 120 120 40 40 re f
`);
    const { width, height, plates } = await platesOf(d);
    const rgba = compositePlates(width, height, plates);
    const at = (x: number, y: number): number[] => {
      const i = ((200 - y) * width + x) * 4;
      return [rgba[i], rgba[i + 1], rgba[i + 2]];
    };
    const cyan = at(60, 60);
    const both = at(140, 140);
    expect(cyan[2]).toBeGreaterThan(150);
    // Yellow over cyan is green: the blue has gone, and the green stays.
    expect(both[2]).toBeLessThan(120);
    expect(both[1]).toBeGreaterThan(both[2] + 40);
  });
});

describe('the object inspector', () => {
  it('lists what is at a point, from the top down', () => {
    const d = page(`1 0 0 0 k 10 10 180 180 re f
/OP gs 0 0.5 0 0 k 50 50 100 100 re f
BT /F1 20 Tf 0 0 0 1 k 60 90 Td (Word) Tj ET
`);
    const at = inspectPoint(d, 0, 70, 95);
    expect(at.map((o) => o.kind)).toEqual(['text', 'path', 'path']);
    expect(at[0].text?.value).toBe('Word');
    expect(at[0].fill?.inks).toEqual({ Black: 100 });
    expect(at[1].overprintFill).toBe(true);
    expect(at[1].fill?.inks).toEqual({ Magenta: 50 });
    expect(at[2].overprintFill).toBe(false);
    expect(at[2].fill?.space).toBe('DeviceCMYK');
    expect(inspectPoint(d, 0, 20, 20).map((o) => o.kind)).toEqual(['path']);
    expect(inspectPoint(d, 0, 2, 2)).toEqual([]);
  });

  it('follows the shape of a path, not its box', () => {
    const d = page('0 0 1 0 k 10 10 m 190 10 l 10 190 l h f\n');
    expect(inspectPoint(d, 0, 30, 30)).toHaveLength(1);
    expect(inspectPoint(d, 0, 170, 170)).toHaveLength(0);
  });

  it('describes an image', () => {
    const d = page('q 100 0 0 100 50 50 cm /I Do Q\n', (doc, res) => {
      res.set('XObject', new PdfDict({ I: doc.alloc(newStream(new Uint8Array(40000).fill(9), new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: 200, Height: 200, BitsPerComponent: 8, ColorSpace: N('DeviceGray') }))) }));
    });
    const [o] = inspectPoint(d, 0, 100, 100);
    expect(o.image).toMatchObject({ pixelWidth: 200, pixelHeight: 200, ppi: 144, colorSpace: 'DeviceGray', bitsPerComponent: 8 });
  });
});

/** Slides one plate along, as a press does, and counts paper showing where there should be ink all the way across. */
function gaps(plates: PlateRaster[], width: number, height: number, ink: string, shift: number, row: number): number {
  let count = 0;
  for (let x = 0; x < width; x++) {
    let any = false;
    for (const plate of plates) {
      const from = plate.name === ink ? x - shift : x;
      if (from >= 0 && from < width && plate.data[row * width + from] > 40) any = true;
    }
    if (!any && x > width * 0.2 && x < width * 0.8) count++;
  }
  return count;
}

describe('trapping', () => {
  const abutting = (): PdfDocument => page(`1 0 0 0 k 20 50 80 100 re f
0 1 0 0 k 100 50 80 100 re f
`);

  it('closes the gap a slip of the plates would leave', async () => {
    const before = abutting();
    const row = 100;
    const dpi = 288;
    const raw = await platesOf(before, dpi);
    // A quarter of a point of slip shows paper between the two.
    expect(gaps(raw.plates, raw.width, raw.height, 'Magenta', 1, row * 4)).toBeGreaterThan(0);
    const d = abutting();
    const r = trapDocument(d, DEFAULT_TRAP_PRESET);
    expect(r.traps).toBe(1);
    const trapped = await platesOf(reloadDoc(d), dpi);
    expect(gaps(trapped.plates, trapped.width, trapped.height, 'Magenta', 1, row * 4)).toBe(0);
    expect(gaps(trapped.plates, trapped.width, trapped.height, 'Cyan', -1, row * 4)).toBe(0);
    // The lighter cyan grows into the magenta, and magenta stays put.
    expect(trapped.at('Cyan', 100.1, 100)).toBe(1);
    expect(trapped.at('Magenta', 99.5, 100)).toBe(0);
    expect(trapped.at('Cyan', 100.5, 100)).toBe(0);
  });

  it('marks the file as trapped', () => {
    const d = abutting();
    d.trailer.set('Info', new PdfDict());
    trapDocument(d, DEFAULT_TRAP_PRESET);
    expect(d.nameOf(d.dictOf(d.trailer.get('Info'))?.get('Trapped'))).toBe('True');
  });

  it('leaves alone what cannot show a gap', () => {
    // One color holding all the other has: no plate can slip away and leave paper.
    const shared = page(`1 0 0 0 k 20 50 80 100 re f
1 0.5 0 0 k 100 50 80 100 re f
`);
    expect(trapDocument(shared, DEFAULT_TRAP_PRESET).traps).toBe(0);
    // Overprinting has no gap to close.
    const over = page(`1 0 0 0 k 20 50 80 100 re f
/OP gs 0 1 0 0 k 100 50 80 100 re f
`);
    expect(trapDocument(over, DEFAULT_TRAP_PRESET).traps).toBe(0);
    // Not touching.
    const apart = page(`1 0 0 0 k 20 50 40 100 re f
0 1 0 0 k 120 50 40 100 re f
`);
    expect(trapDocument(apart, DEFAULT_TRAP_PRESET).traps).toBe(0);
  });

  it('gives black its own width, and lets ink settings have their say', async () => {
    const d = page(`0 0 1 0 k 20 50 80 100 re f
0 0 0 1 k 100 50 80 100 re f
`);
    trapDocument(d, { ...DEFAULT_TRAP_PRESET, blackWidth: 2, defaultWidth: 0.5 });
    const { at } = await platesOf(reloadDoc(d), 288);
    // Yellow goes two points under the black, and no further.
    expect(at('Yellow', 101.5, 100)).toBe(1);
    expect(at('Yellow', 102.5, 100)).toBe(0);
    const varnish = page(`/Sp cs 1 scn 20 50 80 100 re f
0 1 0 0 k 100 50 80 100 re f
`, spotSpace);
    expect(trapDocument(varnish, DEFAULT_TRAP_PRESET, ).traps).toBe(1);
    const ignored = page(`/Sp cs 1 scn 20 50 80 100 re f
0 1 0 0 k 100 50 80 100 re f
`, spotSpace);
    expect(trapDocument(ignored, DEFAULT_TRAP_PRESET, { inks: { Orange: { type: 'Transparent' } } }).traps).toBe(0);
  });

  it('traps a spot color on its own plate', async () => {
    const d = page(`/Sp cs 1 scn 20 50 80 100 re f
0 0 0 0.9 k 100 50 80 100 re f
`, spotSpace);
    expect(trapDocument(d, DEFAULT_TRAP_PRESET).traps).toBe(1);
    const copy = PdfDocument.load(saveDocument(d));
    const made = addPlatePages(copy, 0, [{ name: 'Orange', kind: 'spot' }]);
    const pdf = await openPdf(saveDocument(copy));
    const picture = await renderPage(pdf, made.plates[0].page, 288);
    await pdf.close();
    const ink = (x: number, y: number): number => (255 - picture.data[(Math.floor((200 - y) * 4) * picture.width + Math.floor(x * 4)) * 4]) / 255;
    expect(ink(100.2, 100)).toBeCloseTo(1, 1);
    expect(ink(102, 100)).toBe(0);
  });

  it('traps text and lines against what they sit on', () => {
    const d = page(`1 0 0 0 k 10 10 180 180 re f
BT /F1 40 Tf 0 0 1 0 k 30 80 Td (Word) Tj ET
0 1 0 0 K 3 w 20 30 m 180 30 l S
`);
    const r = trapDocument(d, DEFAULT_TRAP_PRESET);
    expect(r.traps).toBe(2);
    const text = analyzePage(reloadDoc(d), pagesOf(d).page(0).dict).texts;
    expect(text.map((t) => t.text).join('')).toBe('Word');
  });
});

const reloadDoc = (d: PdfDocument): PdfDocument => PdfDocument.load(saveDocument(d));

async function flattenedWith(d: PdfDocument, dpi = 144): Promise<PdfDocument> {
  const plan = planFlatten(d, 0);
  const tiles = [];
  if (plan.clusters.length) {
    const copy = PdfDocument.load(saveDocument(d));
    const crop = pagesOf(d).cropBox(pagesOf(d).page(0).dict);
    const k = dpi / 72;
    for (const cluster of plan.clusters) {
      const cut = addCutPage(copy, 0, cluster.cut);
      const made = addPlatePages(copy, cut, PROCESS_INKS.map((name) => ({ name, kind: 'process' as const })));
      const pdf = await openPdf(saveDocument(copy));
      const r = cluster.rect;
      const px0 = Math.floor((r.x0 - crop.x0) * k);
      const py0 = Math.floor((crop.y1 - r.y1) * k);
      const w = Math.ceil((r.x1 - r.x0) * k);
      const h = Math.ceil((r.y1 - r.y0) * k);
      const plates: PlateRaster[] = [];
      for (const plate of made.plates) {
        const picture = await renderPage(pdf, plate.page, dpi, { annotations: false });
        const data = new Uint8Array(w * h);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data[y * w + x] = 255 - picture.data[((py0 + y) * picture.width + px0 + x) * 4];
        plates.push({ name: plate.name, kind: plate.kind, data });
      }
      await pdf.close();
      tiles.push({ image: tileFromPlates(d, { width: w, height: h, plates }), rect: { x0: crop.x0 + px0 / k, y0: crop.y1 - (py0 + h) / k, x1: crop.x0 + (px0 + w) / k, y1: crop.y1 - py0 / k } });
    }
  }
  applyFlatten(d, plan, tiles);
  return reloadDoc(d);
}

describe('flattening', () => {
  it('turns what lies over nothing into the solid color it shows as, in its own color space', async () => {
    const d = page(`/A50 gs 1 0 0 0 k 50 50 100 100 re f
`);
    const before = await platesOf(d);
    const after = await flattenedWith(d);
    expect(analyzeTransparency(after)[0].objects).toBe(0);
    const paths = analyzePage(after, pagesOf(after).page(0).dict).paths;
    expect(paths).toHaveLength(1);
    expect(paths[0].fillColor.space.family).toBe('DeviceCMYK');
    expect(paths[0].fillColor.comps[0]).toBeCloseTo(0.5, 5);
    expect(analyzePage(after, pagesOf(after).page(0).dict).images).toHaveLength(0);
    const plates = await platesOf(after);
    expect(plates.at('Cyan', 100, 100)).toBeCloseTo(before.at('Cyan', 100, 100), 1);
  });

  it('makes a picture of only what overlaps, in the inks of the page, and keeps the rest as it was', async () => {
    const text = 'BT /F1 14 Tf 0 0 0 1 k 20 170 Td (Stays as text) Tj ET\n';
    const d = page(`${text}0 1 0 0 k 20 20 40 40 re f
1 0 0 0 k 100 60 60 60 re f
/A50 gs 0 0 1 0 k 110 70 60 60 re f
`);
    const before = await platesOf(d, 144);
    const after = await flattenedWith(d);
    expect(analyzeTransparency(after)[0].objects).toBe(0);
    const content = analyzePage(after, pagesOf(after).page(0).dict);
    expect(content.images).toHaveLength(1);
    expect(content.images[0].bbox.x1 - content.images[0].bbox.x0).toBeCloseTo(60, 0);
    expect(content.images[0].stream?.dict.get('ColorSpace')).toEqual(N('DeviceCMYK'));
    // The text and the box off to one side are still what they were.
    expect(content.texts.filter((t) => t.renderMode !== 3).map((t) => t.text).join('')).toContain('Stays as text');
    expect(content.paths.some((p) => p.bbox.x1 === 60)).toBe(true);
    const plates = await platesOf(after, 144);
    for (const ink of PROCESS_INKS) {
      for (const [x, y] of [[130, 100], [115, 75], [165, 125], [30, 30], [105, 65]]) {
        expect(plates.at(ink, x, y)).toBeCloseTo(before.at(ink, x, y), 1);
      }
    }
  });

  it('keeps what is above the picture above it, and transparent words findable', async () => {
    const d = page(`0 1 0 0 k 20 20 100 100 re f
/A50 gs BT /F1 20 Tf 0 0 0 1 k 30 60 Td (Faint) Tj ET
q /OP gs Q
`);
    const after = await flattenedWith(d);
    expect(findText(after, { query: 'Faint' })).toHaveLength(1);
    expect(analyzeTransparency(after)[0].objects).toBe(0);
    const pdf = await openPdf(saveDocument(after));
    expect(await pageText(pdf, 0)).toContain('Faint');
    await pdf.close();
  });
});

describe('PostScript', () => {
  const GS = process.env.FOLIO_GS;

  const withFont = (): PdfDocument => {
    const d = PdfDocument.create();
    const tree = pagesOf(d);
    const p = tree.addPage([300, 200]).dict;
    const font = fontsOf(d).embed(new Uint8Array(readFileSync(bundledFontPath('LiberationSans-Regular.ttf'))));
    const res = tree.resources(p);
    res.set('Font', new PdfDict({ E1: font.ref }));
    res.set('ExtGState', new PdfDict({ OP: new PdfDict({ Type: N('ExtGState'), OP: true, op: true, OPM: 1 }) }));
    spotSpace(d, res);
    const hex = `<${[...font.encodeString('Words in a font').bytes].map((x) => x.toString(16).padStart(2, '0')).join('')}>`;
    tree.addContent(p, encode(`1 0 0 0 k 20 20 100 100 re f
/OP gs 0 0 1 0 k 60 60 100 100 re f
/Sp cs 0.5 scn 200 20 50 50 re f
0 0 0 1 K 2 w 20 150 m 280 150 l S
BT /E1 18 Tf 0 0 0 1 k 20 170 Td ${hex} Tj ET
`));
    return reloadDoc(d);
  };

  it('keeps paths, inks, overprinting and fonts', () => {
    const r = documentToPostScript(withFont());
    const ps = new TextDecoder('latin1').decode(r.data);
    expect(ps.startsWith('%!PS-Adobe-3.0')).toBe(true);
    expect(r.pages).toBe(1);
    expect(ps).toContain('1 0 0 0 setcmykcolor');
    expect(ps).toContain('true setoverprint');
    expect(ps).toContain('(Orange) cvn');
    expect(ps).toContain('%%DocumentCustomColors: (Orange)');
    expect(ps).toContain('xyshow');
    expect(ps).toContain('/FontType 3 def');
    expect(ps).not.toContain(' image\n');
  });

  it('writes a page for each ink when separating, and leaves out what has none', () => {
    const r = documentToPostScript(withFont(), { separations: true, screens: { Black: { frequency: 150, angle: 45 } }, negative: true });
    const ps = new TextDecoder('latin1').decode(r.data);
    expect(ps.match(/%%PlateColor: (.+)/g)).toEqual(['%%PlateColor: Cyan', '%%PlateColor: Yellow', '%%PlateColor: Black', '%%PlateColor: Orange']);
    expect(r.pages).toBe(4);
    expect(ps).toContain('150 45 {dup mul exch dup mul add 1 exch sub} setscreen');
    expect(ps).toContain('{1 exch sub} settransfer');
    expect(ps).not.toContain('setcmykcolor');
  });

  it('writes a single page as EPS', () => {
    const ps = new TextDecoder('latin1').decode(documentToPostScript(withFont(), { eps: true, pages: [0] }).data);
    expect(ps.startsWith('%!PS-Adobe-3.0 EPSF-3.0')).toBe(true);
    expect(ps).toContain('%%BoundingBox: 0 0 300 200');
    expect(ps).not.toContain('showpage');
    expect(ps).not.toContain('setpagedevice');
  });

  it.skipIf(!GS)('draws in Ghostscript as the PDF does', () => {
    const dir = mkdtempSync(join(tmpdir(), 'folio-ps-'));
    const d = withFont();
    writeFileSync(join(dir, 'a.pdf'), saveDocument(d));
    writeFileSync(join(dir, 'a.ps'), documentToPostScript(d).data);
    for (const name of ['a.pdf', 'a.ps']) {
      execFileSync(GS!, ['-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-sDEVICE=tiffsep', '-sCompression=none', '-r72', '-dOverprint=/enable', `-sOutputFile=${join(dir, `${name}.tif`)}`, join(dir, name)]);
    }
    for (const ink of ['Cyan', 'Yellow', 'Black', 'Orange']) {
      const a = readFileSync(join(dir, `a.pdf(${ink}).tif`));
      const b = readFileSync(join(dir, `a.ps(${ink}).tif`));
      expect(a.length).toBe(b.length);
      let off = 0;
      for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 48) off++;
      expect(off / a.length).toBeLessThan(0.01);
    }
  });
});

describe('printing comments', () => {
  it('draws comments that have no appearance of their own, and follows the print flag', () => {
    const d = page('');
    const p = pagesOf(d).page(0).dict;
    const square = new PdfDict({ Type: N('Annot'), Subtype: N('Square'), Rect: [20, 20, 100, 100], C: [1, 0, 0], F: 4 });
    const screenOnly = new PdfDict({ Type: N('Annot'), Subtype: N('Circle'), Rect: [120, 20, 180, 100], C: [0, 0, 1], F: 0 });
    p.set('Annots', [d.alloc(square), d.alloc(screenOnly)]);
    flattenAnnotations(d, { forPrint: true, includeForms: true });
    const re = reloadDoc(d);
    const content = analyzePage(re, pagesOf(re).page(0).dict);
    expect(content.paths).toHaveLength(1);
    expect(content.paths[0].strokeColor.rgb[0]).toBe(1);
    expect(pagesOf(re).page(0).dict.has('Annots')).toBe(false);
  });

  it('places text in a scaled form on the page once over, not twice', () => {
    const doc = PdfDocument.create();
    const tree = pagesOf(doc);
    const page = tree.addPage([300, 300]);
    const font = doc.alloc(new PdfDict({ Type: N('Font'), Subtype: N('Type1'), BaseFont: N('Helvetica') }));
    const form = doc.alloc(newStream(new TextEncoder().encode('BT /F 10 Tf 5 5 Td (Hi) Tj ET'), new PdfDict({ Type: N('XObject'), Subtype: N('Form'), BBox: [0, 0, 100, 100], Resources: new PdfDict({ Font: new PdfDict({ F: font }) }) })));
    page.dict.set('Resources', new PdfDict({ XObject: new PdfDict({ X: form }) }));
    tree.setContentBytes(page.dict, new TextEncoder().encode('q 2 0 0 2 50 50 cm /X Do Q'));
    const out = new TextDecoder('latin1').decode(documentToPostScript(doc, { pages: [0] }).data);
    // The position is already worked out to the page, 2 times 10 at 2 times 5 plus 50.
    expect(out).toContain('[20 0 0 20 60 60] concat');
    const line = out.split('\n').find((l) => l.includes('[20 0 0 20 60 60] concat'))!;
    expect(line).toMatch(/FolioBase\w*page\w* setmatrix|FolioBase\S+ setmatrix/);
    const basePage = /\/(FolioBase\S+) matrix currentmatrix def/.exec(out)![1];
    expect(line).toContain(`${basePage} setmatrix`);
  });

  it('writes tint transforms as they are, where a device can run them exactly', () => {
    const doc = PdfDocument.create();
    const tree = pagesOf(doc);
    const page = tree.addPage([100, 100]);
    const program = newStream(new TextEncoder().encode('{ pop exch 360 mul sin abs exch }'), new PdfDict({ FunctionType: 4, Domain: [0, 1, 0, 1, 0, 1], Range: [0, 1, 0, 1, 0, 1] }));
    const deviceN = [N('DeviceN'), [N('X'), N('Y'), N('Z')], N('DeviceRGB'), doc.alloc(program)];
    const separation = [N('Separation'), N('Gold'), N('DeviceCMYK'), new PdfDict({ FunctionType: 2, Domain: [0, 1], N: 1, C0: [0, 0, 0, 0], C1: [0.1, 0.2, 0.9, 0] })];
    page.dict.set('Resources', new PdfDict({ ColorSpace: new PdfDict({ A: deviceN, B: separation }) }));
    tree.setContentBytes(page.dict, new TextEncoder().encode('/A cs 0.5 0.5 0.5 sc 0 0 10 10 re f /B cs 1 sc 20 20 10 10 re f'));
    const out = new TextDecoder('latin1').decode(documentToPostScript(doc, { pages: [0] }).data);
    expect(out).toContain('/DeviceRGB { pop exch 360 mul sin abs exch }]');
    expect(out).toContain('/DeviceCMYK {dup 0.1 mul 0 add exch dup 0.2 mul 0 add exch dup 0.9 mul 0 add exch 0 mul 0 add}]');
  });

  it('carries the data of a picture inside a pattern or a bitmap font, where a procedure cannot read on from the file', () => {
    const doc = PdfDocument.create();
    const tree = pagesOf(doc);
    const p = tree.addPage([200, 200]);
    const picture = doc.alloc(newStream(new Uint8Array([255, 0, 0, 0, 0, 255, 0, 255, 0, 255, 255, 0]), new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: 2, Height: 2, ColorSpace: N('DeviceRGB'), BitsPerComponent: 8 })));
    const cell = newStream(encode('q 40 0 0 40 0 0 cm /Pic Do Q'), new PdfDict({ Type: N('Pattern'), PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 40, 40], XStep: 40, YStep: 40, Resources: new PdfDict({ XObject: new PdfDict({ Pic: picture }) }) }));
    const glyph = newStream(encode('8 0 0 0 8 8 d1 8 0 0 8 0 0 cm BI /W 8 /H 8 /IM true /BPC 1 ID \xF0\xF0\xF0\xF0\x0F\x0F\x0F\x0F EI'), new PdfDict());
    const font = new PdfDict({ Type: N('Font'), Subtype: N('Type3'), FontBBox: [0, 0, 8, 8], FontMatrix: [0.125, 0, 0, 0.125, 0, 0], CharProcs: new PdfDict({ a: doc.alloc(glyph) }), Encoding: new PdfDict({ Differences: [97, N('a')] }), FirstChar: 97, LastChar: 97, Widths: [8] });
    p.dict.set('Resources', new PdfDict({ Pattern: new PdfDict({ P: doc.alloc(cell) }), Font: new PdfDict({ T: doc.alloc(font) }) }));
    tree.setContentBytes(p.dict, new Uint8Array([...encode('/Pattern cs /P scn 0 100 200 100 re f 0 g BT /T 40 Tf 10 20 Td (aa) Tj ET')]));
    const out = new TextDecoder('latin1').decode(documentToPostScript(doc, { pages: [0] }).data);
    expect(out).not.toContain('currentfile');
    expect(out.match(/\/DataSource \{ FolioNext/g)).toHaveLength(2);
    const GS = process.env.FOLIO_GS;
    if (GS) {
      const dir = mkdtempSync(join(tmpdir(), 'folio-ps-'));
      writeFileSync(join(dir, 'a.pdf'), saveDocument(doc));
      writeFileSync(join(dir, 'a.ps'), out, 'latin1');
      for (const name of ['a.pdf', 'a.ps']) {
        execFileSync(GS, ['-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-sDEVICE=tiffsep', '-sCompression=none', '-r72', `-sOutputFile=${join(dir, `${name}.tif`)}`, join(dir, name)]);
      }
      for (const ink of ['Cyan', 'Magenta', 'Yellow', 'Black']) {
        const a = readFileSync(join(dir, `a.pdf(${ink}).tif`));
        const b = readFileSync(join(dir, `a.ps(${ink}).tif`));
        expect(a.length).toBe(b.length);
        let off = 0;
        for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 48) off++;
        expect(off / a.length).toBeLessThan(0.01);
      }
    }
  });

  it('puts up with what PostScript would stop at, as PDF readers do', () => {
    const doc = PdfDocument.create();
    const tree = pagesOf(doc);
    const p = tree.addPage([100, 100]);
    p.dict.set('MediaBox', [0, 0, 0, 0]);
    p.dict.set('Resources', new PdfDict({ ExtGState: new PdfDict({ G: new PdfDict({ ML: 0.3, LC: 7, LJ: -1, D: [[-1, 2], 0] }) }) }));
    tree.setContentBytes(p.dict, encode('0.5 M 9 J 9 j [0 0] 0 d 0 0 m 10 10 l S [-1 1] 0 d 0 0 m 10 10 l S [3 2] -1 d 0 0 m 10 10 l S /G gs 0 0 m 10 10 l S'));
    const out = new TextDecoder('latin1').decode(documentToPostScript(doc, { pages: [0] }).data);
    expect(out).toContain('<< /PageSize [612 792] >> setpagedevice');
    expect(out).not.toMatch(/(^|[\s])(0\.5|0\.3) setmiterlimit/);
    expect(out).toContain('1 setmiterlimit');
    expect(out).not.toMatch(/\b[79] setline(cap|join)/);
    expect(out).not.toMatch(/-1 setline(cap|join)/);
    expect(out).not.toContain('[0 0] 0 setdash');
    expect(out).not.toContain('[-1');
    expect(out).toContain('[3 2] 4 setdash');
    const GS = process.env.FOLIO_GS;
    if (GS) {
      const dir = mkdtempSync(join(tmpdir(), 'folio-ps-'));
      writeFileSync(join(dir, 'a.ps'), out, 'latin1');
      execFileSync(GS, ['-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-sDEVICE=nullpage', join(dir, 'a.ps')]);
    }
  });

  it('never lets anything but a function\'s own operators into the PostScript', () => {
    const doc = PdfDocument.create();
    const tree = pagesOf(doc);
    const page = tree.addPage([100, 100]);
    const evil = newStream(new TextEncoder().encode('{ (C:/secret) run pop 0 0 0 }'), new PdfDict({ FunctionType: 4, Domain: [0, 1], Range: [0, 1, 0, 1, 0, 1] }));
    const hidden = newStream(new TextEncoder().encode('{ dup % a comment\n pop 0 0 0 } showpage'), new PdfDict({ FunctionType: 4, Domain: [0, 1], Range: [0, 1, 0, 1, 0, 1] }));
    const fine = newStream(new TextEncoder().encode('{ dup % a comment\n 2 div exch 1 exch sub dup }'), new PdfDict({ FunctionType: 4, Domain: [0, 1], Range: [0, 1, 0, 1, 0, 1] }));
    const space = (name: string, fn: unknown): never => [N('Separation'), N(name), N('DeviceRGB'), doc.alloc(fn as never)] as never;
    page.dict.set('Resources', new PdfDict({ ColorSpace: new PdfDict({ A: space('Evil', evil), B: space('Hidden', hidden), C: space('Fine', fine) }) }));
    tree.setContentBytes(page.dict, new TextEncoder().encode('/A cs 1 sc 0 0 10 10 re f /B cs 1 sc 20 20 10 10 re f /C cs 1 sc 40 40 10 10 re f'));
    const out = new TextDecoder('latin1').decode(documentToPostScript(doc, { pages: [0] }).data);
    expect(out).not.toContain('secret');
    expect(out).not.toContain('} showpage');
    expect(out).not.toContain('a comment');
    expect(out).toContain('{ dup 2 div exch 1 exch sub dup }');
  });

  it('turns calibrated colors into what they measure as', () => {
    const doc = PdfDocument.create();
    const gray = parseColorSpace(doc, [N('CalGray'), new PdfDict({ WhitePoint: [0.9505, 1, 1.089], Gamma: 1 })]);
    expect(gray.toRgb([0.75])[0]).toBeCloseTo(0.88, 2);
    expect(gray.toRgb([0])).toEqual([0, 0, 0]);
    const squared = parseColorSpace(doc, [N('CalGray'), new PdfDict({ WhitePoint: [0.9505, 1, 1.089], Gamma: 2.2 })]);
    expect(squared.toRgb([0.5])[0]).toBeCloseTo(0.5, 1);
    // sRGB's own primaries and curve come back as themselves.
    const srgb = parseColorSpace(doc, [N('CalRGB'), new PdfDict({ WhitePoint: [0.9505, 1, 1.089], Gamma: [2.2, 2.2, 2.2], Matrix: [0.4124, 0.2126, 0.0193, 0.3576, 0.7152, 0.1192, 0.1805, 0.0722, 0.9505] })]);
    const [r, g, b] = srgb.toRgb([1, 0, 0]);
    expect(r).toBeCloseTo(1, 1);
    expect(g).toBeLessThan(0.08);
    expect(b).toBeLessThan(0.08);
    expect(srgb.toRgb([1, 1, 1]).every((v) => v > 0.97)).toBe(true);
  });

  it('reads an encoding written with the operators meant for ToUnicode, as viewers do', () => {
    const cmap = CMap.parse(new TextEncoder().encode('/CIDInit /ProcSet findresource begin 12 dict begin begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 2 beginbfchar <0043> <0026> <0068> <004b> endbfchar 1 beginbfrange <0070> <0072> <0053> endbfrange endcmap'));
    expect(cmap.toCid(0x43)).toBe(0x26);
    expect(cmap.toCid(0x68)).toBe(0x4b);
    expect(cmap.toCid(0x71)).toBe(0x54);
    expect(cmap.toCid(0x10)).toBe(0);
    // With cid operators there, the others mean what they usually do, and do not count.
    const both = CMap.parse(new TextEncoder().encode('1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidchar <0041> 7 endcidchar 1 beginbfchar <0042> <0009> endbfchar'));
    expect(both.toCid(0x41)).toBe(7);
    expect(both.toCid(0x42)).toBe(0);
  });
});
