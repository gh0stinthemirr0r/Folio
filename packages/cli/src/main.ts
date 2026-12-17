// folio: every engine command from the shell. Commands come from the shared registry, so this file
// only knows how to turn arguments into parameters and results into files.
// Exit codes: 0 done, 1 failed, 2 bad usage, 3 the document failed a check (preflight, signature...).
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { CommandDef, ParamSpec, RunOutput, UsageError, allCommands, getCommand, runCommand } from '@folio/commands';
import { LoadOptions, PasswordError, SearchIndex, openWithCertificate, parsePkcs12, refreshSearchIndex } from '@folio/core';
import { createNodeHost, readLargeFile } from './host';
import { dropletScript, findInputs, loadWorkflow, runBatch, watchFolder } from './automation';
import { loadPlugins } from './plugins';

const VERSION = '0.1.0';

const AUTOMATION_HELP = `Running over many files:
  folio batch <files or folders> --workflow <file or name> --output <folder>
      Runs a workflow on each file, and writes each result. Word, Excel and other files are converted first.
      --command <id> --params <json>   Runs one command instead of a workflow.
      --recursive                      Goes into folders inside folders, and keeps them in the output.
      --suffix <text>                  Added to each result's name.
      --overwrite                      Replaces results that are already there.
      --report <file>                  Writes what happened as JSON.

  folio catalog <index.json> <folders or files>
      Builds a search index for 'search index-query', or brings one up to date: new files are added, changed ones read
      again, and those gone taken out. Folders are gone into, unless --no-recursive.
      --every <time>                   Stays running and updates at that interval, such as 30m, 6h or 1d.
      --snippets                       Keeps page text, so results show where they were found. A new index only.

  folio watch <folder> --workflow <file or name> --output <folder>
      Stays running, and handles each file that arrives in the folder. Originals move to "done" or "failed".
      --done <folder>  --failed <folder>  --interval <seconds>  --once

  folio droplet <file> --workflow <file or name> --output <folder>
      Makes a file that runs the workflow on whatever is dropped on it. On Windows, name it something.cmd.
      --command <id> --params <json>   One command instead of a workflow.

Plug-ins:
  folio plugins                        Lists what loaded from the folder in FOLIO_PLUGIN_DIR.
`;

interface Parsed {
  positional: string[];
  flags: Map<string, string[]>;
}

function parseArgs(argv: string[]): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
      let value: string;
      if (eq > 0) value = a.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) value = argv[++i];
      else value = 'true';
      flags.set(key, [...(flags.get(key) ?? []), value]);
    } else positional.push(a);
  }
  return { positional, flags };
}

const kebab = (s: string): string => s.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
const cliName = (id: string): string => id.replace('.', ' ').replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);

function groupHelp(): string {
  const groups = new Map<string, CommandDef[]>();
  for (const c of allCommands()) groups.set(c.group, [...(groups.get(c.group) ?? []), c]);
  const lines = [`folio ${VERSION}: an open PDF platform`, '', 'Usage: folio <command> [input.pdf] [options]', ''];
  for (const [group, list] of groups) {
    lines.push(`${group}:`);
    for (const c of list) lines.push(`  ${cliName(c.id).padEnd(28)} ${c.summary}`);
    lines.push('');
  }
  lines.push(AUTOMATION_HELP);
  lines.push('Common options:', '  -o, --output <path>      Where to write the result. For several files, a folder.', '  --in-place               Replace the input file.', '  --password <text>        Password of the input file. FOLIO_PASSWORD also works.', '  --identity <file.pfx>    Digital ID for files encrypted to a certificate.', '  --json                   Print results as JSON.', '  --allow-network          Allow revocation checks and timestamp requests.', '', 'folio help <command> shows the options of one command.');
  return lines.join('\n');
}

function commandHelp(c: CommandDef): string {
  const lines = [`folio ${cliName(c.id)}${c.creates ? '' : ' <input.pdf>'} [options]`, '', c.summary, ''];
  if (c.params.length) lines.push('Options:');
  for (const p of c.params) {
    const choices = p.choices?.map((x) => (typeof x === 'string' ? x : x.value)).join('|');
    const hint = p.type === 'boolean' ? '' : ` <${choices ?? p.type}>`;
    const flag = `--${kebab(p.name)}${hint}`;
    lines.push(`  ${flag.padEnd(36)} ${p.label}${p.required ? ' (required)' : ''}${p.default !== undefined ? ` [default: ${JSON.stringify(p.default)}]` : ''}`);
    if (p.help) lines.push(`  ${''.padEnd(36)} ${p.help}`);
  }
  if (c.needs?.length) lines.push('', `Needs: ${c.needs.join(', ')}`);
  return lines.join('\n');
}

function readFileArg(path: string): Uint8Array {
  if (!existsSync(path)) throw new UsageError(`There is no file at ${path}`);
  return readLargeFile(path);
}

function paramsFrom(c: CommandDef, flags: Map<string, string[]>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const known = new Set(c.params.map((p) => kebab(p.name)));
  for (const f of flags.keys()) {
    if (!known.has(f) && !GLOBAL_FLAGS.has(f)) throw new UsageError(`${cliName(c.id)} has no option --${f}. See: folio help ${cliName(c.id)}`);
  }
  for (const p of c.params as ParamSpec[]) {
    const values = flags.get(kebab(p.name));
    if (!values) continue;
    const v = values[values.length - 1];
    if (p.type === 'file') out[p.name] = readFileArg(v);
    else if (p.type === 'files') {
      out[p.name] = values.flatMap((x) => x.split(',')).map(readFileArg);
      if (!flags.has('names') && c.params.some((q) => q.name === 'names')) out.names = values.flatMap((x) => x.split(',')).map((x) => basename(x));
    } else if (p.type === 'password' && v === 'true') throw new UsageError(`--${kebab(p.name)} needs a value`);
    else out[p.name] = v;
  }
  return out;
}

const GLOBAL_FLAGS = new Set(['output', 'in-place', 'password', 'identity', 'json', 'allow-network', 'lang-path']);

function writeResult(out: RunOutput, c: CommandDef, input: string | undefined, flags: Map<string, string[]>): string[] {
  const written: string[] = [];
  const target = flags.get('output')?.at(-1);
  const inPlace = flags.has('in-place');
  const write = (path: string, data: Uint8Array): void => {
    const dir = dirname(path);
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(path, data);
    written.push(path);
  };
  if (out.bytes) {
    if (inPlace && input) write(input, out.bytes);
    else if (target) write(target, out.bytes);
    else if (input) {
      const ext = extname(input);
      write(join(dirname(input), `${basename(input, ext)}.${c.id.split('.').pop()}${ext || '.pdf'}`), out.bytes);
    } else write(`${c.id.split('.').pop()}.pdf`, out.bytes);
  }
  const files = out.files ?? [];
  if (files.length === 1 && target && !out.bytes) write(target, files[0].data);
  // With a document going to the path given, the path is a file, so the others go beside it.
  else for (const f of files) write(join(target && !out.bytes ? target : target ? dirname(target) : input ? dirname(input) : '.', f.name), f.data);
  return written;
}

function printReport(report: unknown): void {
  if (report === undefined || report === null) return;
  console.log(typeof report === 'string' ? report : JSON.stringify(report, (_k, v) => (v instanceof Uint8Array ? `<${v.length} bytes>` : typeof v === 'bigint' ? v.toString() : v), 2));
}

const flag = (flags: Map<string, string[]>, name: string): string | undefined => flags.get(name)?.at(-1);

async function batch(positional: string[], flags: Map<string, string[]>): Promise<number> {
  const output = flag(flags, 'output');
  if (!output) throw new UsageError('Say where results go, with --output');
  const workflow = loadWorkflow({ workflow: flag(flags, 'workflow'), command: flag(flags, 'command'), params: flag(flags, 'params') });
  const inputs = positional.slice(1);
  if (!inputs.length) throw new UsageError('Say which files or folders to run on');
  const recursive = flags.has('recursive');
  const files = findInputs(inputs, recursive);
  const root = recursive && inputs.length === 1 ? resolve(inputs[0]) : undefined;
  const host = await createNodeHost({ allowNetwork: flags.has('allow-network'), langPath: flag(flags, 'lang-path') });
  const password = flag(flags, 'password') ?? process.env.FOLIO_PASSWORD;
  const report = await runBatch(files.map((f) => resolve(f)), workflow, { output, password, host, root, suffix: flag(flags, 'suffix'), overwrite: flags.has('overwrite') }, (item) => {
    if (!flags.has('json')) console.log(item.ok ? `${basename(item.input)}: wrote ${item.output}` : `${basename(item.input)}: ${item.message}`);
  });
  const reportPath = flag(flags, 'report');
  if (reportPath) writeFileSync(reportPath, JSON.stringify(report, null, 2));
  if (flags.has('json')) printReport(report);
  else console.log(`${report.succeeded} done, ${report.failed} failed`);
  return report.failed ? 1 : 0;
}

/** A length of time such as 30m, 6h or 1d. */
function duration(text: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)?$/i.exec(text.trim());
  if (!m) throw new UsageError(`${text} is not a length of time, such as 30m, 6h or 1d`);
  return Number(m[1]) * { s: 1000, m: 60000, h: 3600000, d: 86400000 }[(m[2] ?? 'm').toLowerCase() as 's' | 'm' | 'h' | 'd'];
}

/**
 * Builds a search index over folders, and keeps it up to date: files it has not seen are added, changed ones read again, and those gone
 * taken out. With --every it does so again at that interval until stopped, which is a scheduled rebuild of a catalog.
 */
async function catalog(positional: string[], flags: Map<string, string[]>): Promise<number> {
  const indexPath = positional[1];
  const inputs = positional.slice(2);
  if (!indexPath || !inputs.length) throw new UsageError('Say where the index is kept, then which folders or files it covers');
  const every = flag(flags, 'every');
  const interval = every ? duration(every) : 0;
  if (every && interval < 60000) throw new UsageError('--every has to be at least a minute');
  const password = flag(flags, 'password') ?? process.env.FOLIO_PASSWORD;
  let failed = false;
  const once = (): void => {
    const files = findInputs(inputs, !flags.has('no-recursive')).filter((f) => /\.pdf$/i.test(f)).map((f) => {
      const s = statSync(f);
      return { path: resolve(f), modified: Math.round(s.mtimeMs), size: s.size };
    });
    const idx = existsSync(indexPath) ? SearchIndex.fromJSON(readFileSync(indexPath, 'utf8')) : new SearchIndex(undefined, { storeText: flags.has('snippets') });
    const r = refreshSearchIndex(idx, files, (p) => new Uint8Array(readFileSync(p)), { password });
    // Written beside and then moved, so a search never meets half an index.
    const tmp = `${indexPath}.${process.pid}.tmp`;
    writeFileSync(tmp, idx.toJSON());
    renameSync(tmp, indexPath);
    failed = r.errors.length > 0;
    if (flags.has('json')) printReport({ at: new Date().toISOString(), ...r, documents: idx.data.documents.length });
    else {
      console.log(`${new Date().toISOString()}: ${r.added} added, ${r.updated} read again, ${r.removed} taken out, ${r.unchanged} unchanged. ${idx.data.documents.length} documents in ${indexPath}.`);
      for (const e of r.errors) console.log(`  ${e.path}: ${e.error}`);
    }
  };
  once();
  if (!interval) return failed ? 1 : 0;
  console.log(`Updating every ${every}. Stop with Ctrl+C.`);
  await new Promise<void>((done) => {
    const timer = setInterval(() => {
      try {
        once();
      } catch (e) {
        console.error(`This update failed: ${(e as Error).message}`);
      }
    }, interval);
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {
      clearInterval(timer);
      done();
    });
  });
  return 0;
}

async function watch(positional: string[], flags: Map<string, string[]>): Promise<number> {
  const folder = positional[1];
  const output = flag(flags, 'output');
  if (!folder || !output) throw new UsageError('Say which folder to watch, and where results go with --output');
  const workflow = loadWorkflow({ workflow: flag(flags, 'workflow'), command: flag(flags, 'command'), params: flag(flags, 'params') });
  const host = await createNodeHost({ allowNetwork: flags.has('allow-network'), langPath: flag(flags, 'lang-path') });
  const seconds = Number(flag(flags, 'interval') ?? 2);
  if (!(seconds > 0)) throw new UsageError('--interval has to be a number of seconds');
  let failures = 0;
  const watcher = watchFolder(folder, workflow, { output, host, done: flag(flags, 'done'), failed: flag(flags, 'failed'), password: flag(flags, 'password') ?? process.env.FOLIO_PASSWORD, intervalMs: seconds * 1000, suffix: flag(flags, 'suffix'), overwrite: flags.has('overwrite') }, (item) => {
    if (!item.ok) failures++;
    console.log(item.ok ? `${basename(item.input)}: wrote ${item.output}` : `${basename(item.input)}: ${item.message}`);
    if (flags.has('once') && !readdirSync(folder, { withFileTypes: true }).some((e) => e.isFile())) watcher.stop();
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => watcher.stop());
  if (flags.has('once') && !readdirSync(folder, { withFileTypes: true }).some((e) => e.isFile())) watcher.stop();
  console.log(`Watching ${resolve(folder)}. Stop with Ctrl+C.`);
  await watcher.finished;
  return failures ? 1 : 0;
}

async function main(argv: string[]): Promise<number> {
  const { positional, flags } = parseArgs(argv.map((a) => (a === '-o' ? '--output' : a)));
  const plugins = await loadPlugins(process.env.FOLIO_PLUGIN_DIR);
  for (const p of plugins) if (p.error) console.error(`The plug-in ${p.name} did not load: ${p.error}`);
  if (positional[0] === 'plugins') {
    printReport(plugins);
    return plugins.some((p) => p.error) ? 1 : 0;
  }
  if (positional[0] === 'droplet' && !flags.has('help')) {
    const target = positional[1];
    const output = flags.get('output')?.[0];
    const workflow = flags.get('workflow')?.[0];
    const command = flags.get('command')?.[0];
    if (!target || !output || (!workflow && !command)) {
      console.error('Usage: folio droplet <file> --workflow <file or name> --output <folder>');
      return 2;
    }
    if (process.platform === 'win32' && !/\.(cmd|bat)$/i.test(target)) {
      console.error('On Windows, a droplet has to be named something.cmd');
      return 2;
    }
    // A workflow given as a file is found from wherever the droplet ends up.
    const named = workflow && existsSync(workflow) ? resolve(workflow) : workflow;
    writeFileSync(target, dropletScript({ workflow: named, command, params: flags.get('params')?.[0], output: resolve(output), folio: [process.execPath, resolve(process.argv[1])], windows: process.platform === 'win32' }));
    if (process.platform !== 'win32') chmodSync(target, 0o755);
    console.log(`Wrote ${target}. Drop files or folders on it.`);
    return 0;
  }
  if (positional[0] === 'batch' && !flags.has('help')) return batch(positional, flags);
  if (positional[0] === 'catalog' && !flags.has('help')) return catalog(positional, flags);
  if (positional[0] === 'watch' && !flags.has('help')) return watch(positional, flags);
  if ((positional[0] === 'batch' || positional[0] === 'watch' || positional[0] === 'droplet' || positional[0] === 'catalog') && flags.has('help')) {
    console.log(AUTOMATION_HELP);
    return 0;
  }
  // A command can have an option of that name, as PDF/X has.
  if ((flags.has('version') && !positional.length) || positional[0] === 'version') {
    console.log(VERSION);
    return 0;
  }
  if (positional[0] === 'help' && positional[1]) {
    const c = findCommand(positional.slice(1));
    if (!c.command) throw new UsageError(`Unknown command: ${positional.slice(1).join(' ')}`);
    console.log(commandHelp(c.command));
    return 0;
  }
  if (!positional.length || positional[0] === 'help' || flags.has('help')) {
    console.log(groupHelp());
    return 0;
  }
  if (positional[0] === 'commands') {
    printReport(allCommands().map(({ id, title, group, summary, params, needs, creates, mutates }) => ({ id, title, group, summary, params, needs, creates, mutates })));
    return 0;
  }
  const { command, rest } = findCommand(positional);
  if (!command) throw new UsageError(`Unknown command: ${positional.slice(0, 2).join(' ')}. Run folio help to list them.`);
  if (flags.has('help')) {
    console.log(commandHelp(command));
    return 0;
  }
  const params = paramsFrom(command, flags);
  let input: string | undefined;
  let bytes: Uint8Array | undefined;
  if (!command.creates) {
    input = rest[0];
    if (!input) throw new UsageError(`${cliName(command.id)} needs an input file. See: folio help ${cliName(command.id)}`);
    bytes = readFileArg(resolve(input));
  } else if (rest.length) {
    // A creating command's bare arguments fill its file parameters.
    const fileParam = command.params.find((p) => p.type === 'files' || p.type === 'file');
    if (fileParam?.type === 'files') {
      params[fileParam.name] = rest.map(readFileArg);
      if (command.params.some((q) => q.name === 'names') && !params.names) params.names = rest.map((x) => basename(x));
    } else if (fileParam) {
      params[fileParam.name] = readFileArg(rest[0]);
      if (command.params.some((q) => q.name === 'fileName') && !params.fileName) params.fileName = basename(rest[0]);
    }
  }
  const password = flags.get('password')?.at(-1) ?? process.env.FOLIO_PASSWORD;
  const host = await createNodeHost({ allowNetwork: flags.has('allow-network'), langPath: flags.get('lang-path')?.at(-1) });
  // --identity opens files encrypted to a certificate.
  const identityPath = flags.get('identity')?.at(-1);
  const identity = identityPath ? parsePkcs12(readFileArg(identityPath), password ?? '') : null;
  const certificateKey: LoadOptions['certificateKey'] = identity ? (handler, resolve) => openWithCertificate(handler, identity as never, resolve) : undefined;
  const out = await runCommand(command.id, { bytes, params, fileName: input ? basename(input) : undefined, password, certificateKey, host });
  const written = writeResult(out, command, input, flags);
  if (flags.has('json')) printReport({ ok: !out.failed, message: out.message, report: out.report, written });
  else {
    if (out.message) console.log(out.message);
    printReport(out.report);
    for (const w of written) console.log(`Wrote ${w}`);
  }
  return out.failed ? 3 : 0;
}

function findCommand(words: string[]): { command?: CommandDef; rest: string[] } {
  const norm = (s: string): string => s.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
  if (words.length >= 2) {
    const c = getCommand(`${words[0]}.${norm(words[1])}`);
    if (c) return { command: c, rest: words.slice(2) };
  }
  const direct = getCommand(words[0]);
  return direct ? { command: direct, rest: words.slice(1) } : { rest: words };
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: Error) => {
    if (e instanceof PasswordError) {
      console.error('This file needs a password. Give it with --password or FOLIO_PASSWORD.');
      process.exitCode = 2;
    } else if (e instanceof UsageError) {
      console.error(e.message);
      process.exitCode = 2;
    } else {
      console.error(`Failed: ${e.message}`);
      if (process.env.FOLIO_DEBUG) console.error(e.stack);
      process.exitCode = 1;
    }
  },
);
