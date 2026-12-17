import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { PdfDocument, saveDocument, pagesOf, extractPageText, PasswordError } from '@folio/core';
import { openPdf, renderPage, imageDifference, pageText } from '../src/index';

const corpusDir = process.env.FOLIO_CORPUS;
const outDir = process.env.FOLIO_ORACLE_OUT;

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (e.toLowerCase().endsWith('.pdf')) out.push(p);
  }
  return out;
}

const norm = (s: string): string => s.replace(/\s+/g, '').toLowerCase();

/** Share of the oracle's characters that appear, as a multiset, in our extraction. */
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

describe.skipIf(!corpusDir || !existsSync(corpusDir))('rewrite is visually lossless per pdf.js', () => {
  const files = corpusDir && existsSync(corpusDir) ? walk(corpusDir) : [];
  const results: Array<Record<string, unknown>> = [];
  for (const f of files) {
    it(basename(f), async () => {
      const bytes = readFileSync(f);
      let doc: PdfDocument;
      try {
        doc = PdfDocument.load(bytes);
      } catch (e) {
        if (e instanceof PasswordError) return;
        throw e;
      }
      const tree = pagesOf(doc);
      const n = Math.min(tree.count, 4);
      const rewritten = saveDocument(doc, { objectStreams: true });
      if (outDir) {
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, basename(f)), rewritten);
      }
      const a = await openPdf(bytes);
      const b = await openPdf(rewritten);
      expect(b.numPages).toBe(a.numPages);
      let worst = 0;
      let textCov = 1;
      for (let i = 0; i < n; i++) {
        const [ra, rb] = await Promise.all([renderPage(a, i, 50), renderPage(b, i, 50)]);
        const d = imageDifference(ra, rb);
        worst = Math.max(worst, d);
        const oracle = norm(await pageText(a, i));
        const ours = norm(extractPageText(doc, tree.page(i).dict, i).lines.map((l) => l.text).join(''));
        if (oracle.length > 20) textCov = Math.min(textCov, coverage(oracle, ours));
      }
      await a.close();
      await b.close();
      results.push({ f: basename(f), worst, textCov });
      expect(worst).toBeLessThan(0.002);
      expect(textCov).toBeGreaterThan(0.9);
    });
  }
  it('prints the text coverage summary', () => {
    const covs = results.map((r) => r.textCov as number);
    console.log('files', covs.length, 'min text coverage', Math.min(...covs).toFixed(3), 'mean', (covs.reduce((x, y) => x + y, 0) / covs.length).toFixed(3));
  });
});
