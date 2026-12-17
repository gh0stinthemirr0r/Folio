// Renders an original and its rewrite to PNG for visual inspection.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PdfDocument, saveDocument, encodePng } from '@folio/core';
import { openPdf, renderPage } from '../../packages/render/src/index';

const [dir, f, out] = process.argv.slice(2);
const bytes = new Uint8Array(readFileSync(join(dir, f)));
const saved = saveDocument(PdfDocument.load(bytes));
const a = await openPdf(bytes);
const b = await openPdf(saved);
const A = await renderPage(a, 0, 72, { annotations: true });
const B = await renderPage(b, 0, 72, { annotations: true });
writeFileSync(join(out, 'A.png'), A.png());
writeFileSync(join(out, 'B.png'), B.png());
await a.close();
await b.close();
void encodePng;
