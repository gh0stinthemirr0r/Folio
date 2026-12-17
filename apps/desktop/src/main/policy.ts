// Enterprise lockdown. Administrators set policy by Group Policy (the registry) or a machine-wide
// JSON file, and the person using the app cannot override it. Anything unset keeps a safe default.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface DesktopPolicy {
  /** Commands that are removed from the app, such as ["sanitize.remove"]. */
  disabledCommands: string[];
  /** Hosts allowed for revocation checks and time stamps. "*" means any. Empty means none. */
  networkAllowlist: string[];
  /** Turns off scripts in forms. */
  disableScripting: boolean;
  disableExternalLinks: boolean;
  disableRecent: boolean;
  disableWebCapture: boolean;
  /** Turns off connecting to a Folio server. */
  disableServer: boolean;
  /** The only Folio server this app may connect to. Unset, the person chooses one and confirms it. */
  serverUrl: string;
  /** Certificates (base64 DER) treated as trusted for every user of this machine. */
  trustedCertificates: string[];
  /** Where to look for updates: a signed file made with tools/sign-update.mjs. Unset, the app does not look. */
  updateUrl: string;
  /** The key updates must be signed with, as base64. An update is never believed without one. */
  updatePublicKey: string;
  /** Turns off looking for and installing updates, for deployments that manage them. */
  disableUpdates: boolean;
  /** Refuses to produce anything with algorithms outside the approved set, such as RC4 and SHA-1. */
  approvedAlgorithmsOnly: boolean;
  /** Turns off cloud storage. */
  disableConnectors: boolean;
  /** People can use only the places listed here, and cannot add their own. */
  lockConnectors: boolean;
  /** Places set up for everyone. */
  connectors: Array<{ id: string; kind: string; name: string; url?: string; clientId?: string; tenant?: string }>;
  /** A folder of plug-ins for everyone on this machine. Unset, none load. Only an administrator can set it. */
  pluginFolder: string;
  /** Turns off clips that play from a web address. Clips held in a file still play. */
  disableMediaStreams: boolean;
  /** Turns off getting recognition languages and spelling dictionaries over the network. Files can still be added. */
  disableLanguageDownloads: boolean;
  /** An in-house copy of recognition language data, with {lang} for the language's code. */
  ocrLanguageUrl: string;
  /** An in-house folder of Chromium .bdic dictionaries, for spelling as you type. */
  dictionaryUrl: string;
  /** Protection settings handed out to everyone on this machine, which hold no passwords. */
  securityPolicies?: unknown[];
}

export const DEFAULT_POLICY: DesktopPolicy = { disabledCommands: [], networkAllowlist: [], disableScripting: false, pluginFolder: '', disableMediaStreams: false, disableLanguageDownloads: false, ocrLanguageUrl: '', dictionaryUrl: '', disableExternalLinks: false, disableRecent: false, disableWebCapture: false, disableServer: false, updateUrl: '', updatePublicKey: '', disableUpdates: false, approvedAlgorithmsOnly: false, disableConnectors: false, lockConnectors: false, connectors: [], serverUrl: '', trustedCertificates: [] };

const REGISTRY_KEY = 'HKLM\\SOFTWARE\\Policies\\Folio';

/** Parses the text of `reg query <key> /s`. */
export function parseRegQuery(text: string): Partial<DesktopPolicy> {
  const out: Record<string, unknown> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s+(\w+)\s+(REG_DWORD|REG_SZ|REG_MULTI_SZ)\s+(.*)$/.exec(line);
    if (!m) continue;
    const [, name, type, raw] = m;
    if (type === 'REG_DWORD') out[name] = parseInt(raw, 16) !== 0;
    else if (type === 'REG_MULTI_SZ') out[name] = raw.split('\\0').filter(Boolean);
    else out[name] = raw;
  }
  // Lists can also be written as one semicolon-separated string, which is what ADMX text boxes give.
  for (const k of ['disabledCommands', 'networkAllowlist', 'trustedCertificates']) {
    if (typeof out[k] === 'string') out[k] = (out[k] as string).split(';').map((s) => s.trim()).filter(Boolean);
  }
  return out as Partial<DesktopPolicy>;
}

function readRegistry(): Promise<Partial<DesktopPolicy>> {
  if (process.platform !== 'win32') return Promise.resolve({});
  return new Promise((resolve) => {
    execFile('reg', ['query', REGISTRY_KEY, '/s'], { windowsHide: true }, (err, stdout) => resolve(err ? {} : parseRegQuery(stdout)));
  });
}

function readFilePolicy(testFile?: string): Partial<DesktopPolicy> {
  const path = testFile ?? (process.platform === 'win32' ? join(process.env.ProgramData ?? 'C:\\ProgramData', 'Folio', 'policy.json') : process.platform === 'darwin' ? '/Library/Application Support/Folio/policy.json' : '/etc/folio/policy.json');
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Partial<DesktopPolicy>;
  } catch {
    // A broken policy file must not unlock anything, so this says so loudly and applies the strictest network setting.
    console.error(`The policy file ${path} could not be read.`);
    return { networkAllowlist: [] };
  }
}

/** The registry wins over the file, as Group Policy should. */
export async function loadPolicy(testFile?: string): Promise<DesktopPolicy> {
  return { ...DEFAULT_POLICY, ...readFilePolicy(testFile), ...(await readRegistry()) };
}
