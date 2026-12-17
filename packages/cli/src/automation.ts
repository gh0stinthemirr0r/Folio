// One workflow over many files: once over a folder, or on whatever arrives in a watched folder.
import { readLargeFile } from './host';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { HostCapabilities, UsageError, getCommand, runCommand } from '@folio/commands';
import { BUILTIN_WORKFLOWS, Workflow, detectFormat } from '@folio/core';

export interface BatchOptions {
  output: string;
  password?: string;
  host: HostCapabilities;
  /** Added to the name of each result, before the extension. */
  suffix?: string;
  overwrite?: boolean;
  /** Keeps folders below this one in the output. */
  root?: string;
}

export interface BatchItem {
  input: string;
  output?: string;
  ok: boolean;
  message?: string;
  ms: number;
}

export interface BatchReport {
  workflow: string;
  succeeded: number;
  failed: number;
  items: BatchItem[];
}

/** A workflow from a file, by the name of one that comes with Folio, or a single command with its settings. */
export function loadWorkflow(o: { workflow?: string; command?: string; params?: string }): Workflow {
  if (o.command) {
    const c = getCommand(o.command);
    if (!c) throw new UsageError(`There is no command called ${o.command}`);
    if (!c.mutates) throw new UsageError(`${o.command} does not change a document, so it cannot be run as a batch`);
    let params: Record<string, unknown> = {};
    try {
      params = o.params ? (JSON.parse(o.params) as Record<string, unknown>) : {};
    } catch {
      throw new UsageError('--params has to be JSON');
    }
    return { name: c.title, steps: [{ action: o.command, params }] };
  }
  if (!o.workflow) throw new UsageError('Say what to run, with --workflow or --command');
  const builtin = BUILTIN_WORKFLOWS.find((w) => w.name.toLowerCase() === o.workflow!.toLowerCase());
  if (builtin) return builtin;
  if (!existsSync(o.workflow)) throw new UsageError(`${o.workflow} is neither a file nor one of the workflows that come with Folio: ${BUILTIN_WORKFLOWS.map((w) => w.name).join(', ')}`);
  let parsed: Workflow;
  try {
    parsed = JSON.parse(readFileSync(o.workflow, 'utf8')) as Workflow;
  } catch {
    throw new UsageError(`${o.workflow} is not a workflow file`);
  }
  if (!Array.isArray(parsed.steps)) throw new UsageError(`${o.workflow} has no steps`);
  return parsed;
}

/** The files named, with folders opened up. */
export function findInputs(inputs: string[], recursive: boolean): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      // Links are not followed, since one can lead back up the tree.
      const s = lstatSync(p);
      if (s.isSymbolicLink()) continue;
      if (s.isDirectory()) {
        if (recursive) walk(p);
      } else out.push(p);
    }
  };
  for (const i of inputs) {
    if (!existsSync(i)) throw new UsageError(`There is nothing at ${i}`);
    if (statSync(i).isDirectory()) walk(i);
    else out.push(i);
  }
  return out;
}

function freeName(path: string, overwrite?: boolean): string {
  if (overwrite || !existsSync(path)) return path;
  const ext = extname(path);
  const stem = path.slice(0, path.length - ext.length);
  for (let i = 2; ; i++) {
    const next = `${stem} (${i})${ext}`;
    if (!existsSync(next)) return next;
  }
}

/** Runs a workflow on one file. Anything that is not a PDF is converted first, where Folio can. */
export async function processFile(input: string, workflow: Workflow, o: BatchOptions): Promise<BatchItem> {
  const started = Date.now();
  const name = basename(input);
  try {
    let bytes: Uint8Array = readLargeFile(input);
    if (detectFormat(name, bytes) !== 'pdf') bytes = (await runCommand('create.fromFile', { params: { file: bytes, fileName: name }, host: o.host })).bytes!;
    const out = await runCommand('workflow.run', { bytes, params: { workflow }, fileName: name, password: o.password, host: o.host });
    const report = out.report as { ok: boolean; results: Array<{ action: string; ok: boolean; message?: string }> };
    if (!report.ok) {
      const step = report.results.find((r) => !r.ok);
      return { input, ok: false, message: `${step?.action ?? 'A step'} failed: ${step?.message ?? 'no reason given'}`, ms: Date.now() - started };
    }
    const folder = o.root ? join(o.output, relative(o.root, dirname(input))) : o.output;
    mkdirSync(folder, { recursive: true });
    const target = freeName(join(folder, `${basename(name, extname(name))}${o.suffix ?? ''}.pdf`), o.overwrite);
    writeFileSync(target, out.bytes!);
    return { input, output: target, ok: true, ms: Date.now() - started };
  } catch (e) {
    return { input, ok: false, message: (e as Error).message, ms: Date.now() - started };
  }
}

/** Every file, one after another. One failing does not stop the rest. */
export async function runBatch(inputs: string[], workflow: Workflow, o: BatchOptions, onItem?: (item: BatchItem) => void): Promise<BatchReport> {
  const items: BatchItem[] = [];
  for (const input of inputs) {
    const item = await processFile(input, workflow, o);
    items.push(item);
    onItem?.(item);
  }
  return { workflow: workflow.name, succeeded: items.filter((i) => i.ok).length, failed: items.filter((i) => !i.ok).length, items };
}

export interface WatchOptions extends BatchOptions {
  /** Where originals go once done. By default a "done" folder in the watched folder. */
  done?: string;
  /** Where originals go if they fail, with a note saying why. */
  failed?: string;
  intervalMs?: number;
}

export interface FolderWatch {
  stop(): void;
  /** Ends when stopped. */
  finished: Promise<void>;
}

function moveTo(file: string, folder: string): string {
  mkdirSync(folder, { recursive: true });
  const target = freeName(join(folder, basename(file)));
  try {
    renameSync(file, target);
  } catch {
    // Another disk.
    copyFileSync(file, target);
    rmSync(file);
  }
  return target;
}

/**
 * Handles files as they arrive in a folder, the way a droplet handles files dropped on it. A file is only taken
 * once its size and time have stopped changing, so that one still being copied in is left until it is whole.
 * This looks at the folder on a timer, which also works on network drives, where change events often do not arrive.
 */
export function watchFolder(folder: string, workflow: Workflow, o: WatchOptions, onItem?: (item: BatchItem) => void): FolderWatch {
  const here = resolve(folder);
  const done = resolve(o.done ?? join(here, 'done'));
  const failed = resolve(o.failed ?? join(here, 'failed'));
  const seen = new Map<string, string>();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let finish: () => void = () => undefined;
  const finished = new Promise<void>((ok) => {
    finish = ok;
  });
  const pass = async (): Promise<void> => {
    for (const name of readdirSync(here)) {
      if (stopped) return;
      const file = join(here, name);
      let s;
      try {
        s = statSync(file);
      } catch {
        continue;
      }
      if (!s.isFile() || name.startsWith('.') || name.startsWith('~$') || /\.(tmp|crdownload|part)$/i.test(name)) continue;
      const mark = `${s.size}:${s.mtimeMs}`;
      if (seen.get(file) !== mark) {
        seen.set(file, mark);
        continue;
      }
      seen.delete(file);
      const item = await processFile(file, workflow, o);
      try {
        const moved = moveTo(file, item.ok ? done : failed);
        if (!item.ok) writeFileSync(`${moved}.error.txt`, `${item.message ?? 'It failed.'}\n`);
      } catch (e) {
        // Left where it is, it would be tried forever, so say so and carry on.
        item.message = `${item.message ?? ''} It could not be moved: ${(e as Error).message}`.trim();
      }
      onItem?.(item);
    }
  };
  const tick = (): void => {
    void pass().catch(() => undefined).finally(() => {
      if (stopped) finish();
      else timer = setTimeout(tick, o.intervalMs ?? 2000);
    });
  };
  mkdirSync(here, { recursive: true });
  tick();
  return {
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        finish();
      }
    },
    finished,
  };
}

/**
 * A file that runs a workflow on whatever is dropped on it. On Windows, dropping files on a .cmd file
 * runs it with their names, which is all a droplet is. Elsewhere it is a script that takes them as arguments.
 */
export function dropletScript(o: { workflow?: string; command?: string; params?: string; output: string; folio: string[]; windows: boolean }): string {
  const q = (t: string): string => (o.windows ? `"${t.replace(/%/g, '%%').replace(/"/g, '""')}"` : `'${t.replace(/'/g, `'\\''`)}'`);
  const what = o.workflow ? `--workflow ${q(o.workflow)}` : `--command ${q(o.command!)}${o.params ? ` --params ${q(o.params)}` : ''}`;
  const run = o.folio.map(q).join(' ');
  if (o.windows) {
    return `@echo off\r\nrem A Folio droplet. Drop files or folders on this file.\r\nif "%~1"=="" (\r\n  echo Drop files or folders on this file to process them.\r\n  pause\r\n  exit /b 2\r\n)\r\n${run} batch %* ${what} --output ${q(o.output)}\r\nif errorlevel 1 pause\r\n`;
  }
  return `#!/bin/sh\n# A Folio droplet. Give it files or folders.\nexec ${run} batch "$@" ${what} --output ${q(o.output)}\n`;
}
