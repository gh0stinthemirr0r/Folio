// Word import, from small files written here so that each test shows the one thing it is about. The measures in
// these tests were read from what real Word produces for the same documents.
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { extractPageText, pagesOf, PdfDocument, readDocx, readBookmarks, saveDocument, encodePng, InstalledFonts, fontFolders } from '@folio/core';
import { openPdf, renderPage, bundledFontPath } from '../src/index';

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';
const RELS = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"';
const rel = (id: string, type: string, target: string, external = false): string => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"${external ? ' TargetMode="External"' : ''}/>`;

// Helvetica throughout, so that these come out the same on any machine.
const STYLES = `<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Helvetica" w:hAnsi="Helvetica"/><w:sz w:val="20"/></w:rPr></w:rPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Base"><w:name w:val="Base"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="240"/></w:pPr><w:rPr><w:sz w:val="40"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Child"><w:name w:val="Child"/><w:basedOn w:val="Base"/><w:rPr><w:b/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:keepNext/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
<w:style w:type="character" w:styleId="Red"><w:name w:val="Red"/><w:rPr><w:color w:val="FF0000"/></w:rPr></w:style>
<w:style w:type="table" w:styleId="Grid"><w:name w:val="Grid"/><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="8" w:color="0000FF"/><w:bottom w:val="single" w:sz="8" w:color="0000FF"/><w:insideH w:val="single" w:sz="8" w:color="0000FF"/></w:tblBorders></w:tblPr><w:tblStylePr w:type="firstRow"><w:rPr><w:b/></w:rPr><w:tcPr><w:shd w:val="clear" w:fill="00FF00"/></w:tcPr></w:tblStylePr></w:style>
</w:styles>`;
const NUMBERING = `<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%1.%2)"/><w:pPr><w:ind w:left="1440" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum><w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="*"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>`;

function docx(body: string, o: { sect?: string; files?: Record<string, string | Uint8Array>; rels?: string; settings?: string } = {}): Uint8Array {
  const files: Record<string, Uint8Array> = {
    'word/document.xml': strToU8(`<w:document ${W}><w:body>${body}${o.sect ?? '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'}</w:body></w:document>`),
    'word/_rels/document.xml.rels': strToU8(`<Relationships ${RELS}>${rel('rS', 'styles', 'styles.xml')}${rel('rN', 'numbering', 'numbering.xml')}${rel('rT', 'settings', 'settings.xml')}${o.rels ?? ''}</Relationships>`),
    'word/styles.xml': strToU8(STYLES),
    'word/numbering.xml': strToU8(NUMBERING),
    'word/settings.xml': strToU8(`<w:settings ${W}>${o.settings ?? ''}</w:settings>`),
  };
  for (const [k, v] of Object.entries(o.files ?? {})) files[k] = typeof v === 'string' ? strToU8(v) : v;
  return zipSync(files);
}

const p = (text: string, props = '', run = ''): string => `<w:p><w:pPr>${props}</w:pPr><w:r><w:rPr>${run}</w:rPr><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

const pageOf = (bytes: Uint8Array, page = 0): ReturnType<typeof extractPageText> => {
  const { doc } = readDocx(bytes);
  const re = PdfDocument.load(saveDocument(doc));
  return extractPageText(re, pagesOf(re).page(page).dict, page);
};
const line = (bytes: Uint8Array, text: string, page = 0): ReturnType<typeof extractPageText>['lines'][number] => {
  const found = pageOf(bytes, page).lines.find((l) => l.text.includes(text));
  if (!found) throw new Error(`No line with ${text} on page ${page + 1}: ${pageOf(bytes, page).text.slice(0, 200)}`);
  return found;
};
const countPages = (bytes: Uint8Array): number => pagesOf(readDocx(bytes).doc).count;
/** Where a word falls on a page. */
const word = (bytes: Uint8Array, text: string, page = 0): { x0: number; x1: number } => {
  for (const l of pageOf(bytes, page).lines) {
    const w = l.words.find((x) => x.text === text);
    if (w) return w.rect;
  }
  throw new Error(`No word ${text} on page ${page + 1}: ${pageOf(bytes, page).text.slice(0, 200)}`);
};

async function colorAt(doc: PdfDocument, x: number, y: number, page = 0): Promise<number[]> {
  const pdf = await openPdf(saveDocument(doc));
  const img = await renderPage(pdf, page, 72);
  const at = (Math.round(y) * img.width + Math.round(x)) * 4;
  return [img.data[at], img.data[at + 1], img.data[at + 2]];
}

describe('Word styles', () => {
  it('follows styles through what they are based on', () => {
    const l = line(docx(p('Inherited', '<w:pStyle w:val="Child"/>')), 'Inherited');
    expect(l.fontSize).toBeCloseTo(20, 0);
    expect(l.bold).toBe(true);
  });

  it('lets a run say otherwise, and takes character styles', async () => {
    const bytes = docx(p('Small', '<w:pStyle w:val="Base"/>', '<w:sz w:val="16"/>'));
    expect(line(bytes, 'Small').fontSize).toBeCloseTo(8, 0);
    const red = readDocx(docx(`<w:p><w:r><w:rPr><w:rStyle w:val="Red"/><w:sz w:val="200"/></w:rPr><w:t>M</w:t></w:r></w:p>`)).doc;
    // The letter's thick left stem, at 100 points.
    expect(await colorAt(red, 72 + 13, 72 + 60)).toEqual([255, 0, 0]);
  });

  it('marks headings for the bookmarks', () => {
    const { doc } = readDocx(docx(p('A chapter', '<w:pStyle w:val="Heading1"/>') + p('Text')));
    expect(readBookmarks(PdfDocument.load(saveDocument(doc)))[0].title).toBe('A chapter');
  });
});

describe('Word paragraphs', () => {
  const y = (bytes: Uint8Array, t: string): number => line(bytes, t).baseline;

  it('takes the larger of the space after one paragraph and before the next', () => {
    const bytes = docx(p('First', '<w:spacing w:after="120"/>') + p('Second', '<w:spacing w:before="240"/>'));
    const gap = y(bytes, 'First') - y(bytes, 'Second');
    const single = docx(p('First') + p('Second'));
    expect(gap - (y(single, 'First') - y(single, 'Second'))).toBeCloseTo(12, 0);
  });

  it('adds both where the document asks', () => {
    const bytes = docx(p('First', '<w:spacing w:after="120"/>') + p('Second', '<w:spacing w:before="240"/>'), { settings: '<w:compat><w:doNotUseHTMLParagraphAutoSpacing/></w:compat>' });
    const single = docx(p('First') + p('Second'));
    expect(y(bytes, 'First') - y(bytes, 'Second') - (y(single, 'First') - y(single, 'Second'))).toBeCloseTo(18, 0);
  });

  it('puts multiple spacing below the line, and at-least spacing above it', () => {
    const single = docx(p('One') + p('Two'));
    const multiple = docx(p('One', '<w:spacing w:line="480"/>') + p('Two', '<w:spacing w:line="480"/>'));
    expect(y(multiple, 'One')).toBeCloseTo(y(single, 'One'), 1);
    const first = docx(p('One', '<w:spacing w:line="600" w:lineRule="atLeast"/>'));
    expect(y(first, 'One')).toBeLessThan(y(single, 'One') - 10);
  });

  it('sets exact spacing to the point', () => {
    const bytes = docx(p('One', '<w:spacing w:line="400" w:lineRule="exact"/>') + p('Two', '<w:spacing w:line="400" w:lineRule="exact"/>'));
    expect(y(bytes, 'One') - y(bytes, 'Two')).toBeCloseTo(20, 1);
  });

  it('aligns, indents and hangs', () => {
    expect(line(docx(p('Left', '<w:ind w:left="720"/>')), 'Left').rect.x0).toBeCloseTo(108, 0);
    const center = line(docx(p('Mid', '<w:jc w:val="center"/>')), 'Mid');
    expect((center.rect.x0 + center.rect.x1) / 2).toBeCloseTo(306, 0);
    expect(line(docx(p('Rt', '<w:jc w:val="right"/>')), 'Rt').rect.x1).toBeCloseTo(540, 0);
    const words = 'word '.repeat(40);
    const hang = pageOf(docx(p(words, '<w:ind w:left="720" w:hanging="360"/>'))).lines;
    expect(hang[0].rect.x0).toBeCloseTo(90, 0);
    expect(hang[1].rect.x0).toBeCloseTo(108, 0);
  });

  it('stretches justified lines to the margin, all but the last', () => {
    const lines = pageOf(docx(p('word '.repeat(60), '<w:jc w:val="both"/>'))).lines;
    expect(lines.length).toBeGreaterThan(2);
    expect(lines[0].rect.x1).toBeCloseTo(540, 0);
    expect(lines[lines.length - 1].rect.x1).toBeLessThan(530);
  });

  it('stops at tab stops, left, right and with leaders', () => {
    const tabbed = `<w:p><w:pPr><w:tabs><w:tab w:val="right" w:leader="dot" w:pos="4320"/></w:tabs></w:pPr><w:r><w:t>Name</w:t></w:r><w:r><w:tab/><w:t>End</w:t></w:r></w:p>`;
    const bytes = docx(tabbed);
    const last = pageOf(bytes).lines[0];
    expect(last.rect.x1).toBeCloseTo(72 + 216, 0);
    expect(last.text).toMatch(/\.{5,}/);
    const plain = docx(`<w:p><w:r><w:t>A</w:t></w:r><w:r><w:tab/><w:t>B</w:t></w:r></w:p>`);
    expect(word(plain, 'B').x0).toBeCloseTo(108, 0);
  });

  it('keeps a heading with what follows it', () => {
    const fill = Array.from({ length: 200 }, (_, i) => p(`Line ${i}`)).join('');
    const pages = readDocx(docx(fill)).doc;
    const perPage = pageOf(docx(fill)).lines.length;
    expect(pagesOf(pages).count).toBeGreaterThan(1);
    const upTo = Array.from({ length: perPage - 1 }, (_, i) => p(`Line ${i}`)).join('');
    const bytes = docx(upTo + p('The heading', '<w:pStyle w:val="Heading1"/>') + p('After it'));
    expect(line(bytes, 'The heading', 1).text).toContain('The heading');
  });

  it('never leaves one line of a paragraph alone across a page', () => {
    const para = 'word '.repeat(50);
    const lines = pageOf(docx(p(para))).lines.length;
    expect(lines).toBeGreaterThan(2);
    const perPage = pageOf(docx(Array.from({ length: 200 }, (_, i) => p(`Line ${i}`)).join(''))).lines.length;
    // Leaves room for exactly one line of the long paragraph at the foot of the page.
    const bytes = docx(Array.from({ length: perPage - 1 }, (_, i) => p(`Line ${i}`)).join('') + p(para));
    const first = pageOf(bytes, 0).lines;
    expect(first[first.length - 1].text).toMatch(/^Line/);
  });

  it('starts a page at a page break, with nothing left on the way', () => {
    const bytes = docx(p('Before') + `<w:p><w:r><w:br w:type="page"/></w:r></w:p>` + p('After'));
    expect(countPages(bytes)).toBe(2);
    expect(line(bytes, 'After', 1).baseline).toBeGreaterThan(700);
    expect(countPages(docx(p('A') + p('B', '<w:pageBreakBefore/>')))).toBe(2);
  });

  it('runs a paragraph on into the next where its mark is hidden', () => {
    const bytes = docx(`<w:p><w:pPr><w:rPr><w:vanish/><w:specVanish/></w:rPr></w:pPr><w:r><w:t xml:space="preserve">Same </w:t></w:r></w:p>` + p('line'));
    expect(pageOf(bytes).lines).toHaveLength(1);
    expect(pageOf(bytes).text).toContain('Same line');
  });

  it('leaves out hidden text and deleted text, and keeps inserted text', () => {
    const body = `<w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>hiddenword</w:t></w:r><w:del><w:r><w:delText>deletedword</w:delText></w:r></w:del><w:ins><w:r><w:t>insertedword</w:t></w:r></w:ins></w:p>`;
    const text = pageOf(docx(body)).text;
    expect(text).toContain('insertedword');
    expect(text).not.toMatch(/hiddenword|deletedword/);
  });
});

describe('Word numbering', () => {
  const list = (id: number, lvl: number): string => `<w:numPr><w:ilvl w:val="${lvl}"/><w:numId w:val="${id}"/></w:numPr>`;

  it('counts, and restarts lower levels under a higher one', () => {
    const body = p('one', list(1, 0)) + p('two', list(1, 0)) + p('sub', list(1, 1)) + p('three', list(1, 0)) + p('sub again', list(1, 1));
    const text = pageOf(docx(body)).text;
    expect(text).toMatch(/1\.\s*one/);
    expect(text).toMatch(/2\.\s*two/);
    expect(text).toMatch(/2\.a\)\s*sub/);
    expect(text).toMatch(/3\.\s*three/);
    expect(text).toMatch(/3\.a\)\s*sub again/);
  });

  it('hangs the number and sets the text at the indent', () => {
    const bytes = docx(p('item', list(1, 0)));
    expect(word(bytes, '1.').x0).toBeCloseTo(90, 0);
    expect(word(bytes, 'item').x0).toBeCloseTo(108, 0);
  });

  it('shows bullets', () => {
    expect(pageOf(docx(p('thing', list(2, 0)))).text).toMatch(/\*\s*thing/);
  });
});

describe('Word tables', () => {
  const cell = (t: string, props = ''): string => `<w:tc><w:tcPr>${props}</w:tcPr><w:p><w:r><w:t>${t}</w:t></w:r></w:p></w:tc>`;
  const table = (rows: string[][], o: { style?: string; grid?: number[]; look?: string } = {}): string => `<w:tbl><w:tblPr>${o.style ? `<w:tblStyle w:val="${o.style}"/>` : ''}${o.look ?? ''}</w:tblPr><w:tblGrid>${(o.grid ?? [2000, 2000]).map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>${rows.map((r) => `<w:tr>${r.join('')}</w:tr>`).join('')}</w:tbl>`;

  it('sets cells at their column widths, with their margins', () => {
    const bytes = docx(table([[cell('A'), cell('B')]], { grid: [2880, 2880] }), { settings: '<w:compat><w:compatSetting w:name="compatibilityMode" w:val="15"/></w:compat>' });
    expect(word(bytes, 'A').x0).toBeCloseTo(72 + 5.4, 0);
    expect(word(bytes, 'B').x0).toBeCloseTo(72 + 144 + 5.4, 0);
  });

  it('lines up cell text with the margin in older documents', () => {
    expect(word(docx(table([[cell('A'), cell('B')]])), 'A').x0).toBeCloseTo(72, 0);
  });

  it('applies the style of a table, its first row included', async () => {
    const { doc } = readDocx(docx(table([[cell('Head'), cell('Two')], [cell('Body'), cell('Four')]], { style: 'Grid', look: '<w:tblLook w:firstRow="1"/>' })));
    const re = PdfDocument.load(saveDocument(doc));
    const lines = extractPageText(re, pagesOf(re).page(0).dict, 0).lines;
    expect(lines.find((l) => l.text.includes('Head'))!.bold).toBe(true);
    expect(lines.find((l) => l.text.includes('Body'))!.bold).toBe(false);
    // Green under the first row, at the right of its first cell, and nothing under the second.
    expect(await colorAt(doc, 72 + 90, 72 + 8)).toEqual([0, 255, 0]);
    expect(await colorAt(doc, 72 + 90, 72 + 22)).toEqual([255, 255, 255]);
  });

  it('spans columns and merges rows', () => {
    const bytes = docx(table([[cell('Wide', '<w:gridSpan w:val="2"/>')], [cell('Left', '<w:vMerge w:val="restart"/>'), cell('R1')], [cell('', '<w:vMerge/>'), cell('R2')]], { grid: [2880, 2880] }));
    const text = pageOf(bytes).text;
    for (const t of ['Wide', 'Left', 'R1', 'R2']) expect(text).toContain(t);
  });

  it('breaks a long row across pages between its lines', () => {
    const many = Array.from({ length: 120 }, (_, i) => `<w:p><w:r><w:t>Row line ${i}</w:t></w:r></w:p>`).join('');
    const bytes = docx(`<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc><w:tcPr/>${many}</w:tc></w:tr></w:tbl>`);
    const pages = countPages(bytes);
    expect(pages).toBeGreaterThan(1);
    // Every line shows, once.
    const lines = Array.from({ length: pages }, (_, i) => pageOf(bytes, i).lines.map((l) => l.text)).flat();
    for (let i = 0; i < 120; i++) expect(lines.filter((l) => l === `Row line ${i}`), `Row line ${i}`).toHaveLength(1);
  });

  it('repeats header rows on each page', () => {
    const rows = Array.from({ length: 80 }, (_, i) => `<w:tr>${cell(`Row ${i}`)}</w:tr>`).join('');
    const bytes = docx(`<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:trPr><w:tblHeader/></w:trPr>${cell('The header')}</w:tr>${rows}</w:tbl>`);
    expect(countPages(bytes)).toBeGreaterThan(1);
    expect(pageOf(bytes, 1).text).toContain('The header');
  });
});

describe('Word pages', () => {
  const section = (extra: string): string => `<w:sectPr>${extra}<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>`;
  const header = (body: string): string => `<w:hdr ${W}>${body}</w:hdr>`;
  const footer = (body: string): string => `<w:ftr ${W}>${body}</w:ftr>`;

  it('shows headers and footers, with the page number and count', () => {
    const pageField = `<w:p><w:r><w:t xml:space="preserve">Page </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>99</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:t xml:space="preserve"> of </w:t></w:r><w:fldSimple w:instr=" NUMPAGES "><w:r><w:t>99</w:t></w:r></w:fldSimple></w:p>`;
    const bytes = docx(p('One') + `<w:p><w:r><w:br w:type="page"/></w:r></w:p>` + p('Two'), {
      sect: section('<w:headerReference w:type="default" r:id="rH"/><w:footerReference w:type="default" r:id="rF"/>'),
      rels: rel('rH', 'header', 'header1.xml') + rel('rF', 'footer', 'footer1.xml'),
      files: { 'word/header1.xml': header(p('The header')), 'word/footer1.xml': footer(pageField) },
    });
    expect(pageOf(bytes, 0).text).toContain('The header');
    expect(pageOf(bytes, 0).text).toContain('Page 1 of 2');
    expect(pageOf(bytes, 1).text).toContain('Page 2 of 2');
    expect(pageOf(bytes, 0).text).not.toContain('99');
  });

  it('has a different first page where asked', () => {
    const bytes = docx(p('One') + `<w:p><w:r><w:br w:type="page"/></w:r></w:p>` + p('Two'), {
      sect: section('<w:headerReference w:type="default" r:id="rH"/><w:headerReference w:type="first" r:id="rG"/><w:titlePg/>'),
      rels: rel('rH', 'header', 'header1.xml') + rel('rG', 'header', 'header2.xml'),
      files: { 'word/header1.xml': header(p('Usual')), 'word/header2.xml': header(p('Opening')) },
    });
    expect(pageOf(bytes, 0).text).toContain('Opening');
    expect(pageOf(bytes, 1).text).toContain('Usual');
  });

  it('flows columns, and goes back to one after a continuous break', () => {
    const long = Array.from({ length: 12 }, (_, i) => p(`Column text ${i} that runs along for a while`)).join('');
    const end = `<w:p><w:pPr><w:sectPr><w:cols w:num="2" w:space="720"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:pPr></w:p>`;
    const bytes = docx(long + end + p('After the columns'), { sect: `<w:sectPr><w:type w:val="continuous"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>` });
    const lines = pageOf(bytes).lines;
    const xs = new Set(lines.filter((l) => l.text.startsWith('Column')).map((l) => Math.round(l.rect.x0)));
    expect(xs.size).toBe(2);
    const after = lines.find((l) => l.text.includes('After'))!;
    expect(after.rect.x0).toBeCloseTo(72, 0);
    // Balanced: the two columns come out about as long as each other, and the rest goes below them.
    const cols = [...xs].map((x) => lines.filter((l) => Math.round(l.rect.x0) === x && l.text.startsWith('Column')).length);
    expect(Math.abs(cols[0] - cols[1])).toBeLessThanOrEqual(cols[0] > 8 ? 6 : 4);
    expect(after.baseline).toBeLessThan(Math.min(...lines.filter((l) => l.text.startsWith('Column')).map((l) => l.baseline)));
  });

  it('changes page size by section', () => {
    const end = `<w:p><w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:pPr></w:p>`;
    const { doc } = readDocx(docx(p('Tall') + end + p('Wide'), { sect: `<w:sectPr><w:pgSz w:w="15840" w:h="12240"/><w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720" w:header="360" w:footer="360" w:gutter="0"/></w:sectPr>` }));
    const tree = pagesOf(doc);
    expect(tree.count).toBe(2);
    expect(tree.mediaBox(tree.page(1).dict).x1).toBe(792);
  });

  it('sets footnotes at the foot of the page, numbered', () => {
    const bytes = docx(`<w:p><w:r><w:t>Claim</w:t></w:r><w:r><w:footnoteReference w:id="5"/></w:r></w:p>` + p('Next'), {
      rels: rel('rFn', 'footnotes', 'footnotes.xml'),
      files: { 'word/footnotes.xml': `<w:footnotes ${W}><w:footnote w:id="5"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> The source.</w:t></w:r></w:p></w:footnote></w:footnotes>` },
    });
    const text = pageOf(bytes);
    expect(text.text).toContain('The source.');
    expect(line(bytes, 'The source.').baseline).toBeLessThan(100);
    expect(line(bytes, 'Claim').text).toMatch(/Claim\s*1/);
  });

  it('links hyperlinks', () => {
    const { doc } = readDocx(docx(`<w:p><w:hyperlink r:id="rL"><w:r><w:t>Go there</w:t></w:r></w:hyperlink></w:p>`, { rels: rel('rL', 'hyperlink', 'https://example.org/', true) }));
    const page = pagesOf(doc).page(0).dict;
    const annots = doc.arrayOf(page.get('Annots'))!;
    expect(annots).toHaveLength(1);
    const a = doc.dictOf(doc.dictOf(annots[0])!.get('A'))!;
    expect(doc.textOf(a.get('URI'))).toBe('https://example.org/');
  });
});

describe('Word drawings', () => {
  const png = encodePng({ width: 2, height: 2, components: 3, data: new Uint8Array(12).fill(0).map((_, i) => (i % 3 === 2 ? 255 : 0)) });
  const media = { rels: rel('rI', 'image', 'media/a.png'), files: { 'word/media/a.png': png } };
  const blip = `<pic:pic><pic:blipFill><a:blip r:embed="rI"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:prstGeom prst="rect"/></pic:spPr></pic:pic>`;
  const data = (inner: string, uri: string): string => `<a:graphic><a:graphicData uri="${uri}">${inner}</a:graphicData></a:graphic>`;

  it('sets a picture in the line of text', async () => {
    const body = `<w:p><w:r><w:t xml:space="preserve">Before </w:t></w:r><w:r><w:drawing><wp:inline><wp:extent cx="${72 * 12700}" cy="${72 * 12700}"/>${data(blip, 'http://schemas.openxmlformats.org/drawingml/2006/picture')}</wp:inline></w:drawing></w:r></w:p>` + p('Below');
    const bytes = docx(body, media);
    const { doc } = readDocx(bytes);
    const text = line(bytes, 'Before');
    expect(await colorAt(doc, text.rect.x1 + 36, 792 - text.baseline - 36)).toEqual([0, 0, 255]);
    // The next line goes below the picture.
    expect(line(bytes, 'Below').baseline).toBeLessThan(text.baseline - 10);
  });

  it('places a floating picture by the page, and runs text around it', async () => {
    const anchor = `<wp:anchor distL="0" distR="0" distT="0" distB="0" behindDoc="0" relativeHeight="1"><wp:positionH relativeFrom="page"><wp:posOffset>${72 * 12700}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>${72 * 12700}</wp:posOffset></wp:positionV><wp:extent cx="${200 * 12700}" cy="${100 * 12700}"/><wp:wrapSquare wrapText="bothSides"/>${data(blip, 'http://schemas.openxmlformats.org/drawingml/2006/picture')}</wp:anchor>`;
    const bytes = docx(`<w:p><w:r><w:drawing>${anchor}</w:drawing></w:r><w:r><w:t>${'word '.repeat(120)}</w:t></w:r></w:p>`, media);
    const { doc } = readDocx(bytes);
    expect(await colorAt(doc, 100, 100)).toEqual([0, 0, 255]);
    const lines = pageOf(bytes).lines;
    expect(lines[0].rect.x0).toBeGreaterThanOrEqual(272);
    expect(lines[lines.length - 1].rect.x0).toBeCloseTo(72, 0);
  });

  it('takes a position as a share of the page, ahead of the stand-in for older readers', async () => {
    const anchor = `<wp:anchor behindDoc="1" relativeHeight="1"><mc:AlternateContent><mc:Choice Requires="wp14"><wp:positionH relativeFrom="page"><wp14:pctPosHOffset xmlns:wp14="x">50000</wp14:pctPosHOffset></wp:positionH></mc:Choice><mc:Fallback><wp:positionH relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionH></mc:Fallback></mc:AlternateContent><wp:positionV relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionV><wp:extent cx="${100 * 12700}" cy="${100 * 12700}"/><wp:wrapNone/>${data(blip, 'http://schemas.openxmlformats.org/drawingml/2006/picture')}</wp:anchor>`;
    const { doc } = readDocx(docx(`<w:p><w:r><w:drawing>${anchor}</w:drawing></w:r></w:p>`, media));
    expect(await colorAt(doc, 350, 50)).toEqual([0, 0, 255]);
    expect(await colorAt(doc, 50, 50)).toEqual([255, 255, 255]);
  });

  it('draws shapes with the text in them', async () => {
    const shape = `<wps:wsp><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></wps:spPr><wps:txbx><w:txbxContent>${p('In the box')}</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp>`;
    const anchor = `<wp:anchor behindDoc="0" relativeHeight="1"><wp:positionH relativeFrom="page"><wp:posOffset>${100 * 12700}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>${200 * 12700}</wp:posOffset></wp:positionV><wp:extent cx="${200 * 12700}" cy="${80 * 12700}"/><wp:wrapNone/>${data(shape, 'http://schemas.microsoft.com/office/word/2010/wordprocessingShape')}</wp:anchor>`;
    const body = `<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing>${anchor}</w:drawing></mc:Choice><mc:Fallback><w:pict/></mc:Fallback></mc:AlternateContent></w:r></w:p>`;
    const bytes = docx(body);
    const { doc } = readDocx(bytes);
    expect(await colorAt(doc, 280, 270)).toEqual([0, 255, 0]);
    const inBox = line(bytes, 'In the box');
    expect(inBox.rect.x0).toBeCloseTo(107.2, 0);
    expect(inBox.baseline).toBeLessThan(792 - 203);
  });
});

describe('fonts installed on the machine', () => {
  // A real font, with its name table and flags changed in memory to stand for other families and restrictions.
  const base = new Uint8Array(readFileSync(bundledFontPath('LiberationSans-Regular.ttf')));
  const tableOf = (font: Uint8Array, tag: string): { at: number; length: number } => {
    const v = new DataView(font.buffer, font.byteOffset, font.byteLength);
    for (let i = 0; i < v.getUint16(4); i++) {
      const r = 12 + i * 16;
      if (String.fromCharCode(...font.subarray(r, r + 4)) === tag) return { at: v.getUint32(r + 8), length: v.getUint32(r + 12) };
    }
    throw new Error(tag);
  };
  const variant = (o: { fsType?: number; selection?: number }): Uint8Array => {
    const font = base.slice();
    const v = new DataView(font.buffer);
    const os2 = tableOf(font, 'OS/2').at;
    if (o.fsType !== undefined) v.setUint16(os2 + 8, o.fsType);
    if (o.selection !== undefined) v.setUint16(os2 + 62, o.selection);
    return font;
  };
  const access = (files: Record<string, Uint8Array>) => ({
    list: (dir: string) => Object.keys(files).filter((f) => f.startsWith(`${dir}/`)).map((f) => ({ name: f.slice(dir.length + 1), folder: false })),
    read: (path: string, offset: number, length: number) => files[path].subarray(offset, offset + length),
    size: (path: string) => files[path].length,
    readAll: (path: string) => files[path],
  });

  it('finds a family by name, without reading whole files to do it, and picks the closest face', () => {
    let wholeReads = 0;
    const files = { '/fonts/plain.ttf': variant({ selection: 64 }), '/fonts/bold.ttf': variant({ selection: 32 }), '/fonts/italic.ttf': variant({ selection: 1 }) };
    const a = access(files);
    const fonts = new InstalledFonts({ ...a, readAll: (path) => (wholeReads++, a.readAll(path)) }, ['/fonts']);
    expect(fonts.find('Nothing Like It', {})).toBeNull();
    expect(wholeReads).toBe(0);
    expect(fonts.find('liberation sans', {})).toBe(files['/fonts/plain.ttf']);
    expect(fonts.find('Liberation Sans', { bold: true })).toBe(files['/fonts/bold.ttf']);
    expect(fonts.find('Liberation Sans', { italic: true })).toBe(files['/fonts/italic.ttf']);
  });

  it('leaves alone fonts whose makers say they may not be embedded', () => {
    expect(new InstalledFonts(access({ '/f/a.ttf': variant({ fsType: 0x0002 }) }), ['/f']).find('Liberation Sans', {})).toBeNull();
    expect(new InstalledFonts(access({ '/f/a.ttf': variant({ fsType: 0x0100 }) }), ['/f']).find('Liberation Sans', {})).toBeNull();
    expect(new InstalledFonts(access({ '/f/a.ttf': variant({ fsType: 0x0200 }) }), ['/f']).find('Liberation Sans', {})).toBeNull();
    expect(new InstalledFonts(access({ '/f/a.ttf': variant({ fsType: 0x0008 }) }), ['/f']).find('Liberation Sans', {})).not.toBeNull();
  });

  it('survives files that only look like fonts', () => {
    const junk = new Uint8Array(40);
    junk.set([0, 1, 0, 0, 0xff, 0xff]);
    const fonts = new InstalledFonts(access({ '/f/junk.ttf': junk, '/f/short.ttf': new Uint8Array(3), '/f/real.ttf': base }), ['/f']);
    expect(fonts.find('Liberation Sans', {})).toBe(base);
  });

  it('knows where each system keeps its fonts', () => {
    expect(fontFolders('win32', { WINDIR: 'C:/Windows', LOCALAPPDATA: 'C:/Users/a/AppData/Local' })).toEqual(expect.arrayContaining(['C:/Windows/Fonts']));
    expect(fontFolders('darwin', { HOME: '/Users/a' }).join()).toContain('/System/Library/Fonts');
    expect(fontFolders('linux', { HOME: '/home/a' }).join()).toContain('/usr/share/fonts');
  });
});
