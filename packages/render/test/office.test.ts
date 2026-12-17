// PowerPoint and Excel import, from small files written here so that each test shows the one thing it is about.
// tools/office_compare.py sets the same importers against real Office on real files, where Office is installed.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { formatCellValue, generalNumber, evaluateToScalar, extractPageText, parseCellRef, pagesOf, PdfDocument, readPptx, readXlsx, saveDocument, shiftFormula, encodePng } from '@folio/core';
import { openPdf, renderPage } from '../src/index';

const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const RELS = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"';
const rel = (id: string, type: string, target: string): string => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
const TREE = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';
const emu = (points: number): number => Math.round(points * 12700);
const xfrm = (x: number, y: number, w: number, h: number, more = ''): string => `<a:xfrm${more}><a:off x="${emu(x)}" y="${emu(y)}"/><a:ext cx="${emu(w)}" cy="${emu(h)}"/></a:xfrm>`;
const placeholder = (type: string, idx: string | undefined, spPr: string, text: string): string => `<p:sp><p:nvSpPr><p:cNvPr id="2" name="x"/><p:cNvSpPr/><p:nvPr><p:ph type="${type}"${idx ? ` idx="${idx}"` : ''}/></p:nvPr></p:nvSpPr><p:spPr>${spPr}</p:spPr>${text}</p:sp>`;
const box = (text: string, props = ''): string => `<p:txBody><a:bodyPr/><a:lstStyle/><a:p>${props}<a:r><a:rPr lang="en-US"/><a:t>${text}</a:t></a:r></a:p></p:txBody>`;
const shape = (spPr: string, body = ''): string => `<p:sp><p:nvSpPr><p:cNvPr id="3" name="s"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${spPr}</p:spPr>${body}</p:sp>`;
const solid = (hex: string): string => `<a:solidFill><a:srgbClr val="${hex}"/></a:solidFill>`;

const THEME = `<a:theme ${NS} name="T"><a:themeElements><a:clrScheme name="C"><a:dk1><a:sysClr val="windowText" lastClr="111111"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="222244"/></a:dk2><a:lt2><a:srgbClr val="EEEEEE"/></a:lt2><a:accent1><a:srgbClr val="FF0000"/></a:accent1><a:accent2><a:srgbClr val="00AA00"/></a:accent2></a:clrScheme><a:fontScheme name="F"><a:majorFont><a:latin typeface="Times New Roman"/></a:majorFont><a:minorFont><a:latin typeface="Arial"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`;
const MASTER_STYLES = `<p:txStyles><p:titleStyle><a:lvl1pPr algn="ctr"><a:defRPr sz="4400"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:latin typeface="+mj-lt"/></a:defRPr></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr marL="228600" indent="-228600"><a:buChar char="•"/><a:defRPr sz="2800"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/></a:defRPr></a:lvl1pPr><a:lvl2pPr marL="685800" indent="-228600"><a:buChar char="–"/><a:defRPr sz="2000"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill></a:defRPr></a:lvl2pPr></p:bodyStyle></p:txStyles>`;

function deck(o: { slides: string[]; master?: string; layout?: string; layoutAttrs?: string; media?: Record<string, Uint8Array>; slideRels?: string }): Uint8Array {
  const files: Record<string, Uint8Array> = {};
  const put = (name: string, text: string): void => {
    files[name] = strToU8(text);
  };
  put('ppt/presentation.xml', `<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="1" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${o.slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join('')}</p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`);
  put('ppt/_rels/presentation.xml.rels', `<Relationships ${RELS}>${rel('rId1', 'slideMaster', 'slideMasters/slideMaster1.xml')}${o.slides.map((_, i) => rel(`rId${i + 2}`, 'slide', `slides/slide${i + 1}.xml`)).join('')}</Relationships>`);
  o.slides.forEach((s, i) => {
    put(`ppt/slides/slide${i + 1}.xml`, s.startsWith('<p:sld ') ? s : `<p:sld ${NS}><p:cSld><p:spTree>${TREE}${s}</p:spTree></p:cSld></p:sld>`);
    put(`ppt/slides/_rels/slide${i + 1}.xml.rels`, `<Relationships ${RELS}>${rel('rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml')}${o.slideRels ?? ''}</Relationships>`);
  });
  put('ppt/slideLayouts/slideLayout1.xml', `<p:sldLayout ${NS}${o.layoutAttrs ?? ''}><p:cSld><p:spTree>${TREE}${o.layout ?? ''}</p:spTree></p:cSld></p:sldLayout>`);
  put('ppt/slideLayouts/_rels/slideLayout1.xml.rels', `<Relationships ${RELS}>${rel('rId1', 'slideMaster', '../slideMasters/slideMaster1.xml')}</Relationships>`);
  put('ppt/slideMasters/slideMaster1.xml', `<p:sldMaster ${NS}><p:cSld><p:spTree>${TREE}${o.master ?? ''}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2"/>${MASTER_STYLES}</p:sldMaster>`);
  put('ppt/slideMasters/_rels/slideMaster1.xml.rels', `<Relationships ${RELS}>${rel('rId1', 'theme', '../theme/theme1.xml')}</Relationships>`);
  put('ppt/theme/theme1.xml', THEME);
  for (const [name, data] of Object.entries(o.media ?? {})) files[`ppt/media/${name}`] = data;
  return zipSync(files);
}

const MASTER_PLACEHOLDERS = placeholder('title', undefined, xfrm(36, 18, 648, 90), box('Master title prompt')) + placeholder('body', '1', xfrm(36, 126, 648, 360), box('Master body prompt'));

const linesOf = (doc: PdfDocument, page = 0): ReturnType<typeof extractPageText>['lines'] => {
  const re = PdfDocument.load(saveDocument(doc));
  return extractPageText(re, pagesOf(re).page(page).dict, page).lines;
};

/** The color of a page at a point, in points from the top left. */
async function colorAt(doc: PdfDocument, x: number, y: number, page = 0): Promise<number[]> {
  const pdf = await openPdf(saveDocument(doc));
  const dpi = 72;
  const img = await renderPage(pdf, page, dpi);
  const at = (Math.round(y) * img.width + Math.round(x)) * 4;
  return [img.data[at], img.data[at + 1], img.data[at + 2]];
}

describe('PowerPoint import', () => {
  it('takes a title\'s place, size, color and font from its master and theme', () => {
    const { doc } = readPptx(deck({ master: MASTER_PLACEHOLDERS, slides: [placeholder('title', undefined, '', box('Inherited title'))] }));
    const [t] = linesOf(doc);
    expect(t.text).toBe('Inherited title');
    expect(t.fontSize).toBeCloseTo(44, 0);
    expect((t.rect.x0 + t.rect.x1) / 2).toBeCloseTo(360, -1);
    expect(t.rect.y1).toBeGreaterThan(540 - 110);
    expect(t.rect.y0).toBeLessThan(540 - 18);
    expect(t.fontName.toLowerCase()).toMatch(/times|tinos|liberation|serif|tirolibre|nimbus|roman/);
  });

  it('prefers the layout\'s geometry to the master\'s, and matches a placeholder by its index', () => {
    const layout = placeholder('body', '7', xfrm(400, 300, 300, 100), box('Layout prompt'));
    const { doc } = readPptx(deck({ master: MASTER_PLACEHOLDERS, layout, slides: [placeholder('body', '7', '', box('Moved by the layout'))] }));
    const [t] = linesOf(doc);
    expect(t.text).toContain('Moved by the layout');
    expect(t.rect.x0).toBeGreaterThan(400);
    expect(t.rect.y1).toBeLessThan(540 - 300);
  });

  it('shows shapes from the master and the layout, but not their prompt text', () => {
    const logo = shape(xfrm(600, 500, 100, 30), box('Company'));
    const { doc } = readPptx(deck({ master: MASTER_PLACEHOLDERS + logo, slides: [''] }));
    const text = linesOf(doc).map((l) => l.text).join(' ');
    expect(text).toContain('Company');
    expect(text).not.toMatch(/prompt/);
  });

  it('hides the master\'s shapes when the slide says to', () => {
    const logo = shape(xfrm(600, 500, 100, 30), box('Company'));
    const slide = `<p:sld ${NS} showMasterSp="0"><p:cSld><p:spTree>${TREE}${shape(xfrm(10, 10, 200, 40), box('Mine'))}</p:spTree></p:cSld></p:sld>`;
    const text = linesOf(readPptx(deck({ master: logo, slides: [slide] })).doc).map((l) => l.text).join(' ');
    expect(text).toContain('Mine');
    expect(text).not.toContain('Company');
  });

  it('wraps long text in its box and indents levels with their own bullets', () => {
    const body = `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${'word '.repeat(60)}</a:t></a:r></a:p><a:p><a:pPr lvl="1"/><a:r><a:t>Second level</a:t></a:r></a:p></p:txBody>`;
    const { doc } = readPptx(deck({ master: MASTER_PLACEHOLDERS, slides: [placeholder('body', '1', '', body)] }));
    const lines = linesOf(doc);
    expect(lines.length).toBeGreaterThan(3);
    for (const l of lines) expect(l.rect.x1).toBeLessThan(36 + 648 + 1);
    expect(lines[0].text.startsWith('•')).toBe(true);
    const second = lines.find((l) => l.text.includes('Second level'))!;
    expect(second.text.startsWith('–')).toBe(true);
    expect(second.fontSize).toBeCloseTo(20, 0);
  });

  it('shrinks text as the file\'s autofit says, and sets mixed sizes on one line', () => {
    const fit = `<p:txBody><a:bodyPr><a:normAutofit fontScale="50000"/></a:bodyPr><a:lstStyle/><a:p><a:r><a:rPr sz="4000"/><a:t>Half </a:t></a:r><a:r><a:rPr sz="2000" b="1"/><a:t>smaller</a:t></a:r></a:p></p:txBody>`;
    const lines = linesOf(readPptx(deck({ slides: [shape(xfrm(10, 10, 600, 100), fit)] })).doc);
    expect(lines).toHaveLength(1);
    expect(lines[0].text).toContain('Half smaller');
    const sizes = lines[0].runs.map((r) => Math.round(r.fontSize));
    expect(sizes).toContain(20);
    expect(sizes).toContain(10);
  });

  it('anchors text to the bottom or middle of its box', () => {
    const body = (anchor: string): string => `<p:txBody><a:bodyPr anchor="${anchor}"/><a:lstStyle/><a:p><a:r><a:rPr sz="2000"/><a:t>${anchor}</a:t></a:r></a:p></p:txBody>`;
    const lines = linesOf(readPptx(deck({ slides: [shape(xfrm(10, 100, 100, 200), body('t')) + shape(xfrm(120, 100, 100, 200), body('ctr')) + shape(xfrm(230, 100, 100, 200), body('b'))] })).doc);
    const y = (s: string): number => lines.find((l) => l.text === s)!.baseline;
    expect(y('t')).toBeGreaterThan(y('ctr'));
    expect(y('ctr')).toBeGreaterThan(y('b'));
    expect(y('t')).toBeGreaterThan(540 - 135);
    expect(y('b')).toBeLessThan(540 - 275);
  });

  it('draws theme colors with their changes, in shapes placed through a group', async () => {
    const lumMod = '<a:solidFill><a:schemeClr val="accent1"><a:lumMod val="50000"/></a:schemeClr></a:solidFill>';
    const group = `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="4" name="g"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="${emu(100)}" y="${emu(100)}"/><a:ext cx="${emu(200)}" cy="${emu(200)}"/><a:chOff x="0" y="0"/><a:chExt cx="${emu(100)}" cy="${emu(100)}"/></a:xfrm></p:grpSpPr>${shape(xfrm(50, 50, 50, 50) + '<a:prstGeom prst="rect"/>' + lumMod)}</p:grpSp>`;
    const { doc } = readPptx(deck({ slides: [group] }));
    // Inside the group's child (50,50)-(100,100), doubled and moved, which is (200,200)-(300,300) on the slide.
    expect(await colorAt(doc, 250, 250)).toEqual([128, 0, 0]);
    expect(await colorAt(doc, 150, 150)).toEqual([255, 255, 255]);
  });

  it('draws preset shapes as their outlines, rotates, and leaves no-fill shapes open', async () => {
    const circle = shape(xfrm(100, 100, 100, 100) + '<a:prstGeom prst="ellipse"/>' + solid('0000FF'));
    const empty = shape(xfrm(300, 100, 100, 100) + '<a:prstGeom prst="rect"/><a:noFill/>' + '<a:ln w="25400"><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></a:ln>');
    const turned = shape(xfrm(500, 200, 200, 20, ' rot="5400000"') + '<a:prstGeom prst="rect"/>' + solid('FF00FF'));
    const { doc } = readPptx(deck({ slides: [circle + empty + turned] }));
    expect(await colorAt(doc, 150, 150)).toEqual([0, 0, 255]);
    // A circle has no corners.
    expect(await colorAt(doc, 103, 103)).toEqual([255, 255, 255]);
    expect(await colorAt(doc, 350, 150)).toEqual([255, 255, 255]);
    expect(await colorAt(doc, 300, 150)).toEqual([0, 255, 0]);
    // A wide bar turned a quarter is a tall one about the same center, (600, 210).
    expect(await colorAt(doc, 600, 140)).toEqual([255, 0, 255]);
    expect(await colorAt(doc, 520, 210)).toEqual([255, 255, 255]);
  });

  it('fills with real gradients, and draws lines between their corners', async () => {
    const stops = '<a:gsLst><a:gs pos="0"><a:srgbClr val="000000"/></a:gs><a:gs pos="100000"><a:srgbClr val="FFFFFF"/></a:gs></a:gsLst>';
    const across = shape(xfrm(100, 100, 200, 50) + `<a:prstGeom prst="rect"/><a:gradFill>${stops}<a:lin ang="0"/></a:gradFill>`);
    const down = shape(xfrm(100, 200, 50, 200) + `<a:prstGeom prst="rect"/><a:gradFill>${stops}<a:lin ang="5400000"/></a:gradFill>`);
    const { doc } = readPptx(deck({ slides: [across + down] }));
    const left = await colorAt(doc, 110, 125);
    const right = await colorAt(doc, 290, 125);
    expect(left[0]).toBeLessThan(40);
    expect(right[0]).toBeGreaterThan(215);
    const top = await colorAt(doc, 125, 210);
    const bottom = await colorAt(doc, 125, 390);
    expect(top[0]).toBeLessThan(40);
    expect(bottom[0]).toBeGreaterThan(215);
  });

  it('places pictures with their crop, and reads tables', async () => {
    const png = encodePng({ width: 2, height: 1, components: 3, data: new Uint8Array([255, 0, 0, 0, 0, 255]) });
    const pic = `<p:pic><p:nvPicPr><p:cNvPr id="5" name="p"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId9"/><a:srcRect r="50000"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${xfrm(100, 100, 100, 100)}</p:spPr></p:pic>`;
    const cell = (t: string): string => `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${t}</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>`;
    const table = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="6" name="t"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${emu(300)}" y="${emu(100)}"/><a:ext cx="${emu(300)}" cy="${emu(80)}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1"/><a:tblGrid><a:gridCol w="${emu(150)}"/><a:gridCol w="${emu(150)}"/></a:tblGrid><a:tr h="${emu(40)}">${cell('Head one')}${cell('Head two')}</a:tr><a:tr h="${emu(40)}">${cell('Body one')}${cell('Body two')}</a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
    const { doc } = readPptx(deck({ slides: [pic + table], media: { 'p.png': png }, slideRels: rel('rId9', 'image', '../media/p.png') }));
    // Only the left half of the picture is kept, which is the red half.
    expect(await colorAt(doc, 150, 150)).toEqual([255, 0, 0]);
    expect(await colorAt(doc, 195, 150)).toEqual([255, 0, 0]);
    const lines = linesOf(doc);
    const head = lines.find((l) => l.text.includes('Head one'))!;
    const body = lines.find((l) => l.text.includes('Body one'))!;
    expect(head.bold).toBe(true);
    expect(head.baseline).toBeGreaterThan(body.baseline);
    // The header row takes the theme's first accent.
    expect(await colorAt(doc, 590, 105)).toEqual([255, 0, 0]);
  });

  it('says what it left out', () => {
    const chart = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="6" name="c"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/drawing/2014/chartex"/></a:graphic></p:graphicFrame>`;
    expect(readPptx(deck({ slides: [chart] })).notes.join(' ')).toMatch(/chart/);
  });

  it('does not choke on a part that is missing, and refuses what is not a presentation', () => {
    expect(() => readPptx(zipSync({ 'other.xml': strToU8('<a/>') }))).toThrow(/presentation/i);
    const files = deck({ slides: ['', ''] });
    expect(pagesOf(readPptx(files).doc).count).toBe(2);
  });
});

const CONTENT = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

function book(sheets: Array<{ name?: string; xml: string; state?: string }>, styles = ''): Uint8Array {
  const files: Record<string, Uint8Array> = {
    'xl/workbook.xml': strToU8(`<workbook ${CONTENT}><sheets>${sheets.map((s, i) => `<sheet name="${s.name ?? `Sheet${i + 1}`}" sheetId="${i + 1}" r:id="rId${i + 1}"${s.state ? ` state="${s.state}"` : ''}/>`).join('')}</sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': strToU8(`<Relationships ${RELS}>${sheets.map((_, i) => rel(`rId${i + 1}`, 'worksheet', `worksheets/sheet${i + 1}.xml`)).join('')}</Relationships>`),
  };
  if (styles) files['xl/styles.xml'] = strToU8(`<styleSheet ${CONTENT}>${styles}</styleSheet>`);
  sheets.forEach((s, i) => {
    files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(`<worksheet ${CONTENT}>${s.xml}</worksheet>`);
  });
  return zipSync(files);
}

const inline = (ref: string, text: string, style = 0): string => `<c r="${ref}" t="inlineStr"${style ? ` s="${style}"` : ''}><is><t>${text}</t></is></c>`;
const num = (ref: string, v: number, style = 0): string => `<c r="${ref}"${style ? ` s="${style}"` : ''}><v>${v}</v></c>`;
const formula = (ref: string, f: string, style = 0): string => `<c r="${ref}"${style ? ` s="${style}"` : ''}><f>${f}</f></c>`;
const rows = (...cells: string[][]): string => `<sheetData>${cells.map((c, i) => `<row r="${i + 1}">${c.join('')}</row>`).join('')}</sheetData>`;

describe('fractions in number formats', () => {
  // The closest fraction with a denominator in range, found the slow way, one fraction after another.
  const slowly = (x: number, largest: number): [number, number] => {
    let [an, ad, bn, bd] = [0, 1, 1, 1];
    while (ad + bd <= largest) {
      const [mn, md] = [an + bn, ad + bd];
      if (x * md === mn) return [mn, md];
      if (x * md > mn) [an, ad] = [mn, md];
      else [bn, bd] = [mn, md];
    }
    return x - an / ad <= bn / bd - x ? [an, ad] : [bn, bd];
  };

  it('finds the same fractions, however large the denominator may be', () => {
    let seed = 12345;
    const next = (): number => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
    const values = [0.5, 0.25, 1 / 3, 2 / 3, 0.001, 0.999, 1e-7, 1 - 1e-7, 0.1, 0.3, 0.7, ...Array.from({ length: 300 }, next)];
    for (const [format, largest] of [['?/?', 9], ['??/??', 99], ['???/???', 999], ['????/????', 9999]] as Array<[string, number]>) {
      for (const x of values) {
        const [n, d] = slowly(x, largest);
        const shown = formatCellValue(x, format, false).text.replace(/\s/g, '');
        if (n === 0 || n === d) continue;
        expect(shown, `${x} as ${format}`).toBe(`${n}/${d}`);
      }
    }
  });

  it('does not take a walk through every denominator', () => {
    const started = Date.now();
    for (let i = 0; i < 20000; i++) formatCellValue(1e-9 + i * 1e-12, '#\\ ?????????/?????????', false);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('Excel number formats', () => {
  const excel = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'data', 'excel-number-formats.json'), 'utf8')) as {
    values: Array<number | string>;
    formats: string[];
    shown: string[][];
    general: { values: number[]; widths: number[]; points: number[]; shown: string[][] };
  };
  const tidy = (s: string): string => s.replace(/\s{2,}/g, '  ');
  excel.formats.forEach((format, f) => {
    it(`shows values as Excel does in ${format}`, () => {
      const wrong: string[] = [];
      excel.values.forEach((value, v) => {
        const shown = formatCellValue(value, format);
        // A fill stands for however much room the cell has, so only its place is compared.
        const mine = shown.hashes ? '#' : shown.left !== undefined ? `${shown.left}  ${shown.right}` : shown.text;
        const theirs = excel.shown[f][v];
        if (tidy(mine) !== theirs.replace(/^ *\$? +/, (m) => m) && tidy(mine).trim() !== theirs.trim()) wrong.push(`${value}: Excel "${theirs}", here "${mine}"`);
      });
      expect(wrong).toEqual([]);
    });
  });

  it('gives General as many digits as a wide column shows', () => {
    const wrong: string[] = [];
    excel.general.values.forEach((value, v) => {
      if (generalNumber(value) !== excel.general.shown[v][0]) wrong.push(`${value}: Excel ${excel.general.shown[v][0]}, here ${generalNumber(value)}`);
    });
    expect(wrong).toEqual([]);
  });
});

describe('Excel formulas', () => {
  const cells: Record<string, number | string | boolean | null> = { A1: 2, A2: 3, A3: 4, B1: 'text', C1: true };
  const look = (_s: string | undefined, c: number, r: number): number | string | boolean | null => cells[`${String.fromCharCode(65 + c)}${r + 1}`] ?? null;
  const calc = (f: string): unknown => evaluateToScalar(f, look);

  it('reads cell references', () => {
    expect(parseCellRef('A1')).toEqual({ col: 0, row: 0 });
    expect(parseCellRef('$AA$10')).toEqual({ col: 26, row: 9 });
    expect(parseCellRef('notaref')).toBeNull();
  });

  it('follows the order of arithmetic', () => {
    expect(calc('1+2*3')).toBe(7);
    expect(calc('(1+2)*3')).toBe(9);
    expect(calc('2^3^2')).toBe(64);
    expect(calc('-2^2')).toBe(4);
    expect(calc('50%')).toBe(0.5);
    expect(calc('A1+A2*A3')).toBe(14);
    expect(calc('"a"&"b"&1')).toBe('ab1');
  });

  it('compares, the way spreadsheets do', () => {
    expect(calc('1<2')).toBe(true);
    expect(calc('"A"="a"')).toBe(true);
    expect(calc('3<>3')).toBe(false);
    expect(calc('IF(A1>1,"big","small")')).toBe('big');
    expect(calc('IF(A1>9,"big","small")')).toBe('small');
    expect(calc('IF(A1>9,"big")')).toBe(false);
  });

  it('only works out the branch of an IF it takes', () => {
    expect(calc('IF(TRUE,1,1/0)')).toBe(1);
    expect(() => calc('IF(FALSE,1,1/0)')).toThrow('#DIV/0!');
  });

  it('adds up ranges, skipping text', () => {
    expect(calc('SUM(A1:A3)')).toBe(9);
    expect(calc('SUM(A1:C1)')).toBe(2);
    expect(calc('AVERAGE(A1:A3)')).toBe(3);
    expect(calc('MIN(A1:A3)+MAX(A1:A3)')).toBe(6);
    expect(calc('COUNT(A1:C1)')).toBe(1);
    expect(calc('COUNTA(A1:C1)')).toBe(3);
    expect(calc('PRODUCT(A1:A3)')).toBe(24);
  });

  it('rounds away from zero, and has the other functions people reach for', () => {
    expect(calc('ROUND(2.5,0)')).toBe(3);
    expect(calc('ROUND(-2.5,0)')).toBe(-3);
    expect(calc('ROUND(1.2345,2)')).toBe(1.23);
    expect(calc('ROUNDUP(1.21,1)')).toBe(1.3);
    expect(calc('ROUNDDOWN(1.29,1)')).toBe(1.2);
    expect(calc('MOD(7,3)')).toBe(1);
    expect(calc('MOD(-7,3)')).toBe(2);
    expect(calc('INT(-1.5)')).toBe(-2);
    expect(calc('UPPER("ab")&LOWER("CD")')).toBe('ABcd');
    expect(calc('LEFT("abc",2)&RIGHT("abc")&MID("abcd",2,2)')).toBe('abcbc');
    expect(calc('LEN("abc")')).toBe(3);
    expect(calc('AND(TRUE,1)')).toBe(true);
    expect(calc('OR(FALSE,0)')).toBe(false);
    expect(calc('NOT(FALSE)')).toBe(true);
  });

  it('reports errors as Excel names them', () => {
    expect(() => calc('1/0')).toThrow('#DIV/0!');
    expect(() => calc('NOSUCH(1)')).toThrow('#NAME?');
    expect(() => calc('B1+1')).toThrow('#VALUE!');
    expect(() => calc('1+')).toThrow();
    expect(() => calc('A1:ZZZ99999')).toThrow();
  });

  it('moves relative references for shared formulas, and leaves fixed ones', () => {
    expect(shiftFormula('A1+$B$2+C$3+$D4', 1, 2)).toBe('B3+$B$2+D$3+$D6');
    expect(shiftFormula('SUM(A1:A3)&"A1"', 0, 1)).toBe('SUM(A2:A4)&"A1"');
    expect(shiftFormula('LOG10(A1)', 0, 1)).toBe('LOG10(A2)');
  });
});

describe('Excel import', () => {
  const textOf = (doc: PdfDocument, page = 0): string => linesOf(doc, page).map((l) => l.text).join('\n');

  it('works out formulas with no stored value, across sheets and through other formulas', () => {
    const { doc } = readXlsx(book([
      { name: 'Main', xml: rows([num('A1', 10), formula('B1', 'A1*2'), formula('C1', 'B1+Other!A1')]) },
      { name: 'Other', xml: rows([num('A1', 5)]) },
    ]));
    const text = textOf(doc);
    expect(text).toContain('20');
    expect(text).toContain('25');
  });

  it('trusts the value Excel stored over working it out again', () => {
    const { doc } = readXlsx(book([{ xml: rows([`<c r="A1"><f>1+1</f><v>999</v></c>`]) }]));
    expect(textOf(doc)).toContain('999');
  });

  it('survives formulas that refer to themselves', () => {
    const { doc } = readXlsx(book([{ xml: rows([formula('A1', 'B1+1'), formula('B1', 'A1+1'), num('C1', 7)]) }]));
    const text = textOf(doc);
    expect(text).toContain('#REF!');
    expect(text).toContain('7');
  });

  it('fills in the formulas of a shared group', () => {
    const { doc } = readXlsx(book([{ xml: rows([num('A1', 1), '<c r="B1"><f t="shared" ref="B1:B2" si="0">A1*10</f></c>'.replace('</c>', '</c>')], [num('A2', 2), '<c r="B2"><f t="shared" si="0"/></c>']) }]));
    const text = textOf(doc);
    expect(text).toContain('10');
    expect(text).toContain('20');
  });

  it('prints no heading and no grid unless asked, and only what has something on it', async () => {
    const plain = readXlsx(book([{ name: 'Sheet name', xml: rows([inline('A1', 'Only')]) }])).doc;
    expect(textOf(plain)).toBe('Only');
    expect(await colorAt(plain, 50.4 + 64, 54 + 7)).toEqual([255, 255, 255]);
    const grid = readXlsx(book([{ xml: `${rows([inline('A1', 'Grid')])}<printOptions gridLines="1"/>` }])).doc;
    const pdf = await openPdf(saveDocument(grid));
    const img = await renderPage(pdf, 0, 144);
    let dark = 0;
    for (let i = 0; i < img.data.length; i += 4) if (img.data[i] < 240) dark++;
    expect(dark).toBeGreaterThan(50);
  });

  it('leaves out hidden sheets, rows and columns', () => {
    const { doc } = readXlsx(book([
      { name: 'Shown', xml: `<cols><col min="2" max="2" width="9" hidden="1"/></cols><sheetData><row r="1">${inline('A1', 'keep')}${inline('B1', 'hidcol')}</row><row r="2" hidden="1">${inline('A2', 'hidrow')}</row></sheetData>` },
      { name: 'Secret', state: 'hidden', xml: rows([inline('A1', 'hidsheet')]) },
    ]));
    expect(pagesOf(doc).count).toBe(1);
    const text = textOf(doc);
    expect(text).toContain('keep');
    expect(text).not.toMatch(/hid/);
  });

  it('breaks pages down and then across, and follows the page setup', () => {
    const many = Array.from({ length: 120 }, (_, r) => [inline(`A${r + 1}`, `Row ${r + 1}`)]);
    const tall = readXlsx(book([{ xml: rows(...many) }])).doc;
    expect(pagesOf(tall).count).toBeGreaterThan(1);
    expect(textOf(tall, 1)).toContain('Row 50');
    const wide = Array.from({ length: 30 }, (_, c) => inline(`${String.fromCharCode(65 + (c % 26))}${c >= 26 ? '' : ''}1`.replace(/^(.)1$/, c >= 26 ? 'A$11' : '$11'), `C${c}`));
    const across = readXlsx(book([{ xml: `${rows(wide)}<pageSetup orientation="landscape"/>` }])).doc;
    const size = pagesOf(across).page(0);
    const box = pagesOf(across).mediaBox(size.dict);
    expect(box.x1).toBeGreaterThan(box.y1);
    const fit = readXlsx(book([{ xml: `<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>${rows(Array.from({ length: 26 }, (_, c) => inline(`${String.fromCharCode(65 + c)}1`, `Col${c}`)))}<pageSetup fitToWidth="1" fitToHeight="0"/>` }])).doc;
    expect(pagesOf(fit).count).toBe(1);
  });

  it('applies fonts, fills, borders, number formats and alignment', async () => {
    const styles = `<numFmts count="1"><numFmt numFmtId="170" formatCode="&quot;$&quot;#,##0.00"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="20"/><color rgb="FF00FF00"/><name val="Arial"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFF0000"/></patternFill></fill></fills><borders count="2"><border/><border><bottom style="thick"><color rgb="FF0000FF"/></bottom></border></borders><cellXfs count="4"><xf/><xf numFmtId="170"/><xf fontId="1" fillId="2" borderId="1"/><xf><alignment horizontal="center"/></xf></cellXfs>`;
    const { doc } = readXlsx(book([{ xml: `<cols><col min="1" max="1" width="40"/></cols><sheetData><row r="1" ht="60" customHeight="1">${inline('A1', 'Styled', 2)}</row><row r="2">${num('A2', 1234.5, 1)}</row><row r="3">${inline('A3', 'Mid', 3)}</row></sheetData>` }], styles));
    const lines = linesOf(doc);
    const styled = lines.find((l) => l.text === 'Styled')!;
    expect(styled.fontSize).toBeCloseTo(20, 0);
    expect(styled.bold).toBe(true);
    expect(lines.find((l) => l.text === '$1,234.50')).toBeTruthy();
    // Numbers sit at the right of their cell, and centered text in the middle of it.
    const cellLeft = 50.4;
    // Excel counts a column in digits as its printer measures them, 5.64 points for Calibri at 11.
    const cellRight = cellLeft + 40 * 5.64;
    expect(lines.find((l) => l.text === '$1,234.50')!.rect.x1).toBeCloseTo(cellRight - 1.58, 0);
    const mid = lines.find((l) => l.text === 'Mid')!;
    expect((mid.rect.x0 + mid.rect.x1) / 2).toBeCloseTo((cellLeft + cellRight) / 2, -1);
    expect(await colorAt(doc, cellLeft + 150, 54 + 30)).toEqual([255, 0, 0]);
  });

  it('runs text over empty neighbors, and stops at one with something in it', () => {
    const { doc } = readXlsx(book([{ xml: rows([inline('A1', 'A long line of text that needs more than one column to show'), inline('A2', 'x').replace('A2', 'E1')]) }]));
    const lines = linesOf(doc);
    expect(lines.map((l) => l.text).join(' ')).toContain('A long line of text');
    expect(lines.map((l) => l.text).join(' ')).toContain('x');
  });

  it('wraps text in a cell that says to', () => {
    const styles = '<cellXfs count="2"><xf/><xf><alignment wrapText="1"/></xf></cellXfs>';
    const { doc } = readXlsx(book([{ xml: `<sheetData><row r="1" ht="80">${inline('A1', 'Several words that will not fit on one line of a narrow column', 1)}</row></sheetData>` }], styles));
    expect(linesOf(doc).length).toBeGreaterThan(2);
  });

  it('draws one merged cell across its range', async () => {
    const styles = '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF00FF00"/></patternFill></fill></fills><cellXfs count="2"><xf/><xf fillId="2"><alignment horizontal="center"/></xf></cellXfs>';
    const { doc } = readXlsx(book([{ xml: `<sheetData><row r="1">${inline('A1', 'Across', 1)}</row></sheetData><mergeCells count="1"><mergeCell ref="A1:D1"/></mergeCells>` }], styles));
    // Three default columns over is still inside the merged cell.
    expect(await colorAt(doc, 50.4 + 180, 54 + 7)).toEqual([0, 255, 0]);
  });

  it('prints a page for an empty workbook, and refuses what is not a workbook', () => {
    expect(pagesOf(readXlsx(book([{ xml: rows() }])).doc).count).toBe(1);
    expect(() => readXlsx(zipSync({ 'a.xml': strToU8('<a/>') }))).toThrow(/workbook/i);
  });
});
