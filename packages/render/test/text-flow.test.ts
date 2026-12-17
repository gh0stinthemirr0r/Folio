// Editing text in place: paragraphs flow, what a change does not touch stays as it was, and looks and order survive.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { N, PdfDict, PdfDocument, PdfString, analyzePage, buildEditModel, editTextBlock, findText, fontsOf, newStream, pagesOf, saveDocument } from '@folio/core';
import { bundledFontPath, openPdf, pageText, renderPage } from '../src/index';

function pageOf(content: string): PdfDocument {
  const d = PdfDocument.create();
  const tree = pagesOf(d);
  const page = tree.addPage().dict;
  const fonts = fontsOf(d);
  tree.resources(page).set('Font', new PdfDict({ F1: fonts.standard('Helvetica').ref, F2: fonts.standard('Helvetica-Bold').ref }));
  tree.addContent(page, new TextEncoder().encode(content));
  return d;
}

const line = (x: number, y: number, s: string, font = 'F1', size = 12): string => `BT /${font} ${size} Tf ${x} ${y} Td (${s}) Tj ET\n`;

/** A paragraph that wrapped at about 300 points, then a short one, and something further down. */
const wrappedPage = (): PdfDocument => pageOf([
  line(72, 700, 'The quick brown fox jumps over the lazy dog and runs'),
  line(72, 686, 'on through the long grass of the meadow until the sun'),
  line(72, 672, 'goes down behind the hills.'),
  line(72, 600, 'A second block further below.'),
  line(72, 72, 'Page 1'),
].join(''));

const words = (d: PdfDocument): Array<{ text: string; x: number; y: number; font: string }> => {
  const out: Array<{ text: string; x: number; y: number; font: string }> = [];
  const content = analyzePage(d, pagesOf(d).page(0).dict);
  for (const run of content.texts) {
    for (const g of run.glyphs) {
      if (g.text !== ' ') out.push({ text: g.text, x: g.x, y: g.y, font: run.font.displayName });
    }
  }
  return out;
};
const reload = (d: PdfDocument): PdfDocument => PdfDocument.load(saveDocument(d));
const blockWith = (d: PdfDocument, s: string): ReturnType<typeof buildEditModel>['blocks'][number] => {
  const b = buildEditModel(d, 0).blocks.find((x) => x.text.includes(s));
  if (!b) throw new Error(`no block with ${s}`);
  return b;
};

describe('paragraphs in a block', () => {
  it('joins lines that wrapped, and keeps lines that were broken on purpose', () => {
    const b = blockWith(wrappedPage(), 'quick brown');
    expect(b.text).toBe('The quick brown fox jumps over the lazy dog and runs on through the long grass of the meadow until the sun goes down behind the hills.');
    expect(b.paragraphs).toHaveLength(1);
    const d = pageOf([line(72, 700, 'First short line.'), line(72, 686, 'A second line that happens to be rather longer than it.')].join(''));
    expect(blockWith(d, 'First').text).toBe('First short line.\nA second line that happens to be rather longer than it.');
  });

  it('puts a word broken at a line end back together, unless the page shows it with its hyphen', () => {
    const d = pageOf([line(72, 700, 'Something rather long that ends in a broken exam-'), line(72, 686, 'ple and carries on across to the next line of text.')].join(''));
    expect(blockWith(d, 'Something').text).toContain('broken example and');
    const e = pageOf([
      line(72, 700, 'Something rather long that ends in a broken well-'),
      line(72, 686, 'known and carries on across to the next line of text.'),
      line(72, 500, 'A well-known phrase.'),
    ].join(''));
    expect(blockWith(e, 'Something').text).toContain('broken well-known and');
  });

  it('reads a list marker and how far text hangs beside it', () => {
    const d = pageOf([
      line(72, 700, '\\225 An item that goes on for long enough to reach the end of its'),
      line(84, 686, 'line and wrap around.'),
    ].join(''));
    const p = blockWith(d, 'An item').paragraphs[0];
    expect(p.list?.kind).toBe('bullet');
    expect(p.list?.hang).toBeCloseTo(12, 1);
  });

  it('says what looks different within a block', () => {
    const d = pageOf(`BT /F1 12 Tf 72 700 Td (Plain then ) Tj /F2 12 Tf (strong) Tj /F1 12 Tf ( words.) Tj ET\n`);
    const b = blockWith(d, 'strong');
    const strong = b.spans.find((s) => s.bold)!;
    expect(b.text.slice(strong.from, strong.to).trim()).toBe('strong');
  });
});

describe('a change to a paragraph', () => {
  it('flows the words on from where it changed, and leaves what is before that alone', async () => {
    const d = wrappedPage();
    const before = words(d);
    const b = blockWith(d, 'quick brown');
    const r = editTextBlock(d, 0, b.id, { text: b.text.replace('long grass', 'long and rather wet grass') });
    expect(r.ok).toBe(true);
    const re = reload(d);
    const after = words(re);
    // The first line has the same glyphs in the same place.
    const firstLine = (all: typeof before): typeof before => all.filter((g) => g.y === 700).sort((p, q) => p.x - q.x);
    expect(firstLine(after)).toEqual(firstLine(before));
    expect(r.rewritten).toBe(2);
    const t = await text(saveDocument(re));
    expect(t.replace(/\s+/g, ' ')).toContain('long and rather wet grass of the meadow');
    expect(blockWith(re, 'quick brown').text).toBe(b.text.replace('long grass', 'long and rather wet grass'));
    // The second block is where it was.
    expect(findText(re, { query: 'second block' })[0].rects[0].y0).toBeCloseTo(findText(wrappedPage(), { query: 'second block' })[0].rects[0].y0, 2);
  });

  it('does nothing at all when nothing changed', () => {
    const d = wrappedPage();
    const bytes = pagesOf(d).contentBytes(pagesOf(d).page(0).dict);
    const b = blockWith(d, 'quick brown');
    expect(editTextBlock(d, 0, b.id, { text: b.text })).toMatchObject({ ok: true, rewritten: 0 });
    expect(pagesOf(d).contentBytes(pagesOf(d).page(0).dict)).toEqual(bytes);
  });

  it('keeps a bold word bold when the words around it change', () => {
    const d = pageOf(`BT /F1 12 Tf 72 700 Td (Plain then ) Tj /F2 12 Tf (strong) Tj /F1 12 Tf ( words.) Tj ET\n`);
    const b = blockWith(d, 'strong');
    editTextBlock(d, 0, b.id, { text: 'Changed then strong words here.' });
    const re = reload(d);
    const fonts = words(re);
    const strong = fonts.filter((g) => g.font.includes('Bold')).map((g) => g.text).join('');
    expect(strong).toBe('strong');
    expect(fonts.filter((g) => !g.font.includes('Bold')).map((g) => g.text).join('')).toBe('Changedthenwordshere.');
  });

  it('changes the look of part of the text', () => {
    const d = wrappedPage();
    const b = blockWith(d, 'second block');
    const from = b.text.indexOf('second');
    editTextBlock(d, 0, b.id, { text: b.text, spans: [{ from, to: from + 6, bold: true, color: [1, 0, 0] }] });
    const re = reload(d);
    const reds = analyzePage(re, pagesOf(re).page(0).dict).texts.filter((r) => r.fill.rgb[0] > 0.9 && r.text.trim());
    expect(reds.map((r) => r.text).join('').trim()).toBe('second');
    expect(reds[0].font.isBold).toBe(true);
    expect(blockWith(re, 'second block').text).toBe(b.text);
  });

  it('uses another font only for what the document font cannot draw', () => {
    const made = PdfDocument.create();
    const tree = pagesOf(made);
    const page = tree.addPage().dict;
    const font = fontsOf(made).embed(new Uint8Array(readFileSync(bundledFontPath('LiberationSans-Regular.ttf'))));
    tree.resources(page).set('Font', new PdfDict({ E1: font.ref }));
    const hex = (s: string): string => `<${[...font.encodeString(s).bytes].map((x) => x.toString(16).padStart(2, '0')).join('')}>`;
    tree.addContent(page, new TextEncoder().encode(`BT /E1 12 Tf 72 700 Td ${hex('Short words in a subset.')} Tj ET\n`));
    const d = reload(made);
    const b = blockWith(d, 'Short words');
    const r = editTextBlock(d, 0, b.id, { text: 'Short words in a subset, QZ.' });
    expect(r.replacedFonts.length).toBe(1);
    const re = reload(d);
    const all = analyzePage(re, pagesOf(re).page(0).dict).texts;
    expect(all.map((t) => t.text).join('').replace(/\s/g, '')).toBe('Shortwordsinasubset,QZ.');
    const kept = all.filter((t) => t.font.displayName.includes('Liberation'));
    expect(kept.map((t) => t.text).join('')).toContain('Short words in a');
    expect(kept.map((t) => t.text).join('')).not.toContain('QZ');
  });

  it('keeps colors that are not RGB as they were', () => {
    const d = pageOf(`0.1 0.2 0.3 0.4 k\n${line(72, 700, 'Text in process color.')}`);
    const b = blockWith(d, 'process');
    editTextBlock(d, 0, b.id, { text: 'New text in process color.' });
    const re = reload(d);
    const run = analyzePage(re, pagesOf(re).page(0).dict).texts.find((t) => t.text.includes('New'))!;
    expect(run.fill.space.family).toBe('DeviceCMYK');
    run.fill.comps.forEach((c, i) => expect(c).toBeCloseTo([0.1, 0.2, 0.3, 0.4][i], 5));
  });

  it('keeps text under what was painted over it', async () => {
    const d = pageOf(`${line(72, 700, 'Under a box.')}1 0 0 rg 60 690 200 30 re f\n`);
    const b = blockWith(d, 'Under');
    editTextBlock(d, 0, b.id, { text: 'Still under the box.' });
    const pdf = await openPdf(saveDocument(d));
    const r = await renderPage(pdf, 0, 72);
    await pdf.close();
    // Nothing but the box inside it: the text is beneath.
    let dark = 0;
    for (let y = 792 - 718; y < 792 - 692; y++) {
      for (let x = 62; x < 258; x++) {
        const i = (y * r.width + x) * 4;
        if (r.data[i] < 200) dark++;
      }
    }
    expect(dark).toBe(0);
  });

  it('keeps edited text in the tags of the document', () => {
    const d = pageOf(`/P <</MCID 7>> BDC ${line(72, 700, 'Tagged words.')}EMC\n`);
    const b = blockWith(d, 'Tagged');
    editTextBlock(d, 0, b.id, { text: 'Tagged and changed words.' });
    const re = reload(d);
    const run = analyzePage(re, pagesOf(re).page(0).dict).texts.find((t) => t.text.includes('changed'))!;
    expect(run.mcid).toBe(7);
  });

  it('keeps text in tags that end inside the text object', () => {
    const d = pageOf(`BT /F1 12 Tf 72 700 Td /P <</MCID 3>> BDC (Tagged inside.) Tj EMC ET\n`);
    const b = blockWith(d, 'Tagged');
    editTextBlock(d, 0, b.id, { text: 'Tagged inside, changed.' });
    const re = reload(d);
    const run = analyzePage(re, pagesOf(re).page(0).dict).texts.find((t) => t.text.includes('changed'))!;
    expect(run.mcid).toBe(3);
  });

  it('leaves later text in the same object where it was', () => {
    const d = pageOf(`BT /F1 12 Tf 72 700 Td (One two. ) Tj (Three four.) Tj 0 -300 Td (Far below.) Tj ET\n`);
    const before = findText(d, { query: 'Far below' })[0].rects[0];
    const b = blockWith(d, 'One two');
    editTextBlock(d, 0, b.id, { text: 'Changed.' });
    const re = reload(d);
    expect(findText(re, { query: 'Far below' })[0].rects[0].x0).toBeCloseTo(before.x0, 2);
    expect(findText(re, { query: 'Far below' })[0].rects[0].y0).toBeCloseTo(before.y0, 2);
  });

  it('lets a single line grow across the page, and keeps a centered one in the middle', () => {
    const d = pageOf(line(72, 700, 'Short.'));
    const b = blockWith(d, 'Short');
    const long = 'Short no longer, this line now holds enough words to need a good deal more room.';
    editTextBlock(d, 0, b.id, { text: long });
    expect(blockWith(reload(d), 'Short').lines).toHaveLength(1);
    const c = pageOf(line(306 - 14.67, 700, 'Titled'));
    const t = blockWith(c, 'Titled');
    expect(t.align).toBe('center');
    editTextBlock(c, 0, t.id, { text: 'A much longer title' });
    const r = blockWith(reload(c), 'longer').rect;
    expect((r.x0 + r.x1) / 2).toBeCloseTo(306, 0);
  });

  it('keeps a turned line turned', () => {
    const d = pageOf(`BT /F1 12 Tf 0 1 -1 0 100 400 Tm (Turned text) Tj ET\n`);
    const b = blockWith(d, 'Turned');
    editTextBlock(d, 0, b.id, { text: 'Turned text that is longer than it was' });
    const re = reload(d);
    const run = analyzePage(re, pagesOf(re).page(0).dict).texts.find((t) => t.text.includes('longer'))!;
    expect(run.dir.y).toBeCloseTo(1, 3);
    expect(run.glyphs[0].x).toBeCloseTo(100, 1);
    expect(run.glyphs[0].y).toBeCloseTo(400, 1);
  });

  it('moves a block as it is when only its place changes', () => {
    const d = wrappedPage();
    const before = words(d).filter((g) => g.y >= 672);
    const b = blockWith(d, 'quick brown');
    const r = editTextBlock(d, 0, b.id, { text: b.text, rect: { x0: b.rect.x0 + 30, x1: b.rect.x1 + 30, y0: b.rect.y0 - 50, y1: b.rect.y1 - 50 } });
    expect(r.rewritten).toBe(0);
    const after = words(reload(d)).filter((g) => g.y < 672 && g.y > 610);
    expect(after).toHaveLength(before.length);
    for (let i = 0; i < before.length; i++) {
      expect(after[i].x).toBeCloseTo(before[i].x + 30, 2);
      expect(after[i].y).toBeCloseTo(before[i].y - 50, 2);
    }
  });
});

describe('paragraph controls', () => {
  const lines = (d: PdfDocument, s: string): Array<{ text: string; x: number; baseline: number }> => blockWith(d, s).lines.map((l) => ({ text: l.text, x: l.x, baseline: l.baseline }));

  it('makes a bulleted list with lines that hang beside the marker, and takes it off again', () => {
    const d = pageOf([line(72, 700, 'One thing to say.'), line(72, 686, 'Another thing that needs to go on for a while so that it wraps onto a line of its own.')].join(''));
    const b = blockWith(d, 'One thing');
    editTextBlock(d, 0, b.id, { text: b.text, list: 'bullet', rect: { x0: 72, x1: 300, y0: 600, y1: b.rect.y1 } });
    let re = reload(d);
    const m = buildEditModel(re, 0).blocks;
    const all = m.flatMap((x) => x.lines);
    expect(all[0].text.startsWith('• One')).toBe(true);
    const second = all.find((l) => l.text.startsWith('• Another'))!;
    const wrapped = all[all.indexOf(second) + 1];
    expect(wrapped.x).toBeGreaterThan(second.x + 6);
    const again = buildEditModel(re, 0).blocks.find((x) => x.text.includes('One thing'))!;
    editTextBlock(re, 0, again.id, { text: again.text, list: 'none' });
    re = reload(re);
    expect(blockWith(re, 'One thing').text.startsWith('One thing')).toBe(true);
    expect(blockWith(re, 'One thing').text).not.toContain('•');
  });

  it('numbers a list, by letters and roman numerals too', () => {
    for (const [list, first, second] of [['number', '1.', '2.'], ['letter', 'a.', 'b.'], ['roman', 'i.', 'ii.']] as const) {
      const d = pageOf([line(72, 700, 'Alpha.'), line(72, 686, 'Beta is a little longer.')].join(''));
      const b = blockWith(d, 'Alpha');
      editTextBlock(d, 0, b.id, { text: b.text, list });
      const t = blockWith(reload(d), 'Alpha').text.split('\n');
      expect(t).toHaveLength(2);
      expect(t[0].startsWith(`${first} `)).toBe(true);
      expect(t[1].startsWith(`${second} `)).toBe(true);
    }
  });

  it('hangs what a person types as a list', () => {
    const d = pageOf(line(72, 700, 'Some plain words that are here to be replaced by what follows now.'));
    const b = blockWith(d, 'plain words');
    editTextBlock(d, 0, b.id, { text: '• A typed item that goes on for long enough that it has to wrap around to another line, and maybe more besides that.', rect: { x0: 72, x1: 300, y0: 600, y1: b.rect.y1 } });
    const l = lines(reload(d), 'typed item');
    expect(l.length).toBeGreaterThan(1);
    expect(l[1].x).toBeGreaterThan(l[0].x + 6);
  });

  it('sets space between paragraphs and between lines, and indents', () => {
    const d = pageOf([line(72, 700, 'One.'), line(72, 686, 'Two is longer than one.')].join(''));
    const b = blockWith(d, 'One.');
    editTextBlock(d, 0, b.id, { text: b.text, paragraphSpacing: 10, lineHeight: 20, leftIndent: 15, firstLineIndent: 5, rect: { x0: 72, x1: 400, y0: b.rect.y0, y1: b.rect.y1 } });
    const all = words(reload(d));
    const ys = [...new Set(all.map((g) => g.y))].sort((p, q) => q - p);
    expect(ys[0] - ys[1]).toBeCloseTo(30, 1);
    expect(Math.min(...all.map((g) => g.x))).toBeCloseTo(72 + 15 + 5, 1);
  });

  it('sets letter spacing and width of letters', () => {
    const d = pageOf(line(72, 700, 'Stretch me.'));
    const plain = findText(d, { query: 'Stretch me.' })[0].rects[0];
    const b = blockWith(d, 'Stretch');
    editTextBlock(d, 0, b.id, { text: b.text, characterSpacing: 1, horizontalScale: 120 });
    const r = findText(reload(d), { query: 'Stretch me.' })[0].rects[0];
    expect(r.x1 - r.x0).toBeGreaterThan((plain.x1 - plain.x0) * 1.2 + 8);
  });

  it('justifies lines in fonts that do not use one byte for a space', () => {
    const made = PdfDocument.create();
    const tree = pagesOf(made);
    const page = tree.addPage().dict;
    const font = fontsOf(made).embed(new Uint8Array(readFileSync(bundledFontPath('LiberationSans-Regular.ttf'))));
    tree.resources(page).set('Font', new PdfDict({ E1: font.ref }));
    const text = 'Words that fill up a line of their own and then go on to the next line so that there are several of them to justify in the end, and then some more to be sure.';
    const hex = (s: string): string => `<${[...font.encodeString(s).bytes].map((x) => x.toString(16).padStart(2, '0')).join('')}>`;
    tree.addContent(page, new TextEncoder().encode(`BT /E1 12 Tf 72 700 Td ${hex(text)} Tj ET\n`));
    const d = reload(made);
    const b = blockWith(d, 'Words that');
    editTextBlock(d, 0, b.id, { text: b.text, align: 'justify', rect: { x0: 72, x1: 372, y0: 500, y1: b.rect.y1 } });
    const l = blockWith(reload(d), 'Words that').lines;
    expect(l.length).toBeGreaterThan(2);
    for (const one of l.slice(0, -1)) expect(one.rect.x1).toBeCloseTo(372, 0);
    expect(l[l.length - 1].rect.x1).toBeLessThan(372);
  });
});

describe('text across blocks', () => {
  const columns = (): PdfDocument => pageOf([
    line(72, 700, 'The first column of text has words in it that'),
    line(72, 686, 'take up all of the room it has, right up to its end.'),
    line(350, 700, 'The second column starts out with this.'),
  ].join(''));

  it('runs on into the next block when text no longer fits', async () => {
    const d = columns();
    const a = blockWith(d, 'first column');
    const c = blockWith(d, 'second column');
    const more = `${a.text} And there is a new sentence here that is too long for this column to hold within its two lines of room.`;
    const r = editTextBlock(d, 0, a.id, { text: more, flowInto: [c.id] });
    expect(r.ok).toBe(true);
    const re = reload(d);
    const left = blockWith(re, 'first column');
    expect(left.rect.y0).toBeGreaterThan(680);
    const t = (await text(saveDocument(re))).replace(/\s+/g, ' ');
    expect(t).toContain('too long for this column to hold');
    expect(t).toContain('The second column starts out with this.');
    const inSecond = findText(re, { query: 'second column starts' })[0].rects[0];
    expect(inSecond.x0).toBeGreaterThan(340);
  });

  it('runs on across pages', async () => {
    const d = pageOf(line(72, 700, 'A line that takes all the room in this block, for what comes next.'));
    const tree = pagesOf(d);
    const second = tree.addPage().dict;
    tree.resources(second).set('Font', tree.resources(tree.page(0).dict).get('Font')!);
    tree.addContent(second, new TextEncoder().encode(line(72, 700, 'What was on the next page.')));
    const a = blockWith(d, 'takes all');
    const c = buildEditModel(d, 1).blocks[0];
    editTextBlock(d, 0, a.id, { text: `${a.text} And some more words that have to go on the next page, which is what they do.`, flowInto: [c.id], rect: { x0: 72, x1: 500, y0: 690, y1: a.rect.y1 } });
    const pdf = await openPdf(saveDocument(d));
    expect((await pageText(pdf, 1)).replace(/\s+/g, ' ')).toContain('What was on the next page.');
    expect((await pageText(pdf, 1)).replace(/\s+/g, ' ')).toContain('which is what they do');
    await pdf.close();
  });

  it('moves what is below when asked, leaving the other column and the foot of the page alone', () => {
    const d = pageOf([
      line(72, 700, 'A block in the left column that is going to grow.'),
      line(72, 650, 'What comes below it in that column.'),
      line(350, 650, 'Beside it, in the other column.'),
      `0 0 1 rg 72 600 100 20 re f\n`,
      line(72, 40, 'Foot of the page, page 1'),
    ].join(''));
    const below = findText(d, { query: 'comes below' })[0].rects[0];
    const beside = findText(d, { query: 'Beside it' })[0].rects[0];
    const a = blockWith(d, 'going to grow');
    const r = editTextBlock(d, 0, a.id, {
      text: `${a.text} Now it has many more words in it, so that it takes up another line or two than it did before.`,
      rect: { x0: 72, x1: 340, y0: a.rect.y0, y1: a.rect.y1 },
      pushBelow: true,
    });
    expect(r.moved).toBeGreaterThanOrEqual(2);
    const re = reload(d);
    const lines = blockWith(re, 'going to grow').lines;
    const grown = lines[0].baseline - lines[lines.length - 1].baseline;
    expect(grown).toBeGreaterThan(20);
    expect(findText(re, { query: 'comes below' })[0].rects[0].y0).toBeCloseTo(below.y0 - grown, 1);
    expect(findText(re, { query: 'comes below' })[0].rects[0].x0).toBeCloseTo(below.x0, 1);
    expect(findText(re, { query: 'Beside it' })[0].rects[0].y0).toBeCloseTo(beside.y0, 2);
    const box = buildEditModel(re, 0).objects.find((o) => o.kind === 'path')!;
    expect(box.rect.y0).toBeCloseTo(600 - grown, 1);
    expect(findText(re, { query: 'Foot of the page' })[0].rects[0].y0).toBeLessThan(45);
  });

  it('says when text now runs into what is below, or off the page', () => {
    const d = pageOf([line(72, 700, 'A block that grows.'), line(72, 660, 'What is below it.')].join(''));
    const a = blockWith(d, 'grows');
    const r = editTextBlock(d, 0, a.id, { text: `${a.text}\nAnd\nmore\nlines\nnow.` });
    expect(r.overlaps).toBe(1);
    const low = pageOf(line(72, 20, 'Near the foot.'));
    const f = blockWith(low, 'Near the foot');
    expect(editTextBlock(low, 0, f.id, { text: `${f.text}\nAnd\nmore.` }).overflow).toBeGreaterThan(0);
  });

  it('moves text that shares an operator with text that stays, by its own glyphs', () => {
    const d = pageOf(`BT /F1 12 Tf 72 700 Td [(Grows here.) -28000 (Beside it stays.)] TJ 0 -40 Td (Below.) Tj ET\n`);
    const stays = findText(d, { query: 'Beside it' })[0].rects[0];
    const below = findText(d, { query: 'Below.' })[0].rects[0];
    const a = blockWith(d, 'Grows');
    editTextBlock(d, 0, a.id, { text: `${a.text}\nAnd another line.`, pushBelow: true });
    const re = reload(d);
    expect(findText(re, { query: 'Beside it' })[0].rects[0].y0).toBeCloseTo(stays.y0, 2);
    expect(findText(re, { query: 'Below.' })[0].rects[0].y0).toBeLessThan(below.y0 - 5);
    expect(findText(re, { query: 'Below.' })[0].rects[0].x0).toBeCloseTo(below.x0, 2);
  });
});

async function text(bytes: Uint8Array): Promise<string> {
  const pdf = await openPdf(bytes);
  const t = await pageText(pdf, 0);
  await pdf.close();
  return t;
}

describe('what editing depends on', () => {
  it('writes small numbers with their digits, so that rewriting a page does not move anything', async () => {
    const { formatNumber } = await import('@folio/core');
    expect(formatNumber(0.0000787402)).toBe('0.0000787402');
    expect(formatNumber(0.5)).toBe('0.5');
    expect(formatNumber(12.3456789)).toBe('12.345679');
    expect(formatNumber(1e-18)).toBe('0');
    expect(formatNumber(-1e-18)).toBe('0');
    expect(formatNumber(0.1 + 0.2)).toBe('0.3');
  });

  it('encodes text in a composite font by how long its codes are', () => {
    const d = PdfDocument.create();
    const tree = pagesOf(d);
    const page = tree.addPage().dict;
    const cmap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /OneByte def /CMapType 1 def
1 begincodespacerange <00> <ff> endcodespacerange
1 begincidrange <00> <ff> 0 endcidrange
endcmap end end`;
    const unicode = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap
1 begincodespacerange <00> <ff> endcodespacerange
3 beginbfchar <41> <0041> <42> <0042> <20> <0020> endbfchar
endcmap end end`;
    const stream = (s: string): unknown => d.alloc(newStream(new TextEncoder().encode(s), new PdfDict()));
    const font = d.alloc(new PdfDict({
      Type: N('Font'), Subtype: N('Type0'), BaseFont: N('Plain'), Encoding: stream(cmap) as never, ToUnicode: stream(unicode) as never,
      DescendantFonts: [new PdfDict({ Type: N('Font'), Subtype: N('CIDFontType2'), BaseFont: N('Plain'), CIDSystemInfo: new PdfDict({ Registry: new PdfString(new TextEncoder().encode('Adobe')), Ordering: new PdfString(new TextEncoder().encode('Identity')), Supplement: 0 }), DW: 500 })],
    }));
    tree.resources(page).set('Font', new PdfDict({ C1: font }));
    tree.addContent(page, new TextEncoder().encode('BT /C1 12 Tf 72 700 Td (AB A) Tj ET\n'));
    const b = blockWith(d, 'AB');
    editTextBlock(d, 0, b.id, { text: 'BA B' });
    const run = analyzePage(d, pagesOf(d).page(0).dict).texts.find((t) => t.text.includes('BA'))!;
    expect(run.text).toBe('BA B');
    expect(run.glyphs).toHaveLength(4);
    expect(run.bbox.x1 - run.bbox.x0).toBeCloseTo(24, 1);
  });
});
