// A pool of worker threads for running commands, with a deadline and a memory limit per thread.
import { Worker } from 'node:worker_threads';
import { RunOutput } from '@folio/commands';
import { HttpError } from './http';

interface Pending {
  resolve: (o: RunOutput) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  worker: PoolWorker;
}

interface PoolWorker {
  thread: Worker;
  busy: boolean;
  jobId?: number;
}

interface QueuedJob {
  command: string;
  bytes?: Uint8Array;
  params: Record<string, unknown>;
  fileName?: string;
  password?: string;
  timeoutMs: number;
  resolve: (o: RunOutput) => void;
  reject: (e: Error) => void;
}

export class OpsPool {
  private readonly workers: PoolWorker[] = [];
  private readonly queue: QueuedJob[] = [];
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private closing = false;
  completed = 0;
  failed = 0;
  timedOut = 0;
  crashed = 0;

  constructor(
    private readonly workerPath: string | URL,
    private readonly size: number,
    private readonly options: { allowlist: string[]; langPath?: string; memoryMb?: number; maxQueue?: number },
  ) {
    for (let i = 0; i < size; i++) this.spawn();
  }

  /** Which hosts commands may contact. It applies from the next command, with no need to restart. */
  setAllowlist(hosts: string[]): void {
    this.options.allowlist = hosts;
  }

  get queued(): number {
    return this.queue.length;
  }

  private spawn(): void {
    const thread = new Worker(this.workerPath, {
      workerData: { langPath: this.options.langPath },
      resourceLimits: { maxOldGenerationSizeMb: this.options.memoryMb ?? 2048 },
    });
    const w: PoolWorker = { thread, busy: false };
    thread.on('message', (m: { id: number; ok: boolean; out?: RunOutput & { report?: string }; error?: string; usage?: boolean; password?: boolean }) => {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      w.busy = false;
      w.jobId = undefined;
      if (m.ok) {
        this.completed++;
        p.resolve({ ...m.out!, report: m.out!.report === undefined ? undefined : JSON.parse(m.out!.report) });
      } else {
        this.failed++;
        if (m.password) p.reject(new HttpError(422, 'This file needs a password', 'password_required'));
        else if (m.usage) p.reject(new HttpError(400, m.error!, 'bad_request'));
        else p.reject(new HttpError(422, m.error!, 'command_failed'));
      }
      this.drain();
    });
    const lost = (reason: string): void => {
      const i = this.workers.indexOf(w);
      if (i >= 0) this.workers.splice(i, 1);
      if (w.jobId !== undefined) {
        const p = this.pending.get(w.jobId);
        if (p) {
          this.pending.delete(w.jobId);
          clearTimeout(p.timer);
          this.crashed++;
          p.reject(new HttpError(422, `The operation stopped: ${reason}`, 'command_crashed'));
        }
      }
      if (!this.closing) {
        this.spawn();
        this.drain();
      }
    };
    thread.on('error', (e) => lost(/ERR_WORKER_OUT_OF_MEMORY/.test(String((e as NodeJS.ErrnoException).code)) ? 'it ran out of memory' : e.message));
    thread.on('exit', () => {
      if (this.workers.includes(w)) lost('its worker exited');
    });
    this.workers.push(w);
  }

  run(command: string, input: { bytes?: Uint8Array; params: Record<string, unknown>; fileName?: string; password?: string; timeoutMs: number }): Promise<RunOutput> {
    if (this.queue.length >= (this.options.maxQueue ?? 200)) throw new HttpError(503, 'The server is busy. Please try again shortly.', 'busy');
    return new Promise((resolve, reject) => {
      this.queue.push({ command, ...input, resolve, reject });
      this.drain();
    });
  }

  private drain(): void {
    for (const w of this.workers) {
      if (w.busy) continue;
      const job = this.queue.shift();
      if (!job) return;
      const id = this.nextId++;
      w.busy = true;
      w.jobId = id;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.timedOut++;
        job.reject(new HttpError(504, `The operation took longer than the ${Math.round(job.timeoutMs / 1000)} second limit`, 'timeout'));
        // The only way to stop runaway work is to end its thread. Its exit handler brings up a new one.
        w.jobId = undefined;
        void w.thread.terminate();
      }, job.timeoutMs);
      this.pending.set(id, { resolve: job.resolve, reject: job.reject, timer, worker: w });
      w.thread.postMessage({ id, command: job.command, bytes: job.bytes, params: job.params, fileName: job.fileName, password: job.password, allowlist: this.options.allowlist });
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.all(this.workers.map((w) => w.thread.terminate()));
  }
}
