import { PdfDocument } from '../document';
import { FontHandle, fontsOf } from '../fonts/embed';
import { Matrix, Rect, rotateDeg, mul, translate, scale } from '../geometry';
import { imageXObjectFromFile } from '../images/xobject';
import { N, PdfDict, PdfName, PdfObject, PdfRef, PdfStream, Str, formatNumber as fmt } from '../objects';
import { ContentOp, parseContentStream, serializeContent } from '../content/parser';
import { pagesOf } from '../pages';
import { colorOp, hexString } from '../annots/appearance';
import { newStream } from '../filters';
import { parsePageRange } from '../assemble';
import { pageLabels } from '../nav';
import { importPages } from '../assemble';

/** Adds a font to a page's resources and returns its resource name. */
export function addFontResource(doc: PdfDocument, page: PdfDict, font: FontHandle): string {
  const res = pagesOf(doc).resources(page);
  let fonts = doc.dictOf(res.get('Font'));
  if (!fonts) {
    fonts = new PdfDict();
    res.set('Font', fonts);
  }
  for (const [k, v] of fonts.map) if (v instanceof PdfRef && v.num === font.ref.num) return k;
  let i = fonts.size;
  let name = `FolioF${i}`;
  while (fonts.has(name)) name = `FolioF${++i}`;
  fonts.set(name, font.ref);
  return name;
}

export function addXObjectResource(doc: PdfDocument, page: PdfDict, ref: PdfRef, prefix = 'FolioX'): string {
  const res = pagesOf(doc).resources(page);
  let xo = doc.dictOf(res.get('XObject'));
  if (!xo) {
    xo = new PdfDict();
    res.set('XObject', xo);
  }
  for (const [k, v] of xo.map) if (v instanceof PdfRef && v.num === ref.num) return k;
  let i = xo.size;
  let name = `${prefix}${i}`;
  while (xo.has(name)) name = `${prefix}${++i}`;
  xo.set(name, ref);
  return name;
}

export function addExtGState(doc: PdfDocument, page: PdfDict, gs: Record<string, number | string>): string {
  const res = pagesOf(doc).resources(page);
  let d = doc.dictOf(res.get('ExtGState'));
  if (!d) {
    d = new PdfDict();
    res.set('ExtGState', d);
  }
  let i = d.size;
  let name = `FolioGS${i}`;
  while (d.has(name)) name = `FolioGS${++i}`;
  const g = new PdfDict({ Type: N('ExtGState') });
  for (const [k, v] of Object.entries(gs)) g.set(k, typeof v === 'string' ? N(v) : v);
  d.set(name, g);
  return name;
}

function addOcgProperty(doc: PdfDocument, page: PdfDict, ocg: PdfRef): string {
  const res = pagesOf(doc).resources(page);
  let d = doc.dictOf(res.get('Properties'));
  if (!d) {
    d = new PdfDict();
    res.set('Properties', d);
  }
  for (const [k, v] of d.map) if (v instanceof PdfRef && v.num === ocg.num) return k;
  const name = `FolioOC${d.size}`;
  d.set(name, ocg);
  return name;
}

export type Anchor = 'top-left' | 'top-center' | 'top-right' | 'center-left' | 'center' | 'center-right' | 'bottom-left' | 'bottom-center' | 'bottom-right';

export interface PlacementOptions {
  anchor?: Anchor;
  offsetX?: number;
  offsetY?: number;
  /** Degrees counter-clockwise, around the anchor point. */
  rotation?: number;
  opacity?: number;
  /** Scale relative to the page width (0-1), for images and form pages. */
  relativeScale?: number;
  scale?: number;
  behind?: boolean;
  /** Tag as a pagination artifact so assistive technology skips it. */
  artifact?: 'Watermark' | 'Header' | 'Footer' | 'Background';
  layer?: PdfRef;
  showOnPrint?: boolean;
  showOnScreen?: boolean;
}

export interface TextStampOptions extends PlacementOptions {
  text: string;
  fontFamily?: string;
  fontSize?: number;
  color?: number[];
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  /** Stroke outlined text instead of filling. */
  outline?: boolean;
  lineHeight?: number;
  align?: 'left' | 'center' | 'right';
}

function anchorPoint(page: Rect, anchor: Anchor, ox: number, oy: number): [number, number] {
  const [v, h] = anchor === 'center' ? ['center', 'center'] : anchor.split('-');
  const x = h === 'left' ? page.x0 + ox : h === 'right' ? page.x1 - ox : (page.x0 + page.x1) / 2 + ox;
  const y = v === 'top' ? page.y1 - oy : v === 'bottom' ? page.y0 + oy : (page.y0 + page.y1) / 2 + oy;
  return [x, y];
}

function anchorAlign(anchor: Anchor): [number, number] {
  const [v, h] = anchor === 'center' ? ['center', 'center'] : anchor.split('-');
  return [h === 'left' ? 0 : h === 'right' ? -1 : -0.5, v === 'top' ? -1 : v === 'bottom' ? 0 : -0.5];
}

function wrapMarked(doc: PdfDocument, page: PdfDict, body: string, o: PlacementOptions): string {
  let s = body;
  if (o.artifact) {
    const sub = o.artifact === 'Background' ? undefined : o.artifact;
    const type = o.artifact === 'Background' ? 'Background' : 'Pagination';
    const attrs = `/Type /${type}${sub ? ` /Subtype /${sub}` : ''}`;
    s = `/Artifact <<${attrs}>> BDC\n${s}EMC\n`;
  }
  if (o.layer) {
    const prop = addOcgProperty(doc, page, o.layer);
    s = `/OC /${prop} BDC\n${s}EMC\n`;
  }
  return s;
}

/** Text overlays: free placement with rotation, opacity and layering. */
export function stampText(doc: PdfDocument, pageIndex: number, o: TextStampOptions): void {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const crop = tree.cropBox(page);
  const rot = tree.rotation(page);
  const font = fontsOf(doc).forText(o.fontFamily ?? 'Helvetica', o.text, { bold: o.bold, italic: o.italic });
  const resName = addFontResource(doc, page, font);
  const size = o.fontSize ?? 12;
  const lines = o.text.split(/\r?\n/);
  const lh = o.lineHeight ?? size * 1.2;
  const widths = lines.map((l) => font.widthOf(l, size));
  const blockW = Math.max(...widths, 0);
  const blockH = lh * lines.length;
  const anchor = o.anchor ?? 'center';
  const view = displayFrame(crop, rot);
  const [ax, ay] = anchorPoint(view.rect, anchor, o.offsetX ?? 0, o.offsetY ?? 0);
  const [fx, fy] = anchorAlign(anchor);
  // The block's origin is its lower-left corner in display space, before rotation around the anchor.
  const m: Matrix = mul(mul(translate(fx * blockW, fy * blockH), rotateDeg(o.rotation ?? 0)), mul(translate(ax, ay), view.toPage));
  let body = 'q\n';
  if (o.opacity !== undefined && o.opacity < 1) body += `/${addExtGState(doc, page, { ca: o.opacity, CA: o.opacity })} gs\n`;
  body += `${m.map(fmt).join(' ')} cm\nBT\n/${resName} ${fmt(size)} Tf\n`;
  const color = o.color ?? [0];
  if (o.outline) body += `1 Tr\n${colorOp(color, true)}0.5 w\n`;
  else body += colorOp(color, false);
  lines.forEach((line, i) => {
    const w = widths[i];
    const align = o.align ?? (fx === 0 ? 'left' : fx === -1 ? 'right' : 'center');
    const dx = align === 'center' ? (blockW - w) / 2 : align === 'right' ? blockW - w : 0;
    const dy = blockH - (i + 1) * lh + (lh - size) * 0.5 + size * 0.2;
    if (line) body += `1 0 0 1 ${fmt(dx)} ${fmt(dy)} Tm\n${hexString(font.encodeString(line))} Tj\n`;
  });
  body += 'ET\n';
  if (o.underline) {
    lines.forEach((_, i) => {
      const w = widths[i];
      const align = o.align ?? (fx === 0 ? 'left' : fx === -1 ? 'right' : 'center');
      const dx = align === 'center' ? (blockW - w) / 2 : align === 'right' ? blockW - w : 0;
      const dy = blockH - (i + 1) * lh + (lh - size) * 0.5 + size * 0.2 - size * 0.12;
      body += `${colorOp(color, true)}${fmt(Math.max(0.4, size * 0.06))} w\n${fmt(dx)} ${fmt(dy)} m ${fmt(dx + w)} ${fmt(dy)} l S\n`;
    });
  }
  body += 'Q\n';
  tree.addContent(page, new TextEncoder().encode(wrapMarked(doc, page, body, o)), o.behind ? 'under' : 'over');
}

/** Maps display-space (rotation applied) coordinates back to default user space. */
function displayFrame(crop: Rect, rot: number): { rect: Rect; toPage: Matrix } {
  const w = crop.x1 - crop.x0;
  const h = crop.y1 - crop.y0;
  switch (rot) {
    case 90:
      return { rect: { x0: 0, y0: 0, x1: h, y1: w }, toPage: [0, 1, -1, 0, crop.x1, crop.y0] };
    case 180:
      return { rect: { x0: 0, y0: 0, x1: w, y1: h }, toPage: [-1, 0, 0, -1, crop.x1, crop.y1] };
    case 270:
      return { rect: { x0: 0, y0: 0, x1: h, y1: w }, toPage: [0, -1, 1, 0, crop.x0, crop.y1] };
    default:
      return { rect: { x0: 0, y0: 0, x1: w, y1: h }, toPage: [1, 0, 0, 1, crop.x0, crop.y0] };
  }
}

export interface ImageStampOptions extends PlacementOptions {
  image: Uint8Array;
  width?: number;
  height?: number;
}

export function stampImage(doc: PdfDocument, pageIndex: number, o: ImageStampOptions): void {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const crop = tree.cropBox(page);
  const view = displayFrame(crop, tree.rotation(page));
  const img = imageXObjectFromFile(doc, o.image);
  const aspect = img.width / img.height;
  let w = o.width ?? (o.relativeScale ? (view.rect.x1 - view.rect.x0) * o.relativeScale : img.width * (o.scale ?? 1) * (72 / (img.dpiX ?? 96)));
  let h = o.height ?? w / aspect;
  if (o.width && !o.height) h = w / aspect;
  if (o.height && !o.width) w = h * aspect;
  placeXObject(doc, pageIndex, img.ref, w, h, o, view);
}

function placeXObject(doc: PdfDocument, pageIndex: number, ref: PdfRef, w: number, h: number, o: PlacementOptions, view: { rect: Rect; toPage: Matrix }, isForm = false, formBox?: Rect): void {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const name = addXObjectResource(doc, page, ref);
  const anchor = o.anchor ?? 'center';
  const [ax, ay] = anchorPoint(view.rect, anchor, o.offsetX ?? 0, o.offsetY ?? 0);
  const [fx, fy] = anchorAlign(anchor);
  let inner: Matrix;
  if (isForm && formBox) {
    const sx = w / (formBox.x1 - formBox.x0);
    const sy = h / (formBox.y1 - formBox.y0);
    inner = mul(translate(-formBox.x0, -formBox.y0), scale(sx, sy));
  } else inner = scale(w, h);
  const m: Matrix = mul(mul(mul(inner, translate(fx * w, fy * h)), rotateDeg(o.rotation ?? 0)), mul(translate(ax, ay), view.toPage));
  let body = 'q\n';
  if (o.opacity !== undefined && o.opacity < 1) body += `/${addExtGState(doc, page, { ca: o.opacity, CA: o.opacity })} gs\n`;
  body += `${m.map(fmt).join(' ')} cm\n/${name} Do\nQ\n`;
  tree.addContent(page, new TextEncoder().encode(wrapMarked(doc, page, body, o)), o.behind ? 'under' : 'over');
}

/** Turns a page of another document into a reusable form XObject (used for PDF watermarks and backgrounds). */
export function pageAsForm(doc: PdfDocument, src: PdfDocument, srcIndex: number): { ref: PdfRef; box: Rect } {
  const srcTree = pagesOf(src);
  const srcPage = srcTree.page(srcIndex).dict;
  const tmp = importPages(doc, src, [srcIndex], { keepAnnotations: false });
  const copied = tmp.pages[0];
  const tree = pagesOf(doc);
  const crop = srcTree.cropBox(srcPage);
  const content = tree.contentBytes(copied.dict);
  const res = doc.dictOf(copied.dict.get('Resources')) ?? new PdfDict();
  const form = newStream(content, new PdfDict({ Type: N('XObject'), Subtype: N('Form'), BBox: [crop.x0, crop.y0, crop.x1, crop.y1], Resources: res }));
  const ref = doc.alloc(form);
  const pages = tree.list().filter((p) => p.ref.num !== copied.ref.num);
  tree.rebuild(pages);
  return { ref, box: crop };
}

export interface PdfStampOptions extends PlacementOptions {
  source: PdfDocument;
  sourcePage?: number;
}

function stampPdf(doc: PdfDocument, pageIndex: number, form: { ref: PdfRef; box: Rect }, o: PlacementOptions): void {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const view = displayFrame(tree.cropBox(page), tree.rotation(page));
  const bw = form.box.x1 - form.box.x0;
  const bh = form.box.y1 - form.box.y0;
  const s = o.relativeScale ? ((view.rect.x1 - view.rect.x0) * o.relativeScale) / bw : (o.scale ?? 1);
  placeXObject(doc, pageIndex, form.ref, bw * s, bh * s, o, view, true, form.box);
}

// ------------------------------------------------------------------ watermark

export interface WatermarkOptions {
  text?: string;
  image?: Uint8Array;
  pdf?: { bytes: Uint8Array; page?: number; password?: string };
  fontFamily?: string;
  fontSize?: number;
  /** Auto scale: fraction of page width, when no explicit size is given. */
  relativeScale?: number;
  color?: number[];
  opacity?: number;
  rotation?: number;
  anchor?: Anchor;
  offsetX?: number;
  offsetY?: number;
  behind?: boolean;
  pages?: string | number[];
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  /** Repeating tiled watermark. */
  tile?: { spacingX: number; spacingY: number };
  dontPrint?: boolean;
  dontView?: boolean;
}

const pageList = (doc: PdfDocument, p: string | number[] | undefined): number[] => {
  const n = pagesOf(doc).count;
  if (!p) return Array.from({ length: n }, (_, i) => i);
  return typeof p === 'string' ? parsePageRange(p, n) : p;
};

export function addWatermark(doc: PdfDocument, o: WatermarkOptions): void {
  const pages = pageList(doc, o.pages);
  const place: PlacementOptions = {
    anchor: o.anchor ?? 'center',
    offsetX: o.offsetX,
    offsetY: o.offsetY,
    rotation: o.rotation ?? (o.text ? 45 : 0),
    opacity: o.opacity ?? 0.5,
    behind: o.behind,
    artifact: 'Watermark',
    relativeScale: o.relativeScale,
  };
  let layer: PdfRef | undefined;
  if (o.dontPrint || o.dontView) layer = watermarkLayer(doc, o);
  if (layer) place.layer = layer;
  const pdfForm = o.pdf ? pageAsForm(doc, PdfDocument.load(o.pdf.bytes, { password: o.pdf.password }), o.pdf.page ?? 0) : null;
  for (const i of pages) {
    const page = pagesOf(doc).page(i).dict;
    const view = displayFrame(pagesOf(doc).cropBox(page), pagesOf(doc).rotation(page));
    const positions: Array<{ x: number; y: number }> = [];
    if (o.tile) {
      const W = view.rect.x1;
      const H = view.rect.y1;
      for (let y = o.tile.spacingY / 2 - H / 2; y < H / 2 + o.tile.spacingY; y += o.tile.spacingY) {
        for (let x = o.tile.spacingX / 2 - W / 2; x < W / 2 + o.tile.spacingX; x += o.tile.spacingX) positions.push({ x, y });
      }
    } else positions.push({ x: o.offsetX ?? 0, y: o.offsetY ?? 0 });
    for (const pos of positions) {
      const placed = { ...place, offsetX: pos.x, offsetY: pos.y };
      if (o.text) {
        let size = o.fontSize;
        if (!size) {
          const font = fontsOf(doc).forText(o.fontFamily ?? 'Helvetica', o.text, { bold: o.bold, italic: o.italic });
          const target = (view.rect.x1 - view.rect.x0) * (o.relativeScale ?? 0.6);
          size = (target / Math.max(1, font.widthOf(o.text, 100))) * 100;
        }
        stampText(doc, i, { ...placed, text: o.text, fontFamily: o.fontFamily, fontSize: size, color: o.color ?? [0.6, 0.6, 0.6], bold: o.bold, italic: o.italic, underline: o.underline });
      } else if (o.image) {
        stampImage(doc, i, { ...placed, image: o.image, relativeScale: o.relativeScale ?? 0.5 });
      } else if (pdfForm) {
        stampPdf(doc, i, pdfForm, placed);
      }
    }
  }
}

function watermarkLayer(doc: PdfDocument, o: WatermarkOptions): PdfRef {
  const g = new PdfDict({ Type: N('OCG'), Name: Str('Watermark') });
  const usage = new PdfDict();
  if (o.dontPrint) usage.set('Print', new PdfDict({ PrintState: N('OFF') }));
  if (o.dontView) usage.set('View', new PdfDict({ ViewState: N('OFF') }));
  g.set('Usage', usage);
  const ref = doc.alloc(g);
  let oc = doc.dictOf(doc.catalog.get('OCProperties'));
  if (!oc) {
    oc = new PdfDict({ OCGs: [], D: new PdfDict({ Order: [] }) });
    doc.catalog.set('OCProperties', doc.alloc(oc));
  }
  const ocgs = doc.arrayOf(oc.get('OCGs')) ?? [];
  ocgs.push(ref);
  oc.set('OCGs', ocgs);
  const d = doc.dictOf(oc.get('D'))!;
  const events = o.dontPrint ? 'Print' : 'View';
  d.set('AS', [new PdfDict({ Event: N(events), Category: [N(events)], OCGs: [ref] })]);
  return ref;
}

// ------------------------------------------------------------------ background

export interface BackgroundOptions {
  color?: number[];
  image?: Uint8Array;
  pdf?: { bytes: Uint8Array; page?: number; password?: string };
  opacity?: number;
  relativeScale?: number;
  rotation?: number;
  pages?: string | number[];
}

export function addBackground(doc: PdfDocument, o: BackgroundOptions): void {
  const pages = pageList(doc, o.pages);
  const tree = pagesOf(doc);
  const form = o.pdf ? pageAsForm(doc, PdfDocument.load(o.pdf.bytes, { password: o.pdf.password }), o.pdf.page ?? 0) : null;
  for (const i of pages) {
    const page = tree.page(i).dict;
    if (o.color) {
      const crop = tree.cropBox(page);
      let body = 'q\n';
      if (o.opacity !== undefined && o.opacity < 1) body += `/${addExtGState(doc, page, { ca: o.opacity })} gs\n`;
      body += `${colorOp(o.color, false)}${fmt(crop.x0)} ${fmt(crop.y0)} ${fmt(crop.x1 - crop.x0)} ${fmt(crop.y1 - crop.y0)} re f\nQ\n`;
      tree.addContent(page, new TextEncoder().encode(`/Artifact <</Type /Background>> BDC\n${body}EMC\n`), 'under');
    } else if (o.image) {
      stampImage(doc, i, { image: o.image, relativeScale: o.relativeScale ?? 1, opacity: o.opacity, rotation: o.rotation, behind: true, artifact: 'Background' });
    } else if (form) {
      stampPdf(doc, i, form, { relativeScale: o.relativeScale ?? 1, opacity: o.opacity, rotation: o.rotation, behind: true, artifact: 'Background' });
    }
  }
}

// ------------------------------------------------------------------ headers, footers and page numbers

export interface HeaderFooterOptions {
  topLeft?: string;
  topCenter?: string;
  topRight?: string;
  bottomLeft?: string;
  bottomCenter?: string;
  bottomRight?: string;
  fontFamily?: string;
  fontSize?: number;
  color?: number[];
  underline?: boolean;
  marginTop?: number;
  marginBottom?: number;
  marginLeft?: number;
  marginRight?: number;
  pages?: string | number[];
  /** Number shown on the first page in the range. */
  startNumber?: number;
  /** Shrinks page content so the text cannot overlap it. */
  shrinkContent?: boolean;
  date?: Date;
  fileName?: string;
  /** An independent sequence for selected pages, substituted for <<number>>. */
  numbering?: PageNumberOptions;
}

/**
 * Placeholder syntax: <<page>>, <<pages>>, <<label>>, <<date>>, <<date:yyyy-mm-dd>>, <<file>>, <<number>>.
 */
export function expandTokens(tpl: string, ctx: { page: number; pages: number; label: string; date: Date; file: string; number: string }): string {
  return tpl.replace(/<<(\w+)(?::([^>]+))?>>/g, (m, key: string, fmtStr?: string) => {
    switch (key.toLowerCase()) {
      case 'page':
        return String(ctx.page);
      case 'pages':
        return String(ctx.pages);
      case 'label':
        return ctx.label;
      case 'file':
        return ctx.file;
      case 'number':
        return ctx.number;
      case 'date':
        return formatDate(ctx.date, fmtStr ?? 'mm/dd/yyyy');
      default:
        return m;
    }
  });
}

export function formatDate(d: Date, f: string): string {
  const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return f
    .replace(/yyyy/g, String(d.getFullYear()))
    .replace(/yy/g, String(d.getFullYear()).slice(-2))
    .replace(/mmmm/g, MONTHS[d.getMonth()])
    .replace(/mmm/g, MONTHS[d.getMonth()].slice(0, 3))
    .replace(/mm/g, pad(d.getMonth() + 1))
    .replace(/dd/g, pad(d.getDate()))
    .replace(/HH/g, pad(d.getHours()))
    .replace(/MM/g, pad(d.getMinutes()));
}

export interface PageNumberOptions {
  prefix?: string;
  suffix?: string;
  digits?: number;
  start?: number;
  position?: 'topLeft' | 'topCenter' | 'topRight' | 'bottomLeft' | 'bottomCenter' | 'bottomRight';
  pages?: string | number[];
}

export function formatPageNumber(n: number, options: PageNumberOptions): string {
  const digits = options.digits ?? 1;
  if (!Number.isInteger(digits) || digits < 1 || digits > 15) throw new RangeError('Use between 1 and 15 digits');
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('Use a non-negative whole page number');
  return (options.prefix ?? '') + String(n).padStart(digits, '0') + (options.suffix ?? '');
}

export function addPageNumbers(doc: PdfDocument, options: PageNumberOptions): { lastNumber?: number } {
  return addHeaderFooter(doc, { [options.position ?? 'bottomCenter']: '<<number>>', numbering: options, pages: options.pages });
}

export function addHeaderFooter(doc: PdfDocument, o: HeaderFooterOptions): { lastNumber?: number } {
  const pages = pageList(doc, o.pages);
  const tree = pagesOf(doc);
  const labels = pageLabels(doc);
  const total = tree.count;
  const date = o.date ?? new Date();
  const mT = o.marginTop ?? 36;
  const mB = o.marginBottom ?? 36;
  const mL = o.marginLeft ?? 72;
  const mR = o.marginRight ?? 72;
  const size = o.fontSize ?? 10;
  const start = o.numbering?.start ?? 1;
  pages.forEach((i, seq) => {
    if (o.shrinkContent) shrinkPage(doc, i, mT + size * 1.5, mB + size * 1.5);
    const ctx = {
      page: o.startNumber === undefined ? i + 1 : o.startNumber + seq,
      pages: total,
      label: labels[i] ?? String(i + 1),
      date,
      file: o.fileName ?? '',
      number: formatPageNumber(start + seq, o.numbering ?? {}),
    };
    const slots: Array<[string | undefined, Anchor, number, number, 'Header' | 'Footer']> = [
      [o.topLeft, 'top-left', mL, mT, 'Header'],
      [o.topCenter, 'top-center', 0, mT, 'Header'],
      [o.topRight, 'top-right', mR, mT, 'Header'],
      [o.bottomLeft, 'bottom-left', mL, mB, 'Footer'],
      [o.bottomCenter, 'bottom-center', 0, mB, 'Footer'],
      [o.bottomRight, 'bottom-right', mR, mB, 'Footer'],
    ];
    for (const [tpl, anchor, ox, oy, kind] of slots) {
      if (!tpl) continue;
      stampText(doc, i, {
        text: expandTokens(tpl, ctx),
        fontFamily: o.fontFamily,
        fontSize: size,
        color: o.color,
        underline: o.underline,
        anchor,
        offsetX: ox,
        offsetY: oy,
        artifact: kind,
      });
    }
  });
  return { lastNumber: o.numbering && pages.length ? start + pages.length - 1 : undefined };
}

/** Scale around the visible page, including the fields, comments and links sitting above it. */
function scalePage(doc: PdfDocument, page: PdfDict, s: number, dx: number, dy: number): void {
  const box = pagesOf(doc).cropBox(page);
  const contents = page.get('Contents');
  if (contents) {
    // Keep source streams intact. The clip prevents material outside the old crop from appearing in new margins.
    const clip = [box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0].map(fmt).join(' ');
    const before = `q ${fmt(s)} 0 0 ${fmt(s)} ${fmt(dx)} ${fmt(dy)} cm ${clip} re W n\n`;
    const wrap = (text: string) => doc.alloc(newStream(new TextEncoder().encode(text), undefined, { compress: false }));
    page.set('Contents', [wrap(before), ...(doc.arrayOf(contents) ?? [contents]), wrap('\nQ\n')]);
  }
  const moved = (list: PdfObject[]) => list.map((v, k) => doc.numberOf(v, 0) * s + (k % 2 ? dy : dx));
  for (const a of doc.arrayOf(page.get('Annots')) ?? []) {
    const d = doc.dictOf(a);
    if (!d) continue;
    for (const key of ['Rect', 'QuadPoints', 'Vertices', 'L', 'CL']) {
      const list = doc.arrayOf(d.get(key));
      if (list?.length && list.length % 2 === 0) d.set(key, moved(list));
    }
    const ink = doc.arrayOf(d.get('InkList'));
    if (ink) d.set('InkList', ink.map((path) => moved(doc.arrayOf(path) ?? [])));
    const insets = doc.arrayOf(d.get('RD'));
    if (insets?.length === 4) d.set('RD', insets.map((v) => doc.numberOf(v, 0) * s));
  }
}

/** Fit the visible part of each page to new paper, preserving its orientation and aspect ratio. */
export function resizePages(doc: PdfDocument, pages: number[], size: [number, number]): void {
  if (!size.every((v) => Number.isFinite(v) && v > 0)) throw new RangeError('Use a positive page width and height');
  const tree = pagesOf(doc);
  for (const i of new Set(pages)) {
    const page = tree.page(i).dict;
    const box = tree.cropBox(page);
    const w = box.x1 - box.x0;
    const h = box.y1 - box.y0;
    const [tw, th] = (w > h) === (size[0] > size[1]) ? size : [size[1], size[0]];
    const s = Math.min(tw / w, th / h);
    scalePage(doc, page, s, (tw - w * s) / 2 - box.x0 * s, (th - h * s) / 2 - box.y0 * s);
    page.set('MediaBox', [0, 0, tw, th]);
    page.set('CropBox', [0, 0, tw, th]);
    // The target size is specified in points, independent of the source unit and production boxes.
    for (const key of ['UserUnit', 'BleedBox', 'TrimBox', 'ArtBox']) page.delete(key);
  }
}

/** Scales a page's existing content to leave room in the displayed top and bottom margins. */
export function shrinkPage(doc: PdfDocument, pageIndex: number, top: number, bottom: number): void {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const crop = tree.cropBox(page);
  const h = crop.y1 - crop.y0;
  const w = crop.x1 - crop.x0;
  const rot = tree.rotation(page);
  const height = rot % 180 ? w : h;
  if (!(top >= 0 && bottom >= 0 && top + bottom < height)) throw new RangeError('Margins must leave room on the page');
  const s = 1 - (top + bottom) / height;
  const left = rot === 90 ? top : rot === 270 ? bottom : w * (1 - s) / 2;
  const low = rot === 0 ? bottom : rot === 180 ? top : h * (1 - s) / 2;
  scalePage(doc, page, s, left + crop.x0 * (1 - s), low + crop.y0 * (1 - s));
}

// ------------------------------------------------------------------ page imposition (Print n-up, booklets, poster, crop to content)

export interface NUpOptions {
  columns: number;
  rows: number;
  pageSize?: [number, number];
  margin?: number;
  gutter?: number;
  border?: boolean;
  /** Reading order: z = across then down; n = down then across. */
  order?: 'z' | 'n';
}

/** Combines pages into an N-up document. Source pages become form XObjects. */
export function nUp(src: PdfDocument, o: NUpOptions): PdfDocument {
  if (![o.columns, o.rows].every((v) => Number.isSafeInteger(v) && v > 0)) throw new RangeError('Use whole numbers of rows and columns greater than zero');
  const out = PdfDocument.create(src.report.pdfVersion);
  const srcTree = pagesOf(src);
  const n = srcTree.count;
  const per = o.columns * o.rows;
  const forms = Array.from({ length: n }, (_, i) => {
    const form = pageAsForm(out, src, i);
    const rot = srcTree.rotation(srcTree.page(i).dict);
    return { ...form, rot };
  });
  const first = srcTree.displaySize(srcTree.page(0).dict);
  const [W, H] = o.pageSize ?? [first.width, first.height];
  const margin = o.margin ?? 18;
  const gutter = o.gutter ?? 9;
  const cellW = (W - margin * 2 - gutter * (o.columns - 1)) / o.columns;
  const cellH = (H - margin * 2 - gutter * (o.rows - 1)) / o.rows;
  if (!(margin >= 0 && gutter >= 0 && cellW > 0 && cellH > 0)) throw new RangeError('Use non-negative margins and gutters that leave room for each page');
  const tree = pagesOf(out);
  for (let start = 0; start < n; start += per) {
    const page = tree.addPage([W, H]);
    let body = '';
    for (let k = 0; k < per && start + k < n; k++) {
      const col = o.order === 'n' ? Math.floor(k / o.rows) : k % o.columns;
      const row = o.order === 'n' ? k % o.rows : Math.floor(k / o.columns);
      const f = forms[start + k];
      const name = addXObjectResource(out, page.dict, f.ref, 'P');
      const bw = f.box.x1 - f.box.x0;
      const bh = f.box.y1 - f.box.y0;
      const swapped = f.rot % 180 !== 0;
      const dw = swapped ? bh : bw;
      const dh = swapped ? bw : bh;
      const s = Math.min(cellW / dw, cellH / dh);
      const cx = margin + col * (cellW + gutter) + cellW / 2;
      const cy = H - margin - row * (cellH + gutter) - cellH / 2;
      const base: Matrix = mul(translate(-f.box.x0 - bw / 2, -f.box.y0 - bh / 2), mul(rotateDeg(-f.rot), mul(scale(s), translate(cx, cy))));
      body += `q ${base.map(fmt).join(' ')} cm /${name} Do Q\n`;
      if (o.border) body += `0.5 w 0.6 G ${fmt(cx - (dw * s) / 2)} ${fmt(cy - (dh * s) / 2)} ${fmt(dw * s)} ${fmt(dh * s)} re S\n`;
    }
    tree.setContentBytes(page.dict, new TextEncoder().encode(body));
  }
  return out;
}

/** Saddle-stitch booklet: reorders and imposes pages two-up in printer spreads. */
export function booklet(src: PdfDocument, o: { pageSize?: [number, number]; rightToLeft?: boolean } = {}): PdfDocument {
  const srcTree = pagesOf(src);
  const n = srcTree.count;
  const sheets = Math.ceil(n / 4);
  const total = sheets * 4;
  const out = PdfDocument.create(src.report.pdfVersion);
  const forms = Array.from({ length: n }, (_, i) => pageAsForm(out, src, i));
  const first = srcTree.displaySize(srcTree.page(0).dict);
  const [W, H] = o.pageSize ?? [first.width * 2, first.height];
  const tree = pagesOf(out);
  const place = (page: PdfDict, idx: number, left: boolean): string => {
    if (idx >= n) return '';
    const f = forms[idx];
    const name = addXObjectResource(out, page, f.ref, 'P');
    const bw = f.box.x1 - f.box.x0;
    const bh = f.box.y1 - f.box.y0;
    const cell = W / 2;
    const s = Math.min(cell / bw, H / bh);
    const x = (left ? 0 : cell) + (cell - bw * s) / 2 - f.box.x0 * s;
    const y = (H - bh * s) / 2 - f.box.y0 * s;
    return `q ${fmt(s)} 0 0 ${fmt(s)} ${fmt(x)} ${fmt(y)} cm /${name} Do Q\n`;
  };
  for (let s = 0; s < sheets; s++) {
    const a = total - 1 - s * 2;
    const b = s * 2;
    const c = s * 2 + 1;
    const d = total - 2 - s * 2;
    const front = tree.addPage([W, H]);
    tree.setContentBytes(front.dict, new TextEncoder().encode(place(front.dict, o.rightToLeft ? b : a, true) + place(front.dict, o.rightToLeft ? a : b, false)));
    const back = tree.addPage([W, H]);
    tree.setContentBytes(back.dict, new TextEncoder().encode(place(back.dict, o.rightToLeft ? d : c, true) + place(back.dict, o.rightToLeft ? c : d, false)));
  }
  return out;
}

export type AddedKind = 'watermark' | 'background' | 'headerFooter';

const ADDED: Record<AddedKind, RegExp> = {
  watermark: /\/Artifact <<\/Type \/Pagination \/Subtype \/Watermark>> BDC/,
  background: /\/Artifact <<\/Type \/Background[^>]*>> BDC/,
  headerFooter: /\/Artifact <<\/Type \/Pagination \/Subtype \/(?:Header|Footer)>> BDC/,
};

/**
 * Takes out watermarks, backgrounds, headers and footers. Each was written as a marked artifact in a
 * content stream of its own, which is what lets it be found again and removed as a unit.
 */
export function removeAddedContent(doc: PdfDocument, kind: AddedKind, pages?: number[]): number {
  const tree = pagesOf(doc);
  let removed = 0;
  for (const i of pages ?? tree.list().map((_, n) => n)) {
    const page = tree.page(i).dict;
    const contents = doc.resolve(page.get('Contents'));
    if (!Array.isArray(contents)) continue;
    const kept = (contents as PdfObject[]).filter((c) => {
      const stream = doc.resolve(c);
      if (!(stream instanceof PdfStream)) return true;
      const start = new TextDecoder('latin1').decode(doc.streamData(stream).subarray(0, 120));
      // A layer can wrap the artifact, so it need not come first.
      const match = /^\s*(?:\/OC \/\S+ BDC\s+)?\/Artifact/.test(start) && ADDED[kind].test(start);
      if (match) removed++;
      return !match;
    });
    if (kept.length !== contents.length) page.set('Contents', kept);
  }
  return removed + removeMarkedContent(doc, kind, pages);
}

/**
 * The same thing, for what other programs added. They mark it too, as the standard describes: as an
 * artifact of the right kind, as a form that labels itself in PieceInfo, or as a watermark annotation.
 * Their marks can sit anywhere in a page's content, among everything else, so here it goes operator by operator.
 */
function removeMarkedContent(doc: PdfDocument, kind: AddedKind, pages?: number[]): number {
  const tree = pagesOf(doc);
  const subtypes: Record<AddedKind, string[]> = { watermark: ['Watermark'], background: ['Background'], headerFooter: ['Header', 'Footer'] };
  const wanted = subtypes[kind];
  let removed = 0;
  for (const i of pages ?? tree.list().map((_, n) => n)) {
    const page = tree.page(i).dict;
    if (kind === 'watermark') {
      const annots = doc.arrayOf(page.get('Annots'));
      if (annots) {
        const kept = annots.filter((a) => doc.nameOf(doc.dictOf(a)?.get('Subtype')) !== 'Watermark');
        if (kept.length !== annots.length) {
          removed += annots.length - kept.length;
          if (kept.length) page.set('Annots', kept);
          else page.delete('Annots');
        }
      }
    }
    const res = doc.dictOf(tree.inherited(page, 'Resources'));
    const properties = doc.dictOf(res?.get('Properties'));
    const xobjects = doc.dictOf(res?.get('XObject'));
    const isMark = (o: ContentOp): boolean => {
      if (o.op !== 'BDC' || !(o.args[0] instanceof PdfName) || o.args[0].name !== 'Artifact') return false;
      const arg = o.args[1];
      const props = arg instanceof PdfName ? doc.dictOf(properties?.get(arg.name)) : doc.dictOf(arg);
      if (!props) return false;
      return wanted.includes(doc.nameOf(props.get('Subtype')) ?? '') || (kind === 'background' && doc.nameOf(props.get('Type')) === 'Background');
    };
    const labelled = (o: ContentOp): boolean => {
      if (o.op !== 'Do' || !(o.args[0] instanceof PdfName)) return false;
      const x = doc.resolve(xobjects?.get(o.args[0].name));
      if (!(x instanceof PdfStream)) return false;
      const compound = doc.dictOf(doc.dictOf(x.dict.get('PieceInfo'))?.get('ADBE_CompoundType'));
      return wanted.includes(doc.nameOf(compound?.get('Private')) ?? '');
    };
    let ops: ContentOp[];
    try {
      ops = parseContentStream(tree.contentBytes(page));
    } catch {
      continue;
    }
    const out: ContentOp[] = [];
    let depth = 0;
    let skipping = 0;
    let changed = false;
    for (const o of ops) {
      if (skipping) {
        if (o.op === 'BDC' || o.op === 'BMC') depth++;
        else if (o.op === 'EMC' && --depth === 0) skipping = 0;
        continue;
      }
      if (isMark(o)) {
        skipping = 1;
        depth = 1;
        removed++;
        changed = true;
        continue;
      }
      if (labelled(o)) {
        removed++;
        changed = true;
        continue;
      }
      out.push(o);
    }
    if (changed) tree.setContentBytes(page, serializeContent(out));
  }
  return removed;
}
