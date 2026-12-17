// A shared review is two or more copies of a document, kept in step through a server. These tests run
// that with real documents, and use the renderer to check that a comment rebuilt from plain data looks
// the same as the one it came from.
import { describe, expect, it } from 'vitest';
import { CommentData, IncomingComment, KnownComments, PdfDocument, annotationSpecFrom, applySharedComments, baselineComments, commentThreads, createAnnotation, deleteAnnotation, exportSharedComments, findText, markdownToPdf, moveAnnotation, pagesOf, planCommentSync, quadsFromRects, removeSharedComments, replyToAnnotation, saveDocument, settleCommentSync, updateAnnotation } from '@folio/core';
import { imageDifference, openPdf, renderPage } from '@folio/render';

const base = (): Uint8Array => saveDocument(markdownToPdf('# Shared\n\nThe quick brown fox jumps over the lazy dog.\n\nA second paragraph of plain words.'));

const picture = async (bytes: Uint8Array) => renderPage(await openPdf(bytes), 0, 96);

function addEveryKind(doc: PdfDocument): void {
  createAnnotation(doc, { type: 'Text', pageIndex: 0, rect: { x0: 40, y0: 700, x1: 58, y1: 718 }, contents: 'A note', author: 'Alice', icon: 'Help' });
  createAnnotation(doc, { type: 'Highlight', pageIndex: 0, quads: [72, 650, 300, 650, 72, 636, 300, 636], color: [1, 0.9, 0.2], contents: 'Bright' });
  createAnnotation(doc, { type: 'Underline', pageIndex: 0, quads: [72, 620, 300, 620, 72, 606, 300, 606] });
  createAnnotation(doc, { type: 'StrikeOut', pageIndex: 0, quads: [72, 600, 300, 600, 72, 586, 300, 586], opacity: 0.6 });
  createAnnotation(doc, { type: 'Squiggly', pageIndex: 0, quads: [72, 580, 300, 580, 72, 566, 300, 566] });
  createAnnotation(doc, { type: 'FreeText', pageIndex: 0, rect: { x0: 320, y0: 500, x1: 540, y1: 560 }, text: 'A text box', fontSize: 14, textColor: [0.8, 0, 0], align: 1, fillColor: [0.9, 0.95, 1], borderColor: [0, 0, 0.6], borderWidth: 2 });
  createAnnotation(doc, { type: 'FreeText', pageIndex: 0, rect: { x0: 320, y0: 430, x1: 540, y1: 480 }, text: 'With a callout', callout: [250, 400, 300, 440, 320, 450], borderColor: [0, 0, 0] });
  createAnnotation(doc, { type: 'Line', pageIndex: 0, line: [72, 480, 280, 520], width: 2, endEnding: 'ClosedArrow', color: [0, 0.5, 0], dash: [4, 2] });
  createAnnotation(doc, { type: 'Square', pageIndex: 0, rect: { x0: 72, y0: 330, x1: 200, y1: 400 }, width: 3, color: [0.8, 0, 0.5], interior: [1, 0.9, 0.9] });
  createAnnotation(doc, { type: 'Circle', pageIndex: 0, rect: { x0: 220, y0: 330, x1: 340, y1: 400 }, cloud: true, color: [0, 0, 1] });
  createAnnotation(doc, { type: 'Polygon', pageIndex: 0, vertices: [360, 330, 440, 330, 480, 400, 380, 410], color: [0.5, 0, 0.5], interior: [0.9, 0.9, 1] });
  createAnnotation(doc, { type: 'PolyLine', pageIndex: 0, vertices: [72, 250, 130, 300, 200, 260, 280, 310], width: 2, endEnding: 'OpenArrow' });
  createAnnotation(doc, { type: 'Ink', pageIndex: 0, strokes: [[300, 250, 340, 300, 380, 260, 420, 310], [430, 250, 470, 300]], width: 2.5, color: [0.1, 0.1, 0.1] });
  createAnnotation(doc, { type: 'Stamp', pageIndex: 0, rect: { x0: 72, y0: 150, x1: 272, y1: 210 }, stampName: 'Approved' });
  createAnnotation(doc, { type: 'Caret', pageIndex: 0, rect: { x0: 300, y0: 170, x1: 316, y1: 186 }, color: [0, 0, 1] });
}

describe('comments as plain data', () => {
  it('rebuilds every kind of comment in another copy, looking the same', async () => {
    const plain = base();
    const source = PdfDocument.load(plain);
    addEveryKind(source);
    const sourceBytes = saveDocument(source);
    const data = JSON.parse(JSON.stringify(exportSharedComments(PdfDocument.load(sourceBytes)))) as CommentData[];
    expect(data.map((c) => c.type)).toEqual(['Text', 'Highlight', 'Underline', 'StrikeOut', 'Squiggly', 'FreeText', 'FreeText', 'Line', 'Square', 'Circle', 'Polygon', 'PolyLine', 'Ink', 'Stamp', 'Caret']);
    const copy = PdfDocument.load(plain);
    const applied = applySharedComments(copy, data);
    expect(applied.errors).toEqual([]);
    expect(applied.created).toBe(15);
    const copyBytes = saveDocument(copy);
    expect(imageDifference(await picture(sourceBytes), await picture(copyBytes))).toBeLessThan(0.001);
    expect(imageDifference(await picture(plain), await picture(copyBytes))).toBeGreaterThan(0.01);
    // Saying it again changes nothing, and the two copies now describe themselves identically.
    const twice = PdfDocument.load(copyBytes);
    expect(applySharedComments(twice, data)).toEqual({ created: 0, updated: 0, errors: [] });
    expect(exportSharedComments(twice).map((c) => c.id)).toEqual(data.map((c) => c.id));
  }, 60000);

  it('draws a highlight in its color, with the text still readable through it', async () => {
    const doc = markdownToPdf('# Shared heading across the page');
    const hit = findText(doc, { query: 'Shared heading' })[0];
    expect(hit).toBeTruthy();
    const quads = quadsFromRects(hit.rects);
    const plain = await picture(saveDocument(doc));
    applySharedComments(doc, [{ id: 'h', type: 'Highlight', pageIndex: 0, quads, color: [1, 0.9, 0.2] }]);
    const img = await picture(saveDocument(doc));
    const inside = (im: typeof img, fn: (r: number, g: number, b: number) => boolean): number => {
      const scale = 96 / 72;
      const r = hit.rects[0];
      const tree = PdfDocument.load(saveDocument(doc));
      const height = pagesOf(tree).mediaBox(pagesOf(tree).page(0).dict).y1;
      let n = 0;
      for (let y = Math.ceil((height - r.y1) * scale); y < (height - r.y0) * scale; y++) {
        for (let x = Math.ceil(r.x0 * scale); x < r.x1 * scale; x++) {
          const at = (y * im.width + x) * 4;
          if (fn(im.data[at], im.data[at + 1], im.data[at + 2])) n++;
        }
      }
      return n;
    };
    const dark = (r: number, g: number, b: number): boolean => r < 90 && g < 90 && b < 90;
    const yellow = (r: number, g: number, b: number): boolean => r > 230 && g > 200 && b < 90;
    expect(inside(plain, yellow)).toBe(0);
    // The heading's letters are as dark as they were, and the space around them has turned yellow.
    expect(inside(img, dark)).toBeGreaterThan(inside(plain, dark) * 0.9);
    expect(inside(img, yellow)).toBeGreaterThan(200);
  }, 60000);

  it('keeps threads together, whatever order they arrive in', async () => {
    const source = PdfDocument.load(base());
    const ref = createAnnotation(source, { type: 'Text', pageIndex: 0, name: 'parent', rect: { x0: 40, y0: 700, x1: 58, y1: 718 }, contents: 'Question' });
    expect(ref).toBeTruthy();
    replyToAnnotation(source, 'parent', 'Answer', 'Bob', undefined, 'answer');
    replyToAnnotation(source, 'parent', 'Accepted', 'Carol', { model: 'Review', value: 'Accepted' }, 'decision');
    const data = exportSharedComments(source);
    expect(data.find((c) => c.id === 'answer')!.replyTo).toBe('parent');
    const copy = PdfDocument.load(base());
    expect(applySharedComments(copy, [...data].reverse()).errors).toEqual([]);
    const threads = commentThreads(copy);
    expect(threads).toHaveLength(1);
    expect(threads[0].replies.map((r) => r.contents).sort()).toEqual(['Accepted', 'Answer']);
    expect(threads[0].replies.find((r) => r.contents === 'Accepted')!.state).toBe('Accepted');
    const orphan = PdfDocument.load(base());
    expect(applySharedComments(orphan, data.filter((c) => c.id === 'answer')).errors[0]).toContain('not in this document');
  });

  it('refuses data that does not fit, without harming the document', async () => {
    const good: CommentData = { id: 'ok', type: 'Text', pageIndex: 0, rect: { x0: 1, y0: 1, x1: 20, y1: 20 } };
    const bad: unknown[] = [
      { id: 'a', type: 'Widget', pageIndex: 0 },
      { id: 'b', type: 'Text', pageIndex: -1, rect: good.rect },
      { id: 'c', type: 'Text', pageIndex: 0 },
      { id: 'd', type: 'Highlight', pageIndex: 0, quads: 'lots' },
      { id: 'e', type: 'Ink', pageIndex: 0, strokes: [['x']] },
      { id: 'f', type: 'Line', pageIndex: 0, line: [1, 2, 3] },
      { id: 'g', type: 'Square', pageIndex: 0, rect: { x0: 'a' }, color: [1, 2] },
      { id: 'h', type: 'Text', pageIndex: 0, rect: good.rect, contents: 'x'.repeat(100001) },
      { id: 'i', type: 'Text', pageIndex: 99, rect: good.rect },
      { id: '', type: 'Text', pageIndex: 0, rect: good.rect },
      { id: 'j', type: 'Square', pageIndex: 0, rect: good.rect, color: [1, 0, Infinity] },
    ];
    const doc = PdfDocument.load(base());
    const r = applySharedComments(doc, [...bad as CommentData[], good]);
    expect(r.created).toBe(1);
    expect(r.errors).toHaveLength(bad.length);
    expect(exportSharedComments(doc).map((c) => c.id)).toEqual(['ok']);
    expect(() => annotationSpecFrom({ id: 'x', type: 'Sound', pageIndex: 0 })).toThrow(/cannot be shared/);
    expect(PdfDocument.load(saveDocument(doc))).toBeTruthy();
  });

  it('draws a comment again when what it shows has changed', async () => {
    const doc = PdfDocument.load(base());
    createAnnotation(doc, { type: 'FreeText', pageIndex: 0, name: 'box', rect: { x0: 72, y0: 500, x1: 400, y1: 560 }, text: 'Before the change', fontSize: 16 });
    createAnnotation(doc, { type: 'Square', pageIndex: 0, name: 'sq', rect: { x0: 72, y0: 300, x1: 300, y1: 400 }, width: 4, color: [1, 0, 0] });
    createAnnotation(doc, { type: 'Stamp', pageIndex: 0, name: 'st', rect: { x0: 72, y0: 150, x1: 272, y1: 210 }, stampName: 'Draft' });
    const before = saveDocument(doc);
    expect(updateAnnotation(doc, 'box', { contents: 'Something else entirely' })).toBe(true);
    const textChanged = saveDocument(doc);
    expect(imageDifference(await picture(before), await picture(textChanged))).toBeGreaterThan(0.0005);
    expect(updateAnnotation(doc, 'sq', { color: [0, 0, 1] })).toBe(true);
    const colorChanged = saveDocument(doc);
    expect(imageDifference(await picture(textChanged), await picture(colorChanged))).toBeGreaterThan(0.001);
    // Saying something about a stamp leaves its picture alone.
    expect(updateAnnotation(doc, 'st', { contents: 'A remark' })).toBe(true);
    expect(imageDifference(await picture(colorChanged), await picture(saveDocument(doc)))).toBe(0);
    const reread = exportSharedComments(PdfDocument.load(saveDocument(doc)));
    expect(reread.find((c) => c.id === 'box')!.contents).toBe('Something else entirely');
  }, 60000);
});

/** A stand-in for the server's review comments, following the same rules. */
class Review {
  private seq = 0;
  private rows: Array<{ seq: number; id: string; author: string; deleted: boolean; comment: CommentData }> = [];
  requests: string[] = [];

  since(cursor: number): IncomingComment[] {
    return this.rows.filter((r) => r.seq > cursor).map(({ seq, id, deleted, comment }) => ({ seq, id, deleted, comment: JSON.parse(JSON.stringify(comment)) as CommentData }));
  }

  get cursor(): number {
    return this.rows.at(-1)?.seq ?? 0;
  }

  post(c: CommentData, author: string): number {
    this.requests.push(`post ${c.id}`);
    if (this.rows.some((r) => r.id === c.id)) throw new Error('duplicate');
    this.rows.push({ seq: ++this.seq, id: c.id, author, deleted: false, comment: { ...c, author } });
    return this.seq;
  }

  patch(c: CommentData, author: string, manager = false): number {
    this.requests.push(`patch ${c.id}`);
    const old = this.rows.find((r) => r.id === c.id && !r.deleted);
    if (!old || (old.author !== author && !manager)) throw new Error('refused');
    this.rows = this.rows.filter((r) => r !== old);
    this.rows.push({ seq: ++this.seq, id: c.id, author: old.author, deleted: false, comment: { ...c, author: old.author } });
    return this.seq;
  }

  remove(id: string, author: string, manager = false): number {
    this.requests.push(`delete ${id}`);
    const old = this.rows.find((r) => r.id === id && !r.deleted);
    if (!old || (old.author !== author && !manager)) throw new Error('refused');
    this.rows = this.rows.filter((r) => r !== old);
    this.rows.push({ ...old, seq: ++this.seq, deleted: true });
    return this.seq;
  }
}

/** One person's copy of the document, syncing as the app does. */
class Copy {
  known: KnownComments;
  cursor = 0;
  doc: PdfDocument;

  constructor(
    readonly me: string,
    bytes: Uint8Array,
    readonly review: Review,
  ) {
    this.doc = PdfDocument.load(bytes);
    this.known = baselineComments(exportSharedComments(this.doc));
  }

  sync(): ReturnType<typeof planCommentSync> {
    const incoming = this.review.since(this.cursor);
    const cursor = this.review.cursor;
    const local = exportSharedComments(this.doc);
    const plan = planCommentSync(local, this.known, incoming, this.me);
    expect(applySharedComments(this.doc, plan.apply).errors).toEqual([]);
    removeSharedComments(this.doc, plan.removeHere);
    const sent: Record<string, number> = {};
    for (const c of plan.send) sent[c.id] = this.review.post(c, this.me);
    for (const c of plan.change) sent[c.id] = this.review.patch(c, this.me);
    for (const id of plan.remove) this.review.remove(id, this.me);
    this.known = settleCommentSync(this.known, plan, incoming, sent, exportSharedComments(this.doc), this.me);
    this.cursor = cursor;
    return plan;
  }

  contents(): Record<string, string | undefined> {
    return Object.fromEntries(exportSharedComments(this.doc).map((c) => [c.id, c.contents]));
  }

  /** Takes the document back to an earlier save, as an undo does. */
  restore(bytes: Uint8Array): void {
    this.doc = PdfDocument.load(bytes);
  }
}

describe('a shared review', () => {
  const start = async (): Promise<{ review: Review; alice: Copy; bob: Copy }> => {
    const bytes = base();
    const review = new Review();
    return { review, alice: new Copy('Alice', bytes, review), bob: new Copy('Bob', bytes, review) };
  };

  it('passes comments, edits and deletions between people', async () => {
    const { review, alice, bob } = await start();
    createAnnotation(alice.doc, { type: 'Text', pageIndex: 0, name: 'a1', rect: { x0: 40, y0: 700, x1: 58, y1: 718 }, contents: 'First', author: 'A. Local Name' });
    createAnnotation(alice.doc, { type: 'Ink', pageIndex: 0, name: 'a2', strokes: [[100, 100, 200, 200, 300, 100]], contents: 'Scribble' });
    expect(alice.sync().send.map((c) => c.id)).toEqual(['a1', 'a2']);
    const got = bob.sync();
    expect(got.apply.map((c) => c.id)).toEqual(['a1', 'a2']);
    expect(got.send).toEqual([]);
    expect(bob.contents()).toEqual({ a1: 'First', a2: 'Scribble' });
    // The server records who really wrote it, whatever the copy claimed.
    expect(exportSharedComments(bob.doc).find((c) => c.id === 'a1')!.author).toBe('Alice');

    // Nothing has changed, so nothing moves. What Alice sent does not come back to her as news.
    review.requests = [];
    expect(alice.sync()).toMatchObject({ send: [], change: [], remove: [], apply: [], removeHere: [], overruled: [] });
    expect(bob.sync()).toMatchObject({ send: [], change: [], remove: [], apply: [], removeHere: [], overruled: [] });
    expect(review.requests).toEqual([]);

    replyToAnnotation(bob.doc, 'a1', 'A reply', 'Bob', undefined, 'b1');
    bob.sync();
    alice.sync();
    const threads = commentThreads(alice.doc);
    expect(threads.find((t) => t.id === 'a1')!.replies.map((r) => r.contents)).toEqual(['A reply']);

    updateAnnotation(alice.doc, 'a1', { contents: 'First, reworded' });
    expect(alice.sync().change.map((c) => c.id)).toEqual(['a1']);
    expect(bob.sync().apply.map((c) => c.id)).toEqual(['a1']);
    expect(bob.contents().a1).toBe('First, reworded');

    moveAnnotation(alice.doc, 'a2', { x0: 200, y0: 300, x1: 420, y1: 420 });
    alice.sync();
    bob.sync();
    const [mine, theirs] = [alice, bob].map((p) => exportSharedComments(p.doc).find((c) => c.id === 'a2')!);
    expect(theirs.strokes).toEqual(mine.strokes);
    expect(theirs.bounds).toEqual(mine.bounds);

    deleteAnnotation(alice.doc, 'a2');
    expect(alice.sync().remove).toEqual(['a2']);
    expect(bob.sync().removeHere).toEqual(['a2']);
    expect(bob.contents().a2).toBeUndefined();
    expect(alice.sync().remove).toEqual([]);
    // A third person joining late gets the same result.
    const carol = new Copy('Carol', base(), review);
    carol.sync();
    expect(carol.contents()).toEqual({ a1: 'First, reworded', b1: 'A reply' });
    expect(commentThreads(carol.doc)[0].replies).toHaveLength(1);
  });

  it('does not let one person change or lose what another wrote', async () => {
    const { review, alice, bob } = await start();
    createAnnotation(alice.doc, { type: 'Text', pageIndex: 0, name: 'a1', rect: { x0: 40, y0: 700, x1: 58, y1: 718 }, contents: 'Mine' });
    alice.sync();
    const before = saveDocument(bob.doc);
    bob.sync();

    updateAnnotation(bob.doc, 'a1', { contents: 'Bob was here' });
    const edit = bob.sync();
    expect(edit.overruled).toEqual(['a1']);
    expect(edit.change).toEqual([]);
    expect(bob.contents().a1).toBe('Mine');

    // An undo that goes back before the comment arrived does not delete it for everyone.
    review.requests = [];
    bob.restore(before);
    expect(bob.contents().a1).toBeUndefined();
    const undo = bob.sync();
    expect(undo.remove).toEqual([]);
    expect(review.requests).toEqual([]);
    expect(bob.contents().a1).toBe('Mine');
  });

  it('settles a clash in favor of the newer change on the server', async () => {
    const { review, alice, bob } = await start();
    createAnnotation(alice.doc, { type: 'Text', pageIndex: 0, name: 'a1', rect: { x0: 40, y0: 700, x1: 58, y1: 718 }, contents: 'One' });
    alice.sync();
    bob.sync();
    // The review's owner changes Alice's comment on the server while Alice changes her own copy.
    review.patch({ ...exportSharedComments(bob.doc)[0], contents: 'From the owner' }, 'Owner', true);
    updateAnnotation(alice.doc, 'a1', { contents: 'From Alice' });
    const clash = alice.sync();
    expect(clash.overruled).toEqual(['a1']);
    expect(clash.change).toEqual([]);
    expect(alice.contents().a1).toBe('From the owner');
    expect(alice.sync()).toMatchObject({ change: [], apply: [], overruled: [] });
    review.remove('a1', 'Owner', true);
    updateAnnotation(alice.doc, 'a1', { contents: 'Too late' });
    expect(alice.sync().removeHere).toEqual(['a1']);
    expect(alice.contents().a1).toBeUndefined();
    expect(alice.sync()).toMatchObject({ send: [], change: [], remove: [] });
  });

  it('leaves comments that came with the document where they are', async () => {
    const doc = PdfDocument.load(base());
    createAnnotation(doc, { type: 'Text', pageIndex: 0, name: 'old', rect: { x0: 40, y0: 700, x1: 58, y1: 718 }, contents: 'Already here', author: 'Dana' });
    const bytes = saveDocument(doc);
    const review = new Review();
    const erin = new Copy('Erin', bytes, review);
    expect(erin.sync().send).toEqual([]);
    expect(review.requests).toEqual([]);
    // Even so, deleting someone else's stays local only until the next sync puts it back.
    deleteAnnotation(erin.doc, 'old');
    expect(erin.sync().remove).toEqual([]);
    expect(erin.contents().old).toBe('Already here');
  });
});
