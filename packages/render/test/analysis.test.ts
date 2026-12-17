import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PdfDocument, saveDocument, pagesOf, stampText, stampImage, encodePng, addField, createAnnotation, addAttachment, setDocumentScript, setDefaultFontProvider, fontInventory, findText, extractPageText, readBookmarks, listAnnotations, readXmp, analyzePage, getField,
  PROFILES, runPreflight, convertToPdfA, convertToPdfX, convertToPdfUA, documentInventory, srgbIccProfile, iccHeaderInfo, preflightResultToXml,
  autotagDocument, checkAccessibility, fixAccessibility, readStructureTree, updateStructElem, listFigures, moveStructElem,
  compareDocuments, annotateComparison, buildCompareReport, diffSequences,
  SearchIndex, tokenizeForIndex,
  addDistanceMeasure, addAreaMeasure, addPerimeterMeasure, polygonArea, worldPerPoint, snapPoints,
  listInks, separationPreview, convertColors, fixHairlines, addPrinterMarks, analyzeTransparency, setTrapped, totalAreaCoverage, convertSpotsToProcess,
  createPortfolio, addPortfolioItem, readPortfolio, setPortfolioView,
  runWorkflow, BUILTIN_WORKFLOWS, importActionSequence, listWorkflowActions, WorkflowContext,
  exportDocx, exportXlsx, exportPptx, exportText, exportHtml, exportRtf, exportXml, exportCsv, exportXmlSpreadsheet, extractAllImages, analyzeLayout, pdfToSheets,
  textToPdf, markdownToPdf, imagesToPdf, docxToPdf, xlsxToPdf, pptxToPdf, rtfToPdf, csvToPdf, convertToPdf, detectFormat,
  detectTables, buildLines, PdfDict, N,
} from '@folio/core';
import { openPdf, pageText, renderPage, imageDifference, bundledFontPath } from '../src/index';

const text = async (b: Uint8Array, pg = 0): Promise<string> => {
  const o = await openPdf(b);
  const t = await pageText(o, pg);
  await o.close();
  return t;
};

function report(pages = 2): PdfDocument {
  const d = PdfDocument.create();
  const t = pagesOf(d);
  for (let i = 0; i < pages; i++) {
    t.addPage();
    stampText(d, i, { text: `Chapter ${i + 1} Overview`, fontSize: 24, bold: true, anchor: 'top-left', offsetX: 72, offsetY: 72 });
    stampText(d, i, { text: 'Body text explains the topic at some length so there is a clear main size.\nA second line continues the same paragraph without any fuss at all here.', fontSize: 11, anchor: 'top-left', offsetX: 72, offsetY: 120 });
    stampText(d, i, { text: 'Item    Qty    Price', fontSize: 11, anchor: 'top-left', offsetX: 72, offsetY: 200 });
  }
  return d;
}

const png = encodePng({ width: 8, height: 8, components: 3, data: new Uint8Array(192).fill(150) });

describe('preflight', () => {
  it('has the standards profiles', () => {
    const ids = PROFILES.map((p) => p.id);
    for (const id of ['pdfa-1b', 'pdfa-2b', 'pdfa-3b', 'pdfa-1a', 'pdfa-2u', 'pdfa-4', 'pdfx-1a', 'pdfx-3', 'pdfx-4', 'pdfe-1', 'pdfua-1', 'pdfvt-1']) expect(ids).toContain(id);
  });

  it('finds real problems', () => {
    const d = report(1);
    setDocumentScript(d, 'a', 'x=1');
    addAttachment(d, 'x.txt', new Uint8Array(3));
    const re = PdfDocument.load(saveDocument(d));
    const r = runPreflight(re, 'pdfa-1b');
    const rules = new Set(r.findings.map((f) => f.ruleId));
    expect(r.passed).toBe(false);
    for (const k of ['font.not-embedded', 'action.javascript', 'color.output-intent-missing', 'metadata.xmp-missing', 'pdfa.identification', 'file.embedded-files']) expect(rules, k).toContain(k);
    expect(preflightResultToXml(r)).toContain('font.not-embedded');
  });

  it('builds valid ICC profiles', () => {
    const icc = srgbIccProfile();
    expect(iccHeaderInfo(icc)).toMatchObject({ colorSpace: 'RGB', deviceClass: 'mntr', components: 3 });
    expect(new DataView(icc.buffer, icc.byteOffset).getUint32(0)).toBe(icc.length);
  });

  it('converts to PDF/A and passes its own profile', async () => {
    setDefaultFontProvider(() => new Uint8Array(readFileSync(bundledFontPath('LiberationSans-Regular.ttf'))));
    const d = report(1);
    setDocumentScript(d, 'a', 'x=1');
    createAnnotation(d, { type: 'Text', pageIndex: 0, rect: { x0: 10, y0: 10, x1: 30, y1: 30 }, contents: 'note', flags: 0 });
    const r = convertToPdfA(PdfDocument.load(saveDocument(d)), { part: 2, conformance: 'B' });
    setDefaultFontProvider(null);
    expect(r.remaining, JSON.stringify(r.remaining)).toHaveLength(0);
    expect(r.passed).toBe(true);
    expect(r.applied.join(' ')).toContain('embedded');
  });

  it('declares PDF/A in bytes that reload and render', async () => {
    setDefaultFontProvider(() => new Uint8Array(readFileSync(bundledFontPath('LiberationSans-Regular.ttf'))));
    const d = PdfDocument.load(saveDocument(report(1)));
    convertToPdfA(d, { part: 1, conformance: 'B' });
    const b = saveDocument(d);
    setDefaultFontProvider(null);
    const re = PdfDocument.load(b);
    expect(re.report.pdfVersion).toBe('1.4');
    expect(readXmp(re)!.props['pdfaid:part']).toBe('1');
    expect(fontInventory(re).every((f) => f.embedded)).toBe(true);
    expect(await text(b)).toContain('Chapter 1');
    expect(runPreflight(re, 'pdfa-1b').passed).toBe(true);
  });

  it('converts to PDF/X and PDF/UA', () => {
    setDefaultFontProvider(() => new Uint8Array(readFileSync(bundledFontPath('LiberationSans-Regular.ttf'))));
    const d = PdfDocument.load(saveDocument(report(1)));
    convertToPdfX(d, 'PDF/X-4');
    const re = PdfDocument.load(saveDocument(d));
    setDefaultFontProvider(null);
    expect(pagesOf(re).page(0).dict.has('TrimBox')).toBe(true);
    expect(re.textOf(re.info.get('GTS_PDFXVersion'))).toBe('PDF/X-4');
    const ua = report(1);
    convertToPdfUA(ua, { title: 'Report', language: 'en-GB' });
    autotagDocument(ua);
    const r = runPreflight(PdfDocument.load(saveDocument(ua)), 'pdfua-1');
    expect(r.findings.map((f) => f.ruleId)).not.toContain('tags.not-marked');
    expect(r.findings.map((f) => f.ruleId)).not.toContain('ua.identification');
    expect(r.findings.map((f) => f.ruleId)).not.toContain('ua.content-not-tagged');
  });

  it('inventories fonts, images, colors, inks', () => {
    const d = report(1);
    stampImage(d, 0, { image: png, width: 50 });
    pagesOf(d).addContent(pagesOf(d).page(0).dict, new TextEncoder().encode('0.5 0.2 0 0.1 k 10 10 20 20 re f\n'));
    const inv = documentInventory(PdfDocument.load(saveDocument(d)));
    expect(inv.fonts.length).toBeGreaterThan(0);
    expect(inv.images[0]).toMatchObject({ width: 8, colorSpace: 'DeviceRGB' });
    expect(inv.colorSpaces.map((c) => c.family)).toContain('DeviceCMYK');
  });
});

describe('accessibility', () => {
  it('reports failures on an untagged file', () => {
    const r = checkAccessibility(PdfDocument.load(saveDocument(report(1))));
    const by = Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
    expect(by['doc.tagged']).toBe('failed');
    expect(by['doc.language']).toBe('failed');
    expect(by['doc.title']).toBe('failed');
    expect(by['page.tagged-content']).toBe('failed');
    expect(by['doc.reading-order']).toBe('manual');
    expect(r.checks.length).toBeGreaterThanOrEqual(30);
  });

  it('marks text that comes to nothing, so that no content is left unmarked', () => {
    const d = PdfDocument.create();
    const tree = pagesOf(d);
    const page = tree.addPage([200, 200]);
    tree.setContentBytes(page.dict, new TextEncoder().encode('BT /Missing 12 Tf 10 100 Td (Not to be seen) Tj [(Nor) -10 (this)] TJ ET'));
    autotagDocument(d, { language: 'en-US', title: 'Tagged' });
    const out = new TextDecoder('latin1').decode(tree.contentBytes(page.dict));
    expect(out.match(/\/Artifact/g)).toHaveLength(2);
    expect(out).toMatch(/\/Artifact[^]*\(Not to be seen\) Tj[^]*EMC/);
  });

  it('autotags a page with structure, headings, figures, links and fields', async () => {
    const d = report(2);
    stampImage(d, 0, { image: png, width: 80, anchor: 'bottom-left', offsetX: 72, offsetY: 72 });
    createAnnotation(d, { type: 'Link', pageIndex: 0, rect: { x0: 72, y0: 300, x1: 200, y1: 320 }, uri: 'https://example.com' });
    addField(d, { name: 'first_name', type: 'text', pageIndex: 0, rect: { x0: 300, y0: 200, x1: 500, y1: 224 } });
    const before = saveDocument(d);
    const rep = autotagDocument(d, { language: 'en-US', title: 'Tagged' });
    expect(rep.pages).toBe(2);
    expect(rep.headings).toBe(2);
    expect(rep.figures).toBe(1);
    expect(rep.links).toBe(1);
    expect(rep.fields).toBe(1);
    const b = saveDocument(d);
    const re = PdfDocument.load(b);
    const tree = readStructureTree(re)!;
    expect(tree.children[0].role).toBe('Document');
    const roles = tree.children[0].children.map((c) => c.role);
    expect(roles).toContain('H1');
    expect(roles).toContain('P');
    expect(roles).toContain('Figure');
    expect(roles).toContain('Link');
    expect(roles).toContain('Form');
    // MCIDs survive: every run is tagged, and pdf.js sees the same structure.
    const pc = analyzePage(re, pagesOf(re).page(0).dict);
    expect(pc.texts.filter((t) => t.mcid === undefined && !t.artifact && t.text.trim())).toHaveLength(0);
    const o = await openPdf(b);
    const pg = await o.doc.getPage(1);
    const st = await pg.getStructTree();
    expect(st?.children?.length).toBeGreaterThan(0);
    const oldO = await openPdf(before);
    expect(imageDifference(await renderPage(oldO, 0, 40), await renderPage(o, 0, 40))).toBeLessThan(0.002);
    await o.close();
    await oldO.close();
    const r = checkAccessibility(re);
    const by = Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
    expect(by['doc.tagged']).toBe('passed');
    expect(by['doc.language']).toBe('passed');
    expect(by['doc.title-shown']).toBe('passed');
    expect(by['page.tagged-content']).toBe('passed');
    expect(by['page.tagged-annots']).toBe('passed');
    expect(by['page.tab-order']).toBe('passed');
    expect(by['form.descriptions']).toBe('passed');
    expect(by['alt.figures']).toBe('failed');
    const figs = listFigures(re);
    expect(figs).toHaveLength(1);
    updateStructElem(re, figs[0].id, { alt: 'A gray square' });
    const by2 = Object.fromEntries(checkAccessibility(PdfDocument.load(saveDocument(re))).checks.map((c) => [c.id, c.status]));
    expect(by2['alt.figures']).toBe('passed');
    const children = readStructureTree(re)!.children[0].children;
    moveStructElem(re, children[1].id, 0);
    expect(readStructureTree(re)!.children[0].children[0].role).toBe(children[1].role);
  });

  it('applies automatic fixes', () => {
    const d = report(1);
    addField(d, { name: 'home_phone', type: 'text', pageIndex: 0, rect: { x0: 300, y0: 200, x1: 500, y1: 224 } });
    fixAccessibility(d, ['title', 'language', 'displayTitle', 'tooltips', 'tabOrder']);
    const r = checkAccessibility(PdfDocument.load(saveDocument(d)));
    const by = Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
    expect(by['doc.title']).toBe('passed');
    expect(by['doc.language']).toBe('passed');
    expect(by['form.descriptions']).toBe('passed');
    expect(getField(d, 'home_phone')!.tooltip).toBe('Home phone');
  });
});

describe('tables', () => {
  it('detects ruled and whitespace tables', () => {
    const d = PdfDocument.create();
    pagesOf(d).addPage();
    const grid: string[] = ['0.5 w'];
    for (let r = 0; r <= 3; r++) grid.push(`72 ${700 - r * 20} m 372 ${700 - r * 20} l S`);
    for (let c = 0; c <= 3; c++) grid.push(`${72 + c * 100} 700 m ${72 + c * 100} 640 l S`);
    pagesOf(d).addContent(pagesOf(d).page(0).dict, new TextEncoder().encode(grid.join('\n') + '\n'));
    const cell = (s: string, col: number, row: number): void => stampText(d, 0, { text: s, fontSize: 10, anchor: 'top-left', offsetX: 80 + col * 100, offsetY: 792 - 700 + 6 + row * 20 });
    [['A', 'B', 'C'], ['1', '2', '3'], ['4', '5', '6']].forEach((r, ri) => r.forEach((v, ci) => cell(v, ci, ri)));
    const rows = pdfToSheets(PdfDocument.load(saveDocument(d)))[0].rows;
    expect(rows).toEqual([['A', 'B', 'C'], ['1', '2', '3'], ['4', '5', '6']]);
    const w = PdfDocument.create();
    pagesOf(w).addPage();
    ['Item', 'Paper', 'Ink', 'Toner'].forEach((v, i) => stampText(w, 0, { text: v, fontSize: 10, anchor: 'top-left', offsetX: 72, offsetY: 100 + i * 16 }));
    ['Qty', '10', '4', '1'].forEach((v, i) => stampText(w, 0, { text: v, fontSize: 10, anchor: 'top-left', offsetX: 240, offsetY: 100 + i * 16 }));
    ['Cost', '5.00', '9.25', '60.00'].forEach((v, i) => stampText(w, 0, { text: v, fontSize: 10, anchor: 'top-left', offsetX: 400, offsetY: 100 + i * 16 }));
    const c = analyzePage(w, pagesOf(w).page(0).dict);
    const t = detectTables(buildLines(c.texts), c.paths);
    expect(t).toHaveLength(1);
    expect(t[0].rows).toBe(4);
    expect(t[0].cols).toBe(3);
    expect(t[0].ruled).toBe(false);
  });
});

describe('compare', () => {
  it('diffs sequences minimally', () => {
    const s = diffSequences('abcdef'.split(''), 'abxdef'.split(''), (a, b) => a === b);
    expect(s.map((x) => x.op)).toEqual(['eq', 'del', 'ins', 'eq']);
    const none = diffSequences([1, 2, 3], [1, 2, 3], (a, b) => a === b);
    expect(none.map((x) => x.op)).toEqual(['eq']);
  });

  it('finds inserts, deletes, replacements, moves, format, images and comments', async () => {
    const make = (p: string, extra?: (d: PdfDocument) => void): PdfDocument => {
      const d = PdfDocument.create();
      pagesOf(d).addPage();
      stampText(d, 0, { text: p, fontSize: 12, anchor: 'top-left', offsetX: 72, offsetY: 72 });
      extra?.(d);
      return PdfDocument.load(saveDocument(d));
    };
    const same = compareDocuments(make('The quick brown fox'), make('The quick brown fox'));
    expect(same.identical).toBe(true);
    const a = make('The quick brown fox jumps over the lazy dog', (d) => stampImage(d, 0, { image: png, width: 40 }));
    const b = make('The slow brown fox jumps over the very lazy dog', (d) => {
      stampImage(d, 0, { image: encodePng({ width: 8, height: 8, components: 3, data: new Uint8Array(192).fill(30) }), width: 40 });
      createAnnotation(d, { type: 'Text', pageIndex: 0, rect: { x0: 0, y0: 0, x1: 10, y1: 10 }, contents: 'new note' });
    });
    const r = compareDocuments(a, b);
    expect(r.identical).toBe(false);
    const replace = r.changes.find((c) => c.kind === 'replace')!;
    expect(replace.oldText).toBe('quick');
    expect(replace.newText).toBe('slow');
    expect(r.changes.find((c) => c.kind === 'insert')!.newText).toBe('very');
    expect(r.changes.some((c) => c.kind === 'image-replace')).toBe(true);
    expect(r.changes.some((c) => c.kind === 'annotation-insert')).toBe(true);
    annotateComparison(b, a, r);
    const out = PdfDocument.load(saveDocument(b));
    expect(listAnnotations(out).filter((x) => x.subject?.startsWith('Compare')).length).toBeGreaterThan(1);
    const rep = saveDocument(buildCompareReport(r, { oldName: 'old.pdf', newName: 'new.pdf' }));
    const t = await text(rep);
    expect(t).toContain('Compare Results');
    expect(t).toContain('Replacements');
  });

  it('notices moves and aligned pages', () => {
    const para = 'alpha beta gamma delta epsilon zeta';
    const other = 'one two three four five six';
    const mk = (first: string, second: string): PdfDocument => {
      const d = PdfDocument.create();
      pagesOf(d).addPage();
      stampText(d, 0, { text: first, fontSize: 12, anchor: 'top-left', offsetX: 72, offsetY: 72 });
      stampText(d, 0, { text: second, fontSize: 12, anchor: 'top-left', offsetX: 72, offsetY: 120 });
      return PdfDocument.load(saveDocument(d));
    };
    const r = compareDocuments(mk(para, other), mk(other, para));
    expect(r.summary.move).toBeGreaterThanOrEqual(1);
    const three = report(3);
    const two = report(2);
    const al = compareDocuments(PdfDocument.load(saveDocument(three)), PdfDocument.load(saveDocument(two))).pageAlignment;
    expect(al.filter((x) => x.newPage === null)).toHaveLength(1);
  });
});

describe('search index', () => {
  it('ranks, filters, and supports phrases', () => {
    const idx = new SearchIndex();
    const mk = (s: string): Uint8Array => saveDocument(textToPdf(s));
    idx.addDocument('a.pdf', mk('Solar panels convert sunlight. Solar solar solar energy is renewable.'));
    idx.addDocument('b.pdf', mk('Wind power is also renewable energy for homes.'));
    idx.addDocument('dir/c.pdf', mk('The history of pottery glazes in Japan.'));
    expect(idx.stats.documents).toBe(3);
    const r = idx.search('solar energy');
    expect(r[0].path).toBe('a.pdf');
    expect(r[0].snippet?.toLowerCase()).toContain('solar');
    expect(idx.search('renewable', { pathPrefix: 'b' }).map((x) => x.path)).toEqual(['b.pdf']);
    expect(idx.search('solar energy', { matchAll: true }).map((x) => x.path)).toEqual(['a.pdf']);
    expect(idx.search('renewable energy', { phrase: true }).map((x) => x.path)).toEqual(['b.pdf']);
    const back = SearchIndex.fromJSON(idx.toJSON());
    expect(back.search('pottery')[0].path).toBe('dir/c.pdf');
    back.removeDocument('a.pdf');
    expect(back.search('solar')).toHaveLength(0);
    expect(back.search('wind')[0].path).toBe('b.pdf');
    expect(tokenizeForIndex('Café, naïve!')).toEqual(['cafe', 'naive']);
  });
});

describe('measure', () => {
  it('computes to scale and records measurement dictionaries', () => {
    const d = report(1);
    const s = { paperValue: 1, paperUnit: 'in' as const, worldValue: 10, worldUnit: 'ft' as const, precision: 1 };
    const m = addDistanceMeasure(d, 0, [72, 100, 144, 100], s);
    expect(m.value).toBeCloseTo(10, 5);
    expect(m.label).toBe('10.0 ft');
    const a = addAreaMeasure(d, 0, [0, 0, 72, 0, 72, 72, 0, 72], s);
    expect(a.value).toBeCloseTo(100, 5);
    const p = addPerimeterMeasure(d, 0, [0, 0, 72, 0, 72, 72], s);
    expect(p.value).toBeCloseTo(20, 5);
    expect(polygonArea([0, 0, 2, 0, 2, 2, 0, 2])).toBe(4);
    expect(worldPerPoint(s)).toBeCloseTo(10 / 72, 6);
    const re = PdfDocument.load(saveDocument(d));
    const line = listAnnotations(re).find((x) => x.type === 'Line')!;
    expect(line.contents).toBe('10.0 ft');
    expect(line.intent).toBe('LineDimension');
    pagesOf(d).addContent(pagesOf(d).page(0).dict, new TextEncoder().encode('10 10 m 110 10 l S\n'));
    const snap = snapPoints(d, 0);
    expect(snap.endpoints.some((e) => e.x === 110)).toBe(true);
    expect(snap.midpoints.some((e) => e.x === 60)).toBe(true);
  });
});

describe('print production', () => {
  function colored(): PdfDocument {
    const d = PdfDocument.create();
    pagesOf(d).addPage([200, 200]);
    const res = pagesOf(d).resources(pagesOf(d).page(0).dict);
    const tint = d.alloc(new PdfDict({ FunctionType: 2, Domain: [0, 1], N: 1, C0: [0, 0, 0, 0], C1: [0, 1, 1, 0] }));
    res.set('ColorSpace', new PdfDict({ Spot: [N('Separation'), N('PANTONE Red'), N('DeviceCMYK'), tint] }));
    pagesOf(d).setContentBytes(pagesOf(d).page(0).dict, new TextEncoder().encode('1 0 0 0 k 10 10 50 50 re f\n/Spot cs 1 scn 70 10 50 50 re f\n0 0 0 1 k 130 10 50 50 re f\n0.05 w 0 0 0 RG 10 100 m 190 100 l S\n'));
    return PdfDocument.load(saveDocument(d));
  }

  it('lists inks and previews separations', async () => {
    const d = colored();
    const inks = listInks(d, 0);
    expect(inks.map((i) => i.name)).toEqual(['Cyan', 'Magenta', 'Yellow', 'Black', 'PANTONE Red']);
    expect(inks[4].kind).toBe('spot');
    const bytes = saveDocument(d);
    const plate = async (ink: string): Promise<Uint8ClampedArray> => {
      const o = await openPdf(separationPreview(bytes, 0, ink));
      const r = await renderPage(o, 0, 72);
      await o.close();
      return r.data;
    };
    const px = (data: Uint8ClampedArray, x: number, y: number): number => data[(y * 200 + x) * 4];
    const cyan = await plate('Cyan');
    expect(px(cyan, 35, 165)).toBeLessThan(10);
    expect(px(cyan, 95, 165)).toBeGreaterThan(245);
    expect(px(cyan, 155, 165)).toBeGreaterThan(245);
    const spot = await plate('PANTONE Red');
    expect(px(spot, 95, 165)).toBeLessThan(10);
    expect(px(spot, 35, 165)).toBeGreaterThan(245);
    const black = await plate('Black');
    expect(px(black, 155, 165)).toBeLessThan(10);
    const tac = totalAreaCoverage([new Uint8Array(4).fill(0), new Uint8Array(4).fill(128)], 2, 2);
    expect(tac.max).toBeCloseTo(150, 0);
  });

  it('converts colors and spots', () => {
    const d = colored();
    const s = convertColors(d, { target: 'DeviceRGB', preserveSpots: false });
    expect(s.colorsChanged).toBeGreaterThan(2);
    const re = PdfDocument.load(saveDocument(d));
    expect(documentInventory(re).colorSpaces.map((c) => c.family)).toEqual(['DeviceRGB']);
    const g = colored();
    convertColors(g, { target: 'DeviceGray', preserveSpots: false });
    expect(documentInventory(PdfDocument.load(saveDocument(g))).colorSpaces.map((c) => c.family)).toEqual(['DeviceGray']);
    const sp = colored();
    expect(convertSpotsToProcess(sp)).toBeGreaterThan(0);
    expect(documentInventory(PdfDocument.load(saveDocument(sp))).spotColors).toEqual([]);
  });

  it('fixes hairlines, adds marks, analyzes transparency', async () => {
    const d = colored();
    expect(fixHairlines(d, { threshold: 0.25, replaceWith: 0.5 })).toBe(1);
    const c = analyzePage(d, pagesOf(d).page(0).dict);
    expect(c.paths.find((p) => p.stroke)!.pageLineWidth).toBeCloseTo(0.5, 5);
    addPrinterMarks(d, { trimMarks: true, registrationMarks: true, colorBars: true, pageInfo: true, bleed: 9, bleedMarks: true });
    setTrapped(d, 'False');
    const b = saveDocument(d);
    const re = PdfDocument.load(b);
    const t = pagesOf(re);
    expect(t.mediaBox(t.page(0).dict).x0).toBeLessThan(0);
    expect(t.box(t.page(0).dict, 'TrimBox')).toEqual({ x0: 0, y0: 0, x1: 200, y1: 200 });
    expect(t.box(t.page(0).dict, 'BleedBox').x0).toBe(-9);
    const o = await openPdf(b);
    await renderPage(o, 0, 40);
    await o.close();
    expect(listInks(re, 0).map((i) => i.name)).toContain('PANTONE Red');
    const trans = PdfDocument.create();
    pagesOf(trans).addPage();
    stampText(trans, 0, { text: 'see through', fontSize: 20, opacity: 0.5, anchor: 'center' });
    const a = analyzeTransparency(trans)[0];
    expect(a.usesTransparency).toBe(true);
    expect(a.objects).toBeGreaterThan(0);
  });
});

describe('portfolio', () => {
  it('builds a portfolio with folders and metadata', () => {
    const d = PdfDocument.create();
    createPortfolio(d, { view: 'T', coverText: 'Welcome' });
    addPortfolioItem(d, 'a.txt', new TextEncoder().encode('alpha'), { description: 'First', values: { Priority: 1 } });
    addPortfolioItem(d, 'b.txt', new TextEncoder().encode('beta'), { folder: 'Docs/Sub', mimeType: 'text/plain' });
    addPortfolioItem(d, 'c.txt', new TextEncoder().encode('gamma'), { folder: 'Docs' });
    setPortfolioView(d, 'H');
    const re = PdfDocument.load(saveDocument(d));
    const p = readPortfolio(re);
    expect(p.isPortfolio).toBe(true);
    expect(p.view).toBe('H');
    expect(p.items).toHaveLength(3);
    expect(p.folders.sort()).toEqual(['Docs', 'Docs/Sub']);
    expect(p.items.find((i) => i.fileName === 'b.txt')!.folder).toBe('Docs/Sub');
    expect(p.items.find((i) => i.fileName === 'a.txt')!.values.Priority).toBe(1);
    expect(pagesOf(re).count).toBe(1);
  });
});

describe('workflows', () => {
  const ctx = (): WorkflowContext => ({ fileName: 'x.pdf', log: () => {}, artifacts: [] });
  it('runs built-in and custom steps with reports', async () => {
    const input = saveDocument(report(2));
    const wf = { name: 't', steps: [
      { action: 'watermark', params: { text: 'DRAFT', opacity: 0.2 } },
      { action: 'pageNumbers', params: { prefix: 'X', digits: 3 } },
      { action: 'metadata', params: { title: 'Run' } },
      { action: 'optimize', params: { preset: 'losslessOnly' } },
      { action: 'autotag' },
      { action: 'preflight', params: { profile: 'syntax' } },
    ] };
    const c = ctx();
    const r = await runWorkflow(input, wf, c);
    expect(r.ok, JSON.stringify(r.results)).toBe(true);
    expect(c.artifacts.map((a) => a.step)).toEqual(['optimize', 'preflight']);
    expect(await text(r.bytes)).toContain('DRAFT');
    expect(await text(r.bytes, 1)).toContain('X002');
  });

  it('stops on failure unless told not to, and reports unknown steps', async () => {
    const input = saveDocument(report(1));
    const r = await runWorkflow(input, { name: 't', steps: [{ action: 'nope' }, { action: 'metadata', params: { title: 'x' } }] }, ctx());
    expect(r.ok).toBe(false);
    expect(r.results).toHaveLength(1);
    const k = await runWorkflow(input, { name: 't', steps: [{ action: 'nope', continueOnError: true }, { action: 'metadata', params: { title: 'x' } }] }, ctx());
    expect(k.ok).toBe(true);
    expect(k.results).toHaveLength(2);
  });

  it('prompts when asked, skips when declined', async () => {
    const input = saveDocument(report(1));
    const c = ctx();
    c.prompt = async (s) => (s.action === 'watermark' ? { text: 'TYPED' } : null);
    const r = await runWorkflow(input, { name: 't', steps: [{ action: 'watermark', prompt: true }, { action: 'metadata', prompt: true, params: { title: 'x' } }] }, c);
    expect(r.results[1].skipped).toBe(true);
    expect(await text(r.bytes)).toContain('TYPED');
  });

  it('runs hosted steps and the built-ins offered', async () => {
    const input = saveDocument(report(1));
    const c = ctx();
    let called = 0;
    c.host = { ocr: (b) => {
      called++;
      return b;
    } };
    const wf = BUILTIN_WORKFLOWS.find((w) => w.name === 'Optimize Scanned Documents')!;
    const r = await runWorkflow(input, wf, c);
    expect(called).toBe(1);
    expect(r.ok).toBe(true);
    for (const w of BUILTIN_WORKFLOWS) for (const s of w.steps) expect(listWorkflowActions(c.host).map((a) => a.id).concat('ocr'), s.action).toContain(s.action);
    expect(BUILTIN_WORKFLOWS.length).toBeGreaterThanOrEqual(6);
  });

  it('imports action sequences', () => {
    const xml = '<?xml version="1.0"?><Workflow xmlns="x" title="Imported" description="d"><Group label="1. Prepare"><Instruction label="Do it"/><Command name="GeneralInfo" promptUser="true"/><Command name="MysteryCommand"/></Group><Command name="HeaderFooter"/></Workflow>';
    const r = importActionSequence(xml);
    expect(r.workflow.name).toBe('Imported');
    expect(r.workflow.steps.map((s) => s.action)).toEqual(['instruction', 'instruction', 'metadata', 'headerFooter']);
    expect(r.workflow.steps[2].prompt).toBe(true);
    expect(r.unsupported).toEqual(['MysteryCommand']);
  });
});

const PYDEPS = process.env.FOLIO_PYDEPS;

describe('conversion', () => {
  it('imports text, Markdown, CSV, RTF and images', async () => {
    expect(await text(saveDocument(textToPdf('Hello plain text\nSecond line')))).toContain('Hello plain text');
    const md = markdownToPdf('# Big Title\n\nSome **bold** and *italic* with [link](https://example.com).\n\n- one\n- two\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n## Sub Title\n\n```\ncode here\n```\n');
    const mb = saveDocument(md);
    const mt = await text(mb);
    for (const s of ['Big Title', 'bold', 'italic', 'link', 'one', 'two', 'code here']) expect(mt).toContain(s);
    const re = PdfDocument.load(mb);
    expect(readBookmarks(re).map((b) => b.title)).toEqual(['Big Title']);
    expect(readBookmarks(re)[0].children[0].title).toBe('Sub Title');
    expect(listAnnotations(re).find((a) => a.type === 'Link')!.uri).toBe('https://example.com');
    expect(await text(saveDocument(csvToPdf('a,b\n"x,1",2\n')))).toContain('x,1');
    const rtf = rtfToPdf('{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}\\f0\\fs24 Hello {\\b bold} caf\\u233?\\par Next line\\par}');
    const rt = await text(saveDocument(rtf));
    expect(rt).toContain('Hello');
    expect(rt).toContain('bold');
    expect(rt).toContain('café');
    expect(rt).toContain('Next line');
    const im = imagesToPdf([png, png], { size: 'Letter', margin: 36 });
    const ib = saveDocument(im);
    expect(pagesOf(PdfDocument.load(ib)).count).toBe(2);
    expect(analyzePage(PdfDocument.load(ib), pagesOf(PdfDocument.load(ib)).page(0).dict).images).toHaveLength(1);
    expect(detectFormat('x.md', new TextEncoder().encode('# a'))).toBe('markdown');
    expect(detectFormat('anything', png)).toBe('image');
    expect(pagesOf(convertToPdf('notes.txt', new TextEncoder().encode('words'))).count).toBe(1);
    expect(() => convertToPdf('a.bin', new Uint8Array(4))).toThrow(/cannot convert/);
  });

  it('exports text, RTF, HTML, XML, CSV, images', () => {
    const d = report(2);
    stampImage(d, 0, { image: png, width: 40, anchor: 'bottom-left', offsetX: 72, offsetY: 72 });
    const b = PdfDocument.load(saveDocument(d));
    expect(exportText(b)).toContain('Chapter 1 Overview');
    const rtf = exportRtf(b);
    expect(rtf.startsWith('{\\rtf1')).toBe(true);
    expect(rtf).toContain('Chapter 2 Overview');
    const h = exportHtml(b, { navigation: 'headings' });
    expect(h.files['document.html']).toContain('<h1>');
    expect(h.files['document.html']).toContain('<nav>');
    expect(h.files['document.html']).toContain('data:image/png;base64');
    const multi = exportHtml(b, { mode: 'multi' });
    expect(Object.keys(multi.files)).toEqual(['page1.html', 'page2.html']);
    const fixed = exportHtml(b, { layout: 'fixed' });
    expect(fixed.files['document.html']).toContain('position:absolute');
    expect(exportXml(b)).toContain('<h1>Chapter 1 Overview</h1>');
    expect(exportCsv(b)).toContain('Chapter 1 Overview');
    expect(exportXmlSpreadsheet(b)).toContain('ss:Name="Page 1"');
    const imgs = extractAllImages(b);
    expect(imgs).toHaveLength(1);
    expect(imgs[0].format).toBe('png');
    const lay = analyzeLayout(b);
    expect(lay[0].elements.some((e) => e.kind === 'image')).toBe(true);
  });

  describe.skipIf(!PYDEPS)('Office interop', () => {
    const dir = mkdtempSync(join(tmpdir(), 'folio-office-'));
    const py = (...a: string[]): string => execFileSync('python', [join(process.cwd(), 'tools', 'office_check.py'), PYDEPS!, ...a], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    const readBack = (name: string, bytes: Uint8Array): Record<string, never> => {
      const p = join(dir, name);
      writeFileSync(p, bytes);
      return JSON.parse(py('read', p).trim());
    };
    const source = (): PdfDocument => {
      const d = report(2);
      stampImage(d, 0, { image: png, width: 40, anchor: 'bottom-left', offsetX: 72, offsetY: 72 });
      const grid: string[] = ['0.5 w'];
      for (let r = 0; r <= 2; r++) grid.push(`72 ${300 - r * 20} m 272 ${300 - r * 20} l S`);
      for (let c = 0; c <= 2; c++) grid.push(`${72 + c * 100} 300 m ${72 + c * 100} 260 l S`);
      pagesOf(d).addContent(pagesOf(d).page(1).dict, new TextEncoder().encode(grid.join('\n') + '\n'));
      [['Name', 'Cost'], ['Paper', '12.50']].forEach((row, ri) => row.forEach((v, ci) => stampText(d, 1, { text: v, fontSize: 10, anchor: 'top-left', offsetX: 80 + ci * 100, offsetY: 792 - 300 + 6 + ri * 20 })));
      return PdfDocument.load(saveDocument(d));
    };
    it('writes DOCX that python-docx opens with structure intact', () => {
      const r = readBack('out.docx', exportDocx(source())) as unknown as { paragraphs: string[]; styles: string[]; tables: string[][][]; images: number };
      expect(r.paragraphs).toContain('Chapter 1 Overview');
      expect(r.styles[r.paragraphs.indexOf('Chapter 1 Overview')]).toBe('Heading 1');
      expect(r.tables[0]).toEqual([['Name', 'Cost'], ['Paper', '12.50']]);
      expect(r.images).toBe(1);
    });
    it('writes XLSX that openpyxl opens with numbers as numbers', () => {
      const r = readBack('out.xlsx', exportXlsx(source())) as unknown as { sheets: string[]; rows: Record<string, unknown[][]> };
      expect(r.sheets).toContain('Page 2');
      expect(r.rows['Page 2']).toEqual([['Name', 'Cost'], ['Paper', 12.5]]);
    });
    it('writes PPTX that python-pptx opens', () => {
      const r = readBack('out.pptx', exportPptx(source())) as unknown as { slides: number; text: string[][]; pictures: number };
      expect(r.slides).toBe(2);
      expect(r.text[0].join(' ')).toContain('Chapter 1 Overview');
      expect(r.pictures).toBe(1);
    });
    describe('reads real Office files', () => {
      beforeAll(() => {
        py('write', dir);
      });
      it('converts DOCX with headings, lists, tables, page breaks', async () => {
        const d = docxToPdf(readFileSync(join(dir, 'in.docx')));
        const b = saveDocument(d);
        const t = await text(b);
        for (const s of ['Top Heading', 'Plain words', 'bold words', 'italic words', 'Second Heading', 'First item', 'Name', 'Widget', '9.50']) expect(t, s).toContain(s);
        const re = PdfDocument.load(b);
        expect(pagesOf(re).count).toBe(2);
        expect(await text(b, 1)).toContain('On the second page');
        expect(readBookmarks(re)[0].title).toBe('Top Heading');
        expect(re.textOf(re.info.get('Title'))).toBe('Word Title');
        expect(findText(re, { query: 'bold words' })[0].rects.length).toBe(1);
        const bold = extractPageText(re, pagesOf(re).page(0).dict, 0).runs.find((x) => x.text.includes('bold words'))!;
        expect(bold.font.isBold).toBe(true);
      });
      it('converts XLSX', async () => {
        const b = saveDocument(xlsxToPdf(readFileSync(join(dir, 'in.xlsx'))));
        const t = await text(b);
        // As Excel prints a sheet: its cells, and not its name, which a header would have to ask for.
        for (const s of ['Item', 'Cost', 'Paper', '12.5', 'Ink', '40']) expect(t, s).toContain(s);
        expect(await text(b, 1)).toContain('Hello from sheet two');
      });
      it('converts PPTX', async () => {
        const b = saveDocument(pptxToPdf(readFileSync(join(dir, 'in.pptx'))));
        expect(pagesOf(PdfDocument.load(b)).count).toBe(2);
        const t = await text(b);
        expect(t).toContain('Slide Title');
        expect(t).toContain('A text box on the slide');
      });
    });
  });
});
