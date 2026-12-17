// What goes on each sheet of paper when printing: the pages chosen, scaled to the paper, several to a sheet, or laid out
// as a booklet to fold. Each sheet is a page of a new document the size of the paper, with the original pages placed on
// it as forms, so everything stays vector and nothing is drawn as a picture here.
import { PdfDocument } from '../document';
import { Matrix, mul, rotateDeg } from '../geometry';
import { pagesOf } from '../pages';
import { addXObjectResource, pageAsForm } from '../edit/stamping';
import { flattenAnnotations } from '../annots/annotations';
import { formatNumber as fmt } from '../objects';

/** What prints of each page: as Acrobat words it, the document, with comments, with stamps only, or the form fields alone. */
export type PrintMarkup = 'document' | 'documentAndMarkups' | 'documentAndStamps' | 'formFieldsOnly';

export interface SheetOptions {
  /** Pages to print, from 0, in order. All when left out. */
  pages?: number[];
  /** Odd or even pages of those chosen, counted as the document numbers them, for printing on both sides by hand. */
  subset?: 'all' | 'odd' | 'even';
  reverse?: boolean;
  /** The paper, width by height in points, portrait. Letter when left out. */
  paper?: [number, number];
  /** Where on the paper the printer can print: left, bottom, right and top margins in points. */
  unprintable?: [number, number, number, number];
  /** Turn each page to suit the paper, or keep them all one way. */
  orientation?: 'auto' | 'portrait' | 'landscape';
  /** Fit pages to the printable area, print them at their actual size, shrink only those too large, or scale by `scale`. */
  sizing?: 'fit' | 'actual' | 'shrink' | 'custom';
  /** Percent, for custom sizing. */
  scale?: number;
  layout?: 'single' | 'multiple' | 'booklet';
  /** For several pages to a sheet. */
  columns?: number;
  rows?: number;
  /** Across then down, down then across, and the same from the right. */
  order?: 'across' | 'down' | 'acrossFromRight' | 'downFromRight';
  /** A thin border round each page on a sheet of several. */
  border?: boolean;
  /** Booklets bind on the left, as for English, or on the right. */
  binding?: 'left' | 'right';
  /** Which sides of a booklet's sheets to print, for printers that cannot print both. */
  sides?: 'both' | 'front' | 'back';
  markup?: PrintMarkup;
}

export interface SheetResult {
  doc: PdfDocument;
  sheets: number;
  /** Booklets want the paper turned over on its short edge. */
  duplexHint?: 'short' | 'long';
  notes: string[];
}

const STAMP_SUBTYPES = new Set(['Stamp']);

/** Puts annotations into the page content as printing asks, so that the sheets carry exactly what prints. */
export function applyPrintMarkup(doc: PdfDocument, markup: PrintMarkup, pages?: number[]): void {
  const tree = pagesOf(doc);
  const indices = pages ?? tree.list().map((_, i) => i);
  if (markup === 'documentAndMarkups') {
    flattenAnnotations(doc, { pages: indices, includeForms: true, forPrint: true });
    return;
  }
  for (const i of indices) {
    const page = tree.page(i).dict;
    const annots = doc.arrayOf(page.get('Annots'));
    if (!annots) continue;
    // Only fields, and stamps where asked, stay to be put on the page.
    const kept = annots.filter((a) => {
      const sub = doc.nameOf(doc.dictOf(a)?.get('Subtype'));
      return sub === 'Widget' || (markup === 'documentAndStamps' && STAMP_SUBTYPES.has(sub ?? ''));
    });
    page.set('Annots', kept);
    if (markup === 'formFieldsOnly') tree.setContentBytes(page, new Uint8Array(0));
  }
  flattenAnnotations(doc, { pages: indices, includeForms: true, forPrint: true });
}

/** The page numbers that print, in the order they print. */
export function printOrder(count: number, o: Pick<SheetOptions, 'pages' | 'subset' | 'reverse'>): number[] {
  let list = o.pages ?? Array.from({ length: count }, (_, i) => i);
  list = list.filter((i) => i >= 0 && i < count);
  if (o.subset === 'odd') list = list.filter((i) => i % 2 === 0);
  else if (o.subset === 'even') list = list.filter((i) => i % 2 === 1);
  if (o.reverse) list = [...list].reverse();
  return list;
}

/** Lays pages out on sheets of paper. The source is not changed. */
export function layoutSheets(source: PdfDocument, o: SheetOptions = {}): SheetResult {
  const notes: string[] = [];
  const srcTree = pagesOf(source);
  const order = printOrder(srcTree.count, o);
  if (!order.length) throw new Error('There are no pages to print in that range.');
  const [paperW, paperH] = o.paper ?? [612, 792];
  const [ml, mb, mr, mt] = o.unprintable ?? [0, 0, 0, 0];
  const out = PdfDocument.create(source.report.pdfVersion);
  const tree = pagesOf(out);
  const forms = new Map<number, { ref: ReturnType<typeof pageAsForm>['ref']; box: ReturnType<typeof pageAsForm>['box']; rot: number }>();
  const formOf = (i: number): { ref: ReturnType<typeof pageAsForm>['ref']; box: ReturnType<typeof pageAsForm>['box']; rot: number } => {
    let f = forms.get(i);
    if (!f) {
      const made = pageAsForm(out, source, i);
      f = { ...made, rot: srcTree.rotation(srcTree.page(i).dict) };
      forms.set(i, f);
    }
    return f;
  };
  /**
   * Places page i in a box on a sheet: turned by its own rotation, then a quarter turn more if that suits the box
   * better (or is asked), scaled as the sizing says, and centered.
   */
  const place = (sheet: ReturnType<typeof tree.addPage>, i: number, box: { x: number; y: number; w: number; h: number }, sizing: SheetOptions['sizing'], turnable: boolean): string => {
    const f = formOf(i);
    const bw = f.box.x1 - f.box.x0;
    const bh = f.box.y1 - f.box.y0;
    let rot = f.rot;
    let dw = rot % 180 ? bh : bw;
    let dh = rot % 180 ? bw : bh;
    const pageLandscape = dw > dh;
    const boxLandscape = box.w > box.h;
    let quarter = false;
    if (turnable) {
      if (o.orientation === 'auto' || o.orientation === undefined) quarter = pageLandscape !== boxLandscape && Math.abs(dw - dh) > 1;
      else quarter = (o.orientation === 'landscape') !== boxLandscape;
    }
    if (quarter) {
      rot = (rot + 90) % 360;
      [dw, dh] = [dh, dw];
    }
    const fit = Math.min(box.w / dw, box.h / dh);
    let s = 1;
    if (sizing === 'fit') s = fit;
    else if (sizing === 'shrink') s = Math.min(1, fit);
    else if (sizing === 'custom') s = Math.max(0.01, (o.scale ?? 100) / 100);
    const name = addXObjectResource(out, sheet.dict, f.ref, 'P');
    const cx = box.x + box.w / 2;
    const cy = box.y + box.h / 2;
    // The page's center to the origin, its rotation (clockwise, as /Rotate turns it), the scale, then to the box's center.
    const m: Matrix = mul([1, 0, 0, 1, -(f.box.x0 + bw / 2), -(f.box.y0 + bh / 2)], mul(rotateDeg(-rot), [s, 0, 0, s, cx, cy]));
    let body = `q ${m.map(fmt).join(' ')} cm /${name} Do Q\n`;
    if (o.border && o.layout === 'multiple') body += `q 0.5 w 0.6 G ${fmt(cx - (dw * s) / 2)} ${fmt(cy - (dh * s) / 2)} ${fmt(dw * s)} ${fmt(dh * s)} re S Q\n`;
    if ((sizing === 'actual' || sizing === 'custom') && (dw * s > box.w + 0.5 || dh * s > box.h + 0.5)) notes.push(`Page ${i + 1} is larger than the paper at this size, so its edges will not print.`);
    return body;
  };
  const sheetOf = (w: number, h: number): ReturnType<typeof tree.addPage> => tree.addPage([w, h]);
  const layout = o.layout ?? 'single';
  let duplexHint: SheetResult['duplexHint'];
  if (layout === 'single') {
    for (const i of order) {
      const sheet = sheetOf(paperW, paperH);
      const area = { x: ml, y: mb, w: paperW - ml - mr, h: paperH - mb - mt };
      // Actual size is measured from the paper, not the printable area: the margins only matter for fitting.
      const box = o.sizing === 'actual' || o.sizing === 'custom' ? { x: 0, y: 0, w: paperW, h: paperH } : area;
      tree.setContentBytes(sheet.dict, new TextEncoder().encode(place(sheet, i, box, o.sizing ?? 'fit', true)));
    }
  } else if (layout === 'multiple') {
    const cols = Math.max(1, Math.round(o.columns ?? 2));
    const rows = Math.max(1, Math.round(o.rows ?? 1));
    // A grid wider than it is tall goes on paper turned sideways, as two pages a sheet do.
    const first = formOf(order[0]);
    const fw = first.rot % 180 ? first.box.y1 - first.box.y0 : first.box.x1 - first.box.x0;
    const fh = first.rot % 180 ? first.box.x1 - first.box.x0 : first.box.y1 - first.box.y0;
    const gridLandscape = (cols * fw) / (rows * fh) > 1;
    const sideways = o.orientation === 'landscape' || ((o.orientation ?? 'auto') === 'auto' && gridLandscape);
    const W = sideways ? paperH : paperW;
    const H = sideways ? paperW : paperH;
    const margin = 18;
    const gutter = 9;
    const per = cols * rows;
    const cellW = (W - margin * 2 - gutter * (cols - 1)) / cols;
    const cellH = (H - margin * 2 - gutter * (rows - 1)) / rows;
    for (let start = 0; start < order.length; start += per) {
      const sheet = sheetOf(W, H);
      let body = '';
      for (let k = 0; k < per && start + k < order.length; k++) {
        const across = o.order === 'down' || o.order === 'downFromRight' ? Math.floor(k / rows) : k % cols;
        const down = o.order === 'down' || o.order === 'downFromRight' ? k % rows : Math.floor(k / cols);
        const col = o.order === 'acrossFromRight' || o.order === 'downFromRight' ? cols - 1 - across : across;
        const x = margin + col * (cellW + gutter);
        const y = H - margin - (down + 1) * cellH - down * gutter;
        body += place(sheet, order[start + k], { x, y, w: cellW, h: cellH }, 'shrink', false);
      }
      tree.setContentBytes(sheet.dict, new TextEncoder().encode(body));
      // Sheets turned sideways are made upright again for the printer, which is fed paper as it comes.
      if (sideways) tree.setRotation(sheet.dict, 90);
    }
  } else {
    // A booklet: sheets folded in half, four pages to each, two to a side.
    const n = order.length;
    const sheets = Math.ceil(n / 4);
    const total = sheets * 4;
    const W = paperH;
    const H = paperW;
    const half = { w: W / 2, h: H };
    const right = o.binding === 'right';
    for (let s = 0; s < sheets; s++) {
      // Outside: the last page and the first; inside: the second and the one before last, working inward.
      const outer = [total - 1 - s * 2, s * 2];
      const inner = [s * 2 + 1, total - 2 - s * 2];
      const sides: Array<[number, number]> = [];
      if (o.sides !== 'back') sides.push(right ? [outer[1], outer[0]] : [outer[0], outer[1]]);
      if (o.sides !== 'front') sides.push(right ? [inner[1], inner[0]] : [inner[0], inner[1]]);
      for (const [leftPage, rightPage] of sides) {
        const sheet = sheetOf(W, H);
        let body = '';
        if (leftPage < n) body += place(sheet, order[leftPage], { x: 0, y: 0, w: half.w, h: half.h }, 'fit', false);
        if (rightPage < n) body += place(sheet, order[rightPage], { x: half.w, y: 0, w: half.w, h: half.h }, 'fit', false);
        tree.setContentBytes(sheet.dict, new TextEncoder().encode(body));
        tree.setRotation(sheet.dict, 90);
      }
    }
    if ((o.sides ?? 'both') === 'both') duplexHint = 'short';
    if (n % 4) notes.push(`The booklet has ${total - n} blank ${total - n === 1 ? 'page' : 'pages'} at the end, to make whole sheets.`);
  }
  return { doc: out, sheets: tree.count, duplexHint, notes };
}
