// Barcode form fields. Kept out of the main entry point because the symbology encoder is large;
// import from '@folio/core/barcode'.
import bwipjs from 'bwip-js/browser';
import type { PdfDocument } from './document';
import { N, PdfDict, PdfRef, PdfStream, PdfString, Str, formatNumber as fmt, latin1Bytes } from './objects';
import { setStreamData } from './filters';
import { addField, getField } from './forms/fields';
import type { Rect } from './geometry';
import { stampImage } from './edit/stamping';
import { encodePng } from './images/codecs';

export type BarcodeSymbology = 'PDF417' | 'QRCode' | 'DataMatrix' | 'Code128' | 'Code39' | 'EAN13' | 'UPCA' | 'Aztec' | 'ITF14';

const BWIP: Record<BarcodeSymbology, string> = { PDF417: 'pdf417', QRCode: 'qrcode', DataMatrix: 'datamatrix', Code128: 'code128', Code39: 'code39', EAN13: 'ean13', UPCA: 'upca', Aztec: 'azteccode', ITF14: 'itf14' };
const PAPER_SYMBOLOGIES: BarcodeSymbology[] = ['PDF417', 'QRCode', 'DataMatrix'];

export interface BarcodeMatrix {
  columns: number;
  rows: number;
  /** One byte per module, row by row; non-zero is dark. */
  modules: Uint8Array;
}

/** Encodes text into a module grid. Linear symbologies come back with one row. */
export function encodeBarcode(symbology: BarcodeSymbology, text: string, o: { errorCorrection?: string | number } = {}): BarcodeMatrix {
  const options: Record<string, unknown> = { bcid: BWIP[symbology], text };
  if (o.errorCorrection !== undefined) {
    if (symbology === 'QRCode') options.eclevel = typeof o.errorCorrection === 'number' ? ('LMQH'[o.errorCorrection] ?? 'M') : o.errorCorrection;
    else if (symbology === 'PDF417') options.eclevel = Number(o.errorCorrection);
  }
  const [raw] = (bwipjs as unknown as { raw(opts: Record<string, unknown>): Array<{ pixs?: number[]; pixx?: number; pixy?: number; sbs?: number[] }> }).raw(options);
  if (raw.pixs && raw.pixx) {
    const rows = raw.pixy ?? raw.pixs.length / raw.pixx;
    return { columns: raw.pixx, rows, modules: Uint8Array.from(raw.pixs) };
  }
  if (raw.sbs) {
    const bars: number[] = [];
    raw.sbs.forEach((w, i) => {
      for (let k = 0; k < w; k++) bars.push(i % 2 === 0 ? 1 : 0);
    });
    return { columns: bars.length, rows: 1, modules: Uint8Array.from(bars) };
  }
  throw new Error(`The ${symbology} encoder returned nothing for this text`);
}

/** Vector content drawing the matrix inside a width-by-height box, merging runs to keep it small. */
export function barcodeContent(m: BarcodeMatrix, width: number, height: number, quiet = 0): string {
  const mw = (width - quiet * 2) / m.columns;
  const mh = (height - quiet * 2) / m.rows;
  const out: string[] = ['0 g'];
  for (let r = 0; r < m.rows; r++) {
    let c = 0;
    while (c < m.columns) {
      if (!m.modules[r * m.columns + c]) {
        c++;
        continue;
      }
      let e = c;
      while (e < m.columns && m.modules[r * m.columns + e]) e++;
      out.push(`${fmt(quiet + c * mw)} ${fmt(height - quiet - (r + 1) * mh)} ${fmt((e - c) * mw)} ${fmt(mh)} re`);
      c = e;
    }
  }
  out.push('f');
  return out.join('\n') + '\n';
}

export interface BarcodeFieldSpec {
  name: string;
  pageIndex: number;
  rect: Rect;
  symbology?: BarcodeSymbology;
  value?: string;
  errorCorrection?: string | number;
  /** Names of fields whose values are encoded, tab-delimited as in the paper forms workflow. */
  sources?: string[];
  tooltip?: string;
}

function writeAppearance(doc: PdfDocument, widget: PdfDict, sym: BarcodeSymbology, value: string, ec?: string | number): void {
  const rect = (doc.arrayOf(widget.get('Rect')) ?? []).map((v) => doc.numberOf(v, 0));
  const w = Math.abs(rect[2] - rect[0]);
  const h = Math.abs(rect[3] - rect[1]);
  const content = value ? barcodeContent(encodeBarcode(sym, value, { errorCorrection: ec }), w, h, 2) : '';
  const form = new PdfStream(new PdfDict({ Type: N('XObject'), Subtype: N('Form'), BBox: [0, 0, w, h], Resources: new PdfDict({}) }), new Uint8Array(0));
  setStreamData(form, latin1Bytes(content));
  widget.set('AP', new PdfDict({ N: doc.alloc(form) }));
}

/** Adds a field whose value is drawn as a barcode. Paper-form symbologies carry a paper metadata dictionary. */
export function addBarcodeField(doc: PdfDocument, spec: BarcodeFieldSpec): void {
  const sym = spec.symbology ?? 'PDF417';
  const ref = addField(doc, { name: spec.name, type: 'text', pageIndex: spec.pageIndex, rect: spec.rect, multiline: true, readOnly: true, value: spec.value ?? '', tooltip: spec.tooltip, borderColor: null });
  const widget = doc.dictOf(ref)!;
  // The metadata sits on a parent field, with the drawing on a child widget. Viewers that know paper
  // metadata find it on the field, and viewers that hide such widgets (pdf.js does) still draw the child.
  const field = new PdfDict();
  for (const key of ['FT', 'T', 'TU', 'V', 'DV', 'Ff', 'DA', 'Q', 'AA']) {
    const v = widget.get(key);
    if (v !== undefined) {
      field.set(key, v);
      widget.delete(key);
    }
  }
  const pmd = new PdfDict({ Symbology: N(sym), ECC: spec.errorCorrection !== undefined ? Number(spec.errorCorrection) || 0 : 2 });
  if (!PAPER_SYMBOLOGIES.includes(sym)) pmd.set('Linear', true);
  field.set('PMD', pmd);
  field.set('Kids', [ref]);
  if (spec.sources?.length) field.set('FolioBarcodeSources', spec.sources.map((x) => Str(x)));
  const fieldRef = doc.alloc(field);
  widget.set('Parent', fieldRef);
  const fields = doc.arrayOf(doc.dictOf(doc.catalog.get('AcroForm'))?.get('Fields'));
  if (fields) {
    const at = fields.findIndex((f) => f instanceof PdfRef && f.num === ref.num);
    if (at >= 0) fields[at] = fieldRef;
  }
  writeAppearance(doc, widget, sym, spec.value ?? '', spec.errorCorrection);
}

/** Re-encodes barcode fields from their source fields, after form values change. */
export function recomputeBarcodes(doc: PdfDocument): number {
  const form = doc.dictOf(doc.catalog.get('AcroForm'));
  let updated = 0;
  for (const f of doc.arrayOf(form?.get('Fields')) ?? []) {
    const d = doc.dictOf(f);
    const pmd = doc.dictOf(d?.get('PMD'));
    const widget = doc.dictOf(doc.arrayOf(d?.get('Kids'))?.[0]);
    if (!d || !pmd || !widget) continue;
    const sources = doc.arrayOf(d.get('FolioBarcodeSources'));
    let value = doc.textOf(d.get('V')) ?? '';
    if (sources) {
      value = sources.map((x) => {
        const v = getField(doc, doc.textOf(x) ?? '')?.value;
        return Array.isArray(v) ? v.join(',') : String(v ?? '');
      }).join('\t');
      d.set('V', PdfString.fromText(value));
    }
    writeAppearance(doc, widget, (doc.nameOf(pmd.get('Symbology')) ?? 'PDF417') as BarcodeSymbology, value, doc.numberOf(pmd.get('ECC'), 2));
    updated++;
  }
  return updated;
}

/** Stamps a static barcode onto pages, for shipping labels and the like. */
export function stampBarcode(doc: PdfDocument, pageIndex: number, symbology: BarcodeSymbology, text: string, o: { rect: Rect; errorCorrection?: string | number }): void {
  const m = encodeBarcode(symbology, text, { errorCorrection: o.errorCorrection });
  const scale = 4;
  const w = m.columns * scale;
  const h = m.rows === 1 ? 40 : m.rows * scale;
  const px = new Uint8Array(w * h).fill(255);
  for (let y = 0; y < h; y++) {
    const r = m.rows === 1 ? 0 : Math.floor(y / scale);
    for (let x = 0; x < w; x++) if (m.modules[r * m.columns + Math.floor(x / scale)]) px[y * w + x] = 0;
  }
  stampImage(doc, pageIndex, { image: encodePng({ width: w, height: h, components: 1, data: px }), width: o.rect.x1 - o.rect.x0, height: o.rect.y1 - o.rect.y0, anchor: 'bottom-left', offsetX: o.rect.x0, offsetY: o.rect.y0 });
}
