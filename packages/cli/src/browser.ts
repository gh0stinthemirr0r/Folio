// Printing HTML and web pages through a browser already on the machine, in a throwaway profile. HTML that was handed to us is
// served from a one-time address on this machine, under a policy that lets no script or outside file load, and with every other
// address unreachable, so that it cannot read
// local files or call anything. A web page the user names runs as a page does, and only when network use was allowed.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { PdfDocument, listLinks } from '@folio/core';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const CANDIDATES: Record<string, string[]> = {
  win32: [
    `${process.env['ProgramFiles(x86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
    `${process.env.ProgramFiles}\\Microsoft\\Edge\\Application\\msedge.exe`,
    `${process.env.ProgramFiles}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env['ProgramFiles(x86)']}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
  ],
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Chromium.app/Contents/MacOS/Chromium'],
  linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/snap/bin/chromium'],
};

/** A browser that can print without a window, named by FOLIO_BROWSER or found in the usual places. */
export function findBrowser(): string | null {
  const named = process.env.FOLIO_BROWSER;
  if (named) return existsSync(named) ? named : null;
  return (CANDIDATES[process.platform] ?? []).find((p) => existsSync(p)) ?? null;
}

function runBrowser(browser: string, args: string[], profile: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const common = [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-component-update',
      '--mute-audio',
      `--user-data-dir=${profile}`,
    ];
    // Containers often have no way to run the browser's own sandbox, and an administrator has to say so.
    if (process.env.FOLIO_BROWSER_NO_SANDBOX === '1') common.push('--no-sandbox');
    const child = spawn(browser, [...common, ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => {
      if (out.length < 16_000_000) out += d.toString('utf8');
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('The browser took too long over this page'));
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(out);
    });
  });
}

const PAGE_TIMEOUT = 90_000;

/**
 * The PDF a browser was asked to print, once it is all there. Some installations start the browser through a small program that hands
 * over to the real one and ends at once (Edge 156 installed as a package does this), so the file can arrive after the process has gone.
 * A file counts as there when it ends as a PDF ends and has stopped growing.
 */
async function printed(output: string, deadline: number): Promise<Uint8Array | null> {
  let last = -1;
  while (Date.now() < deadline) {
    if (existsSync(output)) {
      const size = statSync(output).size;
      if (size > 0 && size === last) {
        const data = new Uint8Array(readFileSync(output));
        const tail = Buffer.from(data.subarray(Math.max(0, data.length - 64))).toString('latin1');
        if (tail.includes('%%EOF')) return data;
      }
      last = size;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

/** Prints HTML that was handed to us. Nothing it refers to loads, and its scripts do not run. */
export async function printHtml(browser: string, html: string): Promise<Uint8Array> {
  const token = randomBytes(16).toString('hex');
  const server = createServer((req, res) => {
    if (req.url !== `/${token}`) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:" });
    res.end(html);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address() as AddressInfo;
  const profile = mkdtempSync(join(tmpdir(), 'folio-browser-'));
  const output = join(profile, 'out.pdf');
  try {
    const started = Date.now();
    await runBrowser(browser, [
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--no-pdf-header-footer',
      '--virtual-time-budget=4000',
      `--print-to-pdf=${output}`,
      `http://127.0.0.1:${port}/${token}`,
    ], profile, PAGE_TIMEOUT);
    const data = await printed(output, started + PAGE_TIMEOUT);
    if (!data) throw new Error('The browser did not write a PDF');
    return data;
  } finally {
    server.close();
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {
      /* The browser may still be letting go of its profile, and the system cleans up temporary folders in time. */
    }
  }
}

function linksIn(pdf: Uint8Array): string[] {
  try {
    return listLinks(PdfDocument.load(pdf)).flatMap((l) => (l.uri ? [l.uri] : []));
  } catch {
    return [];
  }
}

export interface WebCaptureOptions {
  levels?: number;
  maxPages?: number;
  /** Follow links to other sites too. */
  otherSites?: boolean;
}

/** Prints a web page, and pages it links to down to a number of levels, one PDF each. */
export async function printWebPages(browser: string, url: string, o: WebCaptureOptions = {}): Promise<Uint8Array[]> {
  const first = new URL(url);
  if (first.protocol !== 'https:' && first.protocol !== 'http:') throw new Error('Only web addresses can be captured');
  const levels = Math.max(0, o.levels ?? 0);
  const limit = Math.max(1, o.maxPages ?? 200);
  const seen = new Set<string>([first.href.split('#')[0]]);
  const out: Uint8Array[] = [];
  let frontier = [first.href];
  const profile = mkdtempSync(join(tmpdir(), 'folio-browser-'));
  try {
    for (let level = 0; level <= levels && frontier.length && out.length < limit; level++) {
      const next: string[] = [];
      for (const address of frontier) {
        if (out.length >= limit) break;
        const output = join(profile, `page${out.length}.pdf`);
        const started = Date.now();
        await runBrowser(browser, ['--no-pdf-header-footer', '--virtual-time-budget=8000', `--print-to-pdf=${output}`, address], profile, PAGE_TIMEOUT);
        const page = await printed(output, started + PAGE_TIMEOUT);
        if (!page) continue;
        out.push(page);
        if (level === levels) continue;
        // The page's own source, where the browser gives it. A browser started through a hand-over program gives nothing back, and then
        // the links come from the printed page, which has those that show.
        const dom = await runBrowser(browser, ['--virtual-time-budget=8000', '--dump-dom', address], profile, PAGE_TIMEOUT);
        const hrefs = dom ? [...dom.matchAll(/<a\b[^>]*\bhref\s*=\s*("([^"]+)"|'([^']+)')/gi)].map((m) => (m[2] ?? m[3]).replace(/&amp;/g, '&')) : linksIn(page);
        for (const href of hrefs) {
          let target: URL;
          try {
            target = new URL(href, address);
          } catch {
            continue;
          }
          if (target.protocol !== 'https:' && target.protocol !== 'http:') continue;
          if (!o.otherSites && target.host !== first.host) continue;
          const key = target.href.split('#')[0];
          if (seen.has(key)) continue;
          seen.add(key);
          next.push(key);
        }
      }
      frontier = next;
    }
  } finally {
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {
      /* As above. */
    }
  }
  if (!out.length) throw new Error('The browser could not capture that page');
  return out;
}
