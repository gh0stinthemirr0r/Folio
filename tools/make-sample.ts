// Writes a sample PDF for trying the app and running the desktop smoke tests.
// Usage: node tools/run-ts.mjs tools/make-sample.ts apps/desktop/public/test/sample.pdf
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname } from 'node:path';
import { PdfDocument, addAttachment, addField, createAnnotation, encodePng, findText, pagesOf, quadsFromRects, saveDocument, setCalculationOrder, stampImage, stampText, updateFieldProperties, writeBookmarks } from '../packages/core/src/index';

// run-ts leaves the TypeScript entry path in argv[2].
const out = process.argv[basename(process.argv[1]) === 'run-ts.mjs' ? 3 : 2] ?? 'sample.pdf';
if (extname(out).toLowerCase() !== '.pdf') throw new Error('Choose a .pdf output file.');
const d = PdfDocument.create();
const t = pagesOf(d);
const para = (page: number, y: number, text: string): void => stampText(d, page, { text, fontSize: 11, anchor: 'top-left', offsetX: 72, offsetY: y });
for (let i = 0; i < 5; i++) t.addPage();
stampText(d, 0, { text: 'Project Budget', fontSize: 26, bold: true, anchor: 'top-left', offsetX: 72, offsetY: 72 });
para(0, 120, 'Studio workshops   /   Spring 2026\nWe plan to run 12 workshops at an estimated cost of 1,250.00 dollars each.\nEnter a workshop count and a cost per session to update the estimate.');
stampText(d, 0, { text: 'Workshop estimate', fontSize: 16, bold: true, anchor: 'top-left', offsetX: 72, offsetY: 200 });
const fields = [
  ['organizer', 'Organizer', ''],
  ['workshops', 'Workshops', '12'],
  ['cost', 'Cost per session ($)', '1250'],
  ['total', 'Total cost ($)', '15000'],
];
for (const [i, [name, tooltip, value]] of fields.entries()) {
  const y = 520 - 40 * i;
  para(0, 774 - y, tooltip);
  addField(d, { name, type: 'text', pageIndex: 0, rect: { x0: 208, y0: y, x1: 400, y1: y + 24 }, value, readOnly: name === 'total', tooltip });
}
updateFieldProperties(d, 'total', { calculate: 'event.value = this.getField("workshops").value * this.getField("cost").value;', format: 'AFNumber_Format(2, 0, 0, 0, "$", true);' });
setCalculationOrder(d, ['total']);
para(0, 419, 'Schedule confirmed');
addField(d, { name: 'confirmed', type: 'checkbox', pageIndex: 0, rect: { x0: 208, y0: 358, x1: 226, y1: 376 }, tooltip: 'Schedule confirmed' });
createAnnotation(d, { type: 'Text', pageIndex: 0, rect: { x0: 340, y0: 690, x1: 364, y1: 714 }, contents: 'Check the estimate against the latest supply costs.', author: 'Reviewer' });
createAnnotation(d, { type: 'Highlight', pageIndex: 0, quads: quadsFromRects(findText(d, { query: '1,250.00 dollars' })[0].rects), color: [1, 0.9, 0.2], contents: 'The figure to check.', author: 'Reviewer' });
const w = 120;
const h = 80;
const px = new Uint8Array(w * h * 3);
for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
  const i = (y * w + x) * 3;
  px[i] = 30 + (x * 200) / w;
  px[i + 1] = 110;
  px[i + 2] = 200 - (y * 150) / h;
}
stampText(d, 1, { text: 'Color study', fontSize: 20, bold: true, anchor: 'top-left', offsetX: 72, offsetY: 72 });
para(1, 110, 'In the first workshop, participants will mix colors to match this sample.\nPrint one copy for each table and keep a digital copy for comparison.');
stampImage(d, 1, { image: encodePng({ width: w, height: h, components: 3, data: px }), width: 240, anchor: 'top-left', offsetX: 72, offsetY: 170 });
const sections = [
  ['Supplies', 'The attached inventory lists the materials for each table.\nRestock paper and paint before each workshop.'],
  ['Schedule', 'Workshops run every Saturday from March 7 through May 23, 2026.\nDoors open at 9 a.m. for setup. Each session runs from 10 a.m. to noon.'],
  ['Feedback', 'Which part of the color study was most useful?\nAdd a note to this page with one idea for the next workshop.'],
];
for (const [i, [text, body]] of sections.entries()) {
  stampText(d, i + 2, { text, fontSize: 20, bold: true, anchor: 'top-left', offsetX: 72, offsetY: 72 });
  para(i + 2, 110, body);
}
writeBookmarks(d, ['Project Budget', 'Color study', ...sections.map(([title]) => title)].map((title, pageIndex) => ({ title, pageIndex, children: [] })));
addAttachment(d, 'inventory.txt', new TextEncoder().encode('Per table\n4 brushes\n4 paint sets\n12 sheets of paper\n'), { description: 'Workshop inventory' });
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, saveDocument(d));
