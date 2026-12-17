// Runs one engine command at a time in its own thread. A hostile PDF can only exhaust this worker's
// memory limit or deadline, and then the pool replaces it.
import { loadPlugins } from '../../cli/src/plugins';
import { parentPort, workerData } from 'node:worker_threads';
import { HostCapabilities, UsageError, runCommand } from '@folio/commands';
import { PasswordError } from '@folio/core';
import { createNodeHost } from '../../cli/src/host';

interface Job {
  id: number;
  command: string;
  bytes?: Uint8Array;
  params: Record<string, unknown>;
  fileName?: string;
  password?: string;
  allowlist: string[];
}

const { langPath } = workerData as { langPath?: string };

const hostPromise = createNodeHost({ langPath }).then((host) => {
  // What a server keeps for everyone is for its administrator to set, with the command line on the server itself. Whoever calls
  // the API can read and use it, but adding a certificate to trust, or a file to read, is not for them.
  const refuse = async (): Promise<never> => {
    throw new Error('On a server, an administrator does this with the command line on the server itself.');
  };
  if (host.trustLists) host.trustLists = { ...host.trustLists, keep: refuse, remove: refuse };
  delete host.installOcrLanguage;
  delete host.installDictionary;
  return host;
});
// The same plug-ins as the main thread, which has already reported any that failed.
const pluginsPromise = loadPlugins(process.env.FOLIO_PLUGIN_DIR).catch(() => []);

/** Certificates and parameters name these addresses, so only listed hosts are ever contacted. */
const fetchFrom = (allowlist: string[]): HostCapabilities['fetch'] => async (url, body, contentType) => {
  const u = new URL(url);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`The address ${url} is not allowed`);
  if (!allowlist.includes(u.hostname)) throw new Error(`The host ${u.hostname} is not on the network allowlist`);
  const res = await fetch(url, body ? { method: 'POST', body: body as BodyInit, headers: contentType ? { 'Content-Type': contentType } : undefined, redirect: 'error' } : { redirect: 'error' });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
};

parentPort!.on('message', async (job: Job) => {
  try {
    const base = await hostPromise;
    await pluginsPromise;
    const host = job.allowlist.length ? { ...base, fetch: fetchFrom(job.allowlist) } : base;
    const out = await runCommand(job.command, { bytes: job.bytes, params: job.params, fileName: job.fileName, password: job.password, host });
    const transfer: ArrayBuffer[] = [];
    if (out.bytes) transfer.push(out.bytes.buffer as ArrayBuffer);
    // The report may hold engine objects that cannot cross threads, so it travels as JSON.
    const report = out.report === undefined ? undefined : JSON.stringify(out.report, (_k, v) => (v instanceof Uint8Array ? undefined : typeof v === 'bigint' ? v.toString() : v));
    parentPort!.postMessage({ id: job.id, ok: true, out: { bytes: out.bytes, report, files: out.files, message: out.message, failed: out.failed } });
  } catch (e) {
    const err = e as Error;
    parentPort!.postMessage({ id: job.id, ok: false, error: err.message, usage: err instanceof UsageError, password: err instanceof PasswordError });
  }
});
