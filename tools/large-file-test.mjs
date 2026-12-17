// What happens to very large files: thousands of pages, and many megabytes of pictures, through the command line
// as a person would use it, in a process of its own so that its memory can be measured. Needs a build.
// Usage: node tools/large-file-test.mjs <work folder> [pages] [picture megabytes]
import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, statSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const cli = join(root, 'packages', 'cli', 'dist', 'folio.mjs');
const work = process.argv[2];
const pageCount = Number(process.argv[3] ?? 20000);
const pictureMb = Number(process.argv[4] ?? 1000);
mkdirSync(work, { recursive: true });

/** Writes a PDF of many pages, or of a few pages with very large pictures, straight to disk. */
function writeLarge(path, pages, pictureBytes) {
  const fd = openSync(path, 'w');
  let at = 0;
  const write = (data) => {
    const b = typeof data === 'string' ? Buffer.from(data, 'latin1') : data;
    writeSync(fd, b);
    at += b.length;
  };
  const offsets = [];
  const object = (n, body) => {
    offsets[n] = at;
    write(`${n} 0 obj\n${body}\nendobj\n`);
  };
  write('%PDF-1.7\n');
  const firstPage = 3;
  const kids = [];
  for (let i = 0; i < pages; i++) kids.push(`${firstPage + i * 2} 0 R`);
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, `<< /Type /Pages /Count ${pages} /Kids [${kids.join(' ')}] >>`);
  const pictureSide = pictureBytes ? Math.floor(Math.sqrt(pictureBytes / pages / 3)) : 0;
  for (let i = 0; i < pages; i++) {
    const n = firstPage + i * 2;
    const resources = pictureBytes
      ? `<< /XObject << /I ${firstPage + pages * 2 + i} 0 R >> >>`
      : '<< /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >>';
    object(n, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${n + 1} 0 R /Resources ${resources} >>`);
    const content = pictureBytes ? 'q 500 0 0 700 50 50 cm /I Do Q' : `BT /F1 12 Tf 72 720 Td (This is page ${i + 1} of a very long document, with words to find.) Tj ET`;
    object(n + 1, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  }
  if (pictureBytes) {
    for (let i = 0; i < pages; i++) {
      const n = firstPage + pages * 2 + i;
      const size = pictureSide * pictureSide * 3;
      offsets[n] = at;
      write(`${n} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${pictureSide} /Height ${pictureSide} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${size} >>\nstream\n`);
      const row = Buffer.alloc(pictureSide * 3);
      for (let x = 0; x < row.length; x += 3) {
        row[x] = (x + i * 40) % 251;
        row[x + 1] = (x * 3) % 241;
        row[x + 2] = i * 17 % 256;
      }
      for (let y = 0; y < pictureSide; y++) write(row);
      write('\nendstream\nendobj\n');
    }
  }
  const xref = at;
  const count = offsets.length;
  let table = `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (let i = 1; i < count; i++) table += `${String(offsets[i] ?? 0).padStart(10, '0')} 00000 n \n`;
  write(table);
  write(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  closeSync(fd);
}

const results = [];
/** Runs a command in a process of its own, with memory measured from the outside. */
function step(what, args) {
  const start = performance.now();
  const script = `import { spawnSync } from 'node:child_process'; const r = spawnSync(process.execPath, ['--max-old-space-size=8192', ${JSON.stringify(cli)}, ...${JSON.stringify(args)}], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 }); process.stdout.write(JSON.stringify({ status: r.status, err: String(r.stderr).slice(0, 300) }));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', maxBuffer: 1 << 24 });
  const seconds = (performance.now() - start) / 1000;
  const out = JSON.parse(r.stdout || '{"status":-1,"err":"no answer"}');
  results.push({ what, seconds: Number(seconds.toFixed(1)), ok: out.status === 0, note: out.status === 0 ? '' : out.err.split('\n')[0].slice(0, 90) });
  console.log(`${out.status === 0 ? 'ok  ' : 'FAIL'} ${what}: ${seconds.toFixed(1)} s${out.status === 0 ? '' : `, ${out.err.slice(0, 200)}`}`);
}
const mb = (p) => (statSync(p).size / 1048576).toFixed(0);

const long = join(work, 'long.pdf');
writeLarge(long, pageCount, 0);
console.log(`${pageCount} pages, ${mb(long)} MB`);
step('find the page count and properties', ['doc', 'info', long]);
step('read the text of one page in the middle', ['doc', 'text', long, '--pages', String(Math.floor(pageCount / 2))]);
step('stamp a header on every page', ['edit', 'header-footer', long, '--top-center', 'Long', '-o', join(work, 'long-stamped.pdf')]);
step('extract a hundred pages', ['pages', 'extract', long, '--pages', '1000-1099', '-o', join(work, 'long-part.pdf')]);
step('rotate every page', ['pages', 'rotate', long, '--degrees', '90', '-o', join(work, 'long-rotated.pdf')]);
step('optimize', ['optimize', 'run', long, '--preset', 'web', '-o', join(work, 'long-small.pdf')]);
step('combine it with itself', ['pages', 'merge', '--files', long, '--files', long, '-o', join(work, 'long-twice.pdf')]);

const heavy = join(work, 'heavy.pdf');
writeLarge(heavy, 20, pictureMb * 1048576);
console.log(`Pictures: ${mb(heavy)} MB`);
step('open a very large file and read its properties', ['doc', 'info', heavy]);
step('list its images', ['preflight', 'inventory', heavy]);
step('add a stamp', ['edit', 'stamp-text', heavy, '--text', 'Heavy', '-o', join(work, 'heavy-stamped.pdf')]);
step('extract one page', ['pages', 'extract', heavy, '--pages', '5', '-o', join(work, 'heavy-page.pdf')]);
step('shrink it', ['optimize', 'run', heavy, '--preset', 'web', '-o', join(work, 'heavy-small.pdf')]);
console.table(results);
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed} of ${results.length} finished`);
process.exit(failed ? 1 : 0);
