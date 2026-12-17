// Real old-format Office files, when they are given. Fetch them with tools/get-office-corpus.py, and set FOLIO_OFFICE_CORPUS
// to the folder. With FOLIO_PYDEPS too, every Excel value is compared with what xlrd, an independent reader, finds there.
import { describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { convertToPdf, detectFormat, readXls, saveDocument } from '@folio/core';
import { openPdf, pageText } from '../src/index';

const CORPUS = process.env.FOLIO_OFFICE_CORPUS;
const PYDEPS = process.env.FOLIO_PYDEPS;

describe.skipIf(!CORPUS)('real old Office files', () => {
  const files = CORPUS ? readdirSync(CORPUS).filter((n) => /\.(doc|xls|ppt)$/i.test(n)).sort() : [];

  it('converts each, or refuses it plainly, and never crashes or hangs', async () => {
    const tally = { converted: 0, refused: 0 };
    const crashed: string[] = [];
    let slowest = 0;
    for (const name of files) {
      const data = new Uint8Array(readFileSync(join(CORPUS!, name)));
      const started = Date.now();
      try {
        detectFormat(name, data);
        saveDocument(convertToPdf(name, data));
        tally.converted++;
      } catch (e) {
        const message = (e as Error).message;
        if (/password protected|damaged|not an? |cannot convert|cannot read/i.test(message)) tally.refused++;
        else crashed.push(`${name}: ${message}`);
      }
      slowest = Math.max(slowest, Date.now() - started);
      // The test runner's worker has to get a word in, or it gives up on this file.
      await new Promise(setImmediate);
    }
    console.log(`Old Office files: ${JSON.stringify(tally)} of ${files.length}, slowest ${slowest} ms`);
    expect(crashed).toEqual([]);
    expect(tally.converted / files.length).toBeGreaterThan(0.85);
    expect(slowest).toBeLessThan(30000);
  }, 600000);

  it('makes PDFs an independent reader accepts, with the words in them', async () => {
    // A few ordinary files, since many in this set are damaged on purpose.
    const sample = ['simple-table.doc', 'Lists.doc', 'SampleSS.xls', 'SimpleWithFormula.xls', '41071.ppt', 'SampleShow.ppt'].filter((n) => files.includes(n));
    expect(sample.length).toBeGreaterThan(3);
    for (const name of sample) {
      const bytes = saveDocument(convertToPdf(name, new Uint8Array(readFileSync(join(CORPUS!, name)))));
      const pdf = await openPdf(bytes);
      expect(pdf.numPages, name).toBeGreaterThan(0);
      let text = '';
      for (let i = 0; i < Math.min(pdf.numPages, 3); i++) text += await pageText(pdf, i);
      expect(text.trim().length, name).toBeGreaterThan(5);
    }
  }, 120000);

  it.skipIf(!PYDEPS)('agrees with xlrd about every cell', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'folio-xlrd-')), 'cells.json');
    await promisify(execFile)('python', [join(process.cwd(), 'tools', 'xlrd_compare.py'), PYDEPS!, CORPUS!, out], { maxBuffer: 1 << 28 });
    const truth = JSON.parse(readFileSync(out, 'utf8')) as Record<string, { error?: string; sheets?: Array<{ name: string; cells: Record<string, unknown> }> }>;
    let cells = 0;
    const wrong: string[] = [];
    const refusedByUs: string[] = [];
    let workbooks = 0;
    for (const [name, t] of Object.entries(truth)) {
      if (!t.sheets) continue;
      // A worker that stays busy for a minute loses touch with vitest, which then reports an error of its own.
      await new Promise((r) => setImmediate(r));
      let mine;
      try {
        mine = readXls(new Uint8Array(readFileSync(join(CORPUS!, name))));
      } catch (e) {
        refusedByUs.push(`${name}: ${(e as Error).message}`);
        continue;
      }
      workbooks++;
      const bySheet = new Map(mine.sheets.map((s) => [s.name, s]));
      for (const ts of t.sheets) {
        const got = new Map((bySheet.get(ts.name)?.cells ?? []).map((c) => [`${c.row},${c.col}`, c.value]));
        for (const [k, v] of Object.entries(ts.cells)) {
          cells++;
          if (!got.has(k)) {
            if (v !== '') wrong.push(`${name}/${ts.name} ${k}: missing, xlrd has ${JSON.stringify(v)}`);
            continue;
          }
          const g = got.get(k);
          got.delete(k);
          const same = v === 'not-a-number' ? typeof g === 'number' && !Number.isFinite(g) : typeof v === 'number' && typeof g === 'number' ? Math.abs(v - g) <= Math.abs(v) * 1e-12 : v === g;
          if (!same) wrong.push(`${name}/${ts.name} ${k}: Folio ${JSON.stringify(g)}, xlrd ${JSON.stringify(v)}`);
        }
        for (const [k, g] of got) if (g !== '') wrong.push(`${name}/${ts.name} ${k}: Folio has ${JSON.stringify(g)}, xlrd nothing`);
      }
    }
    console.log(`xlrd comparison: ${workbooks} workbooks, ${cells} cells, ${wrong.length} differences. Refused by Folio only: ${refusedByUs.join('; ') || 'none'}`);
    expect(wrong.slice(0, 20)).toEqual([]);
    expect(cells).toBeGreaterThan(10000);
  }, 600000);
});
