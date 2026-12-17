import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PdfDocument, saveDocument, pagesOf, analyzePage, stampText, stampImage, findText, encodePng, fontsOf,
  buildEditModel, applyTextEdit, addTextBox, moveObject, rotateObject, deleteObject, resizeObject, flipObject, cropObject, replaceImage, addImage, alignObjects, objectsInRect,
  optimizeDocument, OPTIMIZE_PRESETS, auditSpaceUsage, linearize, encodeJpeg,
} from '@folio/core';
import { openPdf, pageText, renderPage, imageDifference } from '../src/index';

function doc(): PdfDocument {
  const d = PdfDocument.create();
  pagesOf(d).addPage();
  stampText(d, 0, { text: 'Heading One', fontSize: 24, anchor: 'top-left', offsetX: 72, offsetY: 60, bold: true });
  stampText(d, 0, { text: 'The first paragraph of the document.\nIt runs across two lines of body text.', fontSize: 12, anchor: 'top-left', offsetX: 72, offsetY: 120 });
  stampText(d, 0, { text: 'A second block sits further below.', fontSize: 12, anchor: 'top-left', offsetX: 72, offsetY: 300 });
  return d;
}

const text = async (b: Uint8Array, pg = 0): Promise<string> => {
  const o = await openPdf(b);
  const t = await pageText(o, pg);
  await o.close();
  return t;
};

describe('content editing', () => {
  it('builds an edit model of blocks', () => {
    const m = buildEditModel(doc(), 0);
    expect(m.blocks.map((b) => b.text)).toEqual(['Heading One', 'The first paragraph of the document. It runs across two lines of body text.', 'A second block sits further below.']);
    expect(m.blocks[0].fontSize).toBe(24);
    expect(m.blocks[0].bold).toBe(true);
    expect(m.blocks[1].lineHeight).toBeCloseTo(14.4, 1);
  });

  it('replaces block text and leaves other blocks intact', async () => {
    const d = doc();
    const m = buildEditModel(d, 0);
    const before = findText(d, { query: 'second block' })[0].rects[0];
    expect(applyTextEdit(d, 0, m.blocks[1].id, { text: 'Rewritten paragraph with new words that the original never contained at all, long enough to wrap around.' })).toBe(true);
    const b = saveDocument(d);
    const t = await text(b);
    expect(t).toContain('Rewritten paragraph');
    expect(t).not.toContain('first paragraph');
    expect(t).toContain('Heading One');
    const re = PdfDocument.load(b);
    const after = findText(re, { query: 'second block' })[0].rects[0];
    expect(after.x0).toBeCloseTo(before.x0, 1);
    expect(after.y0).toBeCloseTo(before.y0, 1);
    const blocks = buildEditModel(re, 0).blocks.map((x) => x.text);
    expect(blocks.some((x) => x.startsWith('Rewritten'))).toBe(true);
  });

  it('applies formatting changes', async () => {
    const d = doc();
    const id = buildEditModel(d, 0).blocks[2].id;
    applyTextEdit(d, 0, id, { text: 'Styled block', fontSize: 18, bold: true, color: [1, 0, 0], underline: true, align: 'center' });
    const re = PdfDocument.load(saveDocument(d));
    const b = buildEditModel(re, 0).blocks.find((x) => x.text === 'Styled block')!;
    expect(b.fontSize).toBe(18);
    expect(b.bold).toBe(true);
    expect(b.color[0]).toBeCloseTo(1, 2);
    expect(await text(saveDocument(re))).toContain('Styled block');
  });

  it('adds text boxes and images and manipulates objects', async () => {
    const d = doc();
    addTextBox(d, 0, { rect: { x0: 300, y0: 300, x1: 500, y1: 400 }, text: 'Added text box wrapping over multiple lines of space', fontSize: 11, align: 'right' });
    const png = encodePng({ width: 20, height: 20, components: 3, data: new Uint8Array(1200).fill(90) });
    addImage(d, 0, png, { x0: 100, y0: 100, x1: 200, y1: 200 });
    pagesOf(d).addContent(pagesOf(d).page(0).dict, new TextEncoder().encode('0 0 1 rg 300 100 50 50 re f\n'));
    let m = buildEditModel(d, 0);
    const image = m.objects.find((o) => o.kind === 'image')!;
    expect(image.pixelWidth).toBe(20);
    expect(image.ppi).toBe(14);
    expect(moveObject(d, 0, image.id, 50, 25)).toBe(true);
    m = buildEditModel(d, 0);
    const moved = m.objects.find((o) => o.kind === 'image')!;
    expect(moved.rect.x0).toBeCloseTo(150, 3);
    expect(moved.rect.y0).toBeCloseTo(125, 3);
    resizeObject(d, 0, moved.id, { x0: 150, y0: 125, x1: 350, y1: 225 });
    let img = buildEditModel(d, 0).objects.find((o) => o.kind === 'image')!;
    expect(img.rect.x1).toBeCloseTo(350, 3);
    rotateObject(d, 0, img.id, 90);
    img = buildEditModel(d, 0).objects.find((o) => o.kind === 'image')!;
    expect(img.rect.y1 - img.rect.y0).toBeCloseTo(200, 3);
    flipObject(d, 0, img.id, 'horizontal');
    img = buildEditModel(d, 0).objects.find((o) => o.kind === 'image')!;
    cropObject(d, 0, img.id, { x0: img.rect.x0, y0: img.rect.y0, x1: img.rect.x1, y1: (img.rect.y0 + img.rect.y1) / 2 });
    img = buildEditModel(d, 0).objects.find((o) => o.kind === 'image')!;
    const other = encodePng({ width: 4, height: 4, components: 3, data: new Uint8Array(48).fill(10) });
    expect(replaceImage(d, 0, img.id, other)).toBe(true);
    img = buildEditModel(d, 0).objects.find((o) => o.kind === 'image')!;
    expect(img.pixelWidth).toBe(4);
    const path = buildEditModel(d, 0).objects.find((o) => o.kind === 'path' && o.fill)!;
    expect(deleteObject(d, 0, path.id)).toBe(true);
    expect(buildEditModel(d, 0).objects.filter((o) => o.kind === 'path' && o.rect.x0 === 300)).toHaveLength(0);
    const b = saveDocument(d);
    expect(await text(b)).toContain('Added text box');
    expect(PdfDocument.load(b).report.recovered).toBe(false);
    expect(objectsInRect(PdfDocument.load(b), 0, { x0: 0, y0: 0, x1: 612, y1: 792 }).length).toBeGreaterThan(3);
  });

  it('aligns selections', () => {
    const d = doc();
    pagesOf(d).addContent(pagesOf(d).page(0).dict, new TextEncoder().encode('1 0 0 rg 300 100 50 50 re f\n0 1 0 rg 400 200 50 50 re f\n'));
    const ids = buildEditModel(d, 0).objects.map((o) => o.id);
    alignObjects(d, 0, ids, 'left');
    const rects = buildEditModel(d, 0).objects.map((o) => o.rect.x0);
    expect(rects[0]).toBeCloseTo(rects[1], 3);
  });
});

function imageHeavy(): Uint8Array {
  const d = PdfDocument.create();
  pagesOf(d).addPage();
  const w = 1200;
  const h = 1200;
  const rgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      rgb[i] = (x * 255) / w;
      rgb[i + 1] = (y * 255) / h;
      rgb[i + 2] = ((x ^ y) & 255);
    }
  }
  stampImage(d, 0, { image: encodePng({ width: w, height: h, components: 3, data: rgb }), width: 200, height: 200, anchor: 'bottom-left', offsetX: 50, offsetY: 50 });
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = rgb[i * 3];
    rgba[i * 4 + 1] = rgb[i * 3 + 1];
    rgba[i * 4 + 2] = rgb[i * 3 + 2];
    rgba[i * 4 + 3] = 255;
  }
  stampImage(d, 0, { image: encodeJpeg(rgba, w, h, 95), width: 200, height: 200, anchor: 'bottom-left', offsetX: 300, offsetY: 50 });
  stampText(d, 0, { text: 'Text must survive optimization', fontSize: 14, anchor: 'top-left', offsetX: 50, offsetY: 50 });
  return saveDocument(d);
}

describe('optimizer', () => {
  it('shrinks images while preserving appearance and text', async () => {
    const input = imageHeavy();
    const { bytes, report } = optimizeDocument(input, OPTIMIZE_PRESETS.web);
    expect(bytes.length).toBeLessThan(input.length * 0.6);
    expect(report.imagesDownsampled).toBe(2);
    const re = PdfDocument.load(bytes);
    const imgs = analyzePage(re, pagesOf(re).page(0).dict).images;
    expect(Math.round(imgs[0].effectivePpi)).toBeLessThanOrEqual(151);
    expect(await text(bytes)).toContain('Text must survive');
    const a = await openPdf(input);
    const b = await openPdf(bytes);
    expect(imageDifference(await renderPage(a, 0, 50), await renderPage(b, 0, 50), 40)).toBeLessThan(0.15);
    await a.close();
    await b.close();
  });

  it('dedupes, drops resources, and never grows a lossless file', async () => {
    const d = PdfDocument.create();
    const tree = pagesOf(d);
    const png = encodePng({ width: 64, height: 64, components: 3, data: new Uint8Array(64 * 64 * 3).fill(120) });
    for (let i = 0; i < 4; i++) {
      tree.addPage();
      stampImage(d, i, { image: png, width: 100 });
    }
    fontsOf(d).standard('Helvetica');
    const before = saveDocument(d);
    const { bytes, report } = optimizeDocument(before, OPTIMIZE_PRESETS.losslessOnly);
    expect(report.duplicatesRemoved).toBeGreaterThanOrEqual(3);
    expect(bytes.length).toBeLessThan(before.length);
    const re = PdfDocument.load(bytes);
    const refs = new Set(pagesOf(re).list().map((p) => analyzePage(re, p.dict).images[0].ref!.num));
    expect(refs.size).toBe(1);
    const o = await openPdf(bytes);
    expect(o.numPages).toBe(4);
    await o.close();
  });

  it('audits space usage', () => {
    const a = auditSpaceUsage(PdfDocument.load(imageHeavy()));
    expect(a.categories[0].name).toBe('Images');
    expect(a.categories[0].count).toBe(2);
    expect(a.largestObjects[0].kind).toBe('Images');
  });

  it('linearizes into a file that pdf.js and qpdf accept', async () => {
    const d = PdfDocument.create();
    for (let i = 0; i < 5; i++) {
      pagesOf(d).addPage();
      stampText(d, i, { text: `Page number ${i + 1}`, fontSize: 18, anchor: 'center' });
    }
    const lin = linearize(saveDocument(d));
    const head = Buffer.from(lin.subarray(0, 300)).toString('latin1');
    expect(head).toContain('/Linearized 1');
    const re = PdfDocument.load(lin);
    expect(re.report.linearized).toBe(true);
    expect(re.report.recovered).toBe(false);
    expect(pagesOf(re).count).toBe(5);
    expect(await text(lin, 4)).toContain('Page number 5');
    const py = process.env.FOLIO_PYDEPS;
    if (py) {
      const dir = mkdtempSync(join(tmpdir(), 'folio-lin-'));
      const p = join(dir, 'l.pdf');
      writeFileSync(p, lin);
      const out = execFileSync('python', ['-c', `
import sys
sys.path.insert(0, r"""${py}""")
import pikepdf
pdf = pikepdf.open(r"""${p}""")
print(pdf.is_linearized, len(pdf.pages))
print(pdf.pages[4].Contents is not None)
`]).toString();
      expect(out).toContain('True 5');
    }
  });
});
