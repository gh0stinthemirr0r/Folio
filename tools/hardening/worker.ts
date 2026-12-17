// Runs one PDF through the engine and compares against pdf.js. Prints one JSON line, then exits.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { PdfDocument, saveDocument, pagesOf, extractPageText, PasswordError } from '@folio/core';
import { openPdf, renderPage, imageDifference, pageText } from '../../packages/render/src/index';

const norm = (s: string): string => s.replace(/\s+/g, '').toLowerCase();

function coverage(oracle: string, ours: string): number {
  const counts = new Map<string, number>();
  for (const c of ours) counts.set(c, (counts.get(c) ?? 0) + 1);
  let hit = 0;
  for (const c of oracle) {
    const n = counts.get(c) ?? 0;
    if (n > 0) {
      hit++;
      counts.set(c, n - 1);
    }
  }
  return oracle.length ? hit / oracle.length : 1;
}

async function main(): Promise<void> {
  const path = process.argv[2];
  const out: Record<string, unknown> = { file: basename(path) };
  const bytes = new Uint8Array(readFileSync(path));
  let oracle: Awaited<ReturnType<typeof openPdf>> | null = null;
  try {
    oracle = await openPdf(bytes);
    out.oraclePages = oracle.numPages;
  } catch (e) {
    out.oracle = (e as Error).name === 'PasswordException' ? 'password' : 'rejected';
  }
  let doc: PdfDocument;
  try {
    doc = PdfDocument.load(bytes);
  } catch (e) {
    out.load = e instanceof PasswordError ? 'password' : `fail: ${(e as Error).message}`;
    console.log(JSON.stringify(out));
    return;
  }
  out.load = 'ok';
  out.recovered = doc.report.recovered;
  const tree = pagesOf(doc);
  out.pages = tree.count;
  const n = Math.min(tree.count, 3);
  try {
    for (let i = 0; i < n; i++) extractPageText(doc, tree.page(i).dict, i);
    out.analyze = 'ok';
  } catch (e) {
    out.analyze = `fail: ${(e as Error).message}`;
  }
  let rewritten: Uint8Array | null = null;
  try {
    rewritten = saveDocument(doc);
    out.save = 'ok';
  } catch (e) {
    out.save = `fail: ${(e as Error).message}`;
  }
  if (rewritten) {
    try {
      const re = PdfDocument.load(rewritten);
      out.reload = pagesOf(re).count === tree.count ? 'ok' : `pages ${tree.count} -> ${pagesOf(re).count}`;
      if (re.report.recovered) out.reload = 'needed recovery';
    } catch (e) {
      out.reload = `fail: ${(e as Error).message}`;
    }
  }
  if (oracle && rewritten && oracle.numPages > 0) {
    const b = await openPdf(rewritten);
    if (b.numPages !== oracle.numPages) out.rewritePagesDiffer = `${oracle.numPages} -> ${b.numPages}`;
    const check = Math.min(oracle.numPages, b.numPages, 2);
    let worst = 0;
    let cov = 1;
    let checked = 0;
    for (let i = 0; i < check; i++) {
      const [ra, rb] = [await renderPage(oracle, i, 40), await renderPage(b, i, 40)];
      worst = Math.max(worst, imageDifference(ra, rb));
      const o = norm(await pageText(oracle, i));
      if (o.length > 40 && tree.list()[i]) {
        const ours = norm(extractPageText(doc, tree.page(i).dict, i).lines.map((l) => l.text).join(''));
        cov = Math.min(cov, coverage(o, ours));
        checked++;
      }
    }
    out.visualDiff = Number(worst.toFixed(5));
    if (checked) out.textCoverage = Number(cov.toFixed(4));
    await b.close();
  }
  await oracle?.close();
  console.log(JSON.stringify(out));
}

main().then(() => process.exit(0)).catch((e) => {
  console.log(JSON.stringify({ file: basename(process.argv[2]), crash: String(e?.message ?? e) }));
  process.exit(0);
});
