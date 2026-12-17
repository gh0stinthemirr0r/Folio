// Edits a block of text on the first page of real PDFs and reports what came of it. Usage: node tools/run-ts.mjs tools/text-edit-check.ts <folder> [limit]
// Takes real PDFs, rewrites one word in a paragraph of each, and sees what changed on the page besides: renders before and
// after, and counts the pixels that differ outside the edited block.
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PdfDocument, buildEditModel, editTextBlock, pagesOf, saveDocument } from '../packages/core/src/index';
import { imageDifference, openPdf, renderPage } from '../packages/render/src/index';

const [dir, out, limitText] = process.argv.slice(3);
const limit = Number(limitText ?? 200);
const files: string[] = [];
const walk = (d: string): void => {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.pdf$/i.test(n)) files.push(p);
  }
};
walk(dir);
files.sort();
const log: string[] = [];
let edited = 0;
let clean = 0;
let troubled = 0;
const doneNames = new Set<string>();
for (const f of files) {
  if (edited >= limit) break;
  let doc: PdfDocument;
  const bytes = new Uint8Array(readFileSync(f));
  if (bytes.length > 3_000_000) continue;
  if (doneNames.has(f.split(/[\/]/).pop()!)) continue;
  try {
    doc = PdfDocument.load(bytes);
    if (pagesOf(doc).count === 0) continue;
    const model = buildEditModel(doc, 0);
    const block = model.blocks.find((b) => b.text.length > 120 && Math.abs(b.angle) < 2 && /\s\p{L}{5,}\s/u.test(b.text));
    if (!block) continue;
    const word = /\s(\p{L}{5,})\s/u.exec(block.text)![1];
    const pdf0 = await openPdf(bytes);
    const before = await renderPage(pdf0, 0, 60);
    await pdf0.close();
    const r = editTextBlock(doc, 0, block.id, { text: block.text.replace(word, `${word}x`) });
    const saved = saveDocument(doc);
    const pdf1 = await openPdf(saved);
    const after = await renderPage(pdf1, 0, 60);
    await pdf1.close();
    // Outside the block, nothing should change.
    const k = 60 / 72;
    const crop = pagesOf(doc).cropBox(pagesOf(doc).page(0).dict);
    const inBlock = (x: number, y: number): boolean => {
      const px = x / k + crop.x0;
      const py = crop.y1 - y / k;
      return px >= block.rect.x0 - 15 && px <= block.rect.x1 + 15 && py >= block.rect.y0 - 25 && py <= block.rect.y1 + 15;
    };
    let outside = 0;
    if (before.width === after.width && before.height === after.height) {
      for (let y = 0; y < before.height; y++) {
        for (let x = 0; x < before.width; x++) {
          if (inBlock(x, y)) continue;
          const i = (y * before.width + x) * 4;
          if (Math.abs(before.data[i] - after.data[i]) + Math.abs(before.data[i + 1] - after.data[i + 1]) + Math.abs(before.data[i + 2] - after.data[i + 2]) > 48) outside++;
        }
      }
    }
    const diff = imageDifference(before, after);
    const text = buildEditModel(PdfDocument.load(saved), 0).blocks.map((b) => b.text).join(' ');
    const found = text.replace(/\s+/g, '').includes(`${word}x`);
    edited++;
    const ok = outside < 12 && found;
    if (ok) clean++;
    else troubled++;
    log.push(`${ok ? 'ok ' : 'BAD'} ${f.split(/[\\/]/).pop()} word=${word} lines=${r.lines} rewritten=${r.rewritten} outside=${outside} diff=${diff.toFixed(4)} found=${found} fonts=${r.replacedFonts.join('|')}`);
  } catch (e) {
    troubled++;
    log.push(`ERR ${f.split(/[\\/]/).pop()} ${String(e).slice(0, 140)}`);
  }
}
writeFileSync(out, log.join('\n'));
console.log({ edited, clean, troubled });
