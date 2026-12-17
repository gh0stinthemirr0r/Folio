// Documents whose fonts are missing, set in the open fonts Folio ships to the same widths, and Office's 3-D drawn with depth.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cameraDepthDirection, fontsOf, InstalledFonts, LOOK_ALIKE, PdfDocument, pagesOf, readPptx, SAME_WIDTHS, setNamedFontProvider, TrueTypeFont } from '@folio/core';
import { metricFontsFolder } from '../src/index';

const folder = metricFontsFolder().replace(/\\/g, '/');

const access = {
  list: (dir: string) => {
    try {
      return readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, folder: e.isDirectory() }));
    } catch {
      return [];
    }
  },
  read: (path: string, offset: number, length: number) => readFileSync(path).subarray(offset, offset + length),
  size: (path: string) => statSync(path).size,
  readAll: (path: string) => new Uint8Array(readFileSync(path)),
};

/** Only the fonts Folio ships, as on a machine that has none of a document's own. */
const shipped = new InstalledFonts(access, [folder]);

afterAll(() => setNamedFontProvider(null));

describe('the open fonts Folio ships', () => {
  it('are all here, each with its license', () => {
    for (const [dir, license] of [['liberation', 'LICENSE'], ['carlito', 'OFL.txt'], ['caladea', 'OFL.txt'], ['tex-gyre', 'GUST-FONT-LICENSE.txt']]) {
      expect(existsSync(join(folder, dir, license))).toBe(true);
    }
    for (const family of ['Liberation Sans', 'Liberation Serif', 'Liberation Mono', 'Carlito', 'Caladea', 'TeX Gyre Schola', 'TeX Gyre Pagella']) {
      for (const style of [{}, { bold: true }, { italic: true }, { bold: true, italic: true }]) expect(shipped.find(family, style), `${family} ${JSON.stringify(style)}`).not.toBeNull();
    }
  });

  it('stand in for Office fonts at the same widths, and say which', () => {
    setNamedFontProvider((family, o) => shipped.find(family, o));
    const doc = PdfDocument.create();
    const fonts = fontsOf(doc);
    const calibri = fonts.forFamily('Calibri', 'Riverside Music', {});
    expect(calibri.program?.familyName).toBe('Carlito');
    const schoolbook = fonts.forFamily('Century Schoolbook', 'Annual Report', {});
    expect(schoolbook.program?.familyName).toMatch(/TeX ?Gyre ?Schola/);
    fonts.forFamily('Cambria', 'Proposal', {});
    fonts.forFamily('Garamond', 'Proposal', {});
    expect(fonts.standIns.get('calibri')).toEqual({ family: 'Calibri', usedFamily: 'Carlito', kind: 'same-widths' });
    expect(fonts.standIns.get('cambria')?.kind).toBe('look-alike');
    expect(fonts.standIns.get('garamond')?.kind).toBe('other');
    // Cambria is kept off the list of same widths: measured against Windows 11's Cambria, Caladea's differ.
    expect(SAME_WIDTHS.cambria).toBeUndefined();
    expect(LOOK_ALIKE.cambria).toEqual(['Caladea']);
  });

  it('match the installed Microsoft font letter for letter, where this machine has it', () => {
    const windows = 'C:/Windows/Fonts';
    const pairs: Array<[string, string]> = [['calibri.ttf', 'carlito/Carlito-Regular.ttf'], ['arial.ttf', 'liberation/LiberationSans-Regular.ttf'], ['times.ttf', 'liberation/LiberationSerif-Regular.ttf'], ['cour.ttf', 'liberation/LiberationMono-Regular.ttf']];
    for (const [theirs, ours] of pairs) {
      if (!existsSync(join(windows, theirs))) continue;
      const a = new TrueTypeFont(new Uint8Array(readFileSync(join(windows, theirs))));
      const b = new TrueTypeFont(new Uint8Array(readFileSync(join(folder, ours))));
      const ca = a.cmapTable(3, 1)!;
      const cb = b.cmapTable(3, 1)!;
      for (const ch of 'The quick brown fox jumps over the lazy dog. 0123456789 $%&()') {
        const cp = ch.codePointAt(0)!;
        expect(b.advance(cb(cp)) / b.unitsPerEm, `${theirs} ${ch}`).toBeCloseTo(a.advance(ca(cp)) / a.unitsPerEm, 4);
      }
    }
  });
});

describe("Office's 3-D, with depth", () => {
  const pptx = new Uint8Array(readFileSync(join(import.meta.dirname, 'fixtures', 'effects3d.pptx')));

  it('knows which way depth shows for a camera, and that looking straight on it shows none', () => {
    expect(cameraDepthDirection('orthographicFront')).toBeNull();
    expect(cameraDepthDirection('perspectiveFront')).toBeNull();
    const [x, y] = cameraDepthDirection('obliqueTopRight')!;
    expect(x).toBeGreaterThan(0);
    expect(y).toBeLessThan(0);
    const [lx, ly] = cameraDepthDirection('obliqueBottomLeft')!;
    expect(lx).toBeLessThan(0);
    expect(ly).toBeGreaterThan(0);
    expect(cameraDepthDirection(undefined, { lat: 0, lon: 30 })![0]).toBeLessThan(0);
  });

  it('draws 3-D columns with tops and sides, a 3-D pie tilted with a side, and shapes with their depth', () => {
    const { doc, notes } = readPptx(pptx);
    const tree = pagesOf(doc);
    const slide1 = new TextDecoder('latin1').decode(tree.contentBytes(tree.page(0).dict));
    // Twelve columns, each a front, a side and a top.
    const quads = slide1.match(/ m [\d.-]+ [\d.-]+ l [\d.-]+ [\d.-]+ l [\d.-]+ [\d.-]+ l [fb] Q/g) ?? [];
    expect(quads.length).toBeGreaterThanOrEqual(24);
    // The pie is drawn squashed to an ellipse, its side first, slice by slice.
    expect(slide1).toMatch(/1 0 0 0\.5 0 [\d.-]+ cm/);
    const slide2 = new TextDecoder('latin1').decode(tree.contentBytes(tree.page(1).dict));
    // The depth is the shape swept back: many copies, each moved a little further.
    expect((slide2.match(/q 1 0 0 1 [\d.-]+ [\d.-]+ cm [\d.]+ [\d.]+ [\d.]+ rg /g) ?? []).length).toBeGreaterThan(20);
    expect([...notes].join(' ')).toContain('drawn with their depth seen at an angle');
  });
});
