// How the server holds up: many people at once on a real server process, with what they do most, and what it costs.
// Needs a build. Usage: node tools/load-test.mjs [people] [seconds]
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const people = Number(process.argv[2] ?? 50);
const seconds = Number(process.argv[3] ?? 30);
const port = 8197;
const base = `http://127.0.0.1:${port}`;
const data = mkdtempSync(join(tmpdir(), 'folio-load-'));
const env = { ...process.env, PORT: String(port), FOLIO_DATA: data, FOLIO_BASE_URL: base, FOLIO_ADMIN_EMAIL: 'admin@folio.test', FOLIO_ADMIN_PASSWORD: 'folio-load-admin-password', FOLIO_MASTER_KEY: 'cd'.repeat(32) };
const server = spawn(process.execPath, [join(root, 'packages', 'server', 'dist', 'main.mjs')], { env, stdio: ['ignore', 'ignore', 'pipe'] });
let serverErrors = '';
server.stderr.on('data', (d) => (serverErrors += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A small PDF, with enough in it for commands to do something.
function samplePdf() {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> >>'];
  const text = 'BT /F1 14 Tf 72 700 Td (A page for the load test, with some words on it.) Tj ET';
  objects.push(`<< /Length ${text.length} >>\nstream\n${text}\nendstream`);
  let body = '%PDF-1.7\n';
  const offsets = [];
  objects.forEach((o, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const at = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

const pdf = samplePdf();
const timings = new Map();
const failures = new Map();
const record = (name, ms, ok, why) => {
  if (!timings.has(name)) timings.set(name, []);
  timings.get(name).push(ms);
  if (!ok) failures.set(`${name}: ${why}`, (failures.get(`${name}: ${why}`) ?? 0) + 1);
};

async function call(name, path, init, expected = 200) {
  const start = performance.now();
  try {
    const r = await fetch(base + path, init);
    const body = await r.arrayBuffer();
    record(name, performance.now() - start, r.status === expected, r.status === expected ? '' : `answered ${r.status} ${Buffer.from(body).toString().slice(0, 100)}`);
    return { status: r.status, body };
  } catch (e) {
    record(name, performance.now() - start, false, e.cause?.code ?? e.message);
    return { status: 0, body: new ArrayBuffer(0) };
  }
}

const memory = async (pid) => {
  if (process.platform !== 'win32') return null;
  const { execFileSync } = await import('node:child_process');
  const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
  const m = /"([\d,.]+) K"/.exec(out);
  return m ? Math.round(Number(m[1].replace(/[,.]/g, '')) / 1024) : null;
};

let code = 0;
try {
  for (let i = 0; i < 60; i++) {
    const up = await fetch(`${base}/healthz`).then((r) => r.ok, () => false);
    if (up) break;
    await sleep(500);
  }
  const login = await (await fetch(`${base}/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@folio.test', password: 'folio-load-admin-password' }) })).json();
  const headers = { Authorization: `Bearer ${login.token}` };
  const json = { ...headers, 'Content-Type': 'application/json' };
  const pdfHeaders = { ...headers, 'Content-Type': 'application/pdf' };
  const uploaded = await (await fetch(`${base}/v1/documents?name=shared.pdf`, { method: 'POST', headers: pdfHeaders, body: pdf })).json();
  const startMemory = await memory(server.pid);
  const until = Date.now() + seconds * 1000;
  let peak = startMemory ?? 0;
  const watcher = setInterval(async () => {
    const m = await memory(server.pid).catch(() => null);
    if (m && m > peak) peak = m;
  }, 2000);
  const worker = async (n) => {
    let own = null;
    while (Date.now() < until) {
      const roll = Math.random();
      if (roll < 0.35) await call('list documents', '/v1/documents', { headers });
      else if (roll < 0.55) await call('read a document', `/v1/documents/${uploaded.id}/content`, { headers });
      else if (roll < 0.65) {
        const r = await call('upload', `/v1/documents?name=person-${n}.pdf`, { method: 'POST', headers: pdfHeaders, body: pdf }, 201);
        if (r.status === 201) own = JSON.parse(Buffer.from(r.body).toString()).id;
      } else if (roll < 0.75 && own) await call('new version', `/v1/documents/${own}/versions`, { method: 'POST', headers: pdfHeaders, body: pdf }, 201);
      else if (roll < 0.85) await call('run a command: read text', '/v1/ops/doc.text', { method: 'POST', headers: json, body: JSON.stringify({ documentId: uploaded.id }) });
      else if (roll < 0.95) await call('run a command: stamp', '/v1/ops/edit.stampText', { method: 'POST', headers: json, body: JSON.stringify({ inputBase64: pdf.toString('base64'), params: { text: 'Draft', anchor: 'center' } }) });
      else await call('health', '/healthz', {});
    }
  };
  const started = Date.now();
  await Promise.all(Array.from({ length: people }, (_, i) => worker(i)));
  clearInterval(watcher);
  const elapsed = (Date.now() - started) / 1000;
  let total = 0;
  const rows = [...timings.entries()].sort().map(([name, list]) => {
    list.sort((a, b) => a - b);
    total += list.length;
    const at = (q) => list[Math.min(list.length - 1, Math.floor(list.length * q))].toFixed(0);
    return { what: name, requests: list.length, 'median ms': Number(at(0.5)), 'p95 ms': Number(at(0.95)), 'p99 ms': Number(at(0.99)), 'worst ms': Number(list[list.length - 1].toFixed(0)) };
  });
  console.table(rows);
  const failed = [...failures.values()].reduce((a, b) => a + b, 0);
  console.log(`${people} people for ${elapsed.toFixed(0)} s: ${total} requests, ${(total / elapsed).toFixed(0)} a second, ${failed} failed (${((failed / Math.max(total, 1)) * 100).toFixed(2)}%)`);
  if (startMemory) console.log(`Server memory: ${startMemory} MB at the start, ${peak} MB at most, ${await memory(server.pid)} MB after`);
  for (const [why, n] of failures) console.log(`  ${n} x ${why}`);
  const metrics = await (await fetch(`${base}/metrics`, { headers })).text().catch(() => '');
  console.log(metrics.split('\n').filter((l) => /folio_(requests|errors)/.test(l)).join('; '));
  code = failed ? 1 : 0;
} catch (e) {
  console.log(`The test did not finish: ${e.message}`);
  code = 2;
} finally {
  server.kill();
  await sleep(800);
  rmSync(data, { recursive: true, force: true, maxRetries: 3 });
  if (serverErrors.trim()) console.log(`Server said on stderr: ${serverErrors.slice(0, 600)}`);
}
process.exit(code);
