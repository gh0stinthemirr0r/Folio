import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PdfDocument, saveDocument, pagesOf, analyzePage, extractPageText, PasswordError } from '@folio/core';

const corpusDir = process.env.FOLIO_CORPUS;

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (e.toLowerCase().endsWith('.pdf')) out.push(p);
  }
  return out;
}

describe.skipIf(!corpusDir || !existsSync(corpusDir))('real-world PDF corpus', () => {
  const files = corpusDir && existsSync(corpusDir) ? walk(corpusDir) : [];
  it('finds PDFs', () => expect(files.length).toBeGreaterThan(0));

  for (const f of files) {
    it(f.slice(corpusDir!.length + 1), () => {
      const bytes = readFileSync(f);
      let doc: PdfDocument;
      try {
        doc = PdfDocument.load(bytes);
      } catch (e) {
        if (e instanceof PasswordError) return;
        throw e;
      }
      const tree = pagesOf(doc);
      const n = tree.count;
      expect(n).toBeGreaterThan(0);
      // Interpret content on up to the first 25 pages.
      for (let i = 0; i < Math.min(n, 25); i++) {
        analyzePage(doc, tree.page(i).dict);
        extractPageText(doc, tree.page(i).dict, i);
      }
      // Full rewrite must give a structurally identical document.
      const rewritten = saveDocument(doc);
      const re = PdfDocument.load(rewritten);
      expect(re.report.recovered).toBe(false);
      expect(pagesOf(re).count).toBe(n);
      const stm = saveDocument(PdfDocument.load(bytes), { objectStreams: true });
      const re2 = PdfDocument.load(stm);
      expect(re2.report.recovered).toBe(false);
      expect(pagesOf(re2).count).toBe(n);
    });
  }
});
