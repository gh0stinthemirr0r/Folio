import { describe, it, expect } from 'vitest';
import {
  PdfDocument, saveDocument, pagesOf, fontsOf, analyzePage, extractPageText, setDefaultFontProvider,
  createAnnotation, listAnnotations, commentThreads, replyToAnnotation, deleteAnnotation, flattenAnnotations, quadsFromRects, moveAnnotation, updateAnnotation, STAMP_NAMES,
  addField, listFields, getField, setFieldValue, clearForm, flattenForm, removeField, updateFieldProperties, setCalculationOrder, getCalculationOrder,
  exportFdf, importFdf, exportXfdf, importXfdf, exportXmlData, parseXmlData, exportDelimited, parseDelimited, compileFormsToCsv, importFieldValues, detectFormFields, detectedToFieldSpecs,
  applyRedactions, findText, markSearchHits, inspectHiddenInfo, removeHiddenInfo, SANITIZE_ALL,
  combineDocuments, extractPages, insertPages, replacePages, splitDocument, parsePageRange, rotatePages, setPageBox,
  readBookmarks, writeBookmarks, bookmarksFromHeadings, addAttachment, listAttachments, readAttachment, removeAttachment, setNamedDestination, readNamedDestinations, writePageLabelRanges, pageLabels,
  addLayer, listLayers, setLayerVisibility, addThread, readThreads, writeInitialView, readInitialView, setDocumentScript, listDocumentScripts,
  readInfo, writeInfo, readXmp, fontInventory, summarize,
  addWatermark, addBackground, addHeaderFooter, stampText, stampImage, nUp, booklet,
  encodePng, decodePng, encodeTiff, decodeTiff, imageXObjectFromFile, decodeImageStream, decodeImageFile, PdfStream, isStream,
} from '@folio/core';
import { readFileSync } from 'node:fs';
import { openPdf, renderPage, pageText, imageDifference, bundledFontPath } from '../src/index';

const LATIN = ['The quick brown fox jumps over the lazy dog.', 'SSN 123-45-6789 appears here.', 'Contact: jane.doe@example.com or 555-123-4567.'].join('\n');

function sample(pages = 3): PdfDocument {
  const doc = PdfDocument.create();
  const tree = pagesOf(doc);
  for (let i = 0; i < pages; i++) {
    tree.addPage([612, 792]);
    stampText(doc, i, { text: `Page ${i + 1} heading`, fontSize: 22, anchor: 'top-left', offsetX: 72, offsetY: 72, bold: true });
    stampText(doc, i, { text: LATIN, fontSize: 11, anchor: 'top-left', offsetX: 72, offsetY: 120 });
  }
  doc.info.set('Title', { bytes: new TextEncoder().encode('Sample'), hex: false } as never);
  return doc;
}

const reload = (d: PdfDocument, incremental = false): PdfDocument => PdfDocument.load(saveDocument(d, { incremental }));

async function oracleText(bytes: Uint8Array, page = 0): Promise<string> {
  const o = await openPdf(bytes);
  const t = await pageText(o, page);
  await o.close();
  return t;
}

async function inkOf(bytes: Uint8Array, page = 0): Promise<number> {
  const o = await openPdf(bytes);
  const r = await renderPage(o, page, 40);
  await o.close();
  let dark = 0;
  for (let i = 0; i < r.data.length; i += 4) if (r.data[i] < 200 || r.data[i + 1] < 200 || r.data[i + 2] < 200) dark++;
  return dark;
}

describe('text extraction', () => {
  it('matches the pdf.js oracle on generated text', async () => {
    const b = saveDocument(sample(1));
    const ours = extractPageText(PdfDocument.load(b), pagesOf(PdfDocument.load(b)).page(0).dict, 0).lines.map((l) => l.text).join(' ');
    const theirs = await oracleText(b);
    expect(ours.replace(/\s+/g, '')).toBe(theirs.replace(/\s+/g, ''));
  });
  it('detects headings and blocks', () => {
    const d = sample(1);
    const pt = extractPageText(d, pagesOf(d).page(0).dict, 0);
    expect(pt.blocks.find((x) => x.role === 'heading')?.text).toBe('Page 1 heading');
  });
  it('embeds Unicode text with a real font and keeps it extractable', async () => {
    const font = readFileSync(bundledFontPath('LiberationSans-Regular.ttf'));
    setDefaultFontProvider(() => new Uint8Array(font));
    const d = PdfDocument.create();
    pagesOf(d).addPage();
    const text = 'Жуков Český €100 αβγ';
    stampText(d, 0, { text, fontSize: 14, anchor: 'top-left', offsetX: 50, offsetY: 50 });
    const b = saveDocument(d);
    const t = await oracleText(b);
    setDefaultFontProvider(null);
    expect(t).toContain('Жуков');
    expect(t).toContain('€100');
    const re = PdfDocument.load(b);
    const ours = extractPageText(re, pagesOf(re).page(0).dict, 0).text;
    expect(ours).toContain('Жуков');
    expect(fontInventory(re)[0].embedded).toBe(true);
    expect(fontInventory(re)[0].subset).toBe(true);
    // A subset must be far smaller than the source font.
    expect(b.length).toBeLessThan(font.length / 4);
  });
});

describe('redaction', () => {
  it('removes secrets from the file bytes, not just the view', async () => {
    const d = sample(2);
    const hits = findText(d, { pattern: 'ssn' });
    expect(hits).toHaveLength(2);
    expect(hits[0].text).toBe('123-45-6789');
    markSearchHits(d, hits, { overlayText: 'REDACTED' });
    expect(listAnnotations(d).filter((a) => a.type === 'Redact')).toHaveLength(2);
    const before = saveDocument(reload(d));
    expect((await oracleText(before)).includes('123-45-6789')).toBe(true);
    const rep = applyRedactions(d);
    expect(rep.glyphsRemoved).toBe(22);
    const after = saveDocument(d, { incremental: true });
    const raw = Buffer.from(after).toString('latin1');
    expect(raw).not.toContain('123-45-6789');
    expect((await oracleText(after)).includes('123-45-6789')).toBe(false);
    const re = PdfDocument.load(after);
    expect(listAnnotations(re).filter((a) => a.type === 'Redact')).toHaveLength(0);
    const t = extractPageText(re, pagesOf(re).page(0).dict, 0).text;
    expect(t).not.toContain('123-45-6789');
    expect(t).toContain('quick brown fox');
    expect(t).toContain('jane.doe@example.com');
  });

  it('keeps following text in place after removal', () => {
    const d = sample(1);
    const before = findText(d, { query: 'appears' })[0].rects[0];
    applyRedactions(d, [{ pageIndex: 0, rects: findText(d, { pattern: 'ssn' })[0].rects }]);
    const after = findText(d, { query: 'appears' })[0].rects[0];
    expect(after.x0).toBeCloseTo(before.x0, 1);
    expect(after.y0).toBeCloseTo(before.y0, 1);
  });

  it('scrubs images, vector paths, annotations and repeats across forms', async () => {
    const d = PdfDocument.create();
    pagesOf(d).addPage([400, 400]);
    const w = 40;
    const h = 40;
    const png = encodePng({ width: w, height: h, components: 3, data: new Uint8Array(w * h * 3).fill(200) });
    stampImage(d, 0, { image: png, width: 200, height: 200, anchor: 'bottom-left', offsetX: 100, offsetY: 100 });
    pagesOf(d).addContent(pagesOf(d).page(0).dict, new TextEncoder().encode('1 0 0 rg 10 10 380 40 re f\n0 0 1 RG 3 w 150 150 m 250 250 l S\n'));
    createAnnotation(d, { type: 'Text', pageIndex: 0, rect: { x0: 190, y0: 190, x1: 210, y1: 210 }, contents: 'note' });
    const rep = applyRedactions(d, [{ pageIndex: 0, rects: [{ x0: 170, y0: 170, x1: 230, y1: 230 }] }, { pageIndex: 0, rects: [{ x0: 100, y0: 20, x1: 200, y1: 40 }] }]);
    expect(rep.imagesEdited).toBe(1);
    expect(rep.pathsRemoved).toBe(1);
    expect(rep.pathsSplit).toBe(1);
    expect(rep.annotationsRemoved).toBe(1);
    const b = saveDocument(d);
    const re = PdfDocument.load(b);
    const pc = analyzePage(re, pagesOf(re).page(0).dict);
    const img = pc.images[0];
    const dec = decodeImageStream(re, img.stream!.dict, img.stream!.raw)!;
    const c = Math.floor(dec.width / 2);
    const px = (Math.floor(dec.height / 2) * dec.width + c) * 4;
    expect(dec.rgba[px]).toBe(0);
    expect(dec.rgba[0]).toBe(200);
    expect(listAnnotations(re)).toHaveLength(0);
    const o = await openPdf(b);
    await renderPage(o, 0, 50);
    await o.close();
  });

  it('copies shared forms on write so other pages are untouched', () => {
    const d = PdfDocument.create();
    const tree = pagesOf(d);
    tree.addPage([300, 300]);
    tree.addPage([300, 300]);
    const f = fontsOf(d).standard('Helvetica');
    const formBody = `BT /F1 12 Tf 1 0 0 1 20 20 Tm ${'(SHARED SECRET)'} Tj ET`;
    const form = d.newStream(new TextEncoder().encode(formBody), new (d.trailer.constructor as never as { new (e?: unknown): import('@folio/core').PdfDict })({}) as never);
    const fs = d.resolve<PdfStream>(form)!;
    fs.dict.set('Type', { name: 'XObject' } as never);
    const { N, PdfDict } = coreRefs;
    fs.dict.set('Type', N('XObject'));
    fs.dict.set('Subtype', N('Form'));
    fs.dict.set('BBox', [0, 0, 300, 300]);
    fs.dict.set('Resources', new PdfDict({ Font: new PdfDict({ F1: f.ref }) }));
    for (const i of [0, 1]) {
      const p = tree.page(i).dict;
      p.set('Resources', new PdfDict({ XObject: new PdfDict({ Fm0: form }) }));
      tree.setContentBytes(p, new TextEncoder().encode('/Fm0 Do'));
    }
    expect(findText(d, { query: 'SHARED SECRET' })).toHaveLength(2);
    applyRedactions(d, [{ pageIndex: 0, rects: findText(d, { query: 'SHARED SECRET', pages: [0] })[0].rects }]);
    const re = PdfDocument.load(saveDocument(d));
    expect(findText(re, { query: 'SHARED SECRET', pages: [0] })).toHaveLength(0);
    expect(findText(re, { query: 'SHARED SECRET', pages: [1] })).toHaveLength(1);
  });

  it('finds PII patterns with validation', () => {
    const d = PdfDocument.create();
    pagesOf(d).addPage();
    stampText(d, 0, { text: 'Card 4111 1111 1111 1111 and bad 1234 5678 9012 3456 at 10.0.0.1 or 999.1.1.1', fontSize: 10, anchor: 'top-left', offsetX: 20, offsetY: 40 });
    expect(findText(d, { pattern: 'creditCard' }).map((h) => h.text)).toEqual(['4111 1111 1111 1111 ']);
    expect(findText(d, { pattern: 'ipAddress' }).map((h) => h.text)).toEqual(['10.0.0.1']);
  });

  it('sanitizes hidden data', () => {
    const d = sample(1);
    addAttachment(d, 'secret.txt', new TextEncoder().encode('hidden payload'));
    setDocumentScript(d, 'init', 'app.alert(1)');
    writeInfo(d, { title: 'Confidential plan', author: 'Someone' });
    pagesOf(d).addContent(pagesOf(d).page(0).dict, new TextEncoder().encode('BT 3 Tr /F0 10 Tf 100 100 Td (x) Tj ET'));
    const inspect = inspectHiddenInfo(d);
    expect(inspect.attachments).toBe(1);
    expect(inspect.javascript).toBe(1);
    expect(inspect.metadata).toBe(true);
    removeHiddenInfo(d, SANITIZE_ALL);
    const b = saveDocument(d);
    const raw = Buffer.from(b).toString('latin1');
    expect(raw).not.toContain('hidden payload');
    expect(raw).not.toContain('Confidential plan');
    expect(raw).not.toContain('app.alert');
    const re = PdfDocument.load(b);
    expect(listAttachments(re)).toHaveLength(0);
    expect(listDocumentScripts(re)).toHaveLength(0);
  });
});

import { N as coreN, PdfDict as CorePdfDict } from '@folio/core';
const coreRefs = { N: coreN, PdfDict: CorePdfDict };

describe('annotations', () => {
  const rect = { x0: 100, y0: 500, x1: 300, y1: 560 };
  it('creates every markup type that survives reload and renders ink', async () => {
    const d = sample(1);
    const specs = [
      { type: 'Text', rect: { x0: 20, y0: 700, x1: 40, y1: 720 }, contents: 'sticky' },
      { type: 'Highlight', quads: quadsFromRects([{ x0: 72, y0: 650, x1: 300, y1: 665 }]) },
      { type: 'Underline', quads: quadsFromRects([{ x0: 72, y0: 630, x1: 300, y1: 645 }]) },
      { type: 'Squiggly', quads: quadsFromRects([{ x0: 72, y0: 610, x1: 300, y1: 625 }]) },
      { type: 'StrikeOut', quads: quadsFromRects([{ x0: 72, y0: 590, x1: 300, y1: 605 }]) },
      { type: 'FreeText', rect, text: 'Typed comment that wraps across lines within its box', fontSize: 12, fillColor: [1, 1, 0.8] },
      { type: 'FreeText', rect: { x0: 300, y0: 400, x1: 500, y1: 450 }, text: 'Callout', callout: [200, 350, 250, 400, 300, 425] },
      { type: 'FreeText', rect: { x0: 72, y0: 380, x1: 250, y1: 400 }, text: 'Typewriter', typewriter: true },
      { type: 'Line', line: [72, 300, 300, 340], width: 2, endEnding: 'ClosedArrow', startEnding: 'Circle', color: [0, 0.5, 0] },
      { type: 'Square', rect: { x0: 320, y0: 300, x1: 420, y1: 360 }, interior: [0.8, 0.9, 1], dash: [3, 2] },
      { type: 'Circle', rect: { x0: 440, y0: 300, x1: 540, y1: 360 }, width: 2 },
      { type: 'Square', rect: { x0: 320, y0: 200, x1: 420, y1: 260 }, cloud: true },
      { type: 'Polygon', vertices: [72, 200, 150, 260, 230, 200], interior: [1, 0.8, 0.8] },
      { type: 'Polygon', vertices: [440, 200, 500, 260, 560, 200], cloud: true },
      { type: 'PolyLine', vertices: [72, 120, 150, 180, 230, 120, 300, 170], endEnding: 'OpenArrow' },
      { type: 'Ink', strokes: [[320, 120, 340, 160, 380, 130, 420, 170, 460, 120]], width: 2 },
      { type: 'Caret', rect: { x0: 480, y0: 120, x1: 490, y1: 130 } },
      { type: 'FileAttachment', rect: { x0: 500, y0: 120, x1: 520, y1: 140 }, fileName: 'a.txt', data: new TextEncoder().encode('attached') },
      { type: 'Sound', rect: { x0: 530, y0: 120, x1: 550, y1: 140 }, samples: new Uint8Array(100), rate: 8000 },
      { type: 'Stamp', rect: { x0: 72, y0: 40, x1: 222, y1: 90 }, stampName: 'Approved', subtitle: 'by Folio' },
      { type: 'Link', rect: { x0: 240, y0: 40, x1: 340, y1: 60 }, uri: 'https://example.com' },
      { type: 'Redact', rect: { x0: 350, y0: 40, x1: 450, y1: 60 } },
    ] as const;
    for (const s of specs) createAnnotation(d, { pageIndex: 0, author: 'T', ...(s as object) } as never);
    const b = saveDocument(d);
    const re = PdfDocument.load(b);
    const list = listAnnotations(re);
    expect(list.length).toBe(specs.length);
    for (const a of list) if (a.type !== 'Link') expect(a.hasAppearance, a.type).toBe(true);
    const plain = saveDocument(sample(1));
    expect(await inkOf(b)).toBeGreaterThan((await inkOf(plain)) + 500);
    for (const s of STAMP_NAMES) createAnnotation(re, { type: 'Stamp', pageIndex: 0, rect: { x0: 0, y0: 0, x1: 120, y1: 40 }, stampName: s });
    expect(PdfDocument.load(saveDocument(re)).report.recovered).toBe(false);
  });

  it('threads replies, moves and updates, then flattens', async () => {
    const d = sample(1);
    const a = createAnnotation(d, { type: 'Text', pageIndex: 0, rect: { x0: 50, y0: 50, x1: 70, y1: 70 }, contents: 'root', author: 'A', name: 'root1' });
    expect(a.num).toBeGreaterThan(0);
    replyToAnnotation(d, 'root1', 'first reply', 'B');
    replyToAnnotation(d, 'root1', 'Accepted', 'C', { model: 'Review', value: 'Accepted' });
    let threads = commentThreads(d);
    expect(threads).toHaveLength(1);
    expect(threads[0].replies.map((r) => r.contents)).toEqual(['first reply', 'Accepted']);
    expect(threads[0].replies[1].state).toBe('Accepted');
    updateAnnotation(d, 'root1', { contents: 'edited', color: [1, 0, 0] });
    moveAnnotation(d, 'root1', { x0: 100, y0: 100, x1: 120, y1: 120 });
    const re = reload(d);
    threads = commentThreads(re);
    expect(threads[0].contents).toBe('edited');
    expect(threads[0].rect.x0).toBe(100);
    createAnnotation(re, { type: 'Square', pageIndex: 0, rect: { x0: 200, y0: 200, x1: 300, y1: 300 }, name: 'sq' });
    const beforeInk = await inkOf(saveDocument(reload(re)));
    deleteAnnotation(re, 'root1');
    expect(commentThreads(re).map((t) => t.id)).toEqual(['sq']);
    const n = flattenAnnotations(re);
    expect(n).toBe(1);
    const flat = saveDocument(re);
    const fl = PdfDocument.load(flat);
    expect(listAnnotations(fl)).toHaveLength(0);
    expect(await inkOf(flat)).toBeGreaterThan(beforeInk - 400);
  });
});

describe('forms', () => {
  function form(): PdfDocument {
    const d = sample(2);
    addField(d, { name: 'name', type: 'text', pageIndex: 0, rect: { x0: 72, y0: 500, x1: 300, y1: 524 }, value: 'Jane', tooltip: 'Your name', required: true });
    addField(d, { name: 'bio', type: 'text', pageIndex: 0, rect: { x0: 72, y0: 400, x1: 300, y1: 490 }, multiline: true, value: 'Line one\nLine two is a little longer than the first' });
    addField(d, { name: 'code', type: 'text', pageIndex: 0, rect: { x0: 72, y0: 370, x1: 300, y1: 392 }, comb: 6, value: 'ABC123' });
    addField(d, { name: 'secret', type: 'text', pageIndex: 0, rect: { x0: 320, y0: 370, x1: 500, y1: 392 }, password: true, value: 'hunter2' });
    addField(d, { name: 'agree', type: 'checkbox', pageIndex: 0, rect: { x0: 72, y0: 340, x1: 90, y1: 358 }, value: 'Yes' });
    addField(d, { name: 'color', type: 'radio', pageIndex: 0, rect: { x0: 72, y0: 310, x1: 90, y1: 328 }, exportValue: 'red' });
    addField(d, { name: 'color', type: 'radio', pageIndex: 0, rect: { x0: 100, y0: 310, x1: 118, y1: 328 }, exportValue: 'blue', value: 'blue' });
    addField(d, { name: 'country', type: 'combo', pageIndex: 0, rect: { x0: 72, y0: 280, x1: 200, y1: 302 }, options: ['US', { value: 'CA', label: 'Canada' }], value: 'CA' });
    addField(d, { name: 'langs', type: 'list', pageIndex: 0, rect: { x0: 220, y0: 240, x1: 340, y1: 302 }, options: ['en', 'fr', 'de'], multiSelect: true, value: ['en', 'de'] });
    addField(d, { name: 'go', type: 'pushbutton', pageIndex: 1, rect: { x0: 72, y0: 200, x1: 172, y1: 230 }, caption: 'Submit' });
    addField(d, { name: 'sig', type: 'signature', pageIndex: 1, rect: { x0: 72, y0: 100, x1: 272, y1: 150 } });
    addField(d, { name: 'group.first', type: 'text', pageIndex: 1, rect: { x0: 72, y0: 300, x1: 200, y1: 320 }, value: 'nested' });
    return d;
  }

  it('creates all field types and reads them back', async () => {
    const b = saveDocument(form());
    const re = PdfDocument.load(b);
    const f = listFields(re);
    const byName = Object.fromEntries(f.map((x) => [x.name, x]));
    expect(byName.name.value).toBe('Jane');
    expect(byName.name.required).toBe(true);
    expect(byName.bio.multiline).toBe(true);
    expect(byName.code.comb).toBe(true);
    expect(byName.secret.password).toBe(true);
    expect(byName.agree.value).toBe('Yes');
    expect(byName.color.value).toBe('blue');
    expect(byName.color.widgets).toHaveLength(2);
    expect(byName.country.value).toBe('CA');
    expect(byName.langs.value).toEqual(['en', 'de']);
    expect(byName.go.type).toBe('pushbutton');
    expect(byName.sig.type).toBe('signature');
    expect(byName['group.first'].value).toBe('nested');
    // pdf.js sees the same structure.
    const o = await openPdf(b);
    const objs = await o.doc.getFieldObjects();
    await o.close();
    expect(objs?.get('name')?.[0]).toMatchObject({ value: 'Jane' });
    expect(objs?.get('agree')?.[0]).toMatchObject({ value: 'Yes' });
    expect(objs?.size).toBeGreaterThan(9);
  });

  it('sets values, regenerates appearances, clears, flattens', async () => {
    const d = form();
    setFieldValue(d, 'name', 'Grace Hopper');
    setFieldValue(d, 'agree', false);
    setFieldValue(d, 'color', 'red');
    setFieldValue(d, 'country', 'US');
    setFieldValue(d, 'langs', ['fr']);
    let re = reload(d);
    expect(getField(re, 'name')!.value).toBe('Grace Hopper');
    expect(getField(re, 'agree')!.value).toBe('Off');
    expect(getField(re, 'color')!.value).toBe('red');
    const n = flattenForm(re);
    expect(n).toBeGreaterThan(5);
    const flat = saveDocument(re);
    re = PdfDocument.load(flat);
    expect(listFields(re)).toHaveLength(0);
    expect(extractPageText(re, pagesOf(re).page(0).dict, 0).text).toContain('Grace Hopper');
    expect(await oracleText(flat)).toContain('Grace Hopper');
    const d2 = form();
    clearForm(d2);
    expect(getField(d2, 'name')!.value).toBe('');
    expect(getField(d2, 'agree')!.value).toBe('Off');
  });

  it('exchanges data via FDF, XFDF, XML, CSV, and compiles spreadsheets', () => {
    const d = form();
    const fdf = exportFdf(d);
    const xfdf = exportXfdf(d, { annotations: false });
    const xml = exportXmlData(d);
    const tsv = exportDelimited(d);
    for (const [name, apply] of [
      ['fdf', (t: PdfDocument) => importFdf(t, fdf)],
      ['xfdf', (t: PdfDocument) => importXfdf(t, xfdf)],
      ['xml', (t: PdfDocument) => importFieldValues(t, parseXmlData(xml))],
      ['tsv', (t: PdfDocument) => importFieldValues(t, parseDelimited(tsv)[0])],
    ] as const) {
      const t = form();
      clearForm(t);
      apply(t);
      expect(getField(t, 'name')!.value, name).toBe('Jane');
      expect(getField(t, 'group.first')!.value, name).toBe('nested');
      expect(getField(t, 'color')!.value, name).toBe('blue');
    }
    const csv = compileFormsToCsv([{ name: 'a.pdf', bytes: saveDocument(form()) }, { name: 'b.pdf', bytes: saveDocument(form()) }]);
    const rows = parseDelimited(csv);
    expect(rows).toHaveLength(2);
    expect(rows[1]._source).toBe('b.pdf');
    expect(rows[0].name).toBe('Jane');
  });

  it('exchanges comments via FDF and XFDF', () => {
    const d = sample(1);
    createAnnotation(d, { type: 'Text', pageIndex: 0, rect: { x0: 10, y0: 10, x1: 30, y1: 30 }, contents: 'hi', author: 'Ann', name: 'n1' });
    createAnnotation(d, { type: 'Highlight', pageIndex: 0, quads: quadsFromRects([{ x0: 10, y0: 40, x1: 90, y1: 52 }]), contents: 'mark', name: 'n2' });
    for (const importer of [(t: PdfDocument) => importFdf(t, exportFdf(d, { annotations: true })).annotations, (t: PdfDocument) => importXfdf(t, exportXfdf(d)).annotations]) {
      const t = sample(1);
      expect(importer(t)).toBe(2);
      const a = listAnnotations(t);
      expect(a.map((x) => x.type).sort()).toEqual(['Highlight', 'Text']);
      expect(a.find((x) => x.type === 'Text')!.contents).toBe('hi');
      expect(importer(t)).toBe(0); // Identifiers de-duplicate on re-import.
    }
  });

  it('updates properties, script actions, calculation order, removal', () => {
    const d = form();
    updateFieldProperties(d, 'name', { newName: 'fullName', tooltip: 'Full name', required: false, fontSize: 9, align: 2, calculate: 'event.value = 1;', borderColor: [1, 0, 0] });
    let f = getField(d, 'fullName')!;
    expect(f.tooltip).toBe('Full name');
    expect(f.required).toBe(false);
    expect(f.actions.calculate).toBe('event.value = 1;');
    setCalculationOrder(d, ['fullName', 'bio']);
    expect(getCalculationOrder(reload(d))).toEqual(['fullName', 'bio']);
    expect(removeField(d, 'bio')).toBe(true);
    expect(getField(d, 'bio')).toBeUndefined();
    const re = reload(d);
    f = getField(re, 'fullName')!;
    expect(f.value).toBe('Jane');
  });

  it('detects form fields from layout', () => {
    const d = PdfDocument.create();
    pagesOf(d).addPage();
    stampText(d, 0, { text: 'Name: __________________', fontSize: 12, anchor: 'top-left', offsetX: 72, offsetY: 72 });
    stampText(d, 0, { text: 'Signature', fontSize: 12, anchor: 'top-left', offsetX: 72, offsetY: 200 });
    pagesOf(d).addContent(pagesOf(d).page(0).dict, new TextEncoder().encode('0.5 w 150 585 m 400 585 l S\n1 w 72 400 12 12 re S\n'));
    stampText(d, 0, { text: 'I agree', fontSize: 12, anchor: 'top-left', offsetX: 90, offsetY: 380 });
    const det = detectFormFields(d);
    expect(det.some((f) => f.type === 'text' && /Name/.test(f.label))).toBe(true);
    expect(det.some((f) => f.type === 'signature')).toBe(true);
    expect(det.some((f) => f.type === 'checkbox')).toBe(true);
    for (const s of detectedToFieldSpecs(det)) addField(d, s);
    expect(listFields(d).length).toBe(det.length);
    expect(reload(d).report.recovered).toBe(false);
  });
});

describe('assembly', () => {
  it('combines, extracts, inserts, replaces, splits, keeps pixels', async () => {
    const a = sample(2);
    createAnnotation(a, { type: 'Link', pageIndex: 0, rect: { x0: 0, y0: 0, x1: 10, y1: 10 }, destPage: 1 });
    writeBookmarks(a, [{ title: 'Intro', pageIndex: 0, children: [{ title: 'Sub', pageIndex: 1 }] }]);
    addField(a, { name: 'x', type: 'text', pageIndex: 1, rect: { x0: 72, y0: 100, x1: 200, y1: 120 }, value: 'A' });
    const b = sample(1);
    addField(b, { name: 'x', type: 'text', pageIndex: 0, rect: { x0: 72, y0: 100, x1: 200, y1: 120 }, value: 'B' });
    const aBytes = saveDocument(a);
    const merged = combineDocuments([{ bytes: aBytes, title: 'First' }, { bytes: saveDocument(b), title: 'Second' }]);
    const mb = saveDocument(merged);
    const m = PdfDocument.load(mb);
    expect(pagesOf(m).count).toBe(3);
    const marks = readBookmarks(m);
    expect(marks.map((x) => x.title)).toEqual(['First', 'Second']);
    expect(marks[0].children[0].title).toBe('Intro');
    expect(marks[0].children[0].children[0].pageIndex).toBe(1);
    expect(marks[1].pageIndex).toBe(2);
    const fields = listFields(m);
    expect(fields.map((f) => f.value).sort()).toEqual(['A', 'B']);
    expect(new Set(fields.map((f) => f.name)).size).toBe(2);
    expect(listAnnotations(m).find((x) => x.type === 'Link')!.destPage).toBe(1);
    const o1 = await openPdf(aBytes);
    const o2 = await openPdf(mb);
    expect(imageDifference(await renderPage(o1, 0, 40, { annotations: false }), await renderPage(o2, 0, 40, { annotations: false }))).toBeLessThan(0.001);
    await o1.close();
    await o2.close();

    const ex = extractPages(m, [2, 0]);
    expect(pagesOf(ex).count).toBe(2);
    const ins = sample(1);
    insertPages(ins, ex, 0);
    expect(pagesOf(ins).count).toBe(3);
    replacePages(ins, sample(1), [2], [0]);
    expect(PdfDocument.load(saveDocument(ins)).report.recovered).toBe(false);
    const parts = splitDocument(m, { mode: 'pages', pagesPerFile: 2 });
    expect(parts.map((p) => p.pages)).toEqual([[0, 1], [2]]);
    const byMarks = splitDocument(m, { mode: 'bookmarks' });
    expect(byMarks.map((p) => p.name)).toEqual(['First', 'Second']);
    expect(splitDocument(m, { mode: 'size', maxBytes: 1 }).length).toBe(3);
    expect(splitDocument(m, { mode: 'ranges', ranges: ['1-2', '3'] }).map((p) => p.pages.length)).toEqual([2, 1]);
  });

  it('parses page ranges', () => {
    expect(parsePageRange('1-3,5, 8-', 9)).toEqual([0, 1, 2, 4, 7, 8]);
    expect(parsePageRange('odd', 5)).toEqual([0, 2, 4]);
    expect(parsePageRange('even', 5)).toEqual([1, 3]);
    expect(parsePageRange('last', 5)).toEqual([4]);
    expect(parsePageRange('3-1', 5)).toEqual([2, 1, 0]);
  });

  it('rotates and sets boxes', () => {
    const d = sample(1);
    rotatePages(d, [0], 90);
    setPageBox(d, [0], 'CropBox', { left: 36, right: 36, top: 36, bottom: 36 });
    const re = reload(d);
    const t = pagesOf(re);
    expect(t.rotation(t.page(0).dict)).toBe(90);
    expect(t.cropBox(t.page(0).dict)).toEqual({ x0: 36, y0: 36, x1: 576, y1: 756 });
    expect(t.displaySize(t.page(0).dict)).toEqual({ width: 720, height: 540 });
  });
});

describe('navigation and metadata', () => {
  it('round trips the document-level structures', () => {
    const d = sample(3);
    writeBookmarks(d, [{ title: 'A', pageIndex: 0, bold: true, color: [1, 0, 0], open: true, children: [{ title: 'A1', pageIndex: 1, top: 400 }] }, { title: 'Web', uri: 'https://example.com' }]);
    setNamedDestination(d, 'chapter2', 1, 300);
    writePageLabelRanges(d, [{ startPage: 0, style: 'r' }, { startPage: 2, style: 'D', prefix: 'App-', start: 5 }]);
    addAttachment(d, 'data.csv', new TextEncoder().encode('a,b\n1,2\n'), { mimeType: 'text/csv', description: 'Data', relationship: 'Data' });
    const lay = addLayer(d, 'Notes', { visible: false });
    addThread(d, 'Article', [{ pageIndex: 0, rect: { x0: 10, y0: 10, x1: 100, y1: 100 } }, { pageIndex: 1, rect: { x0: 10, y0: 10, x1: 100, y1: 100 } }]);
    writeInitialView(d, { pageLayout: 'TwoPageLeft', pageMode: 'UseOutlines', openPage: 1, openZoom: 'Fit', displayDocTitle: true, language: 'en-US' });
    setDocumentScript(d, 'init', 'console.println("hi");');
    writeInfo(d, { title: 'Tést', author: 'Jane; John', keywords: 'a, b', custom: { Client: 'ACME' } });
    expect(lay.num).toBeGreaterThan(0);
    const re = reload(d);
    const b = readBookmarks(re);
    expect(b[0].bold).toBe(true);
    expect(b[0].children[0].top).toBe(400);
    expect(b[1].uri).toBe('https://example.com');
    expect(readNamedDestinations(re)[0]).toMatchObject({ name: 'chapter2', pageIndex: 1 });
    expect(pageLabels(re)).toEqual(['i', 'ii', 'App-5']);
    const att = listAttachments(re)[0];
    expect(att.fileName).toBe('data.csv');
    expect(att.size).toBe(8);
    expect(new TextDecoder().decode(readAttachment(re, 'data.csv')!)).toBe('a,b\n1,2\n');
    expect(listLayers(re)[0].visible).toBe(false);
    setLayerVisibility(re, listLayers(re)[0].id, true);
    expect(listLayers(re)[0].visible).toBe(true);
    expect(readThreads(re)[0].beads).toHaveLength(2);
    const iv = readInitialView(re);
    expect(iv.pageLayout).toBe('TwoPageLeft');
    expect(iv.openPage).toBe(1);
    expect(iv.openZoom).toBe('Fit');
    expect(iv.language).toBe('en-US');
    expect(listDocumentScripts(re)[0].source).toContain('println');
    const info = readInfo(re);
    expect(info.title).toBe('Tést');
    expect(info.custom.Client).toBe('ACME');
    const xmp = readXmp(re)!;
    expect(xmp.props['dc:title']).toBe('Tést');
    expect(xmp.props['dc:creator']).toBe('Jane, John');
    const s = summarize(re);
    expect(s.hasAttachments).toBe(true);
    expect(s.hasJavaScript).toBe(true);
    expect(s.hasLayers).toBe(true);
    removeAttachment(re, 'data.csv');
    expect(listAttachments(re)).toHaveLength(0);
  });

  it('builds bookmarks from detected headings', () => {
    const marks = bookmarksFromHeadings(sample(2));
    expect(marks.map((m) => m.title)).toEqual(['Page 1 heading', 'Page 2 heading']);
  });
});

describe('page content tools', () => {
  it('watermarks, backgrounds, headers, numbering, n-up, booklet', async () => {
    const base = saveDocument(sample(2));
    const baseInk = await inkOf(base);
    const d = PdfDocument.load(base);
    addWatermark(d, { text: 'DRAFT', opacity: 0.4 });
    addHeaderFooter(d, { bottomCenter: 'Page <<page>> of <<pages>>', topRight: '<<date:yyyy>>', date: new Date('2026-01-02T00:00:00Z'), numbering: { prefix: 'ABC', digits: 4, start: 7 }, bottomLeft: '<<number>>' });
    const b = saveDocument(d);
    const t = await oracleText(b, 1);
    expect(t).toContain('Page 2 of 2');
    expect(t).toContain('ABC0008');
    expect(t).toContain('DRAFT');
    expect(await inkOf(b)).toBeGreaterThan(baseInk);
    const bg = PdfDocument.load(base);
    addBackground(bg, { color: [0.9, 0.9, 1] });
    const bgBytes = saveDocument(bg);
    const o = await openPdf(bgBytes);
    const r = await renderPage(o, 0, 20);
    await o.close();
    expect(r.data[2]).toBeGreaterThan(r.data[0]);
    expect(await oracleText(bgBytes)).toContain('heading');
    const un = nUp(PdfDocument.load(saveDocument(sample(4))), { columns: 2, rows: 2, pageSize: [612, 792] });
    const unb = saveDocument(un);
    expect(pagesOf(PdfDocument.load(unb)).count).toBe(1);
    expect(await oracleText(unb)).toContain('Page 4 heading');
    const bk = booklet(PdfDocument.load(saveDocument(sample(5))));
    const bkb = saveDocument(bk);
    expect(pagesOf(PdfDocument.load(bkb)).count).toBe(4);
    const first = await oracleText(bkb);
    expect(first).toContain('Page 1 heading');
  });

  it('places images with alpha and reads them back', () => {
    const w = 16;
    const h = 8;
    const data = new Uint8Array(w * h * 3).fill(120);
    const alpha = new Uint8Array(w * h).fill(128);
    const png = encodePng({ width: w, height: h, components: 3, data, alpha });
    const dec = decodePng(png);
    expect(dec.width).toBe(w);
    expect(dec.alpha![0]).toBe(128);
    const d = PdfDocument.create();
    pagesOf(d).addPage();
    stampImage(d, 0, { image: png, width: 160 });
    const re = reload(d);
    const pc = analyzePage(re, pagesOf(re).page(0).dict);
    const img = pc.images[0];
    expect(img.pixelWidth).toBe(16);
    expect(img.bbox.x1 - img.bbox.x0).toBeCloseTo(160, 3);
    const out = decodeImageStream(re, img.stream!.dict, img.stream!.raw)!;
    expect(out.rgba[0]).toBe(120);
    expect(out.rgba[3]).toBe(128);
    const ref = imageXObjectFromFile(re, png);
    expect(isStream(re.resolve(ref.ref))).toBe(true);
  });

  it('round trips multi-page TIFF', () => {
    const page = { width: 10, height: 4, components: 1 as const, data: new Uint8Array(40).fill(99), dpi: 300 };
    const rgb = { width: 3, height: 3, components: 3 as const, data: new Uint8Array(27).fill(7), dpi: 150 };
    const t = encodeTiff([page, rgb]);
    const a = decodeTiff(t, 0);
    expect(a.width).toBe(10);
    expect(a.data[5]).toBe(99);
    expect(a.dpiX).toBe(300);
    const b = decodeTiff(t, 1);
    expect(b.components).toBe(3);
    expect(b.data[8]).toBe(7);
    expect(decodeImageFile(t).width).toBe(10);
  });
});
