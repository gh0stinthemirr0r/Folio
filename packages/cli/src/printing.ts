// Printing straight to a printer's driver, as the command line and the desktop app both do it.
//
// On Windows the job goes to the print system as XPS, the form Windows drivers take: Folio writes it with real fonts and
// text, so pages print sharp at the printer's own resolution and come out searchable from a PDF printer. The job carries
// a print ticket made from Folio's choices and merged with the printer's own defaults and its capabilities, which is how
// duplex, trays, paper and every setting a driver offers reach it. The XPS print API can also write the job to a file,
// which needs no dialog. Elsewhere, CUPS takes the PDF itself, with its options.
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface PrinterInfo {
  name: string;
  isDefault: boolean;
  driver?: string;
  port?: string;
  status?: string;
  /** Whether the driver takes XPS itself (a version 4 driver); older ones are fed through Windows' own conversion. */
  xpsDriver?: boolean;
  shared?: boolean;
}

export interface PrinterOption {
  /** The option's name, as the printer's capabilities give it, with its namespace prefix. */
  name: string;
  label: string;
}

export interface PrinterFeature {
  name: string;
  label: string;
  /** Whether Folio sets this one from its own choices (paper, duplex, copies, color, orientation). */
  standard: boolean;
  options: PrinterOption[];
  /** The option the printer starts with for this person. */
  current?: string;
}

export interface PrinterCapabilities {
  printer: string;
  features: PrinterFeature[];
  /** Paper the printer offers, with sizes in points. */
  papers: Array<{ option: string; label: string; width: number; height: number }>;
  duplex: boolean;
  color: boolean;
  maxCopies?: number;
  /** Where the printer cannot print on the paper it has now: left, bottom, right and top margins in points. */
  imageable?: [number, number, number, number];
  /** The capabilities document itself, for anything not drawn out here. */
  xml: string;
}

export interface PrintJobOptions {
  printer: string;
  jobName?: string;
  copies?: number;
  collate?: boolean;
  duplex?: 'none' | 'long' | 'short';
  color?: 'color' | 'gray';
  /** The printer's option for the paper, from its capabilities, or a size in points to find one for. */
  paper?: string | { width: number; height: number };
  orientation?: 'portrait' | 'landscape';
  /** Further settings from the printer's own features: feature name to option name. */
  features?: Record<string, string>;
  /** Writes the job to this file instead, where the driver supports it, as a PDF printer does. */
  outputFile?: string;
}

export interface PrintJobResult {
  ok: boolean;
  jobId?: number;
  status: string;
  /** What the printer did not take of what was asked, after merging with its capabilities. */
  conflicts?: string;
  /** The ticket the job went with, as the printer validated it. */
  ticket?: string;
}

function run(cmd: string, args: string[], input?: string, timeout = 15 * 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { windowsHide: true, maxBuffer: 1 << 26, timeout }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || '').trim() || err.message));
      else resolve(stdout);
    });
    if (input !== undefined) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

/** Runs a script from a file of its own, since here-strings and long scripts do not survive being typed in. */
async function powershell(script: string): Promise<string> {
  const folder = mkdtempSync(join(tmpdir(), 'folio-ps-'));
  try {
    const file = join(folder, 'run.ps1');
    // A byte order mark, so that Windows PowerShell reads printer names outside ASCII as they are.
    writeFileSync(file, `﻿${script}`, 'utf8');
    return await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA', '-File', file]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** PowerShell's quoting for a literal string. */
const lit = (s: string): string => `'${s.replace(/'/g, "''")}'`;

const QUEUE = `
Add-Type -AssemblyName System.Printing, ReachFramework
$server = New-Object System.Printing.LocalPrintServer
function Find-Queue([string]$name) {
  $types = [System.Printing.EnumeratedPrintQueueTypes[]]@([System.Printing.EnumeratedPrintQueueTypes]::Local, [System.Printing.EnumeratedPrintQueueTypes]::Connections)
  foreach ($q in $server.GetPrintQueues($types)) { if ($q.FullName -eq $name -or $q.Name -eq $name) { return $q } }
  throw "There is no printer named $name here."
}
`;

/** The printers this person can print to, with the default marked. */
export async function listPrinters(): Promise<PrinterInfo[]> {
  if (process.platform !== 'win32') return listCupsPrinters();
  const out = await powershell(`$ErrorActionPreference = 'Stop'
${QUEUE}
$default = try { $server.DefaultPrintQueue.FullName } catch { '' }
$types = [System.Printing.EnumeratedPrintQueueTypes[]]@([System.Printing.EnumeratedPrintQueueTypes]::Local, [System.Printing.EnumeratedPrintQueueTypes]::Connections)
@($server.GetPrintQueues($types) | ForEach-Object {
  $q = $_
  [pscustomobject]@{ name = $q.FullName; isDefault = ($q.FullName -eq $default); driver = $(try { $q.QueueDriver.Name } catch { '' }); port = $(try { $q.QueuePort.Name } catch { '' }); status = "$($q.QueueStatus)"; xpsDriver = [bool]$q.IsXpsDevice; shared = [bool]$q.IsShared }
}) | ConvertTo-Json -Compress`);
  const text = out.trim();
  if (!text) return [];
  const parsed = JSON.parse(text) as PrinterInfo | PrinterInfo[];
  return Array.isArray(parsed) ? parsed : [parsed];
}

// ------------------------------------------------------------------ print tickets

const PSF = 'http://schemas.microsoft.com/windows/2003/08/printing/printschemaframework';
const PSK = 'http://schemas.microsoft.com/windows/2003/08/printing/printschemakeywords';

/** Folio's own choices, and features taken from the printer's capabilities, as a print ticket to merge with its own. */
export function buildPrintTicket(o: Omit<PrintJobOptions, 'printer' | 'outputFile'>, caps?: Pick<PrinterCapabilities, 'papers' | 'xml'>): string {
  const features: string[] = [];
  const feature = (name: string, option: string): void => {
    features.push(`<psf:Feature name="${name}"><psf:Option name="${option}"/></psf:Feature>`);
  };
  const params: string[] = [];
  if (o.copies && o.copies > 1) params.push(`<psf:ParameterInit name="psk:JobCopiesAllDocuments"><psf:Value xsi:type="xsd:integer">${Math.min(9999, Math.round(o.copies))}</psf:Value></psf:ParameterInit>`);
  if (o.collate !== undefined) feature('psk:DocumentCollate', o.collate ? 'psk:Collated' : 'psk:Uncollated');
  if (o.duplex) feature('psk:JobDuplexAllDocumentsContiguously', o.duplex === 'long' ? 'psk:TwoSidedLongEdge' : o.duplex === 'short' ? 'psk:TwoSidedShortEdge' : 'psk:OneSided');
  if (o.color) feature('psk:PageOutputColor', o.color === 'gray' ? 'psk:Monochrome' : 'psk:Color');
  if (o.orientation) feature('psk:PageOrientation', o.orientation === 'landscape' ? 'psk:Landscape' : 'psk:Portrait');
  if (o.paper) {
    let option: string | undefined;
    if (typeof o.paper === 'string') option = o.paper;
    else if (caps) {
      const want = o.paper;
      // The printer's own name for the paper this size, either way round.
      const match = caps.papers.find((p) => (Math.abs(p.width - want.width) < 3 && Math.abs(p.height - want.height) < 3) || (Math.abs(p.width - want.height) < 3 && Math.abs(p.height - want.width) < 3));
      option = match?.option;
    }
    if (option) feature('psk:PageMediaSize', option);
  }
  // Namespaces the printer's own features need come from its capabilities.
  const extraNs = new Map<string, string>();
  if (caps?.xml && o.features) {
    for (const m of caps.xml.matchAll(/xmlns:([A-Za-z_][\w.-]*)="([^"]+)"/g)) if (!['psf', 'psk', 'xsi', 'xsd'].includes(m[1])) extraNs.set(m[1], m[2]);
  }
  for (const [name, option] of Object.entries(o.features ?? {})) {
    if (!/^[A-Za-z_][\w.-]*:[A-Za-z_][\w.-]*$/.test(name) || !/^[A-Za-z_][\w.-]*:[A-Za-z_][\w.-]*$/.test(option)) continue;
    feature(name, option);
  }
  const ns = [...extraNs].map(([p, u]) => ` xmlns:${p}="${u.replace(/"/g, '&quot;')}"`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<psf:PrintTicket xmlns:psf="${PSF}" xmlns:psk="${PSK}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema"${ns} version="1">${features.join('')}${params.join('')}</psf:PrintTicket>`;
}

/** Reads a printer's capabilities document into the features and options a person can choose from. */
export function readCapabilities(printer: string, xml: string, userTicket = ''): PrinterCapabilities {
  const features: PrinterFeature[] = [];
  const papers: PrinterCapabilities['papers'] = [];
  const label = (block: string, fallback: string): string => {
    const m = /<psf:Property name="psk:DisplayName">\s*<psf:Value[^>]*>([^<]*)<\/psf:Value>/.exec(block);
    return m ? decode(m[1]) : fallback.replace(/^[^:]+:/, '').replace(/([a-z])([A-Z])/g, '$1 $2');
  };
  const current = new Map<string, string>();
  for (const m of userTicket.matchAll(/<psf:Feature name="([^"]+)">\s*<psf:Option name="([^"]+)"/g)) current.set(m[1], m[2]);
  // Features nest; the outermost ones are what a person chooses among.
  const featureRe = /<psf:Feature name="([^"]+)">([\s\S]*?)<\/psf:Feature>/g;
  for (const m of xml.matchAll(featureRe)) {
    const name = m[1];
    const body = m[2];
    const options: PrinterOption[] = [];
    for (const om of body.matchAll(/<psf:Option(?: name="([^"]+)")?(?: constrained="[^"]*")?>([\s\S]*?)<\/psf:Option>|<psf:Option name="([^"]+)"\s*\/>/g)) {
      const oname = om[1] ?? om[3];
      if (!oname) continue;
      const obody = om[2] ?? '';
      options.push({ name: oname, label: label(obody, oname) });
      if (name === 'psk:PageMediaSize') {
        const w = /<psf:ScoredProperty name="psk:MediaSizeWidth">\s*<psf:Value[^>]*>(\d+)<\/psf:Value>/.exec(obody);
        const h = /<psf:ScoredProperty name="psk:MediaSizeHeight">\s*<psf:Value[^>]*>(\d+)<\/psf:Value>/.exec(obody);
        // Sizes come in microns.
        if (w && h) papers.push({ option: oname, label: label(obody, oname), width: (Number(w[1]) / 25400) * 72, height: (Number(h[1]) / 25400) * 72 });
      }
    }
    if (!options.length) continue;
    const standard = ['psk:PageMediaSize', 'psk:JobDuplexAllDocumentsContiguously', 'psk:DocumentDuplex', 'psk:PageOutputColor', 'psk:PageOrientation', 'psk:DocumentCollate', 'psk:JobCollateAllDocuments'].includes(name);
    features.push({ name, label: label(body.replace(/<psf:Option[\s\S]*$/, ''), name), standard, options, current: current.get(name) });
  }
  const duplexFeature = features.find((f) => f.name === 'psk:JobDuplexAllDocumentsContiguously' || f.name === 'psk:DocumentDuplex');
  const colorFeature = features.find((f) => f.name === 'psk:PageOutputColor');
  const copies = /<psf:ParameterDef name="psk:JobCopiesAllDocuments">[\s\S]*?<psf:Property name="psf:MaxValue">\s*<psf:Value[^>]*>(\d+)/.exec(xml);
  // The imageable area is given in microns, from the paper's top left corner.
  const micro = (name: string): number | null => {
    const m = new RegExp(`<psf:Property name="psk:${name}">\\s*<psf:Value[^>]*>(\\d+)</psf:Value>`).exec(xml);
    return m ? (Number(m[1]) / 25400) * 72 : null;
  };
  const sw = micro('ImageableSizeWidth');
  const sh = micro('ImageableSizeHeight');
  const ox = micro('OriginWidth');
  const oy = micro('OriginHeight');
  const ew = micro('ExtentWidth');
  const eh = micro('ExtentHeight');
  const imageable: [number, number, number, number] | undefined = sw !== null && sh !== null && ox !== null && oy !== null && ew !== null && eh !== null ? [ox, Math.max(0, sh - oy - eh), Math.max(0, sw - ox - ew), oy] : undefined;
  return {
    printer,
    features,
    papers,
    duplex: !!duplexFeature?.options.some((o) => /TwoSided/.test(o.name)),
    color: !!colorFeature?.options.some((o) => o.name === 'psk:Color'),
    maxCopies: copies ? Number(copies[1]) : undefined,
    imageable,
    xml,
  };
}

function decode(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

/** What a printer can do: its paper, duplex, color and its own features, from its driver. */
export async function printerCapabilities(printer: string): Promise<PrinterCapabilities> {
  if (process.platform !== 'win32') return cupsCapabilities(printer);
  const out = await powershell(`$ErrorActionPreference = 'Stop'
${QUEUE}
$q = Find-Queue ${lit(printer)}
$caps = $q.GetPrintCapabilitiesAsXml()
$user = $q.UserPrintTicket.GetXmlStream()
$enc = New-Object System.Text.UTF8Encoding($false)
[pscustomobject]@{ caps = [Convert]::ToBase64String($caps.ToArray()); user = [Convert]::ToBase64String($user.ToArray()) } | ConvertTo-Json -Compress`);
  const { caps, user } = JSON.parse(out.trim()) as { caps: string; user: string };
  return readCapabilities(printer, Buffer.from(caps, 'base64').toString('utf8'), Buffer.from(user, 'base64').toString('utf8'));
}

const XPS_PRINT = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;
namespace FolioPrint {
  [StructLayout(LayoutKind.Sequential)]
  public struct XpsJobStatus { public uint jobId; public int currentDocument; public int currentPage; public int currentPageTotal; public int completion; public int jobStatus; }
  [ComImport, Guid("5ab89b06-8194-425f-ab3b-d7a96e350161"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IXpsPrintJob { void Cancel(); void GetJobStatus(out XpsJobStatus status); }
  [ComImport, Guid("7a77dc5f-45d6-4dff-9307-d8cb846347ca"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IXpsPrintJobStream {
    void Read([MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 1)] byte[] pv, uint cb, out uint read);
    void Write([MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 1)] byte[] pv, uint cb, out uint written);
    void Close();
  }
  public static class Api {
    [DllImport("XpsPrint.dll", CharSet = CharSet.Unicode, ExactSpelling = true, PreserveSig = true)]
    static extern int StartXpsPrintJob(string printerName, string jobName, string outputFileName, IntPtr progressEvent, IntPtr completionEvent, byte[] printablePagesOn, uint printablePagesOnCount, out IXpsPrintJob job, out IXpsPrintJobStream document, out IXpsPrintJobStream ticket);
    public static string Print(string printer, string jobName, string output, byte[] xps, byte[] ticket) {
      using (var done = new ManualResetEvent(false)) {
        IXpsPrintJob job; IXpsPrintJobStream doc; IXpsPrintJobStream pt;
        int hr = StartXpsPrintJob(printer, jobName, string.IsNullOrEmpty(output) ? null : output, IntPtr.Zero, done.SafeWaitHandle.DangerousGetHandle(), null, 0, out job, out doc, out pt);
        if (hr != 0) Marshal.ThrowExceptionForHR(hr);
        uint w;
        if (ticket != null && ticket.Length > 0) pt.Write(ticket, (uint)ticket.Length, out w);
        pt.Close();
        int at = 0;
        while (at < xps.Length) {
          int n = Math.Min(1 << 16, xps.Length - at);
          byte[] chunk = new byte[n];
          Buffer.BlockCopy(xps, at, chunk, 0, n);
          doc.Write(chunk, (uint)n, out w);
          at += n;
        }
        doc.Close();
        done.WaitOne(TimeSpan.FromMinutes(15));
        XpsJobStatus s;
        job.GetJobStatus(out s);
        return s.completion + ":" + s.jobStatus.ToString("X8") + ":" + s.jobId;
      }
    }
  }
}
'@
`;

/** Sends an XPS document to a printer with Folio's choices merged into the printer's own settings. Windows only. */
export async function printXps(xps: Uint8Array, o: PrintJobOptions, caps?: PrinterCapabilities): Promise<PrintJobResult> {
  if (process.platform !== 'win32') throw new Error('XPS goes to printers on Windows. Elsewhere the PDF goes to CUPS.');
  const folder = mkdtempSync(join(tmpdir(), 'folio-print-'));
  try {
    const xpsPath = join(folder, 'job.xps');
    const ticketPath = join(folder, 'ticket.xml');
    writeFileSync(xpsPath, xps);
    writeFileSync(ticketPath, buildPrintTicket(o, caps));
    const out = await powershell(`$ErrorActionPreference = 'Stop'
${QUEUE}
${XPS_PRINT}
$q = Find-Queue ${lit(o.printer)}
$delta = New-Object System.Printing.PrintTicket([System.IO.File]::OpenRead(${lit(ticketPath)}))
$merged = $q.MergeAndValidatePrintTicket($q.UserPrintTicket, $delta)
$ticket = $merged.ValidatedPrintTicket.GetXmlStream().ToArray()
$status = [FolioPrint.Api]::Print($q.FullName, ${lit(o.jobName ?? 'Folio')}, ${lit(o.outputFile ?? '')}, [System.IO.File]::ReadAllBytes(${lit(xpsPath)}), $ticket)
[pscustomobject]@{ status = $status; conflicts = "$($merged.ConflictStatus)"; ticket = [Convert]::ToBase64String($ticket) } | ConvertTo-Json -Compress`);
    const r = JSON.parse(out.trim()) as { status: string; conflicts: string; ticket: string };
    const [completion, hr, id] = r.status.split(':');
    const states: Record<string, string> = { '0': 'in progress', '1': 'completed', '2': 'cancelled', '3': 'failed' };
    return { ok: completion === '1', jobId: Number(id), status: hr !== '00000000' ? `${states[completion] ?? completion} (0x${hr})` : states[completion] ?? completion, conflicts: r.conflicts, ticket: Buffer.from(r.ticket, 'base64').toString('utf8') };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Opens the driver's own preferences for a printer, whose choices then hold for later jobs. Windows only. */
export async function openPrinterPreferences(printer: string): Promise<void> {
  if (process.platform !== 'win32') throw new Error('The printer\'s own settings open from the system on this platform.');
  // printui opens the driver's Printing Preferences sheet. The name goes as one argument; nothing is passed to a shell.
  await run('rundll32.exe', ['printui.dll,PrintUIEntry', '/e', '/n', printer], undefined, 60 * 60_000);
}

// ------------------------------------------------------------------ CUPS

async function listCupsPrinters(): Promise<PrinterInfo[]> {
  const out = await run('lpstat', ['-p', '-d']).catch(() => '');
  const def = /system default destination: (\S+)/.exec(out)?.[1];
  return [...out.matchAll(/^printer (\S+) (.*)$/gm)].map((m) => ({ name: m[1], isDefault: m[1] === def, status: m[2] }));
}

async function cupsCapabilities(printer: string): Promise<PrinterCapabilities> {
  // lpoptions -l lists the driver's own options as "Name/Label: value *current value".
  const out = await run('lpoptions', ['-p', printer, '-l']);
  const features: PrinterFeature[] = [];
  for (const line of out.split('\n')) {
    const m = /^([^/:]+)\/([^:]*):\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    const opts = m[3].split(/\s+/).filter(Boolean);
    const current = opts.find((x) => x.startsWith('*'))?.slice(1);
    features.push({ name: m[1], label: m[2], standard: ['PageSize', 'Duplex', 'ColorModel'].includes(m[1]), options: opts.map((x) => ({ name: x.replace(/^\*/, ''), label: x.replace(/^\*/, '') })), current });
  }
  const duplex = features.find((f) => f.name === 'Duplex');
  return { printer, features, papers: [], duplex: !!duplex?.options.some((o) => o.name !== 'None'), color: !!features.find((f) => f.name === 'ColorModel')?.options.some((o) => /RGB|CMY|Color/i.test(o.name)), xml: out };
}

/** Sends a PDF to a CUPS printer, which draws it itself and so keeps it as it is. */
export async function printPdfCups(pdf: Uint8Array, o: PrintJobOptions): Promise<PrintJobResult> {
  const folder = mkdtempSync(join(tmpdir(), 'folio-print-'));
  try {
    const path = join(folder, 'job.pdf');
    writeFileSync(path, pdf);
    const args = ['-d', o.printer, '-t', o.jobName ?? 'Folio'];
    if (o.copies && o.copies > 1) args.push('-n', String(Math.round(o.copies)));
    if (o.collate !== undefined) args.push('-o', `collate=${o.collate}`);
    if (o.duplex) args.push('-o', `sides=${o.duplex === 'long' ? 'two-sided-long-edge' : o.duplex === 'short' ? 'two-sided-short-edge' : 'one-sided'}`);
    if (o.color) args.push('-o', `print-color-mode=${o.color === 'gray' ? 'monochrome' : 'color'}`);
    if (typeof o.paper === 'string') args.push('-o', `media=${o.paper}`);
    if (o.orientation === 'landscape') args.push('-o', 'landscape');
    for (const [k, v] of Object.entries(o.features ?? {})) if (/^[\w-]+$/.test(k) && /^[\w.-]+$/.test(v)) args.push('-o', `${k}=${v}`);
    args.push(path);
    const out = await run('lp', args);
    const id = /request id is (\S+)/.exec(out)?.[1];
    return { ok: true, status: id ? `queued as ${id}` : out.trim() };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Reads a file the print system wrote, for checking. */
export const readOutput = (path: string): Uint8Array => new Uint8Array(readFileSync(path));
