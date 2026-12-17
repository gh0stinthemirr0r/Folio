// Printing straight to drivers: fonts rebuilt as TrueType, pages as XPS, sheets laid out, and print tickets. Where the
// machine has them, Windows' own WPF reads the XPS, and Microsoft Print to PDF prints it, and what it writes is read back.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { unzipSync } from 'fflate';
import { applyPrintMarkup, buildTrueType, combineDocuments, createAnnotation, documentToXps, extractPageText as pageTextOf, layoutSheets, markdownToPdf, PdfDocument, pagesOf, printOrder, saveDocument, setStandardFontProvider, standardFontFile, TrueTypeFont } from '@folio/core';
import { buildPrintTicket, listPrinters, printerCapabilities, printXps, readCapabilities } from '../../cli/src/printing';
import { bundledFontPath, openPdf, pageText } from '../src/index';

setStandardFontProvider((name) => {
  const p = bundledFontPath(standardFontFile(name));
  return existsSync(p) ? new Uint8Array(readFileSync(p)) : null;
});

const sample = (pages = 1, words = 'Riverside Music Festival'): PdfDocument => {
  const parts = Array.from({ length: pages }, (_, i) => ({ bytes: saveDocument(markdownToPdf(`# Page ${i + 1}\n\n${words} ${i + 1}.\n\nThe quick brown fox jumps over the lazy dog.`)), title: `Page ${i + 1}` }));
  return PdfDocument.load(saveDocument(combineDocuments(parts, {})));
};

const extractPageText = (doc: PdfDocument, i: number): string => pageTextOf(doc, pagesOf(doc).page(i).dict, i).text;

const pageXml = (xps: Uint8Array, n = 1): string => new TextDecoder().decode(unzipSync(xps)[`Documents/1/Pages/${n}.fpage`]);

describe('TrueType rebuilt from outlines', () => {
  it('writes a font any reader takes, with each glyph where it was and curves kept within a hair', () => {
    // A square, and a quarter circle drawn as one cubic, in thousandths of an em.
    const square = [['m', 100, 0], ['l', 600, 0], ['l', 600, 500], ['l', 100, 500], ['h']] as never;
    const k = 0.5522847498 * 400;
    const arc = [['m', 500, 100], ['c', 500, 100 + k, 100 + k, 500, 100, 500], ['l', 100, 100], ['h']] as never;
    const bytes = buildTrueType([{ ops: square, advance: 700 }, { ops: arc, advance: 550 }], { family: 'Test Family', bold: true });
    const font = new TrueTypeFont(bytes);
    expect(font.numGlyphs).toBe(3);
    expect(font.unitsPerEm).toBe(2048);
    expect(font.cmapTable(3, 1)?.(0xe001)).toBe(1);
    expect(font.cmapTable(3, 1)?.(0xe002)).toBe(2);
    expect(font.advance(1)).toBe(Math.round(700 * 2.048));
    const box = font.glyphContours(1).flat();
    const xs = box.map((p) => p.x);
    const ys = box.map((p) => p.y);
    expect(Math.min(...xs)).toBe(Math.round(100 * 2.048));
    expect(Math.max(...xs)).toBe(Math.round(600 * 2.048));
    expect(Math.max(...ys)).toBe(Math.round(500 * 2.048));
    // Every on-curve point of the arc lies on the circle the cubic approximates, to within a unit of the em.
    const arcPoints = font.glyphContours(2).flat().filter((p) => p.on && p.x > 210 && p.y > 210);
    expect(arcPoints.length).toBeGreaterThan(1);
    for (const p of arcPoints) {
      const r = Math.hypot(p.x / 2.048 - 100, p.y / 2.048 - 100);
      expect(Math.abs(r - 400)).toBeLessThan(1.2);
    }
  });
});

describe('pages as XPS', () => {
  it('keeps text as text, in its fonts, with the words beside it', () => {
    const doc = sample(2);
    const r = documentToXps(doc);
    const parts = unzipSync(r.data);
    expect(Object.keys(parts)).toEqual(expect.arrayContaining(['[Content_Types].xml', '_rels/.rels', 'FixedDocumentSequence.fdseq', 'Documents/1/FixedDocument.fdoc', 'Documents/1/Pages/1.fpage', 'Documents/1/Pages/2.fpage']));
    const xml = pageXml(r.data, 2);
    expect(xml).toMatch(/<FixedPage [^>]*Width="816" Height="1056"/);
    const text = [...xml.matchAll(/UnicodeString="([^"]*)"/g)].map((m) => m[1]).join(' ');
    expect(text).toContain('Riverside Music Festival 2.');
    expect(text).toContain('quick brown fox');
    // Every font a page names is in the package, and is a TrueType font.
    for (const m of xml.matchAll(/FontUri="\/([^"]+)"/g)) {
      expect(parts[m[1]]).toBeDefined();
      expect(new TrueTypeFont(parts[m[1]]).numGlyphs).toBeGreaterThan(1);
    }
    // And the page says so in its relationships, as XPS asks.
    const rels = new TextDecoder().decode(parts['Documents/1/Pages/_rels/2.fpage.rels']);
    expect(rels).toContain('required-resource');
    expect(r.fonts.length).toBeGreaterThan(0);
  });

  it('turns a rotated page round and clips to its crop box', () => {
    const doc = sample(1);
    const page = pagesOf(doc).page(0).dict;
    page.set('Rotate', 90);
    page.set('CropBox', [36, 36, 576, 756]);
    const xml = pageXml(documentToXps(doc).data);
    // 540 by 720 points, turned a quarter: 960 by 720 in 96ths of an inch.
    expect(xml).toMatch(/Width="960" Height="720"/);
    expect(xml).toContain('<Canvas Clip="M 36,36 L 576,36 576,756 36,756 Z">');
    expect(xml).toMatch(/<Canvas RenderTransform="0,1\.3333,1\.3333,0,-48,-48">/);
  });

  it('draws paths, dashes and clips as XPS geometry, and pictures as images', () => {
    const doc = PdfDocument.create();
    const page = pagesOf(doc).addPage([612, 792]);
    pagesOf(doc).setContentBytes(page.dict, new TextEncoder().encode('q 1 0 0 rg 72 72 100 50 re f Q q 0 0 1 RG 3 w [6 3] 0 d 72 200 m 300 200 l S Q q 100 100 200 200 re W n 0 1 0 rg 0 0 612 792 re f Q'));
    const xml = pageXml(documentToXps(doc).data);
    expect(xml).toContain('Fill="#FFFF0000"');
    expect(xml).toMatch(/Stroke="#FF0000FF" StrokeThickness="3"[^>]*StrokeDashArray="2 1"/);
    expect(xml).toContain('<Canvas Clip="F1 M 100,100 L 300,100 L 300,300 L 100,300 Z">');
  });

  it('makes every color gray when asked', () => {
    const doc = PdfDocument.create();
    const page = pagesOf(doc).addPage([200, 200]);
    pagesOf(doc).setContentBytes(page.dict, new TextEncoder().encode('1 0 0 rg 10 10 50 50 re f'));
    const xml = pageXml(documentToXps(doc, { gray: true }).data);
    // Red at the luminance weights: 0.299 of white.
    expect(xml).toContain('Fill="#FF4C4C4C"');
  });

  it('reads Windows XPS back in WPF, the reader Windows itself prints with', () => {
    if (process.platform !== 'win32') return;
    const dir = mkdtempSync(join(tmpdir(), 'folio-xps-'));
    try {
      const file = join(dir, 'doc.xps');
      writeFileSync(file, documentToXps(sample(3)).data);
      const script = `Add-Type -AssemblyName ReachFramework, PresentationCore, PresentationFramework, WindowsBase; $d = New-Object System.Windows.Xps.Packaging.XpsDocument('${file.replace(/'/g, "''")}', [System.IO.FileAccess]::Read); try { $p = $d.GetFixedDocumentSequence().DocumentPaginator; $n = $p.PageCount; for ($i = 0; $i -lt $n; $i++) { [void]$p.GetPage($i) }; Write-Output $n } finally { $d.Close() }`;
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], { encoding: 'utf8', timeout: 120000 });
      expect(out.trim()).toBe('3');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('sheets for printing', () => {
  it('chooses pages, odd and even, in reverse', () => {
    expect(printOrder(7, {})).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(printOrder(7, { subset: 'odd' })).toEqual([0, 2, 4, 6]);
    expect(printOrder(7, { subset: 'even', reverse: true })).toEqual([5, 3, 1]);
    expect(printOrder(7, { pages: [4, 1, 9] })).toEqual([4, 1]);
  });

  it('lays a booklet out so that the folded sheets read in order', () => {
    const doc = sample(6);
    const r = layoutSheets(doc, { layout: 'booklet' });
    // Six pages need two sheets of four, so eight places, two of them blank, printed on both sides.
    expect(r.sheets).toBe(4);
    expect(r.duplexHint).toBe('short');
    const tree = pagesOf(r.doc);
    const words = (i: number): string => extractPageText(r.doc, i);
    // Outside of the first sheet: the last place (blank) and page 1; inside: pages 2 and 7 (blank).
    expect(words(0)).toContain('Page 1');
    expect(words(1)).toContain('Page 2');
    // The second sheet: pages 6 and 3 outside, 4 and 5 inside.
    expect(words(2)).toMatch(/Page 6[\s\S]*Page 3|Page 3[\s\S]*Page 6/);
    expect(words(3)).toMatch(/Page 4[\s\S]*Page 5|Page 5[\s\S]*Page 4/);
    // Each side is a landscape spread, turned to go through the printer upright.
    expect(tree.rotation(tree.page(0).dict)).toBe(90);
    expect(tree.mediaBox(tree.page(0).dict)).toEqual({ x0: 0, y0: 0, x1: 792, y1: 612 });
  });

  it('puts several pages on a sheet, and fits, shrinks or keeps their size', () => {
    const doc = sample(5);
    expect(layoutSheets(doc, { layout: 'multiple', columns: 2, rows: 2 }).sheets).toBe(2);
    const big = PdfDocument.create();
    pagesOf(big).addPage([1224, 1584]);
    const fit = layoutSheets(big, { sizing: 'fit' });
    const content = new TextDecoder().decode(pagesOf(fit.doc).contentBytes(pagesOf(fit.doc).page(0).dict));
    expect(content).toMatch(/^q 0\.5 0 0 0\.5 /);
    const actual = layoutSheets(big, { sizing: 'actual' });
    expect(actual.notes.join(' ')).toContain('larger than the paper');
    const shrink = layoutSheets(sample(1), { sizing: 'shrink' });
    expect(new TextDecoder().decode(pagesOf(shrink.doc).contentBytes(pagesOf(shrink.doc).page(0).dict))).toMatch(/^q 1 0 0 1 /);
  });

  it('turns a landscape page to suit portrait paper', () => {
    const doc = PdfDocument.create();
    pagesOf(doc).addPage([792, 612]);
    const r = layoutSheets(doc, {});
    const m = new TextDecoder().decode(pagesOf(r.doc).contentBytes(pagesOf(r.doc).page(0).dict));
    // A quarter turn clockwise: [0 -1 1 0] scaled.
    expect(m).toMatch(/^q 0 -1 1 0 /);
  });

  it('prints the document, its comments, its stamps or its fields alone, as asked', () => {
    const make = (): PdfDocument => {
      const doc = sample(1);
      createAnnotation(doc, { type: 'FreeText', pageIndex: 0, rect: { x0: 72, y0: 600, x1: 300, y1: 640 }, text: 'A comment in the margin' });
      return doc;
    };
    const withComments = make();
    applyPrintMarkup(withComments, 'documentAndMarkups');
    expect(extractPageText(withComments, 0)).toContain('A comment in the margin');
    const plain = make();
    applyPrintMarkup(plain, 'document');
    expect(extractPageText(plain, 0)).not.toContain('A comment in the margin');
    expect(extractPageText(plain, 0)).toContain('Riverside Music');
    const fieldsOnly = make();
    applyPrintMarkup(fieldsOnly, 'formFieldsOnly');
    expect(extractPageText(fieldsOnly, 0)).not.toContain('Riverside Music');
  });
});

const CAPS = `<?xml version="1.0"?>
<psf:PrintCapabilities xmlns:psf="http://schemas.microsoft.com/windows/2003/08/printing/printschemaframework" xmlns:psk="http://schemas.microsoft.com/windows/2003/08/printing/printschemakeywords" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:ns0000="http://example.com/vendor" version="1">
<psf:Feature name="psk:PageMediaSize"><psf:Property name="psf:SelectionType"><psf:Value xsi:type="xsd:QName">psk:PickOne</psf:Value></psf:Property>
<psf:Option name="psk:NorthAmericaLetter"><psf:ScoredProperty name="psk:MediaSizeWidth"><psf:Value xsi:type="xsd:integer">215900</psf:Value></psf:ScoredProperty><psf:ScoredProperty name="psk:MediaSizeHeight"><psf:Value xsi:type="xsd:integer">279400</psf:Value></psf:ScoredProperty><psf:Property name="psk:DisplayName"><psf:Value xsi:type="xsd:string">Letter</psf:Value></psf:Property></psf:Option>
<psf:Option name="psk:NorthAmericaLegal"><psf:ScoredProperty name="psk:MediaSizeWidth"><psf:Value xsi:type="xsd:integer">215900</psf:Value></psf:ScoredProperty><psf:ScoredProperty name="psk:MediaSizeHeight"><psf:Value xsi:type="xsd:integer">355600</psf:Value></psf:ScoredProperty><psf:Property name="psk:DisplayName"><psf:Value xsi:type="xsd:string">Legal</psf:Value></psf:Property></psf:Option>
</psf:Feature>
<psf:Feature name="psk:JobDuplexAllDocumentsContiguously"><psf:Option name="psk:OneSided"/><psf:Option name="psk:TwoSidedLongEdge"/><psf:Option name="psk:TwoSidedShortEdge"/></psf:Feature>
<psf:Feature name="psk:PageOutputColor"><psf:Option name="psk:Color"/><psf:Option name="psk:Monochrome"/></psf:Feature>
<psf:Feature name="ns0000:Stapling"><psf:Property name="psk:DisplayName"><psf:Value xsi:type="xsd:string">Staple</psf:Value></psf:Property><psf:Option name="ns0000:None"><psf:Property name="psk:DisplayName"><psf:Value xsi:type="xsd:string">None</psf:Value></psf:Property></psf:Option><psf:Option name="ns0000:TopLeft"><psf:Property name="psk:DisplayName"><psf:Value xsi:type="xsd:string">Top left</psf:Value></psf:Property></psf:Option></psf:Feature>
<psf:Property name="psk:PageImageableSize"><psf:Property name="psk:ImageableSizeWidth"><psf:Value xsi:type="xsd:integer">215900</psf:Value></psf:Property><psf:Property name="psk:ImageableSizeHeight"><psf:Value xsi:type="xsd:integer">279400</psf:Value></psf:Property><psf:Property name="psk:ImageableArea"><psf:Property name="psk:OriginWidth"><psf:Value xsi:type="xsd:integer">4233</psf:Value></psf:Property><psf:Property name="psk:OriginHeight"><psf:Value xsi:type="xsd:integer">4233</psf:Value></psf:Property><psf:Property name="psk:ExtentWidth"><psf:Value xsi:type="xsd:integer">207434</psf:Value></psf:Property><psf:Property name="psk:ExtentHeight"><psf:Value xsi:type="xsd:integer">270934</psf:Value></psf:Property></psf:Property></psf:Property>
<psf:ParameterDef name="psk:JobCopiesAllDocuments"><psf:Property name="psf:MaxValue"><psf:Value xsi:type="xsd:integer">999</psf:Value></psf:Property></psf:ParameterDef>
</psf:PrintCapabilities>`;

describe('what a printer can do, and the ticket a job goes with', () => {
  it("reads a printer's capabilities: paper, both sides, color, its own features and where it cannot print", () => {
    const caps = readCapabilities('Office printer', CAPS, '<psf:PrintTicket><psf:Feature name="psk:PageMediaSize"><psf:Option name="psk:NorthAmericaLetter"/></psf:Feature></psf:PrintTicket>');
    expect(caps.papers.map((p) => [p.label, Math.round(p.width), Math.round(p.height)])).toEqual([['Letter', 612, 792], ['Legal', 612, 1008]]);
    expect(caps.duplex).toBe(true);
    expect(caps.color).toBe(true);
    expect(caps.maxCopies).toBe(999);
    expect(caps.features.find((f) => f.name === 'psk:PageMediaSize')?.current).toBe('psk:NorthAmericaLetter');
    const staple = caps.features.find((f) => f.name === 'ns0000:Stapling');
    expect(staple?.standard).toBe(false);
    expect(staple?.label).toBe('Staple');
    expect(staple?.options.map((o) => o.label)).toEqual(['None', 'Top left']);
    // A sixth of an inch all round: 12 points.
    expect(caps.imageable?.map((v) => Math.round(v))).toEqual([12, 12, 12, 12]);
  });

  it('asks for copies, both sides, gray, the paper by its size, and the printer\'s own options', () => {
    const caps = readCapabilities('Office printer', CAPS);
    const t = buildPrintTicket({ copies: 3, collate: true, duplex: 'short', color: 'gray', paper: { width: 612, height: 1008 }, features: { 'ns0000:Stapling': 'ns0000:TopLeft', 'bad"name': 'x' } }, caps);
    expect(t).toContain('<psf:Value xsi:type="xsd:integer">3</psf:Value>');
    expect(t).toContain('<psf:Feature name="psk:JobDuplexAllDocumentsContiguously"><psf:Option name="psk:TwoSidedShortEdge"/></psf:Feature>');
    expect(t).toContain('<psf:Option name="psk:Monochrome"/>');
    expect(t).toContain('<psf:Feature name="psk:PageMediaSize"><psf:Option name="psk:NorthAmericaLegal"/></psf:Feature>');
    expect(t).toContain('<psf:Feature name="ns0000:Stapling"><psf:Option name="ns0000:TopLeft"/></psf:Feature>');
    expect(t).toContain('xmlns:ns0000="http://example.com/vendor"');
    // Names that are not names do not get into the ticket.
    expect(t).not.toContain('bad"name');
  });

  it('prints to Microsoft Print to PDF, whose file has the words as text, on Letter paper', async () => {
    if (process.platform !== 'win32') return;
    const printers = await listPrinters().catch(() => []);
    if (!printers.some((p) => p.name === 'Microsoft Print to PDF')) return;
    const dir = mkdtempSync(join(tmpdir(), 'folio-printed-'));
    try {
      const out = join(dir, 'printed.pdf');
      const sheets = layoutSheets(sample(2), {});
      const caps = await printerCapabilities('Microsoft Print to PDF');
      const r = await printXps(documentToXps(sheets.doc).data, { printer: 'Microsoft Print to PDF', paper: { width: 612, height: 792 }, outputFile: out }, caps);
      expect(r.ok).toBe(true);
      const printed = await openPdf(new Uint8Array(readFileSync(out)));
      expect(printed.numPages).toBe(2);
      expect(await pageText(printed, 1)).toContain('Riverside Music Festival 2');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120000);
});
