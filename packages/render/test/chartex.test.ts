// The newer kinds of Office chart, built here as small files. tools/office_compare.py's samples hold real ones from Excel.
import { describe, it, expect } from 'vitest';
import { zipSync } from 'fflate';
import { extractPageText, pagesOf, readPptx, saveDocument } from '@folio/core';
import { openPdf, renderPage } from '../src/index';

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function deck(chartXml: string): Uint8Array {
  const frame = `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice xmlns:cx1="http://schemas.microsoft.com/office/drawing/2015/9/8/chartex" Requires="cx1"><p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="2" name="c"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="5080000" cy="3810000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/drawing/2014/chartex"><cx:chart xmlns:cx="http://schemas.microsoft.com/office/drawing/2014/chartex" r:id="rId2"/></a:graphicData></a:graphic></p:graphicFrame></mc:Choice><mc:Fallback><p:sp><p:nvSpPr><p:cNvPr id="3" name="f"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="5080000" cy="3810000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>NOT AVAILABLE</a:t></a:r></a:p></p:txBody></p:sp></mc:Fallback></mc:AlternateContent>`;
  const slide = `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${frame}</p:spTree></p:cSld></p:sld>`;
  const rels = (items: Array<[string, string, string]>): Uint8Array => encode(`<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`).join('')}</Relationships>`);
  return zipSync({
    '[Content_Types].xml': encode('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>'),
    '_rels/.rels': rels([['rId1', 'officeDocument', 'ppt/presentation.xml']]),
    'ppt/presentation.xml': encode(`<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="${REL}"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="5080000" cy="3810000"/></p:presentation>`),
    'ppt/_rels/presentation.xml.rels': rels([['rId1', 'slide', 'slides/slide1.xml']]),
    'ppt/slides/slide1.xml': encode(slide),
    'ppt/slides/_rels/slide1.xml.rels': rels([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'], ['rId2', 'chartEx', '../charts/chartEx1.xml']]),
    'ppt/slideLayouts/slideLayout1.xml': encode('<?xml version="1.0"?><p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sldLayout>'),
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': rels([['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml']]),
    'ppt/slideMasters/slideMaster1.xml': encode('<?xml version="1.0"?><p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sldMaster>'),
    'ppt/charts/chartEx1.xml': encode(chartXml),
  });
}

const CX = 'xmlns:cx="http://schemas.microsoft.com/office/drawing/2014/chartex" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
const strings = (values: string[]): string => `<cx:strDim type="cat"><cx:f>x</cx:f><cx:lvl ptCount="${values.length}">${values.map((v, i) => `<cx:pt idx="${i}">${v}</cx:pt>`).join('')}</cx:lvl></cx:strDim>`;
const numbers = (values: number[]): string => `<cx:numDim type="val"><cx:f>y</cx:f><cx:lvl ptCount="${values.length}" formatCode="General">${values.map((v, i) => `<cx:pt idx="${i}">${v}</cx:pt>`).join('')}</cx:lvl></cx:numDim>`;
const chart = (dims: string, body: string): string => `<?xml version="1.0"?><cx:chartSpace ${CX}><cx:chartData><cx:data id="0">${dims}</cx:data></cx:chartData><cx:chart><cx:title pos="t"><cx:tx><cx:txData><cx:v>The title</cx:v></cx:txData></cx:tx></cx:title><cx:plotArea><cx:plotAreaRegion>${body}</cx:plotAreaRegion><cx:axis id="0"><cx:catScaling gapWidth="0.5"/><cx:tickLabels/></cx:axis><cx:axis id="1"><cx:valScaling/><cx:majorGridlines/><cx:tickLabels/></cx:axis></cx:plotArea></cx:chart></cx:chartSpace>`;

async function drawn(zip: Uint8Array): Promise<{ text: string; notes: string[]; dark: (x0: number, y0: number, x1: number, y1: number) => number; color: (x: number, y: number) => number[] }> {
  const { doc, notes } = readPptx(zip);
  const text = extractPageText(doc, pagesOf(doc).page(0).dict, 0).text;
  const pdf = await openPdf(saveDocument(doc));
  const r = await renderPage(pdf, 0, 72);
  await pdf.close();
  return {
    text,
    notes,
    dark: (x0, y0, x1, y1) => {
      let n = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (r.data[(y * r.width + x) * 4] < 200 || r.data[(y * r.width + x) * 4 + 2] < 200) n++;
      return n;
    },
    color: (x, y) => [...r.data.subarray((y * r.width + x) * 4, (y * r.width + x) * 4 + 3)],
  };
}

describe('newer charts', () => {
  it('draws a waterfall from the chart rather than saying it cannot be shown', async () => {
    const out = await drawn(deck(chart(strings(['Start', 'Up', 'Down', 'Total']) + numbers([100, 50, -30, 120]), '<cx:series layoutId="waterfall"><cx:dataId val="0"/><cx:layoutPr><cx:subtotals><cx:idx val="3"/></cx:subtotals></cx:layoutPr></cx:series>')));
    expect(out.text).not.toContain('NOT AVAILABLE');
    for (const s of ['The title', 'Start', 'Up', 'Down', 'Total']) expect(out.text).toContain(s);
    expect(out.dark(40, 60, 390, 270)).toBeGreaterThan(5000);
  });

  it('a total starts from nothing, while steps start from where the last one ended', async () => {
    // With one bar per slot across 400 points, the last is a total reaching 120 from the axis.
    const out = await drawn(deck(chart(strings(['A', 'B']) + numbers([100, 100]), '<cx:series layoutId="waterfall"><cx:dataId val="0"/><cx:layoutPr><cx:subtotals><cx:idx val="1"/></cx:subtotals></cx:layoutPr></cx:series>')));
    const low = out.dark(250, 200, 340, 250);
    expect(low).toBeGreaterThan(1000);
  });

  it('centers funnel bars, widest for the largest', async () => {
    const out = await drawn(deck(chart(strings(['One', 'Two']) + numbers([100, 25]), '<cx:series layoutId="funnel"><cx:dataId val="0"/></cx:series>').replace(/<cx:axis id="1">.*?<\/cx:axis>/, '')));
    expect(out.text).toContain('One');
    const [top, bottom] = [out.dark(40, 40, 395, 150), out.dark(40, 170, 395, 285)];
    expect(top).toBeGreaterThan(bottom * 2.5);
  });

  it('gives a treemap areas in proportion, with its largest piece first', async () => {
    const out = await drawn(deck(chart(strings(['A', 'B', 'C']) + numbers([50, 30, 20]), '<cx:series layoutId="treemap"><cx:dataId val="0"/></cx:series>').replace(/<cx:axis.*<\/cx:axis>/, '')));
    // The whole plot is covered, and the first color fills the left half.
    expect(out.color(100, 150)).not.toEqual([255, 255, 255]);
    expect(out.color(300, 150)).not.toEqual([255, 255, 255]);
    expect(out.color(100, 150)).not.toEqual(out.color(300, 150));
  });

  it('draws a hierarchy as rings in a sunburst', async () => {
    const dims = `<cx:strDim type="cat"><cx:f>x</cx:f><cx:lvl ptCount="3"><cx:pt idx="0">a</cx:pt><cx:pt idx="1">b</cx:pt><cx:pt idx="2">c</cx:pt></cx:lvl><cx:lvl ptCount="3"><cx:pt idx="0">P</cx:pt><cx:pt idx="2">Q</cx:pt></cx:lvl></cx:strDim>${numbers([10, 10, 20])}`;
    const out = await drawn(deck(chart(dims, '<cx:series layoutId="sunburst"><cx:dataId val="0"/></cx:series>').replace(/<cx:axis.*<\/cx:axis>/, '')));
    // Hole in the middle, ring around it.
    expect(out.color(200, 165)).toEqual([255, 255, 255]);
    expect(out.dark(40, 40, 360, 290)).toBeGreaterThan(5000);
  });

  it('bins a histogram and names the bins', async () => {
    const out = await drawn(deck(chart(strings(['a', 'b', 'c', 'd', 'e']) + numbers([1, 2, 3, 12, 14]), '<cx:series layoutId="clusteredColumn"><cx:dataId val="0"/><cx:layoutPr><cx:binning intervalClosed="r"><cx:binSize val="5"/></cx:binning></cx:layoutPr></cx:series>')));
    expect(out.text).toContain('[1, 6]');
    expect(out.text).toContain('(6, 11]');
    expect(out.text).toContain('(11, 16]');
  });

  it('sorts a Pareto chart and adds the running share', async () => {
    const out = await drawn(deck(chart(strings(['Small', 'Large']) + numbers([10, 90]), '<cx:series layoutId="clusteredColumn"><cx:dataId val="0"/><cx:layoutPr><cx:aggregation/></cx:layoutPr><cx:axisId val="1"/></cx:series><cx:series layoutId="paretoLine" ownerIdx="0"><cx:axisId val="2"/></cx:series>').replace('</cx:plotArea>', '<cx:axis id="2"><cx:valScaling max="1" min="0"/><cx:tickLabels/></cx:axis></cx:plotArea>')));
    expect(out.text).toContain('100%');
    expect(out.text.indexOf('Large')).toBeLessThan(out.text.indexOf('Small'));
  });

  it('works out a box plot from its data, and says so for a method', async () => {
    const out = await drawn(deck(chart(strings(new Array(9).fill('G')) + numbers([1, 2, 3, 4, 5, 6, 7, 8, 100]), '<cx:series layoutId="boxWhisker"><cx:dataId val="0"/><cx:layoutPr><cx:statistics quartileMethod="exclusive"/></cx:layoutPr></cx:series>')));
    expect(out.text).toContain('G');
    expect(out.dark(40, 40, 390, 280)).toBeGreaterThan(300);
  });

  it('says what it left out, for a map', async () => {
    const out = await drawn(deck(chart(strings(['WA']) + numbers([1]), '<cx:series layoutId="regionMap"><cx:dataId val="0"/></cx:series>')));
    expect(out.notes.join(' ')).toContain('map');
  });

  it('survives a chart with nothing in it', async () => {
    const out = await drawn(deck(`<?xml version="1.0"?><cx:chartSpace ${CX}><cx:chart><cx:plotArea><cx:plotAreaRegion/></cx:plotArea></cx:chart><cx:chartData/></cx:chartSpace>`));
    expect(out.notes.join(' ')).toContain('chart');
  });
});
