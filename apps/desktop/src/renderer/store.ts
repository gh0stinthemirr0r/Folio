// Application state: open documents with their undo history, the active tool, and running work.
import { useSyncExternalStore } from 'react';
import type { RunOutput } from '@folio/commands';
import { assertApprovedAlgorithms, workflowCommands } from '@folio/commands';
import { CommandInfo, EngineError, listCommands, run } from './engine';
import { Prefs, desktop, loadPrefs, saveAsFile, savePrefs } from './platform';

interface Revision {
  bytes: Uint8Array;
  password?: string;
  formDraft?: Iterable<[string, object]>;
  label: string;
}

export interface DocTab {
  id: string;
  name: string;
  bytes: Uint8Array;
  password?: string;
  /** Older versions, for undo. */
  history: Revision[];
  future: Revision[];
  /** The last saved revision. New, unsaved documents have none. */
  savedBytes?: Uint8Array;
  /** Field values live in the viewer until committed. Keep them across viewer remounts. */
  formDraft?: Iterable<[string, object]>;
  /** Bumps whenever the bytes change, so views reload. */
  version: number;
  dirty: boolean;
  path?: string;
  numPages: number;
  page: number;
  selected: number[];
  label?: string;
  /** A document whose key a Folio server gave: what its owner allows, which Folio holds to, since the file cannot. */
  rights?: { server: string; id: string; print: boolean; copy: boolean; modify: boolean; expiresAt: string | null; owner: boolean };
}

export type Rect = { x0: number; y0: number; x1: number; y1: number };

export type PageTool =
  | { kind: 'markup'; type: 'Highlight' | 'Underline' | 'StrikeOut' | 'Squiggly' }
  | { kind: 'drag'; type: 'Square' | 'Circle' | 'Line' | 'Arrow' | 'FreeText' | 'Redact' | 'Link' | 'Callout' }
  | { kind: 'ink' }
  | { kind: 'polygon'; type: 'Polygon' | 'PolyLine' | 'Area' | 'Perimeter' }
  | { kind: 'click'; type: 'Text' | 'Stamp'; stamp?: string; dated?: boolean; image?: Uint8Array }
  | { kind: 'click'; type: 'File'; file: Uint8Array; fileName: string }
  | { kind: 'measure' }
  | { kind: 'edit' }
  | { kind: 'output' }
  | { kind: 'field'; type: string }
  | { kind: 'pick'; label: string; hint?: string; onPick: (r: { page: number; rect: Rect }) => void }
  | { kind: 'sign'; text?: string; image?: Uint8Array };

export interface Toast {
  id: number;
  text: string;
  tone: 'info' | 'error' | 'success';
}

export interface LastResult {
  command: string;
  title: string;
  report?: unknown;
  message?: string;
  failed?: boolean;
  files?: Array<{ name: string; data: Uint8Array; mime: string }>;
}

export interface Dialog {
  kind: 'password';
  name: string;
  resolve: (password: string | null) => void;
  wrong?: boolean;
}

export type Panel = 'pages' | 'bookmarks' | 'comments' | 'attachments' | 'layers' | 'fields' | 'signatures' | 'tags' | 'destinations' | null;

export interface State {
  tabs: DocTab[];
  active: string | null;
  group: string | null;
  command: string | null;
  panel: Panel;
  tool: PageTool | null;
  rulers: boolean;
  split: boolean;
  grid: boolean;
  reflow: boolean;
  twoPages: boolean;
  zoomLabel: string;
  presenting: boolean;
  /** The older version being compared with the open document. */
  compare: { bytes: Uint8Array; name: string } | null;
  /** Off while something needs the whole width. */
  showSidePanel: boolean;
  /** Guide lines, in page points, shown on every page. */
  guides: Array<{ axis: 'x' | 'y'; at: number }>;
  rulerUnit: 'in' | 'cm' | 'mm' | 'pt';
  /** A way of looking closer, which takes over the pointer. */
  viewAid: 'loupe' | 'dynamic' | null;
  panWindow: boolean;
  printing: boolean;
  /** Numbered boxes on the page, one for each tag, in reading order. */
  showReadingOrder: boolean;
  /** Certificates an administrator trusts for everyone on this machine, as base64. */
  machineCertificates: string[];
  /** Places marked on pages for something not yet in the document, such as where people will sign. */
  marks: Array<{ page: number; rect: Rect; label: string }>;
  busy: string | null;
  toasts: Toast[];
  result: LastResult | null;
  palette: boolean;
  preferences: boolean;
  dialog: Dialog | null;
  question: { title: string; value: string; resolve(answer: string | null): void } | null;
  /** Set by policy. */
  scriptingDisabled: boolean;
  approvedOnly: boolean;
  /** An administrator has turned off clips that play from the network. */
  streamsOff: boolean;
  disabledCommands: string[];
  prefs: Prefs;
  commands: CommandInfo[];
  organizing: boolean;
}

let state: State = {
  tabs: [],
  active: null,
  group: null,
  command: null,
  panel: 'pages',
  tool: null,
  rulers: false,
  split: false,
  grid: false,
  reflow: false,
  twoPages: false,
  zoomLabel: '',
  presenting: false,
  compare: null,
  showSidePanel: true,
  guides: [],
  rulerUnit: 'in',
  viewAid: null,
  panWindow: false,
  printing: false,
  showReadingOrder: false,
  machineCertificates: [],
  marks: [],
  busy: null,
  toasts: [],
  result: null,
  palette: false,
  preferences: false,
  dialog: null,
  question: null,
  approvedOnly: false,
  scriptingDisabled: false,
  streamsOff: false,
  disabledCommands: [],
  prefs: loadPrefs(),
  commands: [],
  organizing: false,
};

const listeners = new Set<() => void>();
const emit = (): void => listeners.forEach((l) => l());

export function set(patch: Partial<State> | ((s: State) => Partial<State>)): void {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
  emit();
}

export const get = (): State => state;

export function useStore<T>(pick: (s: State) => T): T {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => pick(state),
  );
}

export const activeTab = (s: State = state): DocTab | undefined => s.tabs.find((t) => t.id === s.active);

let toastId = 1;
export function toast(text: string, tone: Toast['tone'] = 'info'): void {
  const id = toastId++;
  set((s) => ({ toasts: [...s.toasts, { id, text, tone }] }));
  setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), tone === 'error' ? 8000 : 4000);
}

export function setPrefs(patch: Partial<Prefs>): void {
  const prefs = { ...state.prefs, ...patch };
  if (state.scriptingDisabled) prefs.scripting = false;
  savePrefs(prefs);
  set({ prefs });
}

const catalogReady = listCommands().then(async (commands) => {
  const policy = (await desktop?.policy()) as { disabledCommands?: string[]; disableScripting?: boolean; trustedCertificates?: string[] } | undefined;
  const off = new Set(policy?.disabledCommands ?? []);
  set((s) => ({ commands: commands.filter((c) => !off.has(c.id)), prefs: policy?.disableScripting ? { ...s.prefs, scripting: false } : s.prefs, scriptingDisabled: !!policy?.disableScripting, approvedOnly: !!(policy as { approvedAlgorithmsOnly?: boolean } | undefined)?.approvedAlgorithmsOnly, streamsOff: !desktop || !!(policy as { disableMediaStreams?: boolean } | undefined)?.disableMediaStreams, disabledCommands: [...off], machineCertificates: policy?.trustedCertificates ?? [] }));
});
void catalogReady.catch((error: Error) => toast(`Could not load tools: ${error.message}`, 'error'));

function updateTab(id: string, patch: Partial<DocTab> | ((t: DocTab) => Partial<DocTab>)): void {
  set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, ...(typeof patch === 'function' ? patch(t) : patch) } : t)) }));
}

export const setPage = (page: number): void => {
  const t = activeTab();
  if (t && t.page !== page) updateTab(t.id, { page });
};

export const setSelected = (selected: number[]): void => {
  const t = activeTab();
  if (t) updateTab(t.id, { selected });
};

export const setNumPages = (id: string, numPages: number): void => updateTab(id, (tab) => ({
  numPages, page: Math.min(tab.page, numPages), selected: tab.selected.filter((page) => page <= numPages),
}));

function documentView(active: string | null): Partial<State> {
  return { active, tool: null, compare: null, showSidePanel: true, reflow: false, organizing: false, marks: [], result: null, zoomLabel: '' };
}

export function showHome(): void {
  set({ ...documentView(null), group: null, command: null });
}

export function activateTab(id: string): void {
  if (id !== state.active && state.tabs.some((t) => t.id === id)) set({ ...documentView(id), command: null });
}

/** Commands a policy has removed stay out of reach when named as steps of a workflow. */
export function checkWorkflowAllowed(workflow: unknown): void {
  const off = state.disabledCommands;
  const blocked = workflowCommands(workflow).find((c) => off.includes(c));
  if (blocked) throw new Error(`An administrator has turned off ${blocked}, which this action uses.`);
}

/** Electron has no window.prompt, so the app asks through its own dialog. */
export const askText = (title: string, value = ''): Promise<string | null> => new Promise((resolve) => set({ question: { title, value, resolve: (answer) => {
  set({ question: null });
  resolve(answer);
} } }));

// Multiple encrypted files can arrive together from Explorer. Each must get its own prompt.
let promptQueue = Promise.resolve();
function askPassword(name: string, wrong: boolean): Promise<string | null> {
  const next = promptQueue.then(() => new Promise<string | null>((resolve) => {
    set({ dialog: { kind: 'password', name, wrong, resolve: (value) => {
      set({ dialog: null });
      resolve(value);
    } } });
  }));
  promptQueue = next.then(() => {});
  return next;
}

/** Opens a document, asking for its password if it has one. */
export async function openDocument(name: string, bytes: Uint8Array, path?: string, dirty = false): Promise<DocTab | undefined> {
  const existing = path ? state.tabs.find((t) => t.path === path) : undefined;
  if (existing) {
    activateTab(existing.id);
    return existing;
  }
  let password: string | undefined;
  let rights: DocTab['rights'];
  for (let attempt = 0; ; attempt++) {
    try {
      const info = await run('doc.info', { bytes, fileName: name, password });
      const report = info.report as { pageCount: number };
      const id = crypto.randomUUID();
      const tab: DocTab = { id, name, bytes, password, rights, history: [], future: [], version: 1, dirty, savedBytes: dirty ? undefined : bytes, path, numPages: report.pageCount, page: 1, selected: [] };
      set((s) => ({ tabs: [...s.tabs, tab], ...documentView(id) }));
      return tab;
    } catch (e) {
      if (e instanceof EngineError && e.kind === 'rights' && e.detail && !rights) {
        const { rightsKey } = await import('./Rights');
        const key = await rightsKey(name, e.detail);
        if (!key) return;
        password = key.password;
        rights = { ...e.detail, ...key.permissions, expiresAt: key.expiresAt, owner: key.owner };
        continue;
      }
      if (e instanceof EngineError && e.kind === 'password') {
        const answer = await askPassword(name, attempt > 0);
        if (answer === null) return;
        password = answer;
        continue;
      }
      toast(`${name} could not be opened: ${(e as Error).message}`, 'error');
      return;
    }
  }
}

/** Opens any file: PDFs directly, and everything else through conversion. */
export async function openAny(name: string, bytes: Uint8Array, path?: string): Promise<void> {
  const isPdf = /\.pdf$/i.test(name) || new TextDecoder('latin1').decode(bytes.subarray(0, 1024)).includes('%PDF-');
  if (isPdf) {
    await openDocument(name, bytes, path);
    return;
  }
  set({ busy: `Converting ${name}` });
  try {
    const out = await run('create.fromFile', { params: { file: bytes, fileName: name } });
    set({ busy: null });
    if (!await openDocument(`${name.replace(/\.[^.]+$/, '')}.pdf`, out.bytes!, undefined, true)) return;
    // What could not come along, and which fonts stood in for ones this computer does not have, are worth saying, as any
    // command's result is: kept with the tools, and shown for a moment wherever one is.
    if ((out.report as { notes?: string[] } | undefined)?.notes?.length) {
      set({ result: { command: 'create.fromFile', title: `Converted ${name}`, report: out.report, message: out.message } });
      if (out.message) toast(out.message, 'info');
    }
  } catch (e) {
    set({ busy: null });
    toast(`${name} could not be converted: ${(e as Error).message}`, 'error');
  }
}

export function closeTab(id: string): void {
  const tab = state.tabs.find((t) => t.id === id);
  if (tab?.dirty && !window.confirm(`${tab.name} has unsaved changes. Close it anyway?`)) return;
  set((s) => {
    const tabs = s.tabs.filter((t) => t.id !== id);
    if (s.active !== id) return { tabs };
    const next = tabs[Math.min(s.tabs.findIndex((t) => t.id === id), tabs.length - 1)];
    return { tabs, ...documentView(next?.id ?? null), ...(next ? {} : { group: null, command: null }) };
  });
}

/** Hook the viewer sets: writes pending form entries into the document before anything else runs. */
export const formCommit = { fn: null as null | ((tab: DocTab) => Promise<Uint8Array>) };

export function setFormDraft(id: string, version: number, formDraft: DocTab['formDraft']): void {
  updateTab(id, (t) => t.version === version ? { formDraft, dirty: true } : {});
}

/** Never save or print the old snapshot if validation fails or the active document changes. */
export async function committedTab(id: string): Promise<DocTab> {
  const tab = activeTab();
  if (!tab || tab.id !== id) throw new Error('The active document changed. Try again.');
  if (!tab.formDraft) return tab;
  const limit = rightsLimit(tab, 'forms.fill', true);
  if (limit) throw new Error(limit);
  if (state.disabledCommands.includes('forms.fill')) throw new Error('An administrator has disabled form filling.');
  if (!formCommit.fn) throw new Error('The form is still loading.');
  const bytes = await formCommit.fn(tab);
  const current = activeTab();
  if (current?.id !== id || current.version !== tab.version || current.formDraft !== tab.formDraft) {
    throw new Error('The document changed while filling the form. Try again.');
  }
  replaceBytes(id, bytes, 'Fill form', { formDraft: undefined });
  return activeTab()!;
}

const revision = (tab: DocTab, label: string): Revision => ({ bytes: tab.bytes, password: tab.password, label });

export function replaceBytes(id: string, bytes: Uint8Array, label: string, patch: Pick<Partial<DocTab>, 'password' | 'formDraft'> = {}): void {
  updateTab(id, (t) => ({ ...patch, bytes, history: [...t.history, revision(t, label)].slice(-50), future: [], version: t.version + 1, dirty: true }));
}

export function undo(): void {
  const t = activeTab();
  if (t?.formDraft) {
    const draft = { ...revision(t, 'Fill form'), formDraft: t.formDraft };
    updateTab(t.id, { formDraft: undefined, future: [draft], version: t.version + 1, dirty: t.bytes !== t.savedBytes });
    toast('Undid unsaved form entries');
    return;
  }
  const prev = t?.history.at(-1);
  if (!t || !prev) return;
  updateTab(t.id, { bytes: prev.bytes, password: prev.password, history: t.history.slice(0, -1), future: [revision(t, prev.label), ...t.future], version: t.version + 1, dirty: prev.bytes !== t.savedBytes });
  toast(`Undid: ${prev.label}`);
}

export function redo(): void {
  const t = activeTab();
  const next = t?.future[0];
  if (!t || !next || t.formDraft) return;
  updateTab(t.id, { bytes: next.bytes, password: next.password, formDraft: next.formDraft, history: next.formDraft ? t.history : [...t.history, revision(t, next.label)], future: t.future.slice(1), version: t.version + 1, dirty: !!next.formDraft || next.bytes !== t.savedBytes });
  toast(`Redid: ${next.label}`);
}

/**
 * What the owner of a document protected through a server does not allow, for a command about to run on it. Taking the protection off
 * is never allowed to anyone but its owner, and taking the content out to another form counts as copying.
 */
export function rightsLimit(tab: DocTab, id: string, mutates: boolean, group?: string): string | null {
  const r = tab.rights;
  if (!r || r.owner) return null;
  if (id === 'protect.decrypt' || id === 'protect.encrypt' || id === 'protect.applyPolicy') return 'Only its owner can change how this document is protected';
  if (mutates && !r.modify) return 'The owner of this document does not allow changes to it';
  if (!r.copy && (group === 'Export' || group === 'Convert' || /^(export|ocr\.text|doc\.text|text\.|pages\.(extract|split))/.test(id))) return 'The owner of this document does not allow its content to be copied out';
  return null;
}

export async function runCommand(id: string, params: Record<string, unknown> = {}, o: { quiet?: boolean; label?: string; keepResult?: boolean } = {}): Promise<RunOutput | null> {
  let tab = activeTab();
  try { await catalogReady; } catch { return null; }
  const info = state.commands.find((c) => c.id === id);
  if (!info) {
    toast(state.disabledCommands.includes(id) ? 'An administrator has disabled this command.' : `Unknown command: ${id}`, 'error');
    return null;
  }
  const title = o.label ?? info?.title ?? id;
  const needsDoc = !info?.creates;
  if (needsDoc && !tab) {
    toast('Open a document first', 'error');
    return null;
  }
  const limit = needsDoc && tab ? rightsLimit(tab, id, !!info?.mutates, info?.group) : null;
  if (limit) {
    toast(limit, 'error');
    return null;
  }
  set({ busy: title });
  try {
    if (state.approvedOnly) assertApprovedAlgorithms(id, params);
    checkWorkflowAllowed(id === 'workflow.run' ? params.workflow : undefined);
    if (needsDoc) tab = await committedTab(tab!.id);
    const out = await run(id, { bytes: needsDoc ? tab!.bytes : undefined, params, fileName: tab?.name, password: tab?.password, scripting: id === 'forms.fill' ? state.prefs.scripting : undefined });
    if (needsDoc && out.bytes && info?.mutates) {
      const current = state.tabs.find((t) => t.id === tab!.id);
      if (!current) return null;
      if (current.version !== tab!.version || current.formDraft) throw new Error('The document changed during this operation. Try again.');
      // The view has to open what was just protected, or what no longer needs a password.
      let password = tab!.password;
      if (id === 'protect.encrypt' || id === 'protect.applyPolicy') password = String(params.ownerPassword || params.userPassword || '') || undefined;
      else if (id === 'protect.decrypt') password = undefined;
      replaceBytes(tab!.id, out.bytes, title, { password });
    } else if (out.bytes) {
      // A new document from an operation that leaves the original alone.
      const name = info?.creates ? `${String(params.fileName ?? title).replace(/\.[^.]+$/, '')}.pdf` : `${(tab?.name ?? 'document').replace(/\.pdf$/i, '')} (${title}).pdf`;
      if (!await openDocument(name, out.bytes, undefined, true)) return null;
    }
    if (!o.keepResult && (!needsDoc || state.active === tab?.id) && (out.report !== undefined || out.files?.length || out.failed)) {
      set({ ...(out.files?.length && !state.group ? { group: info.group } : {}), result: { command: id, title, report: out.report, message: out.message, failed: out.failed, files: out.files } });
    }
    if (!o.quiet && (out.message || info?.mutates)) toast(out.message ?? `${title}: done`, out.failed ? 'error' : 'success');
    return out;
  } catch (e) {
    toast(`${title}: ${(e as Error).message}`, 'error');
    return null;
  } finally {
    set({ busy: null });
  }
}

export async function saveActive(as = false): Promise<void> {
  if (!state.active) return;
  try {
    const t = await committedTab(state.active);
    const savedState = (current: DocTab) => ({ savedBytes: t.bytes, dirty: !!current.formDraft || current.bytes !== t.bytes });
    if (desktop && t.path && !as) {
      await desktop.saveFile(t.path, t.bytes);
      updateTab(t.id, savedState);
      toast(`Saved ${t.name}`, 'success');
      return;
    }
    const saved = await saveAsFile(t.name, t.bytes, 'application/pdf');
    if (saved) {
      updateTab(t.id, (current) => ({ ...savedState(current), path: saved.path ?? t.path, name: saved.path ? saved.name : t.name }));
      toast(`Saved ${saved.name}`, 'success');
    }
  } catch (e) {
    toast(`Could not save: ${(e as Error).message}`, 'error');
  }
}
