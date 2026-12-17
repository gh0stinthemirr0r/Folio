import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { PdfDocument, saveDocument, pagesOf, stampText, addField, createAnnotation } from '@folio/core';
import { createSpellChecker, spellCheckDocument, spellCheckText, tokenizeWords } from '../src/index';

const require = createRequire(import.meta.url);
// The package exports no path to its data files, so its folder is found by name.
const dir = require.resolve.paths('dictionary-en')!.map((p) => join(p, 'dictionary-en')).find((p) => existsSync(join(p, 'index.dic')))!;
const checker = createSpellChecker({ aff: readFileSync(join(dir, 'index.aff')), dic: readFileSync(join(dir, 'index.dic')), personal: ['Folio'] });

describe('spell check', () => {
  it('checks words and suggests corrections', () => {
    expect(checker.correct('receive')).toBe(true);
    expect(checker.correct('recieve')).toBe(false);
    expect(checker.suggest('recieve')).toContain('receive');
    expect(checker.correct('Folio')).toBe(true);
    checker.add('Zorblax');
    expect(checker.correct('Zorblax')).toBe(true);
    checker.remove('Zorblax');
    expect(checker.correct('Zorblax')).toBe(false);
  });

  it('skips URLs, addresses, acronyms and words with digits', () => {
    expect(tokenizeWords('Visit https://exmaple.com or mail x@exmaple.com about NASA and b2b tomorow.')).toEqual(['Visit', 'or', 'mail', 'about', 'and', 'tomorow']);
    expect(spellCheckText(checker, 'The qick brown fox isn’t lazzy')).toEqual(['qick', 'lazzy']);
  });

  it('finds misspellings on pages, in comments, and in form fields', () => {
    const d = PdfDocument.create();
    pagesOf(d).addPage();
    stampText(d, 0, { text: 'This documnet has a mistake', fontSize: 14, anchor: 'top-left', offsetX: 72, offsetY: 72 });
    createAnnotation(d, { type: 'Text', pageIndex: 0, rect: { x0: 10, y0: 10, x1: 30, y1: 30 }, contents: 'Plese review' });
    addField(d, { name: 'note', type: 'text', pageIndex: 0, rect: { x0: 72, y0: 300, x1: 372, y1: 330 }, value: 'Definately fine' });
    const issues = spellCheckDocument(PdfDocument.load(saveDocument(d)), checker);
    const byWhere = Object.fromEntries(issues.map((i) => [i.where, i]));
    expect(byWhere.page.word).toBe('documnet');
    expect(byWhere.page.suggestions).toContain('document');
    expect(byWhere.page.rect!.y0).toBeGreaterThan(690);
    expect(byWhere.comment.word).toBe('Plese');
    expect(byWhere.comment.owner).toBeTruthy();
    expect(byWhere.field.word).toBe('Definately');
    expect(byWhere.field.owner).toBe('note');
    expect(spellCheckDocument(PdfDocument.load(saveDocument(d)), checker, { comments: false, fields: false }).map((i) => i.word)).toEqual(['documnet']);
  });
});
