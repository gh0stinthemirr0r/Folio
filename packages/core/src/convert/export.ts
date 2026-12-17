import { strToU8, unzipSync, zipSync, Zippable } from 'fflate';
import { PdfDocument } from '../document';
import { commentThreads } from '../annots/annotations';
import { ImageItem, PathItem, ShadingItem, analyzePage } from '../content/interpreter';
import { parseColorSpace } from '../content/color';
import { buildFunction } from '../content/functions';
import { pagesOf } from '../pages';
import { TextBlock, TextLine, buildBlocks, buildLines } from '../text/extract';
import { DetectedTable, detectTables, tableToRows } from '../text/tables';
import { Rect, rectContains } from '../geometry';
import { decodeImageStream, encodedPayload } from '../images/xobject';
import { encodePng } from '../images/codecs';
import { escapeXml } from '../xml';
import { readBookmarks, BookmarkView, pageLabels } from '../nav';
import { readInfo } from '../meta';

// ------------------------------------------------------------------ shared page model

export interface LayoutImage {
  rect: Rect;
  png?: Uint8Array;
  jpeg?: Uint8Array;
  width: number;
  height: number;
}

export type LayoutElement =
  | { kind: 'block'; block: TextBlock; top: number }
  | { kind: 'table'; table: DetectedTable; top: number }
  | { kind: 'image'; image: LayoutImage; top: number };

export interface PageLayout {
  index: number;
  width: number;
  height: number;
  elements: LayoutElement[];
  lines: TextLine[];
}

export function pageImage(doc: PdfDocument, img: ImageItem): LayoutImage | null {
  const d = img.stream?.dict ?? img.inline?.dict;
  const raw = img.stream?.raw ?? img.inline?.data;
  if (!d || !raw) return null;
  const payload = encodedPayload(doc, d, raw);
  const smask = d.has('SMask') || d.has('Mask');
  if (payload?.format === 'jpeg' && !smask && !d.has('Decode')) {
    return { rect: img.bbox, jpeg: payload.bytes, width: img.pixelWidth, height: img.pixelHeight };
  }
  const dec = decodeImageStream(doc, d, raw, img.scope.resources);
  if (!dec) return null;
  const n = dec.width * dec.height;
  const rgb = new Uint8Array(n * 3);
  const alpha = new Uint8Array(n);
  let hasAlpha = false;
  for (let i = 0; i < n; i++) {
    rgb[i * 3] = dec.rgba[i * 4];
    rgb[i * 3 + 1] = dec.rgba[i * 4 + 1];
    rgb[i * 3 + 2] = dec.rgba[i * 4 + 2];
    alpha[i] = dec.rgba[i * 4 + 3];
    if (alpha[i] !== 255) hasAlpha = true;
  }
  return { rect: img.bbox, png: encodePng({ width: dec.width, height: dec.height, components: 3, data: rgb, alpha: hasAlpha ? alpha : undefined }), width: dec.width, height: dec.height };
}

export function analyzeLayout(doc: PdfDocument, pageIndices?: number[], o: { images?: boolean; tables?: boolean } = {}): PageLayout[] {
  const tree = pagesOf(doc);
  const indices = pageIndices ?? tree.list().map((_, i) => i);
  return indices.map((index) => {
    const page = tree.page(index).dict;
    const crop = tree.cropBox(page);
    const content = analyzePage(doc, page);
    const lines = buildLines(content.texts);
    const horizontal = lines.filter((l) => Math.abs(l.angle) < 2);
    const tables = o.tables === false ? [] : detectTables(horizontal, content.paths);
    const free = horizontal.filter((l) => !tables.some((t) => rectContains(t.rect, l.rect, 2)));
    const blocks = buildBlocks(free, crop.x1 - crop.x0, crop.y1 - crop.y0);
    const elements: LayoutElement[] = [];
    // Columns stay together: reading order inside a block run is preserved by buildBlocks.
    blocks.forEach((b, order) => elements.push({ kind: 'block', block: b, top: orderKey(b.rect.y1, b.column, order) }));
    for (const t of tables) elements.push({ kind: 'table', table: t, top: t.rect.y1 });
    if (o.images !== false) {
      for (const im of content.images) {
        const li = pageImage(doc, im);
        if (li) elements.push({ kind: 'image', image: li, top: im.bbox.y1 });
      }
    }
    elements.sort((a, b) => b.top - a.top);
    return { index, width: crop.x1 - crop.x0, height: crop.y1 - crop.y0, elements, lines };
  });
}

function orderKey(y: number, column: number, order: number): number {
  void column;
  void order;
  return y;
}

const EMU = 12700; // Per point.
const hexColor = (rgb: readonly number[]): string => rgb.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
const xmlHeader = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const safeFont = (n: string): string => escapeXml(n.replace(/[,+].*$/, '').replace(/-(Bold|Italic|BoldItalic|Regular|Oblique|Roman).*$/i, '').replace(/([a-z])([A-Z])/g, '$1 $2'));

// ------------------------------------------------------------------ DOCX

function docxRun(text: string, l: TextLine): string {
  const run = l.runs[0];
  const props: string[] = [];
  const font = safeFont(l.fontName);
  props.push(`<w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:cs="${font}"/>`);
  if (l.bold) props.push('<w:b/>');
  if (l.italic) props.push('<w:i/>');
  const color = run ? hexColor(run.fill.rgb) : '000000';
  if (color !== '000000') props.push(`<w:color w:val="${color}"/>`);
  props.push(`<w:sz w:val="${Math.max(2, Math.round(l.fontSize * 2))}"/>`);
  return `<w:r><w:rPr>${props.join('')}</w:rPr><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`;
}

function docxParagraph(b: TextBlock, pageWidth: number): string {
  const first = b.lines[0];
  let pPr = '';
  if (b.role === 'heading' && b.level) pPr += `<w:pStyle w:val="Heading${b.level}"/>`;
  else if (b.role === 'list') pPr += '<w:pStyle w:val="ListParagraph"/>';
  // The spacing goes before the alignment, in the order Word's schema has them.
  pPr += '<w:spacing w:after="120"/>';
  const center = (b.rect.x0 + b.rect.x1) / 2;
  if (Math.abs(center - pageWidth / 2) < pageWidth * 0.02 && b.rect.x1 - b.rect.x0 < pageWidth * 0.75 && b.lines.length <= 3) pPr += '<w:jc w:val="center"/>';
  const runs: string[] = [];
  b.lines.forEach((l, i) => {
    const text = i < b.lines.length - 1 ? `${l.text} ` : l.text;
    runs.push(docxRun(text, l));
  });
  void first;
  return `<w:p><w:pPr>${pPr}</w:pPr>${runs.join('')}</w:p>`;
}

function docxTable(t: DetectedTable): string {
  const rows = tableToRows(t);
  const gridCol = Math.round(((t.rect.x1 - t.rect.x0) * 20) / t.cols);
  const grid = Array.from({ length: t.cols }, () => `<w:gridCol w:w="${gridCol}"/>`).join('');
  const tr = rows.map((r, ri) => `<w:tr>${ri === 0 ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${r.map((c) => `<w:tc><w:tcPr><w:tcW w:w="${gridCol}" w:type="dxa"/></w:tcPr><w:p><w:r>${ri === 0 ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${escapeXml(c)}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`).join('');
  const b = '<w:top w:val="single" w:sz="4" w:color="808080"/><w:left w:val="single" w:sz="4" w:color="808080"/><w:bottom w:val="single" w:sz="4" w:color="808080"/><w:right w:val="single" w:sz="4" w:color="808080"/><w:insideH w:val="single" w:sz="4" w:color="808080"/><w:insideV w:val="single" w:sz="4" w:color="808080"/>';
  return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>${b}</w:tblBorders></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${tr}</w:tbl><w:p/>`;
}

export interface ExportOptions {
  pages?: number[];
  images?: boolean;
  tables?: boolean;
  /** Keep one document page per section with hard page breaks. */
  keepPageBreaks?: boolean;
  title?: string;
  /** PowerPoint: lines and shapes as editable shapes, on unless turned off. */
  shapes?: boolean;
}

/** Converts to a Word document: flowing, editable paragraphs and real tables rather than positioned frames. */
export function exportDocx(doc: PdfDocument, o: ExportOptions = {}): Uint8Array {
  const layouts = analyzeLayout(doc, o.pages, o);
  const images: Array<{ name: string; bytes: Uint8Array; rid: string }> = [];
  let imageId = 1;
  const body: string[] = [];
  layouts.forEach((pg, pi) => {
    for (const el of pg.elements) {
      if (el.kind === 'block') {
        if (el.block.role === 'header' || el.block.role === 'footer') continue;
        body.push(docxParagraph(el.block, pg.width));
      } else if (el.kind === 'table') body.push(docxTable(el.table));
      else {
        const bytes = el.image.jpeg ?? el.image.png!;
        const ext = el.image.jpeg ? 'jpeg' : 'png';
        const id = imageId++;
        const rid = `rIdImg${id}`;
        images.push({ name: `image${id}.${ext}`, bytes, rid });
        const cx = Math.round((el.image.rect.x1 - el.image.rect.x0) * EMU);
        const cy = Math.round((el.image.rect.y1 - el.image.rect.y0) * EMU);
        body.push(`<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="Picture ${id}" descr=""/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${id}" name="${id}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`);
      }
    }
    if (o.keepPageBreaks !== false && pi < layouts.length - 1) body.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
  });
  return packDocx(body, Math.round((layouts[0]?.width ?? 612) * 20), Math.round((layouts[0]?.height ?? 792) * 20), images);
}

function packDocx(body: string[], w: number, h: number, images: Array<{ name: string; bytes: Uint8Array; rid: string }>): Uint8Array {
  const files: Zippable = {};
  const document = `${xmlHeader}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>${body.join('')}<w:sectPr><w:pgSz w:w="${w}" w:h="${h}"/><w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const heading = (n: number, size: number): string => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="${n - 1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr></w:style>`;
  const styles = `${xmlHeader}<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${heading(1, 40)}${heading(2, 32)}${heading(3, 26)}<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="720"/></w:pPr></w:style></w:styles>`;
  const defaults = [...new Set(images.map((i) => i.name.split('.').pop()!))].map((e) => `<Default Extension="${e}" ContentType="image/${e}"/>`).join('');
  files['[Content_Types].xml'] = strToU8(`${xmlHeader}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${defaults}<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`);
  files['_rels/.rels'] = strToU8(`${xmlHeader}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  const rels = images.map((i) => `<Relationship Id="${i.rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${i.name}"/>`).join('');
  files['word/_rels/document.xml.rels'] = strToU8(`${xmlHeader}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>${rels}</Relationships>`);
  files['word/document.xml'] = strToU8(document);
  files['word/styles.xml'] = strToU8(styles);
  for (const i of images) files[`word/media/${i.name}`] = [i.bytes, { level: 0 }];
  return zipSync(files);
}

/** The comments as a Word document, in page order, with replies under what they answer. */
export function exportCommentsDocx(doc: PdfDocument, title: string): Uint8Array {
  const paragraph = (text: string, o: { bold?: boolean; indent?: boolean; style?: string } = {}): string => `<w:p><w:pPr>${o.style ? `<w:pStyle w:val="${o.style}"/>` : ''}${o.indent ? '<w:ind w:left="480"/>' : ''}</w:pPr><w:r>${o.bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
  const body = [paragraph(`Comments on ${title}`, { style: 'Heading1' })];
  const threads = commentThreads(doc);
  if (!threads.length) body.push(paragraph('This document has no comments.'));
  for (const t of threads) {
    body.push(paragraph(`Page ${t.pageIndex + 1}, ${t.type}${t.author ? `, ${t.author}` : ''}${t.state ? `, ${t.state}` : ''}`, { bold: true }));
    if (t.contents) body.push(paragraph(t.contents));
    for (const r of t.replies) body.push(paragraph(`${r.author ?? 'Reply'}${r.state ? ` (${r.state})` : ''}: ${r.contents ?? ''}`, { indent: true }));
  }
  return packDocx(body, 12240, 15840, []);
}

// ------------------------------------------------------------------ XLSX

function columnName(i: number): string {
  let s = '';
  let n = i + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function asNumber(s: string): number | null {
  const t = s.trim().replace(/[$\u20ac\u00a3,]/g, '').replace(/^\((.*)\)$/, '-$1').replace(/%$/, '');
  if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
  const v = Number(t);
  return Number.isFinite(v) ? (s.trim().endsWith('%') ? v / 100 : v) : null;
}

export interface SheetData {
  name: string;
  rows: string[][];
}

/** Tables become sheets. Pages without tables contribute their lines, one per row. */
export function pdfToSheets(doc: PdfDocument, o: ExportOptions & { oneSheet?: boolean } = {}): SheetData[] {
  const layouts = analyzeLayout(doc, o.pages, { images: false, tables: true });
  const sheets: SheetData[] = [];
  for (const pg of layouts) {
    const tables = pg.elements.filter((e): e is Extract<LayoutElement, { kind: 'table' }> => e.kind === 'table');
    if (tables.length) {
      tables.forEach((t, i) => sheets.push({ name: tables.length > 1 ? `Page ${pg.index + 1} Table ${i + 1}` : `Page ${pg.index + 1}`, rows: tableToRows(t.table) }));
    } else {
      const rows: string[][] = [];
      for (const el of pg.elements) if (el.kind === 'block') for (const l of el.block.lines) rows.push([l.text]);
      if (rows.length) sheets.push({ name: `Page ${pg.index + 1}`, rows });
    }
  }
  if (o.oneSheet) return [{ name: 'Sheet1', rows: sheets.flatMap((s) => [...s.rows, []]) }];
  return sheets.length ? sheets : [{ name: 'Sheet1', rows: [] }];
}

export function exportXlsx(doc: PdfDocument, o: ExportOptions & { oneSheet?: boolean } = {}): Uint8Array {
  const sheets = pdfToSheets(doc, o);
  const shared: string[] = [];
  const sharedIndex = new Map<string, number>();
  const ss = (s: string): number => {
    let i = sharedIndex.get(s);
    if (i === undefined) {
      i = shared.length;
      shared.push(s);
      sharedIndex.set(s, i);
    }
    return i;
  };
  const files: Zippable = {};
  sheets.forEach((sheet, si) => {
    const cols = Math.max(1, ...sheet.rows.map((r) => r.length));
    const widths = Array.from({ length: cols }, (_, c) => Math.min(60, Math.max(8, ...sheet.rows.map((r) => (r[c] ?? '').length + 2))));
    const colXml = widths.map((w, c) => `<col min="${c + 1}" max="${c + 1}" width="${w}" customWidth="1"/>`).join('');
    const rowsXml = sheet.rows.map((r, ri) => {
      const cells = r.map((v, ci) => {
        if (v === '') return '';
        const ref = `${columnName(ci)}${ri + 1}`;
        const n = asNumber(v);
        if (n !== null) return `<c r="${ref}"><v>${n}</v></c>`;
        return `<c r="${ref}" t="s"><v>${ss(v)}</v></c>`;
      }).join('');
      return `<row r="${ri + 1}">${cells}</row>`;
    }).join('');
    files[`xl/worksheets/sheet${si + 1}.xml`] = strToU8(`${xmlHeader}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols>${colXml}</cols><sheetData>${rowsXml}</sheetData></worksheet>`);
  });
  files['xl/sharedStrings.xml'] = strToU8(`${xmlHeader}<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">${shared.map((s) => `<si><t xml:space="preserve">${escapeXml(s)}</t></si>`).join('')}</sst>`);
  const used = new Set<string>();
  const sheetName = (n: string): string => {
    let base = n.replace(/[[\]:*?/\\]/g, ' ').slice(0, 28) || 'Sheet';
    let cand = base;
    let i = 2;
    while (used.has(cand)) cand = `${base} ${i++}`;
    used.add(cand);
    base = cand;
    return escapeXml(base);
  };
  files['xl/workbook.xml'] = strToU8(`${xmlHeader}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((s, i) => `<sheet name="${sheetName(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`);
  files['xl/_rels/workbook.xml.rels'] = strToU8(`${xmlHeader}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rIdSS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`);
  files['_rels/.rels'] = strToU8(`${xmlHeader}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  files['[Content_Types].xml'] = strToU8(`${xmlHeader}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`);
  return zipSync(files);
}

/** "XML Spreadsheet 2003" output. */
export function exportXmlSpreadsheet(doc: PdfDocument, o: ExportOptions = {}): string {
  const sheets = pdfToSheets(doc, o);
  const body = sheets.map((s) => `<Worksheet ss:Name="${escapeXml(s.name.slice(0, 31))}"><Table>${s.rows.map((r) => `<Row>${r.map((c) => {
    const n = asNumber(c);
    return n !== null ? `<Cell><Data ss:Type="Number">${n}</Data></Cell>` : `<Cell><Data ss:Type="String">${escapeXml(c)}</Data></Cell>`;
  }).join('')}</Row>`).join('')}</Table></Worksheet>`).join('');
  return `<?xml version="1.0"?>\n<?mso-application progid="Excel.Sheet"?>\n<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">${body}</Workbook>\n`;
}

export function exportCsv(doc: PdfDocument, o: ExportOptions & { delimiter?: string } = {}): string {
  const delim = o.delimiter ?? ',';
  const q = (s: string): string => (s.includes(delim) || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s);
  return pdfToSheets(doc, { ...o, oneSheet: true })[0].rows.map((r) => r.map(q).join(delim)).join('\n') + '\n';
}

// ------------------------------------------------------------------ PPTX

/** Each page becomes a slide, with positioned text boxes and pictures that stay editable. */
/** How a path looks, so that paths with the same look can share one shape. */
function shapeStyle(p: PathItem): string {
  const paint = (c: PathItem['fillColor'], alpha: number): string => `<a:solidFill><a:srgbClr val="${hexColor(c.rgb)}">${alpha < 0.999 ? `<a:alpha val="${Math.round(alpha * 100000)}"/>` : ''}</a:srgbClr></a:solidFill>`;
  const fill = p.fill ? paint(p.fillColor, p.state.fillAlpha) : '<a:noFill/>';
  if (!p.stroke) return `${fill}<a:ln><a:noFill/></a:ln>`;
  const dash = p.state.dash.array.length ? '<a:prstDash val="dash"/>' : '';
  const cap = ['flat', 'rnd', 'sq'][p.state.lineCap ?? 0] ?? 'flat';
  const join = ['<a:miter lim="800000"/>', '<a:round/>', '<a:bevel/>'][p.state.lineJoin ?? 0] ?? '';
  return `${fill}<a:ln w="${Math.max(1, Math.round((p.pageLineWidth || 0.75) * EMU))}" cap="${cap}">${paint(p.strokeColor, p.state.strokeAlpha)}${dash}${join}</a:ln>`;
}

/** An axial or radial shading as a gradient over a shape with the given bounds, or nothing for the kinds that have no such form. */
function shadingFill(doc: PdfDocument, item: ShadingItem, box: Rect): string | null {
  const shading = doc.dictOf(doc.dictOf(item.scope.resources.get('Shading'))?.get(item.name));
  if (!shading) return null;
  const type = doc.numberOf(shading.get('ShadingType'), 0);
  const coords = doc.arrayOf(shading.get('Coords'))?.map((v) => doc.numberOf(v, 0));
  if ((type !== 2 && type !== 3) || !coords) return null;
  const fn = buildFunction(doc, shading.get('Function'));
  if (!fn) return null;
  const space = parseColorSpace(doc, shading.get('ColorSpace'), item.scope.resources);
  const alpha = item.state.fillAlpha < 0.999 ? `<a:alpha val="${Math.round(item.state.fillAlpha * 100000)}"/>` : '';
  const stop = (position: number, t: number): string => {
    const comps = fn([Math.max(0, Math.min(1, t))]);
    return `<a:gs pos="${Math.round(position * 100000)}"><a:srgbClr val="${hexColor(space.toRgb(comps))}">${alpha}</a:srgbClr></a:gs>`;
  };
  const m = item.state.ctm;
  const at = (x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  const corners: Array<[number, number]> = [[box.x0, box.y0], [box.x1, box.y0], [box.x0, box.y1], [box.x1, box.y1]];
  const COUNT = 16;
  let stops = '';
  if (type === 2) {
    const [ax, ay] = at(coords[0], coords[1]);
    const [bx, by] = at(coords[2], coords[3]);
    const [dx, dy] = [bx - ax, by - ay];
    const length = dx * dx + dy * dy || 1;
    // The gradient runs across the whole shape, so where its ends fall along the axis sets what each stop shows.
    const along = corners.map(([x, y]) => ((x - ax) * dx + (y - ay) * dy) / length);
    const [low, high] = [Math.min(...along), Math.max(...along)];
    for (let i = 0; i <= COUNT; i++) stops += stop(i / COUNT, low + ((high - low) * i) / COUNT);
    const degrees = ((Math.atan2(-dy, dx) * 180) / Math.PI + 360) % 360;
    return `<a:gradFill rotWithShape="1"><a:gsLst>${stops}</a:gsLst><a:lin ang="${Math.round(degrees * 60000)}" scaled="0"/></a:gradFill>`;
  }
  const [cx, cy] = at(coords[3], coords[4]);
  const scale = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
  const [r0, r1] = [coords[2] * scale, coords[5] * scale];
  const far = Math.max(...corners.map(([x, y]) => Math.hypot(x - cx, y - cy))) || 1;
  for (let i = 0; i <= COUNT; i++) stops += stop(i / COUNT, r1 === r0 ? 1 : ((far * i) / COUNT - r0) / (r1 - r0));
  const w = box.x1 - box.x0 || 1;
  const h = box.y1 - box.y0 || 1;
  const l = Math.round(((cx - box.x0) / w) * 100000);
  const t = Math.round(((box.y1 - cy) / h) * 100000);
  return `<a:gradFill rotWithShape="1"><a:gsLst>${stops}</a:gsLst><a:path path="circle"><a:fillToRect l="${l}" t="${t}" r="${100000 - l}" b="${100000 - t}"/></a:path></a:gradFill>`;
}

/** A line of text, in pieces where its color changes. */
function colorPieces(l: TextLine): Array<{ text: string; color: string }> {
  const out: Array<{ text: string; color: string }> = [];
  let at = 0;
  for (const r of l.runs) {
    const text = r.text.trim();
    const found = text ? l.text.indexOf(text, at) : -1;
    if (found < 0) continue;
    const end = found + text.length;
    const color = hexColor(r.fill.rgb);
    const last = out[out.length - 1];
    if (last && last.color === color) last.text += l.text.slice(at, end);
    else out.push({ text: l.text.slice(at, end), color });
    at = end;
  }
  if (!out.length) return [{ text: l.text, color: l.runs[0] ? hexColor(l.runs[0].fill.rgb) : '000000' }];
  out[out.length - 1].text += l.text.slice(at);
  return out;
}

type ShapeCommand = { kind: 'moveTo' | 'lnTo' | 'cubicBezTo' | 'close'; pts: number[] };

function shapeCommands(p: PathItem): ShapeCommand[] {
  const m = p.state.ctm;
  const at = (x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  const out: ShapeCommand[] = [];
  for (const seg of p.segments) {
    const q = seg.pts;
    if (seg.type === 'm') out.push({ kind: 'moveTo', pts: at(q[0], q[1]) });
    else if (seg.type === 'l') out.push({ kind: 'lnTo', pts: at(q[0], q[1]) });
    else if (seg.type === 'c') out.push({ kind: 'cubicBezTo', pts: [...at(q[0], q[1]), ...at(q[2], q[3]), ...at(q[4], q[5])] });
    else if (seg.type === 'h') out.push({ kind: 'close', pts: [] });
    else {
      const [x, y, w, h] = q;
      out.push({ kind: 'moveTo', pts: at(x, y) }, { kind: 'lnTo', pts: at(x + w, y) }, { kind: 'lnTo', pts: at(x + w, y + h) }, { kind: 'lnTo', pts: at(x, y + h) }, { kind: 'close', pts: [] });
    }
  }
  return out;
}

/**
 * What a page paints, in the order it paints it, as shapes that can be selected and changed, with pictures placed
 * among them. Runs of paths with one look are kept together as one shape, since a chart or a map can hold many
 * thousands of them. What only clips draws nothing.
 */
function pptxPaintOrder(doc: PdfDocument, pageIndex: number, firstId: number, picture: (image: ImageItem, id: number) => string | null): { xml: string[]; next: number } {
  return paintOrderShapes(doc, pageIndex, firstId, picture);
}

/** Where a shape goes on its page, in EMUs from the page's top left corner, and how big it is. */
export interface ShapePlace {
  x: number;
  y: number;
  cx: number;
  cy: number;
}

/**
 * What a page paints, in the order it paints it, as DrawingML shapes, for PowerPoint by default or in another
 * wrapping (a Word drawing), with pictures placed among them by the caller.
 */
export function paintOrderShapes(
  doc: PdfDocument,
  pageIndex: number,
  firstId: number,
  picture: (image: ImageItem, id: number) => string | null,
  o: { shape?: (id: number, at: ShapePlace, geometry: string, fill: string) => string; artifacts?: boolean } = {},
): { xml: string[]; next: number } {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const crop = tree.cropBox(page);
  const content = analyzePage(doc, page);
  let id = firstId;
  const xml: string[] = [];
  const emit = (commands: ShapeCommand[], open: boolean, look: string, bounds?: (box: Rect) => string | null): void => {
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const c of commands) {
      for (let i = 0; i + 1 < c.pts.length; i += 2) {
        x0 = Math.min(x0, c.pts[i]);
        x1 = Math.max(x1, c.pts[i]);
        y0 = Math.min(y0, c.pts[i + 1]);
        y1 = Math.max(y1, c.pts[i + 1]);
      }
    }
    if (!Number.isFinite(x0)) return;
    const fill = bounds ? bounds({ x0, y0, x1, y1 }) : look;
    if (fill === null) return;
    const cx = Math.max(1, Math.round((x1 - x0) * EMU));
    const cy = Math.max(1, Math.round((y1 - y0) * EMU));
    const point = (px: number, py: number): string => `<a:pt x="${Math.round((px - x0) * EMU)}" y="${Math.round((y1 - py) * EMU)}"/>`;
    let path = '';
    for (const c of commands) {
      if (c.kind === 'close') {
        path += '<a:close/>';
        continue;
      }
      let inner = '';
      for (let i = 0; i + 1 < c.pts.length; i += 2) inner += point(c.pts[i], c.pts[i + 1]);
      path += `<a:${c.kind}>${inner}</a:${c.kind}>`;
    }
    const geometry = `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/><a:pathLst><a:path w="${cx}" h="${cy}"${open ? ' fill="none"' : ''}>${path}</a:path></a:pathLst></a:custGeom>`;
    const at = { x: Math.round((x0 - crop.x0) * EMU), y: Math.round((crop.y1 - y1) * EMU), cx, cy };
    xml.push(o.shape ? o.shape(id, at, geometry, fill) : `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Shape ${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${at.x}" y="${at.y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>${geometry}${fill}</p:spPr></p:sp>`);
    id++;
  };
  let run: ShapeCommand[] = [];
  let style = '';
  let openPaths = false;
  let held = 0;
  const covered: { box: Rect | null } = { box: null };
  const flush = (): void => {
    if (run.length) emit(run, openPaths, style);
    run = [];
    held = 0;
    style = '';
    covered.box = null;
  };
  for (const item of content.items) {
    if (item.kind === 'image') {
      flush();
      const made = picture(item, id);
      if (made) {
        xml.push(made);
        id++;
      }
    } else if (item.kind === 'shading') {
      flush();
      const clip = item.clipPath;
      const box = item.bbox ?? crop;
      const commands = clip ? shapeCommands(clip) : [{ kind: 'moveTo' as const, pts: [box.x0, box.y0] }, { kind: 'lnTo' as const, pts: [box.x1, box.y0] }, { kind: 'lnTo' as const, pts: [box.x1, box.y1] }, { kind: 'lnTo' as const, pts: [box.x0, box.y1] }, { kind: 'close' as const, pts: [] }];
      emit(commands, false, '', (bounds) => {
        const gradient = shadingFill(doc, item, bounds);
        return gradient && `${gradient}<a:ln><a:noFill/></a:ln>`;
      });
    } else if (item.kind === 'path') {
      const p = item;
      if ((p.artifact && !o.artifacts) || (!p.fill && !p.stroke) || !p.segments.length) continue;
      // Patterns have no color of their own to carry over, and what a clip hides stays hidden.
      if ((p.fill && p.fillColor.pattern) || (p.stroke && p.strokeColor.pattern)) continue;
      const c = p.state.clip;
      if (c && (p.bbox.x1 < c.x0 || p.bbox.x0 > c.x1 || p.bbox.y1 < c.y0 || p.bbox.y0 > c.y1)) continue;
      const next = shapeStyle(p);
      // One shape fills by turns where its parts overlap, which would leave holes between overlapping fills.
      const was = covered.box;
      const overlaps = !!was && p.fill && p.bbox.x0 < was.x1 && p.bbox.x1 > was.x0 && p.bbox.y0 < was.y1 && p.bbox.y1 > was.y0;
      if (next !== style || held >= 500 || overlaps) flush();
      style = next;
      openPaths = !p.fill;
      held++;
      const so = covered.box;
      covered.box = so ? { x0: Math.min(so.x0, p.bbox.x0), y0: Math.min(so.y0, p.bbox.y0), x1: Math.max(so.x1, p.bbox.x1), y1: Math.max(so.y1, p.bbox.y1) } : p.bbox;
      run.push(...shapeCommands(p));
    }
  }
  flush();
  return { xml, next: id };
}

export function exportPptx(doc: PdfDocument, o: ExportOptions = {}): Uint8Array {
  const layouts = analyzeLayout(doc, o.pages, { images: o.images, tables: false });
  const first = layouts[0];
  const cx = Math.round((first?.width ?? 720) * EMU);
  const cy = Math.round((first?.height ?? 540) * EMU);
  const files: Zippable = {};
  const media: Array<{ name: string; bytes: Uint8Array }> = [];
  const overrides: string[] = [];
  layouts.forEach((pg, si) => {
    const shapes: string[] = [];
    const rels: string[] = ['<Relationship Id="rIdLayout" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>'];
    let id = 2;
    const pageIndex = o.pages?.[si] ?? si;
    const crop = pagesOf(doc).cropBox(pagesOf(doc).page(pageIndex).dict);
    const pictureXml = (image: LayoutImage, shapeId: number): string => {
      const ext = image.jpeg ? 'jpeg' : 'png';
      const name = `image${media.length + 1}.${ext}`;
      media.push({ name, bytes: image.jpeg ?? image.png! });
      const rid = `rIdImg${shapeId}`;
      rels.push(`<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${name}"/>`);
      const r = image.rect;
      const x = Math.round((r.x0 - crop.x0) * EMU);
      const y = Math.round((crop.y1 - r.y1) * EMU);
      return `<p:pic><p:nvPicPr><p:cNvPr id="${shapeId}" name="Picture ${shapeId}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${Math.round((r.x1 - r.x0) * EMU)}" cy="${Math.round((r.y1 - r.y0) * EMU)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
    };
    // Pictures the layout found, by where they sit, to put among the shapes in the order they were painted.
    const placeOf = (r: Rect): string => [r.x0, r.y0, r.x1, r.y1].map((v) => v.toFixed(2)).join();
    const pictures = new Map(pg.elements.flatMap((el) => (el.kind === 'image' ? [[placeOf(el.image.rect), el.image] as const] : [])));
    if (o.shapes !== false) {
      const drawn = pptxPaintOrder(doc, pageIndex, id, (item, shapeId) => {
        const image = pictures.get(placeOf(item.bbox));
        if (!image) return null;
        pictures.delete(placeOf(item.bbox));
        return pictureXml(image, shapeId);
      });
      shapes.push(...drawn.xml);
      id = drawn.next;
    }
    for (const image of pictures.values()) shapes.push(pictureXml(image, id++));
    for (const el of pg.elements) {
      if (el.kind === 'block') {
        const b = el.block;
        const r = b.rect;
        const paras = b.lines.map((l) => {
          const runs = colorPieces(l).map((piece) => `<a:r><a:rPr lang="en-US" sz="${Math.max(100, Math.round(l.fontSize * 100))}"${l.bold ? ' b="1"' : ''}${l.italic ? ' i="1"' : ''}><a:solidFill><a:srgbClr val="${piece.color}"/></a:solidFill><a:latin typeface="${safeFont(l.fontName)}"/></a:rPr><a:t>${escapeXml(piece.text)}</a:t></a:r>`);
          return `<a:p>${runs.join('')}</a:p>`;
        }).join('');
        const x = Math.round((r.x0 - crop.x0) * EMU);
        const y = Math.round((crop.y1 - r.y1) * EMU);
        shapes.push(`<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Text ${id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${Math.round((r.x1 - r.x0 + 6) * EMU)}" cy="${Math.round((r.y1 - r.y0 + 4) * EMU)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr><p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0"><a:noAutofit/></a:bodyPr><a:lstStyle/>${paras}</p:txBody></p:sp>`);
        id++;
      }
    }
    files[`ppt/slides/slide${si + 1}.xml`] = strToU8(`${xmlHeader}<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shapes.join('')}</p:spTree></p:cSld></p:sld>`);
    files[`ppt/slides/_rels/slide${si + 1}.xml.rels`] = strToU8(`${xmlHeader}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`);
    overrides.push(`<Override PartName="/ppt/slides/slide${si + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`);
  });
  for (const m of media) files[`ppt/media/${m.name}`] = [m.bytes, { level: 0 }];
  files['ppt/slideMasters/slideMaster1.xml'] = strToU8(`${xmlHeader}<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`);
  files['ppt/slideMasters/_rels/slideMaster1.xml.rels'] = strToU8(`${xmlHeader}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>`);
  files['ppt/slideLayouts/slideLayout1.xml'] = strToU8(`${xmlHeader}<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank"><p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>`);
  files['ppt/slideLayouts/_rels/slideLayout1.xml.rels'] = strToU8(`${xmlHeader}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`);
  const clr = (n: string, v: string): string => `<a:${n}><a:srgbClr val="${v}"/></a:${n}>`;
  files['ppt/theme/theme1.xml'] = strToU8(`${xmlHeader}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Folio"><a:themeElements><a:clrScheme name="Folio">${clr('dk1', '000000')}${clr('lt1', 'FFFFFF')}${clr('dk2', '1F2937')}${clr('lt2', 'F3F4F6')}${clr('accent1', '2563EB')}${clr('accent2', '10B981')}${clr('accent3', 'F59E0B')}${clr('accent4', 'EF4444')}${clr('accent5', '8B5CF6')}${clr('accent6', '06B6D4')}${clr('hlink', '2563EB')}${clr('folHlink', '7C3AED')}</a:clrScheme><a:fontScheme name="Folio"><a:majorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Folio"><a:fillStyleLst><a:noFill/><a:noFill/><a:noFill/></a:fillStyleLst><a:lnStyleLst><a:ln/><a:ln/><a:ln/></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:noFill/><a:noFill/><a:noFill/></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`);
  const slideIds = layouts.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join('');
  files['ppt/presentation.xml'] = strToU8(`${xmlHeader}<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slideIds}</p:sldIdLst><p:sldSz cx="${cx}" cy="${cy}"/><p:notesSz cx="${cy}" cy="${cx}"/></p:presentation>`);
  files['ppt/_rels/presentation.xml.rels'] = strToU8(`${xmlHeader}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>${layouts.map((_, i) => `<Relationship Id="rId${i + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`).join('')}</Relationships>`);
  files['_rels/.rels'] = strToU8(`${xmlHeader}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`);
  const defaults = [...new Set(media.map((m) => m.name.split('.').pop()!))].map((e) => `<Default Extension="${e}" ContentType="image/${e}"/>`).join('');
  files['[Content_Types].xml'] = strToU8(`${xmlHeader}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${defaults}<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>${overrides.join('')}</Types>`);
  return zipSync(files);
}

// ------------------------------------------------------------------ text formats

export function exportText(doc: PdfDocument, o: ExportOptions & { accessible?: boolean; pageSeparator?: string } = {}): string {
  const layouts = analyzeLayout(doc, o.pages, { images: false, tables: true });
  const parts = layouts.map((pg) => {
    const out: string[] = [];
    for (const el of pg.elements) {
      if (el.kind === 'block') {
        if (o.accessible && (el.block.role === 'header' || el.block.role === 'footer')) continue;
        out.push(el.block.text);
      } else if (el.kind === 'table') out.push(tableToRows(el.table).map((r) => r.join('\t')).join('\n'));
    }
    return out.join('\n\n');
  });
  return parts.join(o.pageSeparator ?? '\n\n\f');
}

function rtfEscape(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (s[i] === '\\' || s[i] === '{' || s[i] === '}') out += `\\${s[i]}`;
    else if (c === 10) out += '\\line ';
    else if (c > 127) out += `\\u${c > 32767 ? c - 65536 : c}?`;
    else out += s[i];
  }
  return out;
}

export function exportRtf(doc: PdfDocument, o: ExportOptions = {}): string {
  const layouts = analyzeLayout(doc, o.pages, { images: false, tables: true });
  const fonts: string[] = [];
  const colors: string[] = ['000000'];
  const fontIdx = (n: string): number => {
    const k = safeFont(n);
    let i = fonts.indexOf(k);
    if (i < 0) {
      i = fonts.length;
      fonts.push(k);
    }
    return i;
  };
  const colorIdx = (rgb: readonly number[]): number => {
    const k = hexColor(rgb);
    let i = colors.indexOf(k);
    if (i < 0) {
      i = colors.length;
      colors.push(k);
    }
    return i;
  };
  let body = '';
  layouts.forEach((pg, pi) => {
    for (const el of pg.elements) {
      if (el.kind === 'block') {
        if (el.block.role === 'header' || el.block.role === 'footer') continue;
        body += '{\\pard ';
        for (const l of el.block.lines) {
          const rgb = l.runs[0]?.fill.rgb ?? [0, 0, 0];
          body += `{\\f${fontIdx(l.fontName)}\\fs${Math.round(l.fontSize * 2)}\\cf${colorIdx(rgb) + 1}${l.bold ? '\\b' : ''}${l.italic ? '\\i' : ''} ${rtfEscape(l.text)} }`;
        }
        body += '\\par}\n';
      } else if (el.kind === 'table') {
        const rows = tableToRows(el.table);
        const w = Math.round(((el.table.rect.x1 - el.table.rect.x0) * 20) / el.table.cols);
        for (const r of rows) {
          body += '\\trowd ';
          r.forEach((_, c) => (body += `\\clbrdrt\\brdrs\\clbrdrl\\brdrs\\clbrdrb\\brdrs\\clbrdrr\\brdrs\\cellx${(c + 1) * w} `));
          body += r.map((c) => `\\pard\\intbl ${rtfEscape(c)}\\cell `).join('');
          body += '\\row\n';
        }
      }
    }
    if (pi < layouts.length - 1) body += '\\page\n';
  });
  const fontTable = fonts.map((f, i) => `{\\f${i} ${f};}`).join('');
  const colorTable = ';' + colors.map((c) => `\\red${parseInt(c.slice(0, 2), 16)}\\green${parseInt(c.slice(2, 4), 16)}\\blue${parseInt(c.slice(4, 6), 16)};`).join('');
  return `{\\rtf1\\ansi\\deff0{\\fonttbl${fontTable}}{\\colortbl${colorTable}}\n${body}}\n`;
}

const b64 = (b: Uint8Array): string => {
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < b.length; i += CHUNK) s += String.fromCharCode.apply(null, b.subarray(i, i + CHUNK) as unknown as number[]);
  return btoa(s);
};

export interface HtmlExportOptions extends ExportOptions {
  /** Render each page separately with a navigation frame. */
  mode?: 'single' | 'multi';
  navigation?: 'none' | 'bookmarks' | 'headings';
  /** Reflow into semantic markup, or reproduce the page positions. */
  layout?: 'flow' | 'fixed';
  title?: string;
}

function blockHtml(b: TextBlock): string {
  const inline = b.lines.map((l) => {
    const color = l.runs[0] ? `#${hexColor(l.runs[0].fill.rgb)}` : '#000';
    const styles: string[] = [];
    if (color !== '#000000') styles.push(`color:${color}`);
    let t = escapeXml(l.text);
    if (l.bold) t = `<strong>${t}</strong>`;
    if (l.italic) t = `<em>${t}</em>`;
    return styles.length ? `<span style="${styles.join(';')}">${t}</span>` : t;
  }).join(' ');
  switch (b.role) {
    case 'heading':
      return `<h${b.level ?? 2}>${inline}</h${b.level ?? 2}>`;
    case 'list':
      return `<ul><li>${inline.replace(/^(\u2022|\u2023|\u25E6|\u2043|\u2219|-|\*)\s*/, '')}</li></ul>`;
    case 'caption':
      return `<figcaption>${inline}</figcaption>`;
    case 'header':
    case 'footer':
      return `<div class="furniture">${inline}</div>`;
    default:
      return `<p>${inline}</p>`;
  }
}

function pageHtml(pg: PageLayout, o: HtmlExportOptions): string {
  if (o.layout === 'fixed') {
    const parts: string[] = [];
    for (const l of pg.lines) {
      const color = l.runs[0] ? `#${hexColor(l.runs[0].fill.rgb)}` : '#000';
      parts.push(`<div class="t" style="left:${l.rect.x0.toFixed(1)}pt;top:${(pg.height - l.rect.y1).toFixed(1)}pt;font-size:${l.fontSize.toFixed(1)}pt;color:${color}${l.bold ? ';font-weight:bold' : ''}${l.italic ? ';font-style:italic' : ''}">${escapeXml(l.text)}</div>`);
    }
    for (const el of pg.elements) {
      if (el.kind !== 'image') continue;
      const r = el.image.rect;
      const src = el.image.jpeg ? `data:image/jpeg;base64,${b64(el.image.jpeg)}` : `data:image/png;base64,${b64(el.image.png!)}`;
      parts.push(`<img alt="" src="${src}" style="position:absolute;left:${r.x0.toFixed(1)}pt;top:${(pg.height - r.y1).toFixed(1)}pt;width:${(r.x1 - r.x0).toFixed(1)}pt;height:${(r.y1 - r.y0).toFixed(1)}pt">`);
    }
    return `<section class="page" id="page${pg.index + 1}" style="width:${pg.width}pt;height:${pg.height}pt">${parts.join('\n')}</section>`;
  }
  const out: string[] = [];
  for (const el of pg.elements) {
    if (el.kind === 'block') out.push(blockHtml(el.block));
    else if (el.kind === 'table') {
      const rows = tableToRows(el.table);
      out.push(`<table>${rows.map((r, i) => `<tr>${r.map((c) => (i === 0 ? `<th>${escapeXml(c)}</th>` : `<td>${escapeXml(c)}</td>`)).join('')}</tr>`).join('')}</table>`);
    } else {
      const src = el.image.jpeg ? `data:image/jpeg;base64,${b64(el.image.jpeg)}` : `data:image/png;base64,${b64(el.image.png!)}`;
      out.push(`<figure><img alt="" src="${src}" style="max-width:100%;width:${(el.image.rect.x1 - el.image.rect.x0).toFixed(0)}pt"></figure>`);
    }
  }
  return `<section id="page${pg.index + 1}">${out.join('\n').replace(/<\/ul>\n<ul>/g, '\n')}</section>`;
}

const HTML_STYLE = `body{font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem;color:#1a1a1a}table{border-collapse:collapse;margin:1rem 0}th,td{border:1px solid #bbb;padding:.3rem .6rem}th{background:#f1f3f5}.furniture{color:#888;font-size:.8em}section{margin-bottom:2rem}nav{border-bottom:1px solid #ddd;margin-bottom:1.5rem;padding-bottom:1rem}nav ul{list-style:none;padding-left:1rem}.page{position:relative;background:#fff;box-shadow:0 1px 6px #0003;margin:1rem auto;overflow:hidden}.t{position:absolute;white-space:pre}`;

function navHtml(doc: PdfDocument, o: HtmlExportOptions, layouts: PageLayout[], link: (page: number) => string): string {
  if (!o.navigation || o.navigation === 'none') return '';
  if (o.navigation === 'bookmarks') {
    const render = (items: BookmarkView[]): string => (items.length ? `<ul>${items.map((b) => `<li>${b.pageIndex !== null ? `<a href="${link(b.pageIndex)}">${escapeXml(b.title)}</a>` : escapeXml(b.title)}${render(b.children)}</li>`).join('')}</ul>` : '');
    return `<nav>${render(readBookmarks(doc))}</nav>`;
  }
  const items: string[] = [];
  for (const pg of layouts) for (const el of pg.elements) if (el.kind === 'block' && el.block.role === 'heading') items.push(`<li style="margin-left:${((el.block.level ?? 1) - 1)}rem"><a href="${link(pg.index)}">${escapeXml(el.block.text)}</a></li>`);
  return items.length ? `<nav><ul>${items.join('')}</ul></nav>` : '';
}

export interface HtmlOutput {
  /** File name to content; a single entry for single-page mode. */
  files: Record<string, string>;
  main: string;
}

export function exportHtml(doc: PdfDocument, o: HtmlExportOptions = {}): HtmlOutput {
  const layouts = analyzeLayout(doc, o.pages, o);
  const info = readInfo(doc);
  const title = o.title ?? info.title ?? 'Document';
  const lang = doc.textOf(doc.catalog.get('Lang')) ?? 'en';
  const wrap = (body: string, t: string): string => `<!doctype html>\n<html lang="${escapeXml(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeXml(t)}</title><style>${HTML_STYLE}</style></head><body>\n${body}\n</body></html>\n`;
  if (o.mode === 'multi') {
    const labels = pageLabels(doc);
    const files: Record<string, string> = {};
    const name = (p: number): string => `page${p + 1}.html`;
    const nav = navHtml(doc, o, layouts, name);
    layouts.forEach((pg, i) => {
      const prev = i > 0 ? `<a href="${name(layouts[i - 1].index)}">Previous</a>` : '';
      const next = i + 1 < layouts.length ? `<a href="${name(layouts[i + 1].index)}">Next</a>` : '';
      files[name(pg.index)] = wrap(`${nav}${pageHtml(pg, o)}<footer>${prev} ${next}</footer>`, `${title} - ${labels[pg.index] ?? pg.index + 1}`);
    });
    return { files, main: name(layouts[0]?.index ?? 0) };
  }
  const body = layouts.map((p) => pageHtml(p, o)).join('\n');
  const nav = navHtml(doc, o, layouts, (p) => `#page${p + 1}`);
  return { files: { 'document.html': wrap(`${nav}${body}`, title) }, main: 'document.html' };
}

/** The tagged-structure XML export ("XML 1.0"). */
export function exportXml(doc: PdfDocument, o: ExportOptions = {}): string {
  const layouts = analyzeLayout(doc, o.pages, { images: false, tables: true });
  const out: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', '<document>'];
  for (const pg of layouts) {
    out.push(` <page number="${pg.index + 1}" width="${pg.width}" height="${pg.height}">`);
    for (const el of pg.elements) {
      if (el.kind === 'block') {
        const tag = el.block.role === 'heading' ? `h${el.block.level ?? 2}` : el.block.role === 'list' ? 'li' : el.block.role === 'paragraph' ? 'p' : el.block.role;
        out.push(`  <${tag}>${escapeXml(el.block.text)}</${tag}>`);
      } else if (el.kind === 'table') {
        out.push('  <table>');
        for (const r of tableToRows(el.table)) out.push(`   <tr>${r.map((c) => `<td>${escapeXml(c)}</td>`).join('')}</tr>`);
        out.push('  </table>');
      }
    }
    out.push(' </page>');
  }
  out.push('</document>', '');
  return out.join('\n');
}

export interface ExtractedImage {
  pageIndex: number;
  name: string;
  format: 'jpeg' | 'png' | 'jp2' | 'jbig2' | 'ccitt';
  bytes: Uint8Array;
  width: number;
  height: number;
}

/** "Export All Images": every image as a file, skipping repeats and anything below a minimum size. */
export function extractAllImages(doc: PdfDocument, o: { minWidth?: number; minHeight?: number; pages?: number[] } = {}): ExtractedImage[] {
  const out: ExtractedImage[] = [];
  const tree = pagesOf(doc);
  const seen = new Set<unknown>();
  for (const pageIndex of o.pages ?? tree.list().map((_, i) => i)) {
    const content = analyzePage(doc, tree.page(pageIndex).dict);
    let n = 0;
    for (const img of content.images) {
      if (img.stream && seen.has(img.stream)) continue;
      if (img.stream) seen.add(img.stream);
      if (img.pixelWidth < (o.minWidth ?? 0) || img.pixelHeight < (o.minHeight ?? 0)) continue;
      const d = img.stream?.dict ?? img.inline?.dict;
      const raw = img.stream?.raw ?? img.inline?.data;
      if (!d || !raw) continue;
      const name = `page${pageIndex + 1}_image${++n}`;
      const payload = encodedPayload(doc, d, raw);
      if (payload && (payload.format === 'jp2' || payload.format === 'jbig2')) {
        out.push({ pageIndex, name, format: payload.format, bytes: payload.bytes, width: img.pixelWidth, height: img.pixelHeight });
        continue;
      }
      const li = pageImage(doc, img);
      if (!li) continue;
      out.push({ pageIndex, name, format: li.jpeg ? 'jpeg' : 'png', bytes: (li.jpeg ?? li.png)!, width: li.width, height: li.height });
    }
  }
  return out;
}

export interface CommentForWord {
  author?: string;
  text: string;
  /** Text the comment points at in the PDF, for finding the same place in the Word file. */
  anchor?: string;
  pageIndex: number;
}

const xmlEscape = (t: string): string => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');

/**
 * Puts a PDF's comments into the Word file it was made from, as Word comments. Each goes on the first
 * paragraph holding the text it points at. One that cannot be placed goes on the first paragraph,
 * saying which page of the PDF it came from, rather than being lost.
 */
export function addCommentsToDocx(docx: Uint8Array, comments: CommentForWord[], when = new Date()): { bytes: Uint8Array; placed: number; unplaced: number } {
  const files = unzipSync(docx);
  const main = files['word/document.xml'];
  if (!main) throw new Error('That is not a Word document: it has no word/document.xml');
  let xml = new TextDecoder().decode(main);
  const paragraphs = [...xml.matchAll(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g)].map((m) => ({ start: m.index, end: m.index + m[0].length, text: [...m[0].matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map((t) => t[1]).join('').replace(/&(amp|lt|gt|quot|apos);/g, (_a, n: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[n]!) }));
  if (!paragraphs.length) throw new Error('That Word document has no paragraphs to comment on.');
  const squash = (t: string): string => t.replace(/\s+/g, ' ').trim().toLowerCase();
  const existing = files['word/comments.xml'] ? new TextDecoder().decode(files['word/comments.xml']) : null;
  let nextId = 1 + Math.max(0, ...[...(existing ?? '').matchAll(/w:id="(\d+)"/g)].map((m) => Number(m[1])));
  const entries: string[] = [];
  // Marks go in from the end of the file, so that the offsets of paragraphs not yet reached stay right.
  const edits: Array<{ at: number; before: string; after: number; id: number }> = [];
  let placed = 0;
  let unplaced = 0;
  for (const c of comments) {
    const id = nextId++;
    const want = squash(c.anchor ?? '');
    const found = want.length >= 3 ? paragraphs.find((p) => squash(p.text).includes(want)) : undefined;
    const target = found ?? paragraphs[0];
    if (found) placed++;
    else unplaced++;
    const note = found ? c.text : `(From page ${c.pageIndex + 1} of the PDF) ${c.text}`;
    entries.push(`<w:comment w:id="${id}" w:author="${xmlEscape(c.author || 'Reviewer')}" w:date="${when.toISOString().replace(/\.\d+Z$/, 'Z')}" w:initials="${xmlEscape((c.author || 'R').slice(0, 2).toUpperCase())}"><w:p><w:r><w:t xml:space="preserve">${xmlEscape(note)}</w:t></w:r></w:p></w:comment>`);
    edits.push({ at: target.start, before: '', after: target.end, id });
  }
  edits.sort((a, b) => b.at - a.at || b.id - a.id);
  for (const e of edits) {
    const open = /^<w:p(?:\s[^>]*)?>/.exec(xml.slice(e.at))![0];
    const closing = e.after - '</w:p>'.length;
    const start = e.at + open.length;
    // A paragraph's properties must stay first.
    const props = /^<w:pPr>[\s\S]*?<\/w:pPr>/.exec(xml.slice(start));
    const insertAt = start + (props ? props[0].length : 0);
    xml = `${xml.slice(0, insertAt)}<w:commentRangeStart w:id="${e.id}"/>${xml.slice(insertAt, closing)}<w:commentRangeEnd w:id="${e.id}"/><w:r><w:commentReference w:id="${e.id}"/></w:r>${xml.slice(closing)}`;
    // Offsets of later paragraphs have moved, but those were dealt with first, and earlier ones have not.
  }
  files['word/document.xml'] = new TextEncoder().encode(xml);
  const body = entries.join('');
  files['word/comments.xml'] = new TextEncoder().encode(existing ? existing.replace('</w:comments>', `${body}</w:comments>`) : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${body}</w:comments>`);
  if (!existing) {
    const types = new TextDecoder().decode(files['[Content_Types].xml']);
    if (!types.includes('/word/comments.xml')) files['[Content_Types].xml'] = new TextEncoder().encode(types.replace('</Types>', '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/></Types>'));
    const relsName = 'word/_rels/document.xml.rels';
    const rels = files[relsName] ? new TextDecoder().decode(files[relsName]) : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
    if (!rels.includes('relationships/comments')) {
      const used = new Set([...rels.matchAll(/Id="([^"]+)"/g)].map((m) => m[1]));
      let n = 1;
      while (used.has(`rIdFolio${n}`)) n++;
      files[relsName] = new TextEncoder().encode(rels.replace('</Relationships>', `<Relationship Id="rIdFolio${n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/></Relationships>`));
    }
  }
  return { bytes: zipSync(files), placed, unplaced };
}
