// Folio's clipboard reading, against Electron's real clipboard. It goes ahead only when the clipboard is empty, so that clearing it at
// the end puts it back exactly as it was. On Windows, a picture is put there by Windows' own clipboard, since Electron cannot write one.
// Usage: node tools/clipboard-check.mjs
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';

const root = process.cwd();
const work = mkdtempSync(join(tmpdir(), 'folio-clipboard-'));
buildSync({ entryPoints: [join(root, 'apps', 'desktop', 'src', 'main', 'clipboard.ts')], outfile: join(work, 'clipboard.cjs'), format: 'cjs', bundle: true, platform: 'node', logLevel: 'error' });
const electron = join(root, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');

const script = (body) => `const { app, clipboard, ClipboardItem } = require('electron');
const { clipboardContent } = require('./clipboard.cjs');
app.whenReady().then(async () => {
  const out = {};
  try { ${body} } catch (e) { out.error = String(e && e.message || e); }
  console.log('RESULT ' + JSON.stringify(out));
  app.exit(0);
});`;

const run = (name, body) => {
  writeFileSync(join(work, name), script(body));
  const r = spawnSync(electron, [join(work, name)], { encoding: 'utf8', timeout: 60000 });
  const line = (r.stdout + r.stderr).split('\n').find((l) => l.startsWith('RESULT '));
  return line ? JSON.parse(line.slice(7)) : { error: 'no answer' };
};

const empty = run('empty.cjs', `out.types = (await clipboard.read()).flatMap((i) => i.types);`);
if (empty.error || empty.types.length) {
  console.log(`Skipped: the clipboard is not empty (${(empty.types ?? []).join(', ') || empty.error}), and what is there might not be put back exactly.`);
  process.exit(0);
}

const checks = run('forms.cjs', `
  const put = (o) => clipboard.write([new ClipboardItem(Object.fromEntries(Object.entries(o).map(([k, v]) => [k, new Blob([v], { type: k })])))]);
  try {
    await put({ 'text/html': '<p><b>Minutes</b> of the meeting</p>', 'text/rtf': '{\\\\rtf1\\\\ansi {\\\\b Minutes} of the meeting}', 'text/plain': 'Minutes of the meeting' });
    out.word = (await clipboardContent(clipboard))?.kind;
    await put({ 'text/rtf': '{\\\\rtf1\\\\ansi {\\\\b Minutes} of the meeting}', 'text/plain': 'Minutes of the meeting' });
    out.wordpad = (await clipboardContent(clipboard))?.kind;
    await clipboard.writeText('Plain words');
    out.plain = (await clipboardContent(clipboard))?.kind;
  } finally {
    clipboard.clear();
  }`);
let picture = 'not tried, outside Windows';
if (process.platform === 'win32') {
  const placed = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', 'Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $b = New-Object System.Drawing.Bitmap 4,3; $b.SetPixel(0,0,[System.Drawing.Color]::Red); [System.Windows.Forms.Clipboard]::SetImage($b); "PLACED"'], { encoding: 'utf8' });
  if (placed.stdout.includes('PLACED')) {
    const read = run('picture.cjs', `const c = await clipboardContent(clipboard); out.kind = c && c.kind; out.png = !!(c && c.png && c.png[1] === 0x50 && c.png[2] === 0x4e && c.png[3] === 0x47); clipboard.clear();`);
    picture = read.kind === 'image' && read.png ? 'image' : JSON.stringify(read);
  }
}
const after = run('after.cjs', `out.types = (await clipboard.read()).flatMap((i) => i.types);`);
const ok = checks.word === 'html' && checks.wordpad === 'rtf' && checks.plain === 'text' && (picture === 'image' || process.platform !== 'win32') && after.types?.length === 0;
console.log(JSON.stringify({ ...checks, picture, leftEmpty: after.types?.length === 0 }));
console.log(ok ? 'All clipboard forms read as expected, and the clipboard was left empty, as it was.' : 'Something differed.');
process.exit(ok ? 0 : 1);
