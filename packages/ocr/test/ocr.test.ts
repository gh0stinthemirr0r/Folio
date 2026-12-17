import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { PdfDocument, saveDocument, pagesOf, stampText, stampImage, encodePng, extractPageText, findText, analyzePage, pageOcrNeed, addOcrTextLayer, readOcrLayer, listOcrSuspects, correctOcrWord, removeOcrTextLayer, detectSkew, toGray, cleanScan, deskewPage, fontInventory, runPreflight, setDefaultFontProvider, lettersInInk, traceOutlines, simplifyLoop, markdownToPdf } from '@folio/core';
import { openPdf, pageText, renderPage, imageDifference } from '@folio/render';
import { ocrDocument, wordsFromTesseract, Recognizer } from '../src/index';
import { createNodeRecognizer, nodeRasterizer } from '../src/node';

async function scanned(lines: string[], rotate = 0, angle = 0): Promise<Uint8Array> {
  const src = PdfDocument.create();
  pagesOf(src).addPage([612, 792]);
  lines.forEach((text, i) => stampText(src, 0, { text, fontSize: 18, anchor: 'top-left', offsetX: 72, offsetY: 100 + i * 40 }));
  if (angle) deskewPage(src, 0, angle);
  const r = await openPdf(saveDocument(src));
  const raster = await renderPage(r, 0, 200, { background: 'white', annotations: false });
  await r.close();
  const out = PdfDocument.create();
  pagesOf(out).addPage([612, 792]);
  const page = pagesOf(out).page(0).dict;
  stampImage(out, 0, { image: encodePng({ width: raster.width, height: raster.height, components: 4, data: new Uint8Array(raster.data) }), width: 612, height: 792, anchor: 'bottom-left', offsetX: 0, offsetY: 0 });
  if (rotate) pagesOf(out).setRotation(page, rotate);
  return saveDocument(out);
}

describe('text layer', () => {
  const fake = { width: 1000, height: 1000, confidence: 80, words: [
    { text: 'Hello', x0: 100, y0: 100, x1: 300, y1: 150, baseline: 145, confidence: 95, line: 0 },
    { text: 'wörld', x0: 320, y0: 100, x1: 520, y1: 150, baseline: 145, confidence: 40, line: 0 },
    { text: '日本語', x0: 100, y0: 200, x1: 400, y1: 260, baseline: 255, confidence: 90, line: 1 },
  ] };
  const base = (): PdfDocument => {
    const d = PdfDocument.create();
    pagesOf(d).addPage([500, 500]);
    return d;
  };

  it('adds selectable, invisible, Unicode text in the right place', async () => {
    const d = base();
    const blank = saveDocument(d);
    addOcrTextLayer(d, 0, fake);
    const b = saveDocument(d);
    const re = PdfDocument.load(b);
    const page = pagesOf(re).page(0).dict;
    const c = analyzePage(re, page);
    expect(c.texts.map((t) => t.text).join('')).toContain('Hello');
    expect(c.texts.every((t) => t.state.renderMode === 3)).toBe(true);
    const lines = extractPageText(re, page, 0).lines.map((l) => l.text);
    expect(lines[0]).toBe('Hello wörld');
    expect(lines[1]).toBe('日本語');
    const hit = findText(re, { query: 'Hello' })[0].rects[0];
    expect(hit.x0).toBeCloseTo(50, 0);
    expect(hit.x1).toBeCloseTo(150, 0);
    const o = await openPdf(b);
    const t = await pageText(o, 0);
    expect(t).toContain('Hello');
    expect(t).toContain('wörld');
    expect(t).toContain('日本語');
    const none = await openPdf(blank);
    expect(imageDifference(await renderPage(o, 0, 50), await renderPage(none, 0, 50))).toBe(0);
    await o.close();
    await none.close();
    expect(fontInventory(re).every((f) => f.embedded && f.toUnicode)).toBe(true);
    expect(runPreflight(re, 'pdfa-2u').findings.map((f) => f.ruleId)).not.toContain('font.not-embedded');
  });

  it('honors rotated pages', () => {
    const d = base();
    const page = pagesOf(d).page(0).dict;
    pagesOf(d).setRotation(page, 90);
    addOcrTextLayer(d, 0, { ...fake, words: [fake.words[0]] });
    const hit = findText(PdfDocument.load(saveDocument(d)), { query: 'Hello' })[0].rects[0];
    expect(hit.y0).toBeCloseTo(50, 0);
    expect(hit.y1).toBeCloseTo(150, 0);
    expect(hit.x1 - hit.x0).toBeLessThan(40);
  });

  it('reviews and corrects suspect words', () => {
    const d = base();
    addOcrTextLayer(d, 0, fake);
    const re = PdfDocument.load(saveDocument(d));
    expect(readOcrLayer(re, 0)!.words).toHaveLength(3);
    const suspects = listOcrSuspects(re);
    expect(suspects.map((s) => s.text)).toEqual(['wörld']);
    correctOcrWord(re, 0, suspects[0].wordIndex, 'world');
    const fixed = PdfDocument.load(saveDocument(re));
    expect(extractPageText(fixed, pagesOf(fixed).page(0).dict, 0).lines[0].text).toBe('Hello world');
    expect(listOcrSuspects(fixed)).toHaveLength(0);
    expect(removeOcrTextLayer(fixed, 0)).toBe(true);
    expect(analyzePage(fixed, pagesOf(fixed).page(0).dict).texts).toHaveLength(0);
    expect(readOcrLayer(fixed, 0)).toBeNull();
  });

  it('flattens the recognizer tree', () => {
    const r = wordsFromTesseract([{ paragraphs: [{ lines: [
      { words: [{ text: ' a ', confidence: 90, bbox: { x0: 0, y0: 0, x1: 10, y1: 10 } }, { text: ' ', confidence: 1, bbox: { x0: 0, y0: 0, x1: 1, y1: 1 } }], baseline: { y0: 9, y1: 9, has_baseline: true } },
      { words: [{ text: 'b', confidence: 80, bbox: { x0: 0, y0: 20, x1: 10, y1: 30 } }], baseline: { y0: 500, y1: 500, has_baseline: true } },
    ] }] }], 100, 100, 85);
    expect(r.words).toHaveLength(2);
    expect(r.words[0]).toMatchObject({ text: 'a', line: 0, baseline: 9 });
    expect(r.words[1]).toMatchObject({ line: 1, baseline: undefined });
  });
});

describe('scan analysis', () => {
  it('says which pages need OCR', async () => {
    const d = PdfDocument.create();
    pagesOf(d).addPage();
    pagesOf(d).addPage();
    stampText(d, 1, { text: 'Plenty of real text sits on this page already', fontSize: 12 });
    const re = PdfDocument.load(saveDocument(d));
    expect(pageOcrNeed(re, 0).reason).toBe('empty');
    expect(pageOcrNeed(re, 1)).toMatchObject({ needed: false, reason: 'has-text' });
    const s = PdfDocument.load(await scanned(['Scanned words']));
    expect(pageOcrNeed(s, 0)).toMatchObject({ needed: true, reason: 'no-text' });
    expect(pageOcrNeed(s, 0).imageCoverage).toBeGreaterThan(0.95);
  });

  it('measures skew and straightens it', async () => {
    const lines = Array.from({ length: 16 }, () => 'The quick brown fox jumps over the lazy dog');
    for (const angle of [0, 2.5, -4]) {
      const b = await scanned(lines, 0, angle);
      const o = await openPdf(b);
      const r = await renderPage(o, 0, 100, { background: 'white', annotations: false });
      await o.close();
      const found = detectSkew(toGray(r.data, r.width, r.height), r.width, r.height);
      expect(Math.abs(found.angle - angle), `angle ${angle} found ${found.angle}`).toBeLessThan(0.4);
    }
    expect(detectSkew(new Uint8Array(10000).fill(255), 100, 100).angle).toBe(0);
  });

  it('whitens paper and removes specks', () => {
    const w = 40;
    const h = 40;
    const px = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = 225;
      px[i * 4 + 3] = 255;
    }
    const dark = (x: number, y: number): void => {
      px[(y * w + x) * 4] = px[(y * w + x) * 4 + 1] = px[(y * w + x) * 4 + 2] = 10;
    };
    dark(5, 5);
    for (let y = 10; y < 30; y++) for (let x = 10; x < 30; x++) dark(x, y);
    const r = cleanScan(px, w, h);
    expect(r.specks).toBe(1);
    expect(px[(5 * w + 5) * 4]).toBe(255);
    expect(px[(20 * w + 20) * 4]).toBe(10);
    expect(px[0]).toBe(255);
  });
});

describe('recognition', () => {
  let recognizer: Recognizer;
  beforeAll(async () => {
    recognizer = await createNodeRecognizer();
  }, 120000);
  afterAll(async () => {
    await recognizer.close();
  });

  it('refuses a language with no local data', async () => {
    await expect(createNodeRecognizer({ languages: ['xyz'] })).rejects.toThrow(/No language data/);
  });

  it('makes a scan searchable, leaving how it looks alone', async () => {
    const before = await scanned(['Invoice Number 48213', 'Total amount due: 1,250.00 dollars', 'Payment within thirty days']);
    const stages: string[] = [];
    const r = await ocrDocument(before, nodeRasterizer, recognizer, { dpi: 200, onProgress: (e) => stages.push(e.stage) });
    expect(r.recognized).toBe(1);
    expect(stages).toContain('recognize');
    expect(r.meanConfidence).toBeGreaterThan(80);
    const re = PdfDocument.load(r.bytes);
    const text = extractPageText(re, pagesOf(re).page(0).dict, 0).lines.map((l) => l.text).join('\n');
    expect(text).toContain('Invoice Number 48213');
    expect(text).toContain('Total amount due');
    const hit = findText(re, { query: '48213' });
    expect(hit).toHaveLength(1);
    expect(hit[0].rects[0].y0).toBeGreaterThan(660);
    expect(hit[0].rects[0].y0).toBeLessThan(700);
    const a = await openPdf(before);
    const b = await openPdf(r.bytes);
    expect(imageDifference(await renderPage(a, 0, 50), await renderPage(b, 0, 50))).toBeLessThan(0.001);
    expect(await pageText(b, 0)).toContain('Invoice Number');
    await a.close();
    await b.close();
    expect(listOcrSuspects(re, 101).length).toBeGreaterThan(3);
    const again = await ocrDocument(r.bytes, nodeRasterizer, recognizer, { dpi: 200 });
    expect(again.recognized).toBe(0);
    expect(again.pages[0]).toMatchObject({ status: 'skipped', reason: 'hidden-text-only' });
    expect(again.bytes).toBe(r.bytes);
  }, 180000);

  it('straightens a crooked scan first', async () => {
    const lines = Array.from({ length: 10 }, (_, i) => `Line number ${i + 1} of a crooked page of text`);
    const r = await ocrDocument(await scanned(lines, 0, 3), nodeRasterizer, recognizer, { dpi: 150 });
    expect(Math.abs(r.pages[0].deskewedBy + 3)).toBeLessThan(0.5);
    const re = PdfDocument.load(r.bytes);
    const got = extractPageText(re, pagesOf(re).page(0).dict, 0).lines.map((l) => l.text);
    expect(got.join(' ')).toContain('Line number 5 of a crooked page');
  }, 180000);

  it('rebuilds a page as live text', async () => {
    const r = await ocrDocument(await scanned(['Editable result here', 'Second line follows']), nodeRasterizer, recognizer, { dpi: 150, mode: 'editable' });
    expect(r.pages[0].words).toBeGreaterThan(4);
    const re = PdfDocument.load(r.bytes);
    const c = analyzePage(re, pagesOf(re).page(0).dict);
    expect(c.texts.every((t) => t.state.renderMode !== 3)).toBe(true);
    expect(extractPageText(re, pagesOf(re).page(0).dict, 0).lines[0].text).toContain('Editable result');
    expect(c.images).toHaveLength(1);
    const o = await openPdf(r.bytes);
    expect(await pageText(o, 0)).toContain('Second');
    await o.close();
  }, 180000);

  it('rebuilds a page in a font made from the scan, whose text reads the same and draws close to the original', async () => {
    const page = markdownToPdf('# Some words\n\nThe quick brown fox jumps over the lazy dog, and then the lazy dog gets up and jumps over the quick brown fox.\n\nA second paragraph, with the numbers 12 and 34 in it.');
    const made = saveDocument(page);
    const pdf = await openPdf(made);
    const picture = await renderPage(pdf, 0, 300, { background: 'white' });
    await pdf.close();
    const scan = PdfDocument.create();
    pagesOf(scan).addPage([picture.width * 0.24, picture.height * 0.24]);
    stampImage(scan, 0, { image: encodePng({ width: picture.width, height: picture.height, components: 4, data: new Uint8Array(picture.data) }), width: picture.width * 0.24, anchor: 'bottom-left', offsetX: 0, offsetY: 0 });
    const r = await ocrDocument(saveDocument(scan), nodeRasterizer, recognizer, { dpi: 300, deskew: false, mode: 'clearscan' });
    expect(r.pages[0].keptAsImage).toBe(0);
    // Far fewer glyphs than letters: copies of a letter share one.
    expect(r.pages[0].glyphs!).toBeLessThan(60);
    const out = PdfDocument.load(r.bytes);
    const fonts = out.dictOf(out.dictOf(pagesOf(out).page(0).dict.get('Resources'))!.get('Font'))!;
    const font = out.dictOf(fonts.get('FS0'))!;
    expect(out.nameOf(font.get('Subtype'))).toBe('Type3');
    const opened = await openPdf(r.bytes);
    const text = (await pageText(opened, 0)).replace(/\s+/g, ' ');
    const picture2 = await renderPage(opened, 0, 75, { background: 'white' });
    await opened.close();
    for (const word of ['quick', 'brown', 'jumps', 'lazy', 'second', 'numbers', '12', '34']) expect(text).toContain(word);
    const reference = await openPdf(made);
    const before = await renderPage(reference, 0, 75, { background: 'white' });
    await reference.close();
    expect(imageDifference(before, picture2)).toBeLessThan(0.02);
  }, 120000);

  it('finds the letters of a word in its ink, whatever the boxes it was given', () => {
    // Three letters, a dot over the second, then two that touch.
    const rows = ['xx..x...xx...xxxx', 'xx......xx...xxxx', 'xx..x...xx...xxxx', 'xx..x...xx...xxxx'];
    const isInk = (x: number, y: number): boolean => rows[y]?.[x] === 'x';
    const box: [number, number, number, number] = [0, 0, 16, 3];
    const s = (text: string, x0: number, x1: number) => ({ text, x0, x1, y0: 0, y1: 4, confidence: 90 });
    // Boxes that are out, as a recognizer's often are. The ink says where the letters really begin and end.
    const letters = lettersInInk([s('a', 0, 3), s('i', 3, 6), s('b', 6, 11), s('r', 12, 15), s('n', 15, 17)], box, isInk, 1);
    expect(letters.map((l) => l.text)).toEqual(['a', 'i', 'b', 'rn']);
    expect(letters.map((l) => [l.x0, l.x1])).toEqual([[0, 2], [4, 5], [8, 10], [13, 17]]);
    // The same number of each, and they simply pair up.
    expect(lettersInInk([s('a', 0, 3), s('i', 3, 6), s('b', 6, 11), s('m', 12, 15)], box, isInk, 1).map((l) => l.text)).toEqual(['a', 'i', 'b', 'm']);
    // A broken letter goes back together.
    expect(lettersInInk([s('H', 0, 11)], [0, 0, 10, 3], isInk, 1).map((l) => [l.text, l.x0, l.x1])).toEqual([['H', 0, 10]].map((v) => v));
    expect(lettersInInk([s('H', 0, 11)], [0, 0, 16, 3], () => false, 1)).toEqual([]);
  });

  it('outlines a shape, with its hole, and keeps corners after simplifying', () => {
    const size = 9;
    const grid = new Float32Array(size * size);
    for (let y = 1; y < 8; y++) for (let x = 1; x < 8; x++) grid[y * size + x] = x > 2 && x < 6 && y > 2 && y < 6 ? 0 : 1;
    const loops = traceOutlines(grid, size, size);
    expect(loops).toHaveLength(2);
    const box = (l: Array<[number, number]>): number[] => [Math.min(...l.map((p) => p[0])), Math.min(...l.map((p) => p[1])), Math.max(...l.map((p) => p[0])), Math.max(...l.map((p) => p[1]))];
    const [outer, inner] = [...loops].sort((a, b) => box(b)[2] - box(b)[0] - (box(a)[2] - box(a)[0]));
    expect(box(outer)).toEqual([0.5, 0.5, 7.5, 7.5]);
    expect(box(inner)).toEqual([2.5, 2.5, 5.5, 5.5]);
    const simple = simplifyLoop(outer, 0.3);
    expect(simple.length).toBeLessThan(outer.length);
    expect(box(simple)).toEqual([0.5, 0.5, 7.5, 7.5]);
  });
});

setDefaultFontProvider(null);
