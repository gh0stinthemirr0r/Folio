// Builds the Explorer handlers and checks them by calling their COM interfaces directly, without
// registering anything, so this changes nothing on the machine. Pages are drawn by the real command
// line. Usage: node tools/shell-smoke.mjs <file.pdf>. Windows only.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

if (process.platform !== 'win32') {
  console.log('Explorer handlers are for Windows, so nothing was checked.');
  process.exit(0);
}
const root = resolve(import.meta.dirname, '..');
const work = mkdtempSync(join(tmpdir(), 'folio-shell-test-'));
const csc = join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const shell = join(root, 'deploy', 'windows', 'shell');
const refs = ['/r:System.dll', '/r:System.Drawing.dll', '/r:System.Windows.Forms.dll'];
const dll = join(work, 'FolioShell.dll');
const exe = join(work, 'ShellTest.exe');
const build = (args) => {
  const r = spawnSync(csc, ['/nologo', '/warn:4', ...args], { encoding: 'utf8' });
  if (r.status !== 0) {
    console.log(r.stdout);
    process.exit(1);
  }
};
build(['/target:library', `/out:${dll}`, ...refs, join(shell, 'FolioShell.cs')]);
build(['/target:exe', `/out:${exe}`, ...refs, `/r:${dll}`, join(shell, 'ShellTest.cs')]);
console.log('ok   the handlers build with what ships with Windows');

// Stands in for Folio.exe, by the same arguments, through the command line.
const cli = join(root, 'packages', 'cli', 'dist', 'folio.mjs');
const shim = join(work, 'render.cmd');
writeFileSync(shim, `@echo off\r\nnode "${cli}" export thumbnail %2 --size %4 --page %5 -o %3 >nul\r\nexit /b %ERRORLEVEL%\r\n`);
copyFileSync(process.argv[2], join(work, 'sample.pdf'));
const run = spawnSync(exe, [join(work, 'sample.pdf'), work], { encoding: 'utf8', timeout: 120000, env: { ...process.env, FOLIO_SHELL_RENDERER: shim } });
console.log(run.stdout);
if (run.stderr) console.log(run.stderr);
console.log(`Pictures are in ${work}`);
process.exit(run.status ?? 1);
