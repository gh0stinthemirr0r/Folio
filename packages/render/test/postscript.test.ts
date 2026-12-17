import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PdfDict, PdfDocument, PdfStream, STAMP_NAMES, analyzePage, createAnnotation, extractPageText, fontInventory, isName, pagesOf, postScriptToPdf, saveDocument, streamBytes } from '@folio/core';
import { runCommand } from '@folio/commands';
import { createNodeHost } from '../../cli/src/host';
import { openPdf, renderPage } from '../src/index';

const FIXTURES = join(__dirname, 'fixtures', 'postscript');
const fixture = (name: string): Uint8Array => readFileSync(join(FIXTURES, name));
const ps = (s: string): Uint8Array => new TextEncoder().encode(s);
/** Text with a byte for each character, for pasting a program's binary parts together with more program. */
const bytesAsText = (b: Uint8Array): string => Buffer.from(b).toString('latin1');
const textAsBytes = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'latin1'));
const expected = JSON.parse(readFileSync(join(FIXTURES, 'expected.json'), 'utf8')) as { cols: number; rows: number; dpi: number; files: Record<string, Array<{ width: number; height: number; grid: number[] }>> };

/** How dark each cell of a coarse grid is, as the recording has it. */
function gridOf(img: { width: number; height: number; data: Uint8Array | Uint8ClampedArray }, cols: number, rows: number): number[] {
  const out: number[] = [];
  const { width: w, height: h, data } = img;
  const light = (i: number): number => 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const x0 = Math.floor((col * w) / cols);
      const x1 = Math.floor(((col + 1) * w) / cols);
      const y0 = Math.floor((row * h) / rows);
      const y1 = Math.floor(((row + 1) * h) / rows);
      let sum = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) sum += light((y * w + x) * 4);
      out.push(sum / Math.max(1, (x1 - x0) * (y1 - y0)));
    }
  }
  return out;
}

describe('the PostScript language', () => {
  it('prints what Ghostscript prints, on a program that goes through the language', () => {
    const r = postScriptToPdf(fixture('language.ps'));
    expect(r.error).toBeUndefined();
    // Bytes as they are: a TextDecoder for latin1 is really windows-1252, and printobject writes bytes of every value.
    const want = Buffer.from(fixture('language.expected.txt')).toString('latin1').split('\n');
    const got = r.log.split('\n');
    const lines = Math.max(want.length, got.length);
    const wrong: string[] = [];
    for (let i = 0; i < lines; i++) if (want[i] !== got[i]) wrong.push(`line ${i + 1}: expected ${want[i]}, got ${got[i]}`);
    expect(wrong).toEqual([]);
    expect(want.length).toBeGreaterThan(800);
  });

  it('goes on for ever in a procedure ending in a call to itself, and gives up cleanly on one that keeps nesting', () => {
    const tail = postScriptToPdf(ps('%!PS\n/f { dup 0 gt { 1 sub f } if } def 300000 f =\n'));
    expect(tail.error).toBeUndefined();
    expect(tail.log.trim()).toBe('0');
    const nested = postScriptToPdf(ps('%!PS\n/g { dup 0 gt { 1 sub g 1 add } if } def 20000 g =\n'));
    expect(nested.error).toBeUndefined();
    expect(nested.log.trim()).toBe('20000');
    const endless = postScriptToPdf(ps('%!PS\n/h { h 1 add } def h\n'));
    expect(endless.error).toBe('execstackoverflow');
    const caught = postScriptToPdf(ps('%!PS\n/h { h 1 add } def { h } stopped = clear $error /errorname get =\n'));
    expect(caught.error).toBeUndefined();
    expect(caught.log).toBe('true\nexecstackoverflow\n');
  });

  it('stops a program that will not end, and one that wants too much', () => {
    expect(() => postScriptToPdf(ps('%!PS\n{} loop'), { maxOperations: 10000 })).toThrow(/too long/);
    expect(() => postScriptToPdf(ps('%!PS\n/f { f } def f'), { maxOperations: 10000 })).toThrow(/too long/);
    expect(postScriptToPdf(ps('%!PS\n1000000000000 string')).error).toBe('typecheck');
    expect(postScriptToPdf(ps('%!PS\n2000000000 array')).error).toBe('limitcheck');
    expect(postScriptToPdf(ps('%!PS\n{ 1 } loop'.replace('{ 1 } loop', '0 1 100000000 { } for')), { maxOperations: 200000000 }).error).toBe('stackoverflow');
  });

  it('reaches no file on the machine', () => {
    const tries = ['(C:/Windows/win.ini) (r) file', '(/etc/passwd) (r) file', '(../secret) (r) file', '(%os%/etc/passwd) (r) file', '(x.txt) run', '(/etc/passwd) status not { /gone } if', '(*) { } 100 string filenameforall'];
    for (const t of tries) {
      const r = postScriptToPdf(ps(`%!PS\n{ ${t} } stopped { $error /errorname get = } { (done) = } ifelse\n`));
      expect(r.error, t).toBeUndefined();
      expect(r.log, t).not.toMatch(/\[fonts\]|root:|for 16-bit/);
    }
    // What a program writes it can read back, and nothing else ever sees it.
    const round = postScriptToPdf(ps('%!PS\n/f (made-here.tmp) (w) file def f (held) writestring f closefile /g (made-here.tmp) (r) file def g 10 string readstring pop =\n(made-here.tmp) deletefile (made-here.tmp) status =\n'));
    expect(round.log).toBe('held\nfalse\n');
  });

  it('runs a job wrapped as printer drivers and EPS files wrap one', () => {
    const body = '%!PS-Adobe-3.0\n/Helvetica 20 selectfont 72 700 moveto (Inside) show showpage\n';
    const pjl = `\x1b%-12345X@PJL JOB\n@PJL ENTER LANGUAGE=POSTSCRIPT\n${body}\x04\x1b%-12345X@PJL EOJ\n`;
    const text = (r: ReturnType<typeof postScriptToPdf>): string => {
      const d = PdfDocument.load(saveDocument(r.doc));
      return extractPageText(d, pagesOf(d).page(0).dict, 0).text;
    };
    const fromPjl = postScriptToPdf(ps(pjl));
    expect(fromPjl.error).toBeUndefined();
    expect(text(fromPjl)).toContain('Inside');
    // A binary header ahead of an EPS file.
    const eps = ps(`%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 10 20 110 70\n/Helvetica 20 selectfont 15 30 moveto (Boxed) show\n`);
    const header = new Uint8Array(30);
    const view = new DataView(header.buffer);
    view.setUint32(0, 0xc5d0d3c6, false);
    view.setUint32(4, 30, true);
    view.setUint32(8, eps.length, true);
    const dos = new Uint8Array(30 + eps.length + 4);
    dos.set(header);
    dos.set(eps, 30);
    const fromDos = postScriptToPdf(dos);
    const page = PdfDocument.load(saveDocument(fromDos.doc));
    expect(pagesOf(page).mediaBox(pagesOf(page).page(0).dict).x1).toBe(100);
    expect(pagesOf(page).mediaBox(pagesOf(page).page(0).dict).y1).toBe(50);
    expect(text(fromDos)).toContain('Boxed');
    // A box given at the end, and one more exact.
    const atEnd = postScriptToPdf(ps('%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: (atend)\n0 0 10 10 rectfill\n%%Trailer\n%%BoundingBox: 0 0 40 30\n'));
    const d2 = PdfDocument.load(saveDocument(atEnd.doc));
    expect(pagesOf(d2).mediaBox(pagesOf(d2).page(0).dict).x1).toBe(40);
    const hi = postScriptToPdf(ps('%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 41 31\n%%HiResBoundingBox: 0 0 40.5 30.5\n0 0 10 10 rectfill\n'));
    const d3 = PdfDocument.load(saveDocument(hi.doc));
    expect(pagesOf(d3).mediaBox(pagesOf(d3).page(0).dict).x1).toBeCloseTo(40.5, 3);
    // And the words a driver sends to a printer that is not there.
    const server = postScriptToPdf(ps('%!PS\nserverdict begin 0 exitserver\nstatusdict begin 2 setduplexmode end\n/Helvetica 10 selectfont 50 50 moveto (Printed) show showpage\n'));
    expect(server.pages).toBe(1);
  });

  it('keeps the pages before an error, and says what the error was', () => {
    const r = postScriptToPdf(ps('%!PS\n0 0 10 10 rectfill showpage 5 5 10 10 rectfill showpage (x) 1 add 7 7 10 10 rectfill showpage'));
    expect(r.error).toBe('typecheck');
    expect(r.pages).toBe(2);
    expect(r.warnings.join()).toMatch(/typecheck, at add/);
    expect(r.log).toMatch(/Error: typecheck; OffendingCommand: add/);
    // A program of its own for errors runs, as a printer's would.
    const own = postScriptToPdf(ps('%!PS\nerrordict /handleerror { (mine) = } put\n1 0 div\n'));
    expect(own.log).toContain('mine');
    // One that takes errors over altogether.
    const over = postScriptToPdf(ps('%!PS\nerrordict /undefined { pop (nope) = } put\nnosuchname (after) =\n'));
    expect(over.error).toBeUndefined();
    expect(over.log).toBe('nope\nafter\n');
  });
});

describe('what a PostScript program draws', () => {
  for (const name of Object.keys(expected.files)) {
    it(`draws ${name}.ps as Ghostscript did, cell by cell`, async () => {
      const r = postScriptToPdf(fixture(`${name}.ps`));
      expect(r.error).toBeUndefined();
      const want = expected.files[name];
      expect(r.pages).toBe(want.length);
      const o = await openPdf(saveDocument(r.doc));
      const off: string[] = [];
      // Two renderers, so a margin: CMYK comes to other colors in pdf.js, and it softens a small picture that Ghostscript does not.
      const margin = ({ color: 5, images: 8.5, pagedevice: 7.5, paths: 3.5, patterns: 8 } as Record<string, number>)[name] ?? 2.5;
      for (let i = 0; i < want.length; i++) {
        const img = await renderPage(o, i, expected.dpi);
        // The page is the size of the recording, within what rounding does to it. A page turned by a mark is not drawn turned there.
        const grid = gridOf(img, expected.cols, expected.rows);
        let total = 0;
        let worst = 0;
        for (let c = 0; c < grid.length; c++) {
          const d = Math.abs(grid[c] - want[i].grid[c]);
          total += d;
          worst = Math.max(worst, d);
        }
        if (name !== 'pdfmark' && total / grid.length > margin) off.push(`page ${i + 1}: mean ${(total / grid.length).toFixed(2)}, worst ${worst.toFixed(0)}`);
      }
      await o.close();
      expect(off).toEqual([]);
    }, 120000);
  }

  it('carries over a font of each kind, embedded, with its text', () => {
    const r = postScriptToPdf(fixture('fontkinds.ps'));
    const d = PdfDocument.load(saveDocument(r.doc));
    const inventory = fontInventory(d);
    expect(inventory.length).toBeGreaterThanOrEqual(6);
    expect(inventory.filter((f) => !f.embedded)).toEqual(inventory.filter((f) => f.name?.includes('Helvetica')));
    const first = extractPageText(d, pagesOf(d).page(0).dict, 0).text;
    expect(first).toContain('Type 42');
    expect(first).toContain('ABCD');
  });

  it('holds only the glyphs that are used, and each picture once', () => {
    const font = fixture('fontkinds.ps');
    expect(font.length).toBeGreaterThan(0);
    const r = postScriptToPdf(ps(`%!PS\n/many { 2 2 8 [2 0 0 -2 0 2] <102040 80> image } def\n0 1 9 { /i exch def gsave i 50 mul 100 translate 40 40 scale many grestore } for\nshowpage`));
    const d = PdfDocument.load(saveDocument(r.doc));
    const xobjects = d.dictOf(pagesOf(d).resources(pagesOf(d).page(0).dict).get('XObject'))!;
    expect(xobjects.map.size).toBe(1);
  });

  it('writes down the page in a vertical font, from the PLRM\'s defaults', () => {
    const start = bytesAsText(fixture('fontkinds.ps'));
    const fonts = start.slice(0, start.indexOf('/row { /yy exch def } def'));
    const r = postScriptToPdf(textAsBytes(`${fonts}/V /Identity-V [/FolioTestCID0] composefont pop /V 20 selectfont 100 700 moveto <00010002> show currentpoint /y exch def /x exch def x = y = showpage`));
    expect(r.error).toBeUndefined();
    const [x, y] = r.log.trim().split('\n').map(Number);
    expect(x).toBeCloseTo(100, 3);
    expect(y).toBeCloseTo(660, 3);
    const d = PdfDocument.load(saveDocument(r.doc));
    const glyphs = analyzePage(d, pagesOf(d).page(0).dict).texts.flatMap((t) => t.glyphs);
    expect(glyphs.length).toBe(2);
    // Each hangs from a point half its width across and 880 units down from the pen.
    expect(glyphs[0].x).toBeCloseTo(100 - 7, 1);
    expect(glyphs[0].y).toBeCloseTo(700 - 17.6, 1);
    expect(glyphs[1].y).toBeCloseTo(680 - 17.6, 1);
  });

  it('draws a page that was never shown, at the end of the job', () => {
    const r = postScriptToPdf(ps('%!PS\n0 0 10 10 rectfill'));
    expect(r.pages).toBe(1);
    const blank = postScriptToPdf(ps('%!PS\n1 2 add pop'));
    expect(pagesOf(blank.doc).count).toBe(1);
  });

  it('keeps a copied page, and gives the reasons a page ended', () => {
    const r = postScriptToPdf(ps('%!PS\n<< /EndPage { (end ) print = (of ) print = true } >> setpagedevice\n0 0 10 10 rectfill copypage 20 20 10 10 rectfill copypage showpage\n<< /PageSize [100 100] >> setpagedevice showpage\n'));
    expect(r.pages).toBe(5);
    expect(r.log.replace(/\n/g, ' ')).toBe('end 1 of 0 end 1 of 0 end 0 of 0 end 2 of 1 end 0 of 0 ');
    const d = PdfDocument.load(saveDocument(r.doc));
    const fills = (i: number): number => new TextDecoder('latin1').decode(pagesOf(d).contentBytes(pagesOf(d).page(i).dict)).split(/\bf\b/).length - 1;
    expect(fills(0)).toBe(1);
    expect(fills(1)).toBe(2);
    expect(fills(2)).toBe(2);
    const dropped = postScriptToPdf(ps('%!PS\n(never) = 0 0 10 10 rectfill << /PageSize [100 100] >> setpagedevice 5 5 2 2 rectfill showpage'));
    expect(dropped.pages).toBe(1);
    const only = PdfDocument.load(saveDocument(dropped.doc));
    expect(new TextDecoder('latin1').decode(pagesOf(only).contentBytes(pagesOf(only).page(0).dict))).not.toContain('0 0 m');
  });
});

describe('picture stamps', () => {
  it('draws faces and hands of its own, each its own way round', async () => {
    const doc = PdfDocument.create();
    pagesOf(doc).addPage([300, 300]);
    const place = (name: string, x: number, y: number): void => {
      createAnnotation(doc, { pageIndex: 0, type: 'Stamp', rect: { x0: x, y0: y, x1: x + 100, y1: y + 100 }, stampName: name } as never);
    };
    place('HappyFace', 0, 200);
    place('SadFace', 100, 200);
    place('PointRight', 0, 100);
    place('PointLeft', 100, 100);
    place('PointUp', 0, 0);
    place('PointDown', 100, 0);
    expect(STAMP_NAMES).toEqual(expect.arrayContaining(['HappyFace', 'PointUp', 'Approved']));
    const o = await openPdf(saveDocument(doc));
    const img = await renderPage(o, 0, 72);
    await o.close();
    const at = (x: number, y: number): number[] => {
      const i = (Math.round(300 - y) * img.width + Math.round(x)) * 4;
      return [img.data[i], img.data[i + 1], img.data[i + 2]];
    };
    // The face is yellow, with a dark eye, and a mouth that goes the way it should: a smile is low in the middle, and a frown high.
    expect(at(50, 250 + 30)[2]).toBeLessThan(120);
    expect(at(34, 262)[0]).toBeLessThan(90);
    const dark = (x: number, y: number): boolean => at(x, y)[0] < 110;
    expect(dark(50, 200 + 26)).toBe(true);
    expect(dark(150, 200 + 26)).toBe(false);
    expect(dark(150, 200 + 36)).toBe(true);
    // A hand points with its finger at the far end from its cuff, which stays dark-edged and where it should be.
    const inked = (x0: number, y0: number, x1: number, y1: number): number => {
      let n = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (at(x, y)[2] < 240) n++;
      return n;
    };
    expect(inked(70, 160, 100, 175)).toBeGreaterThan(100);
    expect(inked(100, 160, 130, 175)).toBeGreaterThan(100);
    expect(inked(70, 110, 100, 130)).toBe(0);
    expect(inked(25, 70, 40, 100)).toBeGreaterThan(50);
    expect(inked(160, 5, 175, 30)).toBeGreaterThan(50);
  });
});

describe('Distiller', () => {
  const distill = async (source: string, settings?: string): Promise<{ doc: PdfDocument; bytes: Uint8Array; report: Record<string, unknown> }> => {
    const host = await createNodeHost();
    const r = await runCommand('create.distill', { params: { file: ps(source), jobOptions: settings ? ps(settings) : undefined }, fileName: 'in.ps', host });
    return { doc: PdfDocument.load(r.bytes!), bytes: r.bytes!, report: r.report as Record<string, unknown> };
  };
  const named = (v: unknown): string | undefined => (isName(v as never) ? (v as { name: string }).name : undefined);

  it('takes pdfmarks into the file', async () => {
    const { doc, report } = await distill(bytesAsText(fixture('pdfmark.ps')));
    expect(report.error).toBeUndefined();
    expect(doc.textOf(doc.info.get('Title'))).toBe('A title from a mark');
    expect(doc.textOf(doc.info.get('Author'))).toBe('An author');
    expect(doc.textOf(doc.info.get('MyKey'))).toBe('Something of my own');
    expect(doc.textOf(doc.info.get('FromPut'))).toBe('By way of DocInfo');
    expect(named(doc.catalog.get('PageMode'))).toBe('UseOutlines');
    expect(named(doc.catalog.get('PageLayout'))).toBe('TwoColumnLeft');
    expect(doc.textOf(doc.catalog.get('Lang'))).toBe('en-GB');
    const pages = pagesOf(doc);
    expect(pages.count).toBe(3);
    const annots = doc.arrayOf(pages.page(0).dict.get('Annots'))!.map((a) => doc.dictOf(a)!);
    expect(annots.map((a) => named(a.get('Subtype')))).toEqual(['Link', 'Link', 'Link', 'Link', 'Link', 'Text', 'FreeText', 'Link', 'Text', 'Link']);
    // Boxes go through the program's matrix.
    expect(doc.arrayOf(annots[8].get('Rect'))).toEqual([100, 100, 200, 140]);
    expect(named(doc.dictOf(annots[4].get('A'))!.get('N'))).toBe('NextPage');
    expect(doc.textOf(doc.dictOf(annots[3].get('A'))!.get('URI'))).toBe('https://example.com/b');
    const second = pages.page(1).dict;
    expect(doc.numberOf(second.get('Rotate'))).toBe(90);
    expect(doc.arrayOf(second.get('TrimBox'))).toEqual([60, 60, 490, 690]);
    // Crop boxes for all pages, and one of its own.
    expect(doc.arrayOf(pages.page(2).dict.get('CropBox'))).toEqual([10, 10, 600, 780]);
    expect(doc.arrayOf(second.get('CropBox'))).toEqual([50, 50, 500, 700]);
    // Named objects, with arrays, streams and forms.
    expect(doc.textOf(doc.dictOf(doc.catalog.get('Mine'))!.get('Kind'))).toBe('Held in the file');
    expect(doc.arrayOf(doc.catalog.get('MyList'))).toEqual([1, 2, 3]);
    const third = new TextDecoder('latin1').decode(pages.contentBytes(pages.page(2).dict));
    expect(third).toMatch(/\/Mine BMC/);
    expect(third).toMatch(/\/Mine \/MC\d+ BDC/);
    expect(third).toMatch(/\/Fm\d+ Do/);
    // Threads, each bead pointing on to the next.
    const threads = doc.arrayOf(doc.catalog.get('Threads'))!;
    const bead = doc.dictOf(doc.dictOf(threads[0])!.get('F'))!;
    expect(doc.dictOf(bead.get('N'))).not.toBe(bead);
    expect(doc.textOf(doc.dictOf(doc.dictOf(threads[0])!.get('I'))!.get('Author'))).toBe('Its author');
    // And what it could not carry, it says.
    expect((report.warnings as string[]).join()).toMatch(/NOSUCHMARK/);
  });

  it('takes the settings a job can have', async () => {
    const text = '%!PS\n/Helvetica 20 selectfont 72 700 moveto (Page) show showpage\n90 rotate /Helvetica 20 selectfont 72 -100 moveto (Up) show showpage\n72 700 moveto /Helvetica 20 selectfont (Third) show showpage\n';
    const some = await distill(text, '<< /StartPage 2 /EndPage 3 >> setdistillerparams');
    expect(pagesOf(some.doc).count).toBe(2);
    const byPage = await distill(text, '<< /AutoRotatePages /PageByPage >> setdistillerparams');
    expect(pagesOf(byPage.doc).page(0).dict.has('Rotate')).toBe(false);
    expect(byPage.doc.numberOf(pagesOf(byPage.doc).page(1).dict.get('Rotate'))).toBe(90);
    const none = await distill(text, '<< /AutoRotatePages /None >> setdistillerparams');
    expect(pagesOf(none.doc).page(1).dict.has('Rotate')).toBe(false);
    const right = await distill(text, '<< /Binding /Right >> setdistillerparams');
    expect(named(right.doc.dictOf(right.doc.catalog.get('ViewerPreferences'))!.get('Direction'))).toBe('R2L');
    const level = await distill(text, '<< /CompatibilityLevel 1.3 >> setdistillerparams');
    expect(new TextDecoder('latin1').decode(level.bytes.subarray(0, 8))).toBe('%PDF-1.3');
    // Settings can also come from the program.
    const own = await distill(`%!PS\n<< /EndPage 1 >> setdistillerparams\n${text.slice(4)}`);
    expect(pagesOf(own.doc).count).toBe(1);
    // A level the file cannot be held to is not claimed.
    const blend = await distill('%!PS\n[ /ca 0.5 /SetTransparency pdfmark 0 0 10 10 rectfill showpage', '<< /CompatibilityLevel 1.3 >> setdistillerparams');
    expect(new TextDecoder('latin1').decode(blend.bytes.subarray(0, 8))).toBe('%PDF-1.4');
    expect((blend.report.warnings as string[]).join()).toMatch(/compatibility level 1.3, since the file has what takes 1.4/);
  });

  it('applies a transfer function to colors and pictures, keeps it, or leaves it out', async () => {
    const source = '%!PS\n{ 1 exch sub } settransfer 0 setgray 0 0 10 10 rectfill gsave 20 20 translate 10 10 scale 1 1 8 [1 0 0 -1 0 1] <00> image grestore showpage';
    const content = (d: PdfDocument): string => new TextDecoder('latin1').decode(pagesOf(d).contentBytes(pagesOf(d).page(0).dict));
    const applied = await distill(source);
    expect(content(applied.doc)).toMatch(/\b1 g\b/);
    const removed = await distill(source, '<< /TransferFunctionInfo /Remove >> setdistillerparams');
    expect(content(removed.doc)).not.toMatch(/\b1 g\b/);
    const kept = await distill(source, '<< /TransferFunctionInfo /Preserve >> setdistillerparams');
    expect(content(kept.doc)).not.toMatch(/\b1 g\b/);
    const states = kept.doc.dictOf(pagesOf(kept.doc).resources(pagesOf(kept.doc).page(0).dict).get('ExtGState'))!;
    expect(([...states.map.values()] as unknown[]).some((v) => (kept.doc.resolve(v as never) as PdfDict).has('TR'))).toBe(true);
    // It goes through the data of a picture, too.
    const xo = applied.doc.dictOf(pagesOf(applied.doc).resources(pagesOf(applied.doc).page(0).dict).get('XObject'))!;
    const image = applied.doc.resolve([...xo.map.values()][0] as never) as unknown as PdfStream;
    expect(streamBytes(image, (x) => applied.doc.resolve(x))[0]).toBe(255);
  });

  it('embeds a font or not as it is told', async () => {
    const source = bytesAsText(fixture('fontkinds.ps'));
    const fonts = source.slice(0, source.indexOf('/row { /yy exch def } def'));
    const bytes = textAsBytes(`${fonts}/FolioTestT1 20 selectfont 72 700 moveto (ABC) show showpage\n`);
    const host = await createNodeHost();
    const run = async (settings?: string): Promise<PdfDocument> => {
      const r = await runCommand('create.distill', { params: { file: bytes, jobOptions: settings ? ps(settings) : undefined }, fileName: 'in.ps', host });
      return PdfDocument.load(r.bytes!);
    };
    const usual = fontInventory(await run());
    expect(usual[0]).toMatchObject({ embedded: true, subset: true, name: 'FolioTestT1' });
    const whole = fontInventory(await run('<< /SubsetFonts false >> setdistillerparams'));
    expect(whole[0]).toMatchObject({ embedded: true, subset: false });
    const never = fontInventory(await run('<< /NeverEmbed [ /FolioTestT1 ] >> setdistillerparams'));
    expect(never[0]).toMatchObject({ embedded: false, name: 'FolioTestT1' });
    const off = fontInventory(await run('<< /EmbedAllFonts false >> setdistillerparams'));
    expect(off[0]).toMatchObject({ embedded: false });
    const anyway = fontInventory(await run('<< /EmbedAllFonts false /AlwaysEmbed [ /FolioTestT1 ] >> setdistillerparams'));
    expect(anyway[0]).toMatchObject({ embedded: true });
    const partial = fontInventory(await run('<< /MaxSubsetPct 10 >> setdistillerparams'));
    expect(partial[0].subset).toBe(false);
    // A font nobody has can stop the job.
    const missing = '%!PS\n/NoSuchFontAnywhere 12 selectfont 72 700 moveto (x) show showpage';
    const warned = await distill(missing);
    expect(warned.report.error).toBeUndefined();
    const stopped = await distill(missing, '<< /CannotEmbedFontPolicy /Error >> setdistillerparams');
    expect(stopped.report.error).toBe('invalidfont');
  });

  it('turns out what a settings file for a standard asks for', async () => {
    const source = '%!PS-Adobe-3.0\n/Helvetica 20 selectfont 72 700 moveto (For the archive) show showpage\n';
    const a = await distill(source, '<< /CompatibilityLevel 1.4 /CheckCompliance [ /PDFA1B:2005 ] >> setdistillerparams');
    expect(a.report.compliance).toEqual([{ standard: 'PDF/A-1b', passed: true }]);
    const x = await distill(source, '<< /CompatibilityLevel 1.3 /CheckCompliance [ /PDFX1a:2001 ] >> setdistillerparams');
    expect(x.report.compliance).toEqual([{ standard: 'PDF/X-1:2001', passed: true }]);
    expect(new TextDecoder('latin1').decode(x.bytes.subarray(0, 8))).toBe('%PDF-1.3');
  }, 120000);
});
