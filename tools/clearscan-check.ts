// Makes a scan with some noise on it from a page of text, runs it through recognition each way, and reports how far each result is
// from the original picture, how big it is, and what its text says. Usage: node tools/run-ts.mjs tools/clearscan-check.ts <work folder>
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodePng, markdownToPdf, PdfDocument, pagesOf, saveDocument, stampImage } from '@folio/core';
import { imageDifference, openPdf, pageText, renderPage } from '@folio/render';
import { createNodeRecognizer, nodeRasterizer } from '@folio/ocr/node';
import { ocrDocument } from '@folio/ocr';

const work = process.argv[3];
mkdirSync(work, { recursive: true });
const WORDS = ['The quick brown fox jumps over the lazy dog, and a small garden of letters grows here.', 'Sharp edges matter to anyone who has to read a scanned report at a high zoom, since every serif blurs.', 'Five dozen liquor jugs were boxed by a very quiet workman in July, on the 14th, for 2,350 dollars.'];
const text = `# A page of type\n\n${Array.from({ length: 14 }, (_, i) => WORDS[i % WORDS.length]).join('\n\n')}\n`;
const source = saveDocument(markdownToPdf(text));
const pdf = await openPdf(source);
const clean = await renderPage(pdf, 0, 300, { background: 'white' });
await pdf.close();
// What a scanner adds: a little grain, a slight gray in the paper, and soft ink.
let seed = 12345;
const random = (): number => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};
const noisy = new Uint8Array(clean.data);
for (let i = 0; i < noisy.length; i += 4) {
  const v = Math.round(noisy[i] * 0.92 + 8 + (random() - 0.5) * 22);
  noisy[i] = noisy[i + 1] = noisy[i + 2] = Math.max(0, Math.min(255, v));
}
const scan = PdfDocument.create();
pagesOf(scan).addPage([clean.width * 0.24, clean.height * 0.24]);
stampImage(scan, 0, { image: encodePng({ width: clean.width, height: clean.height, components: 4, data: noisy }), width: clean.width * 0.24, anchor: 'bottom-left', offsetX: 0, offsetY: 0 });
const scanned = saveDocument(scan);
writeFileSync(join(work, 'scan.pdf'), scanned);
const recognizer = await createNodeRecognizer();
const original = async (bytes: Uint8Array): Promise<{ width: number; height: number; data: Uint8ClampedArray; png(): Uint8Array }> => {
  const p = await openPdf(bytes);
  const r = await renderPage(p, 0, 150, { background: 'white' });
  await p.close();
  return r;
};
const before = await original(source);
for (const mode of ['searchable', 'editable', 'clearscan'] as const) {
  const out = await ocrDocument(scanned, nodeRasterizer, recognizer, { dpi: 300, deskew: false, mode });
  writeFileSync(join(work, `${mode}.pdf`), out.bytes);
  const after = await original(out.bytes);
  writeFileSync(join(work, `${mode}.png`), after.png());
  const p = await openPdf(out.bytes);
  const read = (await pageText(p, 0)).replace(/\s+/g, ' ');
  await p.close();
  const expected = text.replace(/#/g, '').replace(/\s+/g, ' ').trim().split(' ');
  const got = new Set(read.split(' '));
  const found = expected.filter((w) => got.has(w)).length;
  console.log(JSON.stringify({ mode, bytes: out.bytes.length, off: imageDifference(before, after), wordsFound: `${found}/${expected.length}`, page: out.pages[0] }));
}
await recognizer.close();
