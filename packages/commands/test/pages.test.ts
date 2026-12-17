import { describe, expect, it } from 'vitest';
import { PdfDocument, addField, createAnnotation, extractPageText, getField, listAnnotations, pagesOf, readBookmarks, saveDocument, stampText, writeBookmarks } from '@folio/core';
import { runCommand } from '../src/index';

function sample() {
  const d = PdfDocument.create();
  const tree = pagesOf(d);
  tree.addBlankPages(3, [600, 800]);
  for (let i = 0; i < 3; i++) stampText(d, i, { text: `Section ${i + 1}` });
  const rect = { x0: 100, y0: 150, x1: 300, y1: 180 };
  addField(d, { type: 'text', name: 'name', pageIndex: 0, rect, value: 'Sam' });
  createAnnotation(d, { type: 'Link', pageIndex: 0, rect, destPage: 2 });
  createAnnotation(d, { type: 'Text', pageIndex: 0, rect, contents: 'Review' });
  writeBookmarks(d, [{ title: 'Intro', pageIndex: 0 }]);
  return saveDocument(d);
}

const run = async (id: string, params: Record<string, unknown>, bytes = sample()) => {
  const out = await runCommand(id, { params, bytes });
  return PdfDocument.load(out.bytes!);
};
const text = (d: PdfDocument, page: number) => extractPageText(d, pagesOf(d).page(page).dict, page).text;

describe('working with pages', () => {
  it('keeps the original notes, links, form fields and bookmarks when updating page content', async () => {
    const replaced = await run('pages.replace', { file: sample(), pages: '1', fromPages: '2' });
    expect(text(replaced, 0)).toContain('Section 2');
    expect(getField(replaced, 'name')?.widgets[0].pageIndex).toBe(0);
    expect(getField(replaced, 'name')?.value).toBe('Sam');
    expect(readBookmarks(replaced)[0].pageIndex).toBe(0);
    expect(listAnnotations(replaced)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'Text', pageIndex: 0, contents: 'Review' }),
      expect.objectContaining({ type: 'Link', pageIndex: 0, destPage: 2 }),
    ]));
  });

  it('applies overlapping ranges once and respects the displayed orientation when fitting or shrinking', async () => {
    const turned = await run('pages.rotate', { pages: '1,1-2', degrees: 90 });
    const t = pagesOf(turned);
    expect(t.rotation(t.page(0).dict)).toBe(90);
    expect(t.rotation(t.page(2).dict)).toBe(0);
    const resized = pagesOf(await run('pages.resize', { size: 'A4', pages: '1' }, saveDocument(turned)));
    expect(resized.displaySize(resized.page(0).dict)).toEqual({ width: expect.closeTo(841.89, 5), height: expect.closeTo(595.28, 5) });
    expect(resized.displaySize(resized.page(1).dict)).toEqual({ width: 800, height: 600 });
    const shrunk = await run('pages.shrink', { top: 90, bottom: 30 }, saveDocument(turned));
    // On a clockwise-rotated page the displayed top is the left side in page coordinates.
    expect(getField(shrunk, 'name')?.widgets[0].rect).toEqual({ x0: 170, x1: 330, y0: 200, y1: 224 });
  });

  it('distinguishes document page numbers from the position in the selection', async () => {
    const result = await run('edit.headerFooter', { bottomCenter: 'Page <<page>> of <<pages>> / item <<number>>', pages: '2-last' });
    expect(text(result, 0)).not.toContain('Page');
    expect(text(result, 1)).toContain('Page 2 of 3 / item 1');
    const numbered = await run('edit.pageNumbers', { pages: '2-3' });
    expect(text(numbered, 1)).not.toContain('000001');
    const files = await runCommand('edit.numberFiles', { params: { names: ['one/Notes.pdf', 'two/notes.PDF'], files: [sample(), sample()] } });
    expect(files.files?.map((f) => f.name)).toEqual(['Notes-numbered.pdf', 'notes-numbered (2).pdf']);
    expect(files.report).toMatchObject([{ first: '1', last: '3' }, { first: '4', last: '6' }]);
  });

  it('rejects invalid ranges before editing or emitting empty documents', async () => {
    for (const pages of ['0', '1,5', '2.5', '2a', '-', ' ', '2-999999999999999999', [], [0, 3]]) {
      await expect(run('pages.extract', { pages })).rejects.toThrow(/pages/);
    }
    await expect(run('pages.reorder', { order: [0, 1, 3] })).rejects.toThrow(/every page/);
    await expect(run('pages.split', { mode: 'ranges', ranges: [] })).rejects.toThrow(/list of page ranges/);
    await expect(run('pages.merge', { files: [] })).rejects.toThrow(/Choose files/);
    await expect(run('edit.headerFooter', { replace: true })).rejects.toThrow(/text/);
  });

  it('saves every split part even when bookmark names repeat or contain separators', async () => {
    const doc = PdfDocument.load(sample());
    writeBookmarks(doc, [
      { title: 'Chapter/One', pageIndex: 0 },
      { title: 'Chapter:One', pageIndex: 1 },
      { title: 'Chapter_one', pageIndex: 2 },
    ]);
    const result = await runCommand('pages.split', { bytes: saveDocument(doc), params: { mode: 'bookmarks' } });
    expect(result.files?.map((f) => f.name)).toEqual(['document-Chapter_One.pdf', 'document-Chapter_One (2).pdf', 'document-Chapter_one (3).pdf']);
  });

  it('rejects non-finite, fractional or impossible layout parameters', async () => {
    for (const n of [0, -1, 0.5, NaN, Infinity]) {
      await expect(run('pages.nup', { rows: n })).rejects.toThrow();
      await expect(run('create.blank', { pages: n })).rejects.toThrow();
      await expect(run('pages.split', { pagesPerFile: n })).rejects.toThrow();
    }
    await expect(run('create.blank', { width: -1 })).rejects.toThrow(/dimensions/);
    await expect(run('pages.nup', { margin: 500 })).rejects.toThrow(/margins/);
    await expect(run('pages.crop', { left: 600 })).rejects.toThrow(/area/);
    await expect(run('pages.shrink', { bottom: 800 })).rejects.toThrow(/room/);
    await expect(run('edit.pageNumbers', { digits: 1e9 })).rejects.toThrow(/digits/);
  });
});
