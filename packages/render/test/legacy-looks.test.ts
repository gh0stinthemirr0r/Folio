// Old Office files carry their looks through the newer formats' readers: cell styles and charts, masters and drawn shapes,
// headers and footers. How close they come to real Office is checked with real Office: see docs/verification.md.
import { describe, it, expect } from 'vitest';
import { docToPdf, pagesOf, pptToPdf, saveDocument, xlsToPdf } from '@folio/core';
import { openPdf, pageText, renderPage } from '../src/index';
import { drawnPpt, sampleDoc, samplePpt, sampleXls, styledXls } from '../../commands/test/legacy-files';

type Rgb = [number, number, number];

async function picture(bytes: Uint8Array, dpi = 72): Promise<{ at: (x: number, y: number) => Rgb; has: (c: Rgb) => boolean; text: string; width: number; height: number }> {
  const pdf = await openPdf(bytes);
  const r = await renderPage(pdf, 0, dpi);
  const text = await pageText(pdf, 0);
  await pdf.close();
  const at = (x: number, y: number): Rgb => {
    const i = (y * r.width + x) * 4;
    return [r.data[i], r.data[i + 1], r.data[i + 2]];
  };
  const has = (c: Rgb): boolean => {
    for (let i = 0; i < r.data.length; i += 4) {
      if (Math.abs(r.data[i] - c[0]) + Math.abs(r.data[i + 1] - c[1]) + Math.abs(r.data[i + 2] - c[2]) < 6) return true;
    }
    return false;
  };
  return { at, has, text, width: r.width, height: r.height };
}

describe('old Excel files', () => {
  it('keeps fonts, palette fills and the true colors stored beside them', async () => {
    const { doc } = xlsToPdf(styledXls());
    const page = await picture(saveDocument(doc));
    expect(page.text).toContain('Palette');
    expect(page.text).toContain('True');
    expect(page.has([255, 255, 0])).toBe(true);
    // The stored palette color of this cell is red, and its true color is what Excel shows.
    expect(page.has([0x20, 0x60, 0xc0])).toBe(true);
    expect(page.has([255, 0, 0])).toBe(true);
  });

  it('draws a chart from its records, reading its data from the sheet', async () => {
    const { doc, notes } = xlsToPdf(styledXls());
    expect(notes.filter((n) => /chart/i.test(n))).toEqual([]);
    const page = await picture(saveDocument(doc));
    // Left automatic in a file from before 2007, the first series takes the palette's first chart color.
    expect(page.has([0x99, 0x99, 0xff])).toBe(true);
  });

  it('says what it leaves out, and shows values as their formats do', async () => {
    const { doc, notes } = xlsToPdf(sampleXls());
    expect(notes.join(' ')).toMatch(/hidden sheet/);
    const text = (await picture(saveDocument(doc))).text;
    expect(text).toContain('12.50%');
    expect(text).not.toContain('hidden');
  });
});

describe('old PowerPoint files', () => {
  it('draws the background and shapes of the master under the shapes of the slide', async () => {
    const { doc } = pptToPdf(drawnPpt());
    const page = await picture(saveDocument(doc));
    expect([page.width, page.height]).toEqual([720, 540]);
    // Master units are 576 to the inch, 8 to the point.
    expect(page.at(700, 500)).toEqual([0xd0, 0xf0, 0xe0]);
    expect(page.at(40, 40)).toEqual([255, 0, 0]);
    expect(page.at(400, 400)).toEqual([0, 0, 255]);
  });

  it('keeps text from the outline and the last edit', async () => {
    const { doc } = pptToPdf(samplePpt());
    const text = (await picture(saveDocument(doc))).text;
    expect(text).toContain('The outline title');
    expect(text).toContain('In a group');
  });
});

describe('old Word files', () => {
  it('puts each header and footer on the page, above and below the text', async () => {
    const { doc } = docToPdf(sampleDoc({ headers: true }));
    expect(pagesOf(doc).count).toBe(1);
    const pdf = await openPdf(saveDocument(doc));
    const page = await pdf.doc.getPage(1);
    const content = await page.getTextContent();
    const where = (s: string): number => {
      const item = content.items.find((i) => 'str' in i && i.str.includes(s));
      if (!item || !('transform' in item)) throw new Error(`no ${s}`);
      return item.transform[5];
    };
    expect(where('Top of each page')).toBeGreaterThan(where('The heading'));
    expect(where('Foot of each page')).toBeLessThan(where('Before'));
    await pdf.close();
  });
});
