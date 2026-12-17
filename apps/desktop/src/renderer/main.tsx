import { LanguageSettings, TrustedIdentities, TrustedLists } from './Extras';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { House, AlignLeft, AppWindow, Bookmark, ChevronLeft, ChevronRight, Columns2, Download, FileSignature, FileStack, Grid3x3, Hand, Layers, Link2, Map, Maximize2, MessageSquare, Minus, MoveVertical, Paperclip, Plus, Presentation as PresentationIcon, Printer, Redo2, RotateCw, Ruler, Save, Search, Settings, SplitSquareHorizontal, Tags, TextCursorInput, Undo2, Volume2, X, ZoomIn, Pause, Play } from 'lucide-react';
import './styles.css';
import { PrintDialog, ViewAids, readAloudMarked, stopReading } from './ViewTools';
import { followServerLink } from './Collab';
import { CompareView } from './CompareView';
import { Presentation } from './Presentation';
import { CommandInfo, pdfjs, PDF_OPTIONS, run } from './engine';
import { DocTab, Panel, activateTab, activeTab, committedTab, closeTab, showHome, get, openAny, redo, runCommand, saveActive, set, setPrefs, toast, undo, useStore } from './store';
import { LANGUAGES, pickLanguage, setLanguage, t } from './i18n';
import { desktop, pickFiles } from './platform';
import { SecondView, Viewer, onDocument, viewerApi } from './Viewer';
import { OrganizeView, SidePanel } from './Panels';
import { Home } from './Home';
import { GROUPS, ToolPanel } from './Tools';

async function openFromDialog(): Promise<void> {
  try {
    if (desktop) {
      for (const f of await desktop.openFiles()) await openAny(f.name, f.bytes, f.path);
    } else {
      for (const f of await pickFiles('.pdf,.docx,.xlsx,.pptx,.doc,.xls,.ppt,.rtf,.txt,.md,.csv,.html,.htm,.ps,.eps,.xps,.oxps,image/*', true)) await openAny(f.name, f.bytes);
    }
  } catch (error) {
    toast(`Could not open the file. ${(error as Error).message}`, 'error');
  }
}

function printActive(): void {
  const tab = activeTab();
  if (!tab) return;
  if (tab.rights && !tab.rights.owner && !tab.rights.print) {
    toast('The owner of this document does not allow printing it', 'error');
    return;
  }
  set({ printing: true });
}

async function readAloud(speaking: boolean, setSpeaking: (v: boolean) => void): Promise<void> {
  stopReading();
  if (speaking) {
    setSpeaking(false);
    return;
  }
  const tab = activeTab();
  if (!tab) return;
  // Reading mode has no pages to mark words on, and a page with no text has no words to read.
  const out = await run('doc.text', { bytes: tab.bytes, params: { pages: `${tab.page}-${tab.numPages}` }, fileName: tab.name, password: tab.password });
  if (!(out.report as { pages: string[] }).pages.join('').trim()) {
    toast('This page has no text to read. Recognize its text with OCR first.', 'error');
    return;
  }
  setSpeaking(true);
  await readAloudMarked(tab, () => setSpeaking(false));
}

/** The document as plain flowing text, sized for reading, for small windows and for low vision. */
function ReadingMode({ tab }: { tab: DocTab }) {
  const [pages, setPages] = useState<string[] | null>(null);
  const [size, setSize] = useState(17);
  useEffect(() => {
    let live = true;
    void run('doc.text', { bytes: tab.bytes, fileName: tab.name, password: tab.password }).then((o) => {
      if (live) setPages((o.report as { pages: string[] }).pages);
    });
    return () => {
      live = false;
    };
  }, [tab.bytes, tab.name, tab.password]);
  return (
    <div className="reading" style={{ fontSize: size }}>
      <div className="row reading-tools">
        <button aria-label={t('Smaller text')} onClick={() => setSize((v) => Math.max(11, v - 1))}><Minus size={14} /></button>
        <button aria-label={t('Larger text')} onClick={() => setSize((v) => Math.min(36, v + 1))}><Plus size={14} /></button>
      </div>
      {pages?.map((text, i) => (
        <section key={i} aria-label={`Page ${i + 1}`}>
          <h2>Page {i + 1}</h2>
          {text.split(/\n{2,}|\n(?=[A-Z])/).filter((p) => p.trim()).map((p, j) => <p key={j}>{p}</p>)}
          {!text.trim() && <p className="muted">{t('This page has no text.')}</p>}
        </section>
      ))}
    </div>
  );
}

function TopBar({ find }: { find: () => void }) {
  const reflow = useStore((s) => s.reflow);
  const grid = useStore((s) => s.grid);
  const rulers = useStore((s) => s.rulers);
  const split = useStore((s) => s.split);
  const viewAid = useStore((s) => s.viewAid);
  const panWindow = useStore((s) => s.panWindow);
  const [paused, setPaused] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const tabs = useStore((s) => s.tabs);
  const active = useStore((s) => s.active);
  const tab = useStore((s) => activeTab(s));
  const busy = useStore((s) => s.busy);
  const twoPages = useStore((s) => s.twoPages);
  const zoom = useStore((s) => s.zoomLabel);
  const [pageText, setPageText] = useState('');
  useEffect(() => setPageText(String(tab?.page ?? '')), [tab?.page, tab?.id]);
  useEffect(() => {
    document.title = tab ? `${tab.dirty ? '• ' : ''}${tab.name} - Folio` : 'Folio';
  }, [tab?.name, tab?.dirty]);
  useEffect(() => {
    document.querySelector('.doc-tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    setPaused(false);
    setSpeaking(false);
    return () => stopReading();
  }, [active]);
  return (
    <header>
    <div className="topbar">
      {tab && <h1 className="sr-only">{tab.name} - Folio</h1>}
      <div className="brand" role="img" aria-label="Folio"><img className="mark" src="./folio.svg" alt="" /><span>Folio</span></div>
      {tabs.length > 0 && <button className="icon-only home-button" title="Home" aria-label="Home" aria-pressed={!tab} onClick={showHome}><House size={17} /></button>}
      {tabs.length > 0 && <div className="tabs" role="list" aria-label={t('Open documents')}>
        {tabs.map((t) => (
          <div key={t.id} role="listitem" className={`doc-tab${t.id === active ? ' on' : ''}`} onClick={() => activateTab(t.id)}>
            <button className="name" title={t.name} aria-current={t.id === active ? 'page' : undefined} onClick={(e) => { e.stopPropagation(); activateTab(t.id); }}>{t.dirty ? '• ' : ''}{t.name}</button>
            <button className="close" aria-label={`Close ${t.name}`} onClick={(e) => { e.stopPropagation(); closeTab(t.id); }}><X size={13} /></button>
          </div>
        ))}
        <div role="listitem"><button className="doc-tab add" aria-label={t('Open a file')} title={t('Open (Ctrl+O)')} onClick={() => void openFromDialog()}><Plus size={15} /></button></div>
      </div>}
      <div className="grow" />
      <button className="search-pill" onClick={() => set({ palette: true })} aria-label={t('Find a tool or command')}><Search size={14} /> <span>{t('Find a tool')}</span><kbd>Ctrl K</kbd></button>
      {busy && <span className="busy" role="status"><span className="spinner" /> {busy}</span>}
      <button className="icon-only" title={t('Preferences')} aria-label={t('Preferences')} onClick={() => set({ preferences: true })}><Settings size={18} /></button>
    </div>
      {tab && (
        <div className="doc-controls" role="toolbar" aria-label={t('Document')}>
          <button title={t('Undo (Ctrl+Z)')} aria-label={t('Undo')} disabled={!tab.history.length && !tab.formDraft} onClick={undo}><Undo2 size={16} /></button>
          <button title={t('Redo (Ctrl+Y)')} aria-label={t('Redo')} disabled={!tab.future.length || !!tab.formDraft} onClick={redo}><Redo2 size={16} /></button>
          <span className="sep" />
          <button title={t('Find in document')} aria-label={t('Find in document')} onClick={find}><Search size={16} /></button>
          <span className="grow" />
          <button aria-label={t('Previous page')} disabled={tab.page <= 1} onClick={() => viewerApi.current?.goToPage(tab.page - 1)}><ChevronLeft size={16} /></button>
          <form onSubmit={(e) => { e.preventDefault(); const n = Number(pageText); if (Number.isInteger(n) && n >= 1 && n <= tab.numPages) viewerApi.current?.goToPage(n); else setPageText(String(tab.page)); }}>
            <input className="page-input" inputMode="numeric" onFocus={(e) => e.currentTarget.select()} onBlur={() => setPageText(String(tab.page))} aria-label={t('Page number')} value={pageText} onChange={(e) => setPageText(e.target.value)} />
          </form>
          <span className="muted">/ {tab.numPages}</span>
          <button aria-label={t('Next page')} disabled={tab.page >= tab.numPages} onClick={() => viewerApi.current?.goToPage(tab.page + 1)}><ChevronRight size={16} /></button>
          <span className="sep" />
          <button aria-label={t('Zoom out')} onClick={() => viewerApi.current?.zoomOut()}><Minus size={16} /></button>
          <span className="zoom muted">{zoom}</span>
          <button aria-label={t('Zoom in')} onClick={() => viewerApi.current?.zoomIn()}><Plus size={16} /></button>
          <button title={t('Fit width')} aria-label={t('Fit page width')} onClick={() => viewerApi.current?.setZoom('page-width')}><Maximize2 size={15} /></button>
          <button title={t('Rotate view')} aria-label={t('Rotate view')} onClick={() => viewerApi.current?.rotate(90)}><RotateCw size={15} /></button>
          <button title={t('Two pages')} aria-label={t('Two page view')} aria-pressed={twoPages} onClick={() => viewerApi.current?.setLayout(0, twoPages ? 0 : 1)}><Columns2 size={15} /></button>
          <span className="sep" />
          <div className="view-options">
          <button title={t('Reading mode')} aria-label={t('Reading mode')} aria-pressed={reflow} onClick={() => set({ reflow: !reflow, organizing: false })}><AlignLeft size={15} /></button>
          <button title={t('Show a grid')} aria-label={t('Show a grid')} aria-pressed={grid} onClick={() => set({ grid: !grid })}><Grid3x3 size={15} /></button>
          <button title={t('Show rulers')} aria-label={t('Show rulers')} aria-pressed={rulers} onClick={() => set({ rulers: !rulers })}><Ruler size={15} /></button>
          <button title={t('Split view')} aria-label={t('Split view')} aria-pressed={split} onClick={() => set({ split: !split })}><SplitSquareHorizontal size={15} /></button>
          <button title={t('Loupe')} aria-label={t('Loupe')} aria-pressed={viewAid === 'loupe'} onClick={() => set({ viewAid: viewAid === 'loupe' ? null : 'loupe' })}><ZoomIn size={15} /></button>
          <button title={t('Drag to zoom')} aria-label={t('Drag to zoom')} aria-pressed={viewAid === 'dynamic'} onClick={() => set({ viewAid: viewAid === 'dynamic' ? null : 'dynamic' })}><MoveVertical size={15} /></button>
          <button title={t('Pan and zoom window')} aria-label={t('Pan and zoom window')} aria-pressed={panWindow} onClick={() => set({ panWindow: !panWindow })}><Map size={15} /></button>
          {desktop?.openWindow && <button title={t('New window')} aria-label={t('New window')} onClick={() => void committedTab(tab.id).then((doc) => desktop?.openWindow?.(doc.name, doc.bytes)).catch((e: Error) => toast(e.message, 'error'))}><AppWindow size={15} /></button>}
          <button title={t('Zoom to an area')} aria-label={t('Zoom to an area')} onClick={() => set({ tool: { kind: 'pick', label: 'Area', hint: 'Drag around the area to zoom to.', onPick: ({ page, rect }) => viewerApi.current?.zoomToArea(page, rect) }, organizing: false })}><ZoomIn size={15} /></button>
          <button title={t('Read aloud from this page')} aria-label={t('Read aloud from this page')} aria-pressed={speaking} onClick={() => { setPaused(false); void readAloud(speaking, setSpeaking).catch((e: Error) => toast(e.message, 'error')); }}><Volume2 size={15} /></button>
          {speaking && <button title={paused ? t('Resume reading') : t('Pause reading')} aria-label={paused ? t('Resume reading') : t('Pause reading')} aria-pressed={paused} onClick={() => {
            if (paused) speechSynthesis.resume();
            else speechSynthesis.pause();
            setPaused(!paused);
          }}>{paused ? <Play size={15} /> : <Pause size={15} />}</button>}
          <button title={t('Present in full screen')} aria-label={t('Present in full screen')} onClick={() => set({ presenting: true })}><PresentationIcon size={15} /></button>
          </div>
          <span className="grow" />
          <button title={t('Print (Ctrl+P)')} aria-label={t('Print')} onClick={() => void printActive()}><Printer size={16} /></button>
          <button className="primary" title={t('Save (Ctrl+S)')} aria-label={t('Save')} onClick={() => void saveActive()}><Save size={16} /><span>{t('Save')}</span></button>
          <button title={t('Save a copy')} aria-label={t('Save a copy')} onClick={() => void saveActive(true)}><Download size={16} /></button>
        </div>
      )}
    </header>
  );
}

function Rail() {
  const group = useStore((s) => s.group);
  return (
    <nav className="rail" aria-label={t('Tools')}>
      <h2>{t('Tools')}</h2>
      {GROUPS.map((g) => (
        <button key={g.id} className={group === g.id ? 'on' : ''} aria-pressed={group === g.id} title={t(g.label)} onClick={() => set((s) => ({ group: s.group === g.id ? null : g.id, command: null, result: null, tool: null, organizing: g.id === 'Organize' && s.group !== g.id }))}>
          <g.icon size={18} />
          <span>{t(g.label)}</span>
        </button>
      ))}
    </nav>
  );
}

const PANELS: Array<{ id: Exclude<Panel, null>; label: string; icon: typeof Bookmark }> = [
  { id: 'pages', label: 'Pages', icon: FileStack },
  { id: 'bookmarks', label: 'Bookmarks', icon: Bookmark },
  { id: 'comments', label: 'Comments', icon: MessageSquare },
  { id: 'attachments', label: 'Attachments', icon: Paperclip },
  { id: 'layers', label: 'Layers', icon: Layers },
  { id: 'fields', label: 'Form fields', icon: TextCursorInput },
  { id: 'signatures', label: 'Signatures', icon: FileSignature },
  { id: 'tags', label: 'Tags', icon: Tags },
  { id: 'destinations', label: 'Destinations', icon: Link2 },
];

function PanelTabs() {
  const panel = useStore((s) => s.panel);
  return (
    <nav className="panel-tabs" aria-label={t('Side panels')}>
      {PANELS.map((p) => <button key={p.id} className={panel === p.id ? 'on' : ''} aria-pressed={panel === p.id} title={t(p.label)} aria-label={t(p.label)} onClick={() => set((s) => ({ panel: s.panel === p.id ? null : p.id }))}><p.icon size={17} /></button>)}
    </nav>
  );
}

function score(c: CommandInfo, q: string): number {
  if (!q) return 1;
  const title = c.title.toLowerCase();
  const hay = `${c.title} ${c.group} ${c.summary} ${c.id}`.toLowerCase();
  let s = 0;
  for (const w of q.toLowerCase().split(/\s+/).filter(Boolean)) {
    if (title.startsWith(w)) s += 6;
    else if (title.includes(w)) s += 4;
    else if (hay.includes(w)) s += 1;
    else return 0;
  }
  return s;
}

function Palette() {
  const open = useStore((s) => s.palette);
  const commands = useStore((s) => s.commands);
  const [q, setQ] = useState('');
  const [i, setI] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const results = useMemo(() => commands.map((c) => ({ c, s: score(c, q) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, 12).map((x) => x.c), [commands, q]);
  useEffect(() => {
    if (open) {
      setQ('');
      setI(0);
      setTimeout(() => input.current?.focus(), 0);
    }
  }, [open]);
  useEffect(() => setI(0), [q]);
  useEffect(() => { if (open) document.getElementById(`palette-option-${i}`)?.scrollIntoView({ block: 'nearest' }); }, [open, i]);
  if (!open) return null;
  const choose = (c: CommandInfo): void => set({ palette: false, group: c.group, command: c.id, result: null, organizing: false, tool: null });
  return (
    <div className="scrim" onClick={() => set({ palette: false })}>
      <div className="palette" role="dialog" aria-modal="true" aria-label={t('Find a tool')} onClick={(e) => e.stopPropagation()}>
        <input
          ref={input}
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-results"
          aria-activedescendant={results[i] ? `palette-option-${i}` : undefined}
          aria-label={t('Find a tool or command')}
          placeholder={t('What do you want to do?')}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setI((v) => Math.max(0, Math.min(v + 1, results.length - 1))); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setI((v) => Math.max(v - 1, 0)); }
            else if (e.key === 'Enter' && results[i]) choose(results[i]);
            else if (e.key === 'Escape') set({ palette: false });
          }}
        />
        <ul id="palette-results" role="listbox" aria-label={t('Results')}>
          {results.map((c, n) => <li key={c.id} id={`palette-option-${n}`} role="option" aria-selected={n === i} className={n === i ? 'on' : ''} onMouseEnter={() => setI(n)} onClick={() => choose(c)}><strong>{c.title}</strong><span className="tag">{c.group}</span><small>{c.summary}</small></li>)}
          {!results.length && <li className="empty">{t('Nothing matches that.')}</li>}
        </ul>
      </div>
    </div>
  );
}

function PasswordDialog() {
  const dialog = useStore((s) => s.dialog);
  const [value, setValue] = useState('');
  useEffect(() => setValue(''), [dialog]);
  if (!dialog) return null;
  return (
    <div className="scrim">
      <form className="dialog" role="dialog" aria-modal="true" aria-label={t('Password needed')} onSubmit={(e) => { e.preventDefault(); dialog.resolve(value); }}>
        <h2>{t('Password needed')}</h2>
        <p>{dialog.name} is protected. {dialog.wrong && <strong className="req">{t('That password was not right.')}</strong>}</p>
        <input type="password" autoFocus autoComplete="off" aria-label={t('Password')} value={value} onChange={(e) => setValue(e.target.value)} />
        <div className="row end"><button type="button" onClick={() => dialog.resolve(null)}>{t('Cancel')}</button><button className="primary" type="submit">{t('Open')}</button></div>
      </form>
    </div>
  );
}

function QuestionDialog() {
  const question = useStore((s) => s.question);
  const [value, setValue] = useState('');
  useEffect(() => setValue(question?.value ?? ''), [question]);
  if (!question) return null;
  return (
    <div className="scrim">
      <form className="dialog" role="dialog" aria-modal="true" aria-label={question.title} onSubmit={(e) => { e.preventDefault(); question.resolve(value.trim() || null); }} onKeyDown={(e) => { if (e.key === 'Escape') question.resolve(null); }}>
        <h2>{question.title}</h2>
        <input autoFocus autoComplete="off" aria-label={question.title} value={value} onFocus={(e) => e.target.select()} onChange={(e) => setValue(e.target.value)} />
        <div className="row end"><button type="button" onClick={() => question.resolve(null)}>{t('Cancel')}</button><button className="primary" type="submit">{t('OK')}</button></div>
      </form>
    </div>
  );
}

function VoiceSettings() {
  const voice = useStore((s) => s.prefs.voice);
  const rate = useStore((s) => s.prefs.speechRate);
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  useEffect(() => {
    const read = (): void => setVoices(speechSynthesis.getVoices());
    read();
    speechSynthesis.addEventListener('voiceschanged', read);
    return () => speechSynthesis.removeEventListener('voiceschanged', read);
  }, []);
  return (
    <div className="row">
      <label className="field grow"><span>{t('Reading voice')}</span>
        <select value={voice} onChange={(e) => setPrefs({ voice: e.target.value })}>
          <option value="">{t('Match the system')}</option>
          {voices.map((v) => <option key={v.name} value={v.name}>{v.name}</option>)}
        </select>
      </label>
      <label className="field"><span>{t('Reading speed')}</span>
        <input type="range" min={0.5} max={2} step={0.1} value={rate} aria-valuetext={`${rate}x`} onChange={(e) => setPrefs({ speechRate: Number(e.target.value) })} />
      </label>
    </div>
  );
}

/** Shows only where an administrator has named a place to look for updates, or when someone asks. */
function UpdateSection() {
  const [state, setState] = useState<{ configured: boolean; current: string; available: boolean; version?: string; notes?: string } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void desktop?.checkForUpdate().then(setState, (e: Error) => setError(e.message));
  }, []);
  if (!desktop || (state && !state.configured && !error)) return null;
  return (
    <section aria-label={t('Updates')}>
      <h3>{t('Updates')}</h3>
      {error && <p className="notice" role="alert">{error}</p>}
      {state?.available ? (
        <>
          <p>Folio {state.version} is ready to install. You have {state.current}.{state.notes ? ` ${state.notes}` : ''}</p>
          <button className="primary" disabled={busy} onClick={() => {
            setBusy(true);
            void desktop!.installUpdate().catch((e: Error) => setError(e.message)).finally(() => setBusy(false));
          }}>{busy ? 'Downloading...' : 'Install and restart'}</button>
        </>
      ) : state && <p>You have the latest version, {state.current}.</p>}
    </section>
  );
}

function Preferences() {
  const open = useStore((s) => s.preferences);
  const prefs = useStore((s) => s.prefs);
  const scriptingDisabled = useStore((s) => s.scriptingDisabled);
  if (!open) return null;
  return (
    <div className="scrim" onClick={() => set({ preferences: false })}>
      <div className="dialog wide" role="dialog" aria-modal="true" aria-label={t('Preferences')} onClick={(e) => e.stopPropagation()}>
        <h2>{t('Preferences')}</h2>
        <UpdateSection />
        <VoiceSettings />
        <LanguageSettings />
        <label className="field"><span>{t('Language')}</span>
          <select value={prefs.uiLanguage} onChange={(e) => setPrefs({ uiLanguage: e.target.value })}>
            <option value="">{t('Match the system')}</option>
            {LANGUAGES.map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
          </select>
        </label>
        <label className="field"><span>{t('Appearance')}</span>
          <select value={prefs.theme} onChange={(e) => setPrefs({ theme: e.target.value as never })}><option value="system">{t('Match the system')}</option><option value="light">{t('Light')}</option><option value="dark">{t('Dark')}</option></select>
        </label>
        <label className="field"><span>{t('Page colors')}</span>
          <select value={prefs.pageColors} onChange={(e) => setPrefs({ pageColors: e.target.value as never })}><option value="document">{t('As the document has them')}</option><option value="highContrast">{t('High contrast')}</option><option value="dark">{t('Dark')}</option><option value="sepia">{t('Sepia')}</option></select>
        </label>
        <label className="field"><span>{t('Your name, for comments and signatures')}</span><input value={prefs.author} onChange={(e) => setPrefs({ author: e.target.value })} /></label>
        <label className="field"><span>{t('Opening zoom')}</span>
          <select value={prefs.zoom} onChange={(e) => setPrefs({ zoom: e.target.value })}><option value="page-width">{t('Fit width')}</option><option value="page-fit">{t('Fit page')}</option><option value="page-actual">{t('Actual size')}</option><option value="1">100%</option><option value="1.5">150%</option></select>
        </label>
        <label className="field check"><input type="checkbox" disabled={scriptingDisabled} checked={prefs.scripting} onChange={(e) => setPrefs({ scripting: e.target.checked })} /> <span>{t('Run form scripts, in a sandbox')}</span><small className="hint">Calculations and field checks in forms. Scripts cannot reach your files or the network.</small></label>
        <div className="field">
          <span>{t('Trusted certificates')}</span>
          <small className="hint">Signatures that chain to these show as trusted. {prefs.trustedCertificates.length} added.</small>
          <div className="row">
            <button onClick={async () => {
              const files = await pickFiles('.cer,.crt,.der', true);
              const encode = (b: Uint8Array): string => {
                let s = '';
                for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768));
                return btoa(s);
              };
              setPrefs({ trustedCertificates: [...get().prefs.trustedCertificates, ...files.map((f) => encode(f.bytes))] });
            }}>{t('Add certificates')}</button>
            {prefs.trustedCertificates.length > 0 && <button onClick={() => setPrefs({ trustedCertificates: [] })}>{t('Remove all')}</button>}
          </div>
        </div>
        <TrustedIdentities />
        <TrustedLists />
        <div className="row end"><button className="primary" onClick={() => set({ preferences: false })}>{t('Done')}</button></div>
      </div>
    </div>
  );
}

function FindBar({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState('');
  const [caseSensitive, setCase] = useState(false);
  const [whole, setWhole] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const [matches, setMatches] = useState<{ current: number; total: number } | null>(null);
  useEffect(() => input.current?.focus(), []);
  useEffect(() => {
    let off: (() => void) | undefined;
    const unsubscribe = onDocument((doc) => {
      off?.();
      setMatches(null);
      const api = viewerApi.current;
      if (!doc || !api || !q) return;
      const stop = api.onMatches(setMatches);
      api.find(q, { caseSensitive, wholeWord: whole });
      off = () => { stop(); api.closeFind(); };
    });
    return () => { unsubscribe(); off?.(); };
  }, [q, caseSensitive, whole]);
  return (
    <div className="findbar" role="search">
      <input ref={input} aria-label={t('Find in document')} placeholder={t('Find in document')} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => {
        if (q && e.key === 'Enter') viewerApi.current?.find(q, { caseSensitive, wholeWord: whole, again: true, previous: e.shiftKey });
        if (e.key === 'Escape') onClose();
      }} />
      {q && <output aria-live="polite">{!matches ? '…' : matches.total ? `${matches.current} / ${matches.total}` : 'No matches'}</output>}
      <label><input type="checkbox" checked={caseSensitive} onChange={(e) => setCase(e.target.checked)} /> Match case</label>
      <label><input type="checkbox" checked={whole} onChange={(e) => setWhole(e.target.checked)} /> Whole words</label>
      <button disabled={!q || matches?.total === 0} aria-label={t('Previous match')} onClick={() => viewerApi.current?.find(q, { caseSensitive, wholeWord: whole, again: true, previous: true })}><ChevronLeft size={15} /></button>
      <button disabled={!q || matches?.total === 0} aria-label={t('Next match')} onClick={() => viewerApi.current?.find(q, { caseSensitive, wholeWord: whole, again: true })}><ChevronRight size={15} /></button>
      <button aria-label={t('Close find')} onClick={onClose}><X size={15} /></button>
    </div>
  );
}

function ToolHint() {
  const tool = useStore((s) => s.tool);
  if (!tool) return null;
  const text: Record<string, string> = {
    markup: 'Select text on the page.',
    drag: 'Drag on the page.',
    ink: 'Draw on the page.',
    polygon: 'Click each corner. Double-click to finish.',
    click: 'Click on the page.',
    measure: 'Click two points.',
    edit: 'Click text to rewrite it. Drag objects to move them.',
    field: 'Drag on the page to place the field.',
    sign: 'Click where it goes.',
    pick: 'Drag a rectangle on the page.',
  };
  return <div className="tool-hint" role="status"><Hand size={14} /> {(tool.kind === 'pick' && tool.hint) || text[tool.kind]}<button aria-label={t('Stop using this tool')} onClick={() => set({ tool: null })}><X size={13} /> Done</button></div>;
}

function App() {
  const uiLanguage = useStore((s) => s.prefs.uiLanguage);
  const language = pickLanguage(uiLanguage, navigator.language);
  setLanguage(language);
  // Everything is drawn again when the language changes, which is rare enough not to matter.
  return <Shell key={language} />;
}

function Shell() {
  const tab = useStore((s) => activeTab(s));
  const toasts = useStore((s) => s.toasts);
  const printing = useStore((s) => s.printing);
  const theme = useStore((s) => s.prefs.theme);
  const pageColors = useStore((s) => s.prefs.pageColors);
  const split = useStore((s) => s.split);
  const presenting = useStore((s) => s.presenting);
  const compare = useStore((s) => s.compare);
  const showSidePanel = useStore((s) => s.showSidePanel);
  const organizing = useStore((s) => s.organizing);
  const reflow = useStore((s) => s.reflow);
  const grid = useStore((s) => s.grid);
  const [finding, setFinding] = useState(false);
  const find = () => {
    if (!activeTab()) return;
    set({ organizing: false, reflow: false, tool: null, compare: null, showSidePanel: true });
    setFinding(true);
    const input = document.querySelector<HTMLInputElement>('.findbar input');
    input?.select();
  };
  useEffect(() => { if (!tab || organizing || reflow || compare) setFinding(false); }, [tab?.id, organizing, reflow, compare]);

  useEffect(() => {
    if (theme === 'system') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const mod = e.ctrlKey || e.metaKey;
      const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || (e.target as HTMLElement)?.isContentEditable;
      const k = e.key.toLowerCase();
      if (mod && k === 'k') {
        e.preventDefault();
        set((s) => ({ palette: !s.palette }));
      } else if (mod && k === 'n' && !e.shiftKey) {
        e.preventDefault();
        void runCommand('create.blank', { pages: 1 }, { label: 'New document', quiet: true, keepResult: true });
      } else if (mod && k === 'w' && desktop && get().active) {
        e.preventDefault();
        closeTab(get().active!);
      } else if (mod && k === 'o') {
        e.preventDefault();
        void openFromDialog();
      } else if (mod && k === 's') {
        e.preventDefault();
        void saveActive(e.shiftKey);
      } else if (mod && k === 'p') {
        e.preventDefault();
        void printActive();
      } else if (mod && k === 'f') {
        e.preventDefault();
        find();
      } else if (mod && k === 'z' && !typing) {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (mod && k === 'y' && !typing) {
        e.preventDefault();
        redo();
      } else if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        if (get().dialog) get().dialog?.resolve(null);
        else if (get().preferences) set({ preferences: false });
        else if (get().palette) set({ palette: false });
        else { setFinding(false); set({ tool: null }); }
      }
    };
    window.addEventListener('keydown', onKey);
    const onDrop = (e: DragEvent): void => {
      if (!e.dataTransfer?.files.length) return;
      e.preventDefault();
      const files = [...e.dataTransfer.files];
      void (async () => {
        for (const f of files) {
          try { await openAny(f.name, new Uint8Array(await f.arrayBuffer())); }
          catch (error) { toast(`Could not read ${f.name}. ${(error as Error).message}`, 'error'); }
        }
      })();
    };
    const onDragOver = (e: DragEvent): void => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
    };
    window.addEventListener('drop', onDrop);
    window.addEventListener('dragover', onDragOver);
    const offOpen = desktop?.onOpenPath((f) => void openAny(f.name, f.bytes, f.path));
    const offMenu = desktop?.onMenu((c) => {
      if (c === 'open') void openFromDialog();
      else if (c === 'save') void saveActive();
      else if (c === 'saveAs') void saveActive(true);
      else if (c === 'print') void printActive();
      else if (c === 'palette') set({ palette: true });
      else if (c === 'find') find();
      else if (c === 'preferences') set({ preferences: true });
      else if (c === 'undo') undo();
      else if (c === 'redo') redo();
    });
    return () => {
      offOpen?.();
      offMenu?.();
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('drop', onDrop);
      window.removeEventListener('dragover', onDragOver);
    };
  }, []);

  useEffect(() => {
    const follow = (): void => void followServerLink(location.hash);
    follow();
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, []);

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent): void => {
      if (get().tabs.some((t) => t.dirty)) { e.preventDefault(); e.returnValue = true; }
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);

  return (
    <div className={tab ? 'app' : 'app welcome'}>
      <TopBar find={find} />
      <div className="body">
        <Rail />
        {tab ? (
          <>
            {showSidePanel && (
              <>
                <PanelTabs />
                <SidePanel tab={tab} />
              </>
            )}
            <main className="stage">
              {finding && <FindBar onClose={() => setFinding(false)} />}
              <ToolHint />
              <div className={compare ? 'hidden-viewer' : 'views'}>
                <div className={organizing || reflow ? 'hidden-viewer' : `viewer-host${grid ? ' show-grid' : ''}`}><Viewer key={`${tab.id}/${pageColors}`} tab={tab} /></div>
                {split && !organizing && !reflow && <div className="viewer-host second"><SecondView key={tab.id} tab={tab} /></div>}
              </div>
              {compare && <CompareView tab={tab} older={compare.bytes} olderName={compare.name} />}
              {presenting && <Presentation tab={tab} />}
              {organizing && <OrganizeView tab={tab} />}
              {reflow && !organizing && <ReadingMode tab={tab} />}
            </main>
          </>
        ) : <Home open={openFromDialog} />}
        <ToolPanel tab={tab} />
      </div>
      <ViewAids />
      {printing && tab && <PrintDialog tab={tab} onClose={() => set({ printing: false })} />}
      <Palette />
      <PasswordDialog />
      <QuestionDialog />
      <Preferences />
      <div className="toasts" aria-live="polite">{toasts.map((t) => <div key={t.id} className={`toast ${t.tone}`}>{t.text}</div>)}</div>
    </div>
  );
}

/** Started by Explorer, through the desktop process, to draw one page. There is no interface. */
async function renderOnePage(): Promise<void> {
  const shell = window.folioDesktop as unknown as { renderInput(): Promise<{ bytes: Uint8Array; size: number; page: number }>; renderDone(png: Uint8Array | null, why?: string): void };
  try {
    const { bytes, size, page: wanted } = await shell.renderInput();
    const pdf = await pdfjs.getDocument({ ...PDF_OPTIONS, data: bytes }).promise;
    const page = await pdf.getPage(wanted);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: size / Math.max(base.width, base.height, 1) });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, canvasContext: ctx, viewport }).promise;
    const blob = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, 'image/png'));
    if (!blob) throw new Error('The page could not be drawn.');
    shell.renderDone(new Uint8Array(await blob.arrayBuffer()));
  } catch (e) {
    shell.renderDone(null, (e as Error).message);
  }
}

if (location.hash === '#folio-render') void renderOnePage();
else createRoot(document.getElementById('root')!).render(<App />);

desktop?.onUpdateAvailable(({ version }) => toast(`Folio ${version} is ready to install. See Preferences.`, 'info'));

if (import.meta.env.DEV) void Promise.all([import('./store'), import('./engine')]).then(([store, engine]) => Object.assign(window, { __folio: { store, engine } }));
