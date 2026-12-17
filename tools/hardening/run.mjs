// Hardening driver: each PDF gets its own process with a time limit, so a hang or crash is a recorded
// result for that file rather than the end of the run.
// Usage: node tools/hardening/run.mjs <pdf-dir> <report.json> [concurrency] [limit]
import { spawn } from 'node:child_process';
import { readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const [dir, reportPath, conc = '8', limit = '100000'] = process.argv.slice(2);
const bundle = join(root, '.folio-cache', 'hardening-worker.mjs');
await build({
  entryPoints: [join(here, 'worker.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: bundle,
  external: ['pdfjs-dist', 'pdfjs-dist/*', '@napi-rs/canvas', 'jpeg-js'],
  alias: { '@folio/core': join(root, 'packages/core/src/index.ts') },
  logLevel: 'error',
});
const files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.pdf') && statSync(join(dir, f)).size < 30e6).sort().slice(0, Number(limit));
const results = [];
let next = 0;
const TIME_LIMIT = 90_000;
function runOne(file) {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['--max-old-space-size=2048', '--stack-size=8000', bundle, join(dir, file)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      results.push({ file, hang: true });
      done();
    }, TIME_LIMIT);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => {
      clearTimeout(timer);
      if (results.some((r) => r.file === file && r.hang)) return;
      const line = out.trim().split('\n').pop();
      try {
        results.push(JSON.parse(line));
      } catch {
        results.push({ file, crash: `exit ${code}: ${err.trim().split('\n').slice(-2).join(' ').slice(0, 300)}` });
      }
      done();
    });
  });
}
await Promise.all(Array.from({ length: Number(conc) }, async () => {
  while (next < files.length) {
    const f = files[next++];
    await runOne(f);
  }
}));
const by = (fn) => results.filter(fn);
const textRows = by((r) => typeof r.textCoverage === 'number');
const summary = {
  total: results.length,
  opened: by((r) => r.load === 'ok').length,
  password: by((r) => r.load === 'password').length,
  oracleRejected: by((r) => r.oracle === 'rejected').length,
  recovered: by((r) => r.recovered).length,
  hangs: by((r) => r.hang).map((r) => r.file),
  crashes: by((r) => r.crash).map((r) => [r.file, r.crash]),
  loadFailWhereOracleOpens: by((r) => String(r.load).startsWith('fail') && r.oraclePages !== undefined).map((r) => [r.file, r.load]),
  analyzeFail: by((r) => String(r.analyze).startsWith('fail')).map((r) => [r.file, r.analyze]),
  saveFail: by((r) => String(r.save).startsWith('fail')).map((r) => [r.file, r.save]),
  reloadBad: by((r) => r.reload && r.reload !== 'ok').map((r) => [r.file, r.reload]),
  pageCountDiff: by((r) => r.oraclePages !== undefined && r.pages !== undefined && r.oraclePages !== r.pages).map((r) => [r.file, r.pages, r.oraclePages]),
  rewritePagesDiffer: by((r) => r.rewritePagesDiffer).map((r) => [r.file, r.rewritePagesDiffer]),
  visualDiff: by((r) => r.visualDiff > 0.005).map((r) => [r.file, r.visualDiff]).sort((a, b) => b[1] - a[1]),
  lowText: textRows.filter((r) => r.textCoverage < 0.8).map((r) => [r.file, r.textCoverage]).sort((a, b) => a[1] - b[1]),
  meanTextCoverage: textRows.length ? Number((textRows.reduce((a, r) => a + r.textCoverage, 0) / textRows.length).toFixed(4)) : null,
  textChecked: textRows.length,
};
writeFileSync(reportPath, JSON.stringify({ summary, results }, null, 1));
const counts = Object.fromEntries(Object.entries(summary).map(([k, v]) => [k, Array.isArray(v) ? v.length : v]));
console.log('HARDENING ' + JSON.stringify(counts));
