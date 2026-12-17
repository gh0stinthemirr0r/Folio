// Prints what the engine and pdf.js each see for selected files, plus engine-only timing.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PdfDocument, saveDocument, pagesOf, extractPageText, fontInventory } from '@folio/core';
import { openPdf, pageText, renderPage, imageDifference } from '../../packages/render/src/index';

const dir = process.argv[2];
const mode = process.argv[3];
for (const f of process.argv.slice(4)) {
  const path = join(dir, f);
  const bytes = new Uint8Array(readFileSync(path));
  const t0 = Date.now();
  try {
    if (mode === 'engine') {
      const doc = PdfDocument.load(bytes);
      const tree = pagesOf(doc);
      for (let i = 0; i < Math.min(tree.count, 3); i++) extractPageText(doc, tree.page(i).dict, i);
      saveDocument(doc);
      console.log(`${f}: engine OK in ${Date.now() - t0} ms, pages=${tree.count}`);
      continue;
    }
    if (mode === 'load') {
      try {
        const doc = PdfDocument.load(bytes);
        console.log(f, 'OK', pagesOf(doc).count, doc.report.warnings.slice(0, 2));
      } catch (e) {
        console.log(f, 'ERR', (e as Error).message);
      }
      continue;
    }
    const doc = PdfDocument.load(bytes);
    const tree = pagesOf(doc);
    const o = await openPdf(bytes);
    const ours = extractPageText(doc, tree.page(0).dict, 0).lines.map((l) => l.text).join(' | ');
    const theirs = await pageText(o, 0);
    console.log(`\n== ${f}\n ours : ${JSON.stringify(ours.slice(0, 180))}\n pdfjs: ${JSON.stringify(theirs.slice(0, 180))}`);
    console.log(' fonts:', fontInventory(doc).slice(0, 4).map((x) => `${x.name}/${x.subtype}/${x.encoding}/${x.embedded ? 'emb' : 'no'}/${x.toUnicode ? 'tu' : 'notu'}`).join(' ; '));
    if (mode === 'visual') {
      const b = await openPdf(saveDocument(doc));
      for (let i = 0; i < Math.min(o.numPages, 3); i++) console.log(`  page ${i} diff`, imageDifference(await renderPage(o, i, 40), await renderPage(b, i, 40)).toFixed(4));
      await b.close();
    }
    await o.close();
  } catch (e) {
    console.log(f, 'EXC', (e as Error).message);
  }
}
process.exit(0);
