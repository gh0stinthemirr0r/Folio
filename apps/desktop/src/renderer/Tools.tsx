// The tool rail and panel. Every command's form is generated from its parameters, so each new
// command appears here with nothing more to write. Common tools get direct, visual controls on top.
import { PrintTools } from './OutputPreview';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { ComponentType } from 'react';
import { ArrowDown, ArrowUp, Plus, X, Puzzle, Accessibility, BadgeCheck, CheckCircle2, ChevronLeft, Download, FileCog, FileInput, FileSignature, FileText, FolderArchive, Highlighter, LayoutGrid, Lock, Pencil, Play, PenTool, Printer, Ruler, ScanText, Shapes, SquareStack, Stamp, StickyNote, TextCursorInput, Type, Underline, Strikethrough, XCircle, HelpCircle, Circle, Square, Minus, ArrowUpRight, Link2, Eraser, Wand2, MousePointer2, Pentagon, Spline, GitCompare, Zap, FileSearch, Star, ClipboardPaste, Users, Calendar, Image as ImageIcon, MessageSquarePlus, Paperclip } from 'lucide-react';
import type { ParamSpec } from '@folio/commands';
import { CommandInfo } from './engine';
import { DocTab, LastResult, PageTool, get, runCommand, set, setPrefs, toast, useStore } from './store';
import { desktop, pickFiles, saveAsFile } from './platform';
import { SharePanel } from './Collab';
import { AutomateTools } from './Automate';
import { t } from './i18n';
import { CloudStorage } from './Cloud';
import { clipboardContent } from '../main/clipboard';
import { PluginList, PreflightProfiles, ScreenCapture, SpellTools, ArticleReader, GeoReadout, PortfolioView, SecurityPolicies, SoundComments, ToolSets } from './Extras';
import { Models3D } from './Model3D';

type Icon = ComponentType<{ size?: number; className?: string }>;

const RemoteProtection = lazy(async () => ({ default: (await import('./Rights')).ServerRights }));
function ServerRights({ tab }: { tab?: DocTab }) {
  return <Suspense fallback={null}><RemoteProtection tab={tab} /></Suspense>;
}

export const GROUPS: Array<{ id: string; label: string; icon: Icon }> = [
  { id: 'Pinned', label: 'My tools', icon: Star },
  { id: 'Organize', label: 'Organize', icon: LayoutGrid },
  { id: 'Edit', label: 'Edit', icon: Pencil },
  { id: 'Comment', label: 'Comment', icon: StickyNote },
  { id: 'Forms', label: 'Forms', icon: TextCursorInput },
  { id: 'Sign', label: 'Sign', icon: FileSignature },
  { id: 'Protect', label: 'Protect', icon: Lock },
  { id: 'Convert', label: 'Convert', icon: FileInput },
  { id: 'OCR', label: 'OCR', icon: ScanText },
  { id: 'Optimize', label: 'Optimize', icon: Zap },
  { id: 'Standards', label: 'Standards', icon: BadgeCheck },
  { id: 'Accessibility', label: 'Accessibility', icon: Accessibility },
  { id: 'Print Production', label: 'Print', icon: Printer },
  { id: 'Measure', label: 'Measure', icon: Ruler },
  { id: 'Compare', label: 'Compare', icon: GitCompare },
  { id: 'Search', label: 'Search', icon: FileSearch },
  { id: 'Portfolio', label: 'Portfolio', icon: FolderArchive },
  { id: 'Automate', label: 'Automate', icon: FileCog },
  { id: 'Document', label: 'Document', icon: FileText },
  { id: 'Plug-ins', label: 'Plug-ins', icon: Puzzle },
  { id: 'Share', label: 'Share', icon: Users },
];

const toolIs = (a: PageTool | null, b: PageTool): boolean => JSON.stringify(a, (k, v) => (k === 'onPick' ? undefined : v)) === JSON.stringify(b);

function ToolButton({ tool, icon: I, label }: { tool: PageTool; icon: Icon; label: string }) {
  const active = useStore((s) => toolIs(s.tool, tool));
  return (
    <button className={`tool-btn${active ? ' on' : ''}`} aria-pressed={active} onClick={() => set({ tool: active ? null : tool, organizing: false })}>
      <I size={18} />
      <span>{label}</span>
    </button>
  );
}

function CommentTools() {
  const [stamp, setStamp] = useState('Approved');
  const [dated, setDated] = useState(false);
  const stamps = useStore((s) => s.commands.find((c) => c.id === 'comments.add')?.params.find((p) => p.name === 'stamp')?.choices as string[] | undefined) ?? [];
  const color = useStore((s) => (s as unknown as { color?: string }).color) ?? '#d7263d';
  return (
    <>
      <h3>Mark up text</h3>
      <p className="hint">Choose a tool, then select text on the page.</p>
      <div className="tool-grid">
        <ToolButton tool={{ kind: 'markup', type: 'Highlight' }} icon={Highlighter} label="Highlight" />
        <ToolButton tool={{ kind: 'markup', type: 'Underline' }} icon={Underline} label="Underline" />
        <ToolButton tool={{ kind: 'markup', type: 'StrikeOut' }} icon={Strikethrough} label="Strike out" />
        <ToolButton tool={{ kind: 'markup', type: 'Squiggly' }} icon={Spline} label="Squiggly" />
      </div>
      <h3>Add to the page</h3>
      <div className="tool-grid">
        <ToolButton tool={{ kind: 'click', type: 'Text' }} icon={StickyNote} label="Note" />
        <ToolButton tool={{ kind: 'drag', type: 'FreeText' }} icon={Type} label="Text box" />
        <ToolButton tool={{ kind: 'drag', type: 'Callout' }} icon={MessageSquarePlus} label="Callout" />
        <ToolButton tool={{ kind: 'ink' }} icon={PenTool} label="Draw" />
        <ToolButton tool={{ kind: 'drag', type: 'Square' }} icon={Square} label="Rectangle" />
        <ToolButton tool={{ kind: 'drag', type: 'Circle' }} icon={Circle} label="Oval" />
        <ToolButton tool={{ kind: 'drag', type: 'Line' }} icon={Minus} label="Line" />
        <ToolButton tool={{ kind: 'drag', type: 'Arrow' }} icon={ArrowUpRight} label="Arrow" />
        <ToolButton tool={{ kind: 'polygon', type: 'Polygon' }} icon={Pentagon} label="Polygon" />
        <ToolButton tool={{ kind: 'drag', type: 'Link' }} icon={Link2} label="Link" />
      </div>
      <button className="wide" onClick={async () => {
        const [file] = await pickFiles();
        if (file) {
          set({ tool: { kind: 'click', type: 'File', file: file.bytes, fileName: file.name }, organizing: false });
          toast('Click where the file should go', 'info');
        }
      }}><Paperclip size={15} /> Attach a file as a comment</button>
      <label className="field inline"><span>Color</span><input type="color" value={color} onChange={(e) => set({ color: e.target.value } as never)} /></label>
      <h3>Stamp</h3>
      <div className="row">
        <select aria-label="Stamp" value={stamp} onChange={(e) => setStamp(e.target.value)}>{stamps.map((n) => <option key={n}>{n}</option>)}</select>
        <ToolButton tool={{ kind: 'click', type: 'Stamp', stamp, dated }} icon={Stamp} label="Place" />
      </div>
      <label className="check"><input type="checkbox" checked={dated} onChange={(e) => setDated(e.target.checked)} /> Add my name and the date</label>
      <button className="wide" onClick={async () => {
        const [image] = await pickFiles('image/png,image/jpeg');
        if (image) set({ tool: { kind: 'click', type: 'Stamp', image: image.bytes }, organizing: false });
      }}>Stamp with my own image</button>
    </>
  );
}

function EditTools() {
  return (
    <>
      <h3>Edit the page</h3>
      <div className="tool-grid">
        <ToolButton tool={{ kind: 'edit' }} icon={MousePointer2} label="Edit text and objects" />
      </div>
      <p className="hint">Click text to rewrite it. Drag an image to move it, or press Delete to remove it.</p>
    </>
  );
}

function FormTools() {
  return (
    <>
      <h3>Add fields</h3>
      <p className="hint">Choose a type, then drag on the page.</p>
      <div className="tool-grid">
        {[['text', 'Text', Type], ['date', 'Date', Calendar], ['checkbox', 'Check box', CheckCircle2], ['radio', 'Radio', Circle], ['combo', 'Dropdown', SquareStack], ['list', 'List', LayoutGrid], ['image', 'Image', ImageIcon], ['pushbutton', 'Button', MousePointer2], ['signature', 'Signature', FileSignature]].map(([type, label, I]) => <ToolButton key={type as string} tool={{ kind: 'field', type: type as string }} icon={I as Icon} label={label as string} />)}
      </div>
      <button className="primary wide" onClick={() => void runCommand('forms.detect', {}, { label: 'Detect form fields' }).then(() => set({ panel: 'fields' }))}><Wand2 size={16} /> Find fields automatically</button>
    </>
  );
}

function RedactTools() {
  return (
    <>
      <h3>{t('Redact')}</h3>
      <p className="hint">Mark areas, or use Mark for redaction below to find text and patterns. Nothing is removed until you apply.</p>
      <div className="tool-grid">
        <ToolButton tool={{ kind: 'drag', type: 'Redact' }} icon={Eraser} label="Mark an area" />
        <ToolButton tool={{ kind: 'markup', type: 'Redact' as never }} icon={Highlighter} label="Mark text" />
      </div>
    </>
  );
}

/** Draws a signature with the mouse, a pen or a finger. Its background is clear, so it sits on the page like ink. */
function SignaturePad() {
  const pad = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const [marked, setMarked] = useState(false);
  const at = (e: React.PointerEvent<HTMLCanvasElement>): [number, number] => {
    const r = e.currentTarget.getBoundingClientRect();
    return [(e.clientX - r.left) * (e.currentTarget.width / r.width), (e.clientY - r.top) * (e.currentTarget.height / r.height)];
  };
  return (
    <>
      <canvas
        ref={pad}
        className="sign-pad"
        width={480}
        height={160}
        aria-label="Draw your signature here"
        onPointerDown={(e) => {
          drawing.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          const g = e.currentTarget.getContext('2d')!;
          g.lineWidth = 3;
          g.lineCap = 'round';
          g.lineJoin = 'round';
          g.strokeStyle = '#102040';
          g.beginPath();
          g.moveTo(...at(e));
        }}
        onPointerMove={(e) => {
          if (!drawing.current) return;
          const g = e.currentTarget.getContext('2d')!;
          g.lineTo(...at(e));
          g.stroke();
          setMarked(true);
        }}
        onPointerUp={() => {
          drawing.current = false;
        }}
      />
      <div className="row">
        <button className="grow" disabled={!marked} onClick={() => pad.current!.toBlob(async (blob) => {
          if (blob) set({ tool: { kind: 'sign', image: new Uint8Array(await blob.arrayBuffer()) } });
        })}>Place what I drew</button>
        <button disabled={!marked} onClick={() => {
          pad.current!.getContext('2d')!.clearRect(0, 0, pad.current!.width, pad.current!.height);
          setMarked(false);
        }}>Clear</button>
      </div>
    </>
  );
}

function SignTools() {
  const [name, setName] = useState(get().prefs.author);
  return (
    <>
      <h3>{t('Fill and sign')}</h3>
      <p className="hint">Type your name, then click where it goes. This places your name on the page. To apply a cryptographic signature, use Sign or certify below.</p>
      <input aria-label="Your name" placeholder="Your name" value={name} onChange={(e) => setName(e.target.value)} />
      <div className="tool-grid">
        <ToolButton tool={{ kind: 'sign', text: name }} icon={PenTool} label="Place name" />
        <button className="tool-btn" onClick={async () => {
          const [f] = await pickFiles('image/*');
          if (f) set({ tool: { kind: 'sign', image: f.bytes } });
        }}><Stamp size={18} /><span>Place image</span></button>
      </div>
      <SignaturePad />
    </>
  );
}

function MeasureTools() {
  const [ratio, setRatio] = useState({ paperValue: 1, paperUnit: 'in', worldValue: 1, worldUnit: 'in', precision: 2 });
  useEffect(() => set({ measureScale: ratio } as never), [ratio]);
  return (
    <>
      <h3>Scale</h3>
      <div className="row">
        <input aria-label="Paper distance" type="number" value={ratio.paperValue} onChange={(e) => setRatio({ ...ratio, paperValue: Number(e.target.value) })} />
        <select aria-label="Paper unit" value={ratio.paperUnit} onChange={(e) => setRatio({ ...ratio, paperUnit: e.target.value })}>{['in', 'cm', 'mm', 'pt'].map((u) => <option key={u}>{u}</option>)}</select>
        <span>=</span>
        <input aria-label="Real distance" type="number" value={ratio.worldValue} onChange={(e) => setRatio({ ...ratio, worldValue: Number(e.target.value) })} />
        <select aria-label="Real unit" value={ratio.worldUnit} onChange={(e) => setRatio({ ...ratio, worldUnit: e.target.value })}>{['in', 'ft', 'yd', 'mi', 'mm', 'cm', 'm', 'km'].map((u) => <option key={u}>{u}</option>)}</select>
      </div>
      <h3>{t('Measure')}</h3>
      <div className="tool-grid">
        <ToolButton tool={{ kind: 'measure' }} icon={Ruler} label="Distance" />
        <ToolButton tool={{ kind: 'polygon', type: 'Perimeter' }} icon={Shapes} label="Perimeter" />
        <ToolButton tool={{ kind: 'polygon', type: 'Area' }} icon={Pentagon} label="Area" />
      </div>
      <p className="hint">Click points on the page. Double-click to finish a perimeter or area.</p>
    </>
  );
}

function OrganizeTools() {
  const organizing = useStore((s) => s.organizing);
  return <button className={`primary wide${organizing ? ' on' : ''}`} onClick={() => set({ organizing: !organizing, tool: null })}><LayoutGrid size={16} /> {organizing ? 'Back to reading' : 'Show all pages'}</button>;
}

/**
 * A PDF from what is on the clipboard, in the richest form it is there in: formatted text as a web page holds it, then rich text, then
 * a picture, then plain text. A picture copied from a page comes with a web page that holds only that picture, and the picture is better.
 */
async function fromClipboard(): Promise<boolean> {
  // The desktop app reads it in its main process, as the page may not. In a browser the page asks, and the browser asks the person.
  const content = desktop ? await desktop.clipboardRead() : await clipboardContent(navigator.clipboard);
  if (!content) return false;
  const make = (command: string, params: Record<string, unknown>): Promise<unknown> => runCommand(command, params, { label: 'From clipboard', quiet: true, keepResult: true });
  if (content.kind === 'image') await make('create.fromImages', { files: [content.png], fit: true, fileName: 'Clipboard' });
  else if (content.kind === 'html') {
    const page = /<html[\s>]/i.test(content.text) ? `<meta charset="utf-8">${content.text}` : `<!doctype html><html><head><meta charset="utf-8"></head><body>${content.text}</body></html>`;
    await make('create.fromFile', { file: new TextEncoder().encode(page), fileName: 'Clipboard.html' });
  } else await make('create.fromFile', { file: new TextEncoder().encode(content.text), fileName: content.kind === 'rtf' ? 'Clipboard.rtf' : 'Clipboard.txt' });
  return true;
}


function ConvertTools() {
  return (
    <>
    <ScreenCapture />
    <button className="wide" onClick={async () => {
      try {
        const made = await fromClipboard();
        if (!made) toast('The clipboard has nothing to make a PDF from.', 'error');
      } catch (e) {
        toast(`The clipboard could not be read: ${(e as Error).message}`, 'error');
      }
    }}><ClipboardPaste size={15} /> Create PDF from clipboard</button>
    </>
  );
}

function CompareTools() {
  return (
    <>
      <p className="hint">See two versions together: side by side, one over the other with a slider, or just what differs.</p>
      <button className="wide" onClick={async () => {
        const [older] = await pickFiles('.pdf,application/pdf');
        if (older) set({ compare: { bytes: older.bytes, name: older.name }, organizing: false, tool: null, group: null, showSidePanel: false });
      }}><GitCompare size={15} /> Compare with an older version</button>
    </>
  );
}

/** A set of tools can go from one person to another as a file. */
function PinnedTools() {
  const pinned = useStore((st) => st.prefs.pinned);
  const commands = useStore((st) => st.commands);
  return (
    <div className="row wrap">
      <button disabled={!pinned.length} onClick={() => void saveAsFile('Folio tool set.json', new TextEncoder().encode(JSON.stringify({ tools: pinned }, null, 2)), 'application/json')}><Download size={14} /> {t('Export')}</button>
      <button onClick={async () => {
        const [file] = await pickFiles('.json');
        if (!file) return;
        try {
          const tools = (JSON.parse(new TextDecoder().decode(file.bytes)) as { tools?: unknown }).tools;
          if (!Array.isArray(tools)) throw new Error('This is not a tool set');
          // Only tools this copy has, so that a set from elsewhere cannot leave blanks.
          const known = tools.filter((x): x is string => typeof x === 'string' && commands.some((c) => c.id === x));
          setPrefs({ pinned: [...new Set([...pinned, ...known])] });
          toast(`Added ${known.length} tools`, 'success');
        } catch (e) {
          toast((e as Error).message, 'error');
        }
      }}><FileInput size={14} /> {t('Import')}</button>
    </div>
  );
}

const both = (...parts: Array<ComponentType<{ tab?: DocTab }>>): ComponentType<{ tab?: DocTab }> => {
  const Together = ({ tab }: { tab?: DocTab }) => <>{parts.map((Part, i) => <Part key={i} tab={tab} />)}</>;
  return Together;
};

const VISUAL: Record<string, ComponentType<{ tab?: DocTab }>> = {
  'Plug-ins': PluginList,
  Standards: PreflightProfiles,
  'Print Production': PrintTools,
  Pinned: both(PinnedTools, ToolSets),
  Automate: AutomateTools,
  Document: both(CloudStorage, ArticleReader),
  Portfolio: PortfolioView,
  Compare: CompareTools,
  Convert: ConvertTools, Comment: both(CommentTools, SoundComments), Edit: both(EditTools, SpellTools, Models3D), Forms: FormTools, Protect: both(RedactTools, SecurityPolicies, ServerRights), Sign: SignTools, Measure: both(MeasureTools, GeoReadout, Models3D), Organize: OrganizeTools };

// ------------------------------------------------------------------ generated forms

export function ParamInput({ spec, value, onChange, tab }: { spec: ParamSpec; value: unknown; onChange: (v: unknown) => void; tab?: DocTab }) {
  const id = `param-${spec.name}`;
  const label = <span>{spec.label}{spec.required && <span className="req"> *</span>}</span>;
  const help = spec.help && <small className="hint">{spec.help}</small>;
  switch (spec.type) {
    case 'boolean':
      return <label className="field check"><input type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} /> {label}{help}</label>;
    case 'enum':
      return (
        <label className="field">{label}
          <select id={id} value={String(value ?? '')} onChange={(e) => onChange(e.target.value || undefined)}>
            {!spec.required && spec.default === undefined && <option value="">Choose</option>}
            {spec.choices?.map((c) => {
              const o = typeof c === 'string' ? { value: c, label: c } : c;
              return <option key={o.value} value={o.value}>{o.label}</option>;
            })}
          </select>{help}
        </label>
      );
    case 'number':
      return <label className="field">{label}<input id={id} type="number" step="any" value={value === undefined ? '' : String(value)} onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))} />{help}</label>;
    case 'text':
      return <label className="field">{label}<textarea id={id} rows={4} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />{help}</label>;
    case 'json':
      return <label className="field">{label}<textarea id={id} className="mono" rows={4} spellCheck={false} value={typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value)} onChange={(e) => onChange(e.target.value || undefined)} />{help}</label>;
    case 'password':
      return <label className="field">{label}<input id={id} type="password" autoComplete="off" value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />{help}</label>;
    case 'color': {
      const toHex = (v: unknown): string => (Array.isArray(v) && v.length === 3 ? `#${v.map((x) => Math.round(Number(x) * 255).toString(16).padStart(2, '0')).join('')}` : typeof v === 'string' ? v : '#000000');
      return <label className="field inline">{label}<input id={id} type="color" value={toHex(value)} onChange={(e) => onChange(e.target.value)} /></label>;
    }
    case 'pages':
      return (
        <label className="field">{label}
          <div className="row">
            <input id={id} placeholder="All pages" value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />
            {tab && <button type="button" onClick={() => onChange(tab.selected.length ? [...tab.selected].sort((a, b) => a - b).join(',') : String(tab.page))}>{tab.selected.length ? 'Selected' : 'This page'}</button>}
          </div>{help}
        </label>
      );
    case 'rect':
      return (
        <label className="field">{label}
          <div className="row">
            <input id={id} placeholder="x0,y0,x1,y1" value={typeof value === 'object' && value ? Object.values(value).map((v) => Math.round(Number(v) * 10) / 10).join(',') : String(value ?? '')} onChange={(e) => onChange(e.target.value)} />
            <button type="button" onClick={() => set({ organizing: false, tool: { kind: 'pick', label: spec.label, onPick: ({ rect, page }) => {
              onChange(rect);
              window.dispatchEvent(new CustomEvent('folio-page-picked', { detail: page }));
            } } })}>Draw on page</button>
          </div>{help}
        </label>
      );
    case 'file':
      return (
        <div className="field"><span>{label}</span>
          <button type="button" onClick={async () => {
            const [f] = await pickFiles(spec.accept);
            if (f) {
              onChange(f.bytes);
              window.dispatchEvent(new CustomEvent('folio-file-picked', { detail: { param: spec.name, name: f.name } }));
            }
          }}>{value ? 'Replace file' : 'Choose a file'}</button>
          {value ? <small className="hint">{(value as Uint8Array).length.toLocaleString()} bytes</small> : help}
        </div>
      );
    case 'files':
      return (
        <div className="field"><span>{label}</span>
          <button type="button" onClick={async () => {
            const list = await pickFiles(spec.accept, true);
            if (list.length) {
              onChange(list.map((f) => f.bytes));
              window.dispatchEvent(new CustomEvent('folio-files-picked', { detail: { param: spec.name, names: list.map((f) => f.name) } }));
            }
          }}>{value ? `${(value as unknown[]).length} files. Choose others` : 'Choose files'}</button>{help}
        </div>
      );
    default:
      return <label className="field">{label}<input id={id} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />{help}</label>;
  }
}

/** Keep filenames and bytes together through every reorder, including duplicate filenames. */
function CombineFiles() {
  const [files, setFiles] = useState<Array<{ name: string; bytes: Uint8Array }>>([]);
  const [bookmarks, setBookmarks] = useState(false);
  const busy = useStore((s) => s.busy);
  const move = (from: number, to: number) => {
    const order = [...files];
    order.splice(to, 0, ...order.splice(from, 1));
    setFiles(order);
  };
  return (
    <form className="command-form combine-files" onSubmit={async (e) => {
      e.preventDefault();
      if (busy || files.length < 2) return;
      const out = await runCommand('pages.merge', {
        files: files.map((f) => f.bytes), names: files.map((f) => f.name), bookmarks,
      }, { label: 'Combined' });
      if (out?.bytes) set({ group: null, command: null, organizing: false });
    }}>
      <h3>{t('Combine files')}</h3>
      <p className="summary">Add PDFs in the order you want them to appear. Your originals stay separate.</p>
      <button className="wide" type="button" disabled={!!busy} onClick={async () => {
        try {
          const added = await pickFiles('.pdf,application/pdf', true);
          if (added.length) setFiles((prev) => [...prev, ...added]);
        } catch (error) { toast((error as Error).message, 'error'); }
      }}><Plus size={15} /> Add PDFs</button>
      <ol className="plain">
        {files.map((file, i) => (
          <li key={i}>
            <span className="grow" title={file.name}>{i + 1}. {file.name}</span>
            <button className="icon-mini" type="button" disabled={i === 0} aria-label={`Move ${file.name} up`} onClick={() => move(i, i - 1)}><ArrowUp size={15} /></button>
            <button className="icon-mini" type="button" disabled={i === files.length - 1} aria-label={`Move ${file.name} down`} onClick={() => move(i, i + 1)}><ArrowDown size={15} /></button>
            <button className="icon-mini" type="button" aria-label={`Remove ${file.name}`} onClick={() => setFiles(files.filter((_, n) => n !== i))}><X size={15} /></button>
          </li>
        ))}
      </ol>
      <label className="field check"><input type="checkbox" checked={bookmarks} onChange={(e) => setBookmarks(e.target.checked)} /> Add a bookmark for each file</label>
      <button type="submit" className="primary wide" disabled={!!busy || files.length < 2}>{t('Combine files')}{files.length > 0 && ` (${files.length})`}</button>
    </form>
  );
}

function CommandForm({ command, tab }: { command: CommandInfo; tab?: DocTab }) {
  const initial = useMemo(() => {
    const v: Record<string, unknown> = {};
    for (const p of command.params) {
      if (p.default !== undefined) v[p.name] = p.default;
      if (p.name === 'page' && p.type === 'number' && tab) v.page = tab.page;
    }
    return v;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [command.id, tab?.id]);
  const [values, setValues] = useState<Record<string, unknown>>(initial);
  useEffect(() => setValues(initial), [initial]);
  const busy = useStore((s) => s.busy);
  useEffect(() => {
    const onPage = (e: Event): void => setValues((v) => ('page' in v || command.params.some((p) => p.name === 'page') ? { ...v, page: (e as CustomEvent<number>).detail } : v));
    const onFile = (e: Event): void => {
      const { name } = (e as CustomEvent<{ name: string }>).detail;
      if (command.params.some((p) => p.name === 'fileName')) setValues((v) => ({ ...v, fileName: name }));
    };
    const onFiles = (e: Event): void => {
      const { names } = (e as CustomEvent<{ names: string[] }>).detail;
      if (command.params.some((p) => p.name === 'names')) setValues((v) => ({ ...v, names }));
    };
    window.addEventListener('folio-page-picked', onPage);
    window.addEventListener('folio-file-picked', onFile);
    window.addEventListener('folio-files-picked', onFiles);
    return () => {
      window.removeEventListener('folio-page-picked', onPage);
      window.removeEventListener('folio-file-picked', onFile);
      window.removeEventListener('folio-files-picked', onFiles);
    };
  }, [command]);
  // Names are filled in from the chosen files, so these need not be typed.
  const shown = command.params.filter((p) => !(p.name === 'names' && command.params.some((q) => q.type === 'files')) && !(p.name === 'fileName' && command.params.some((q) => q.type === 'file') && command.creates));
  return (
    <form
      className="command-form"
      onSubmit={(e) => {
        e.preventDefault();
        void runCommand(command.id, values);
      }}
    >
      <h3>{t(command.title)}</h3>
      <p className="summary">{t(command.summary)}</p>
      {shown.map((p) => <ParamInput key={p.name} spec={p} value={values[p.name]} tab={tab} onChange={(v) => setValues((old) => ({ ...old, [p.name]: v }))} />)}
      <button className="primary wide" type="submit" disabled={!!busy || (!command.creates && !tab)}><Play size={15} /> Run</button>
      {!command.creates && !tab && <small className="hint">{t('Open a document to use this.')}</small>}
    </form>
  );
}

// ------------------------------------------------------------------ results

const Status = ({ s }: { s: string }) => (s === 'passed' || s === 'ok' ? <CheckCircle2 size={15} className="ok" /> : s === 'failed' || s === 'error' ? <XCircle size={15} className="bad" /> : <HelpCircle size={15} className="warn" />);

function Value({ v }: { v: unknown }) {
  if (v === null || v === undefined) return <span className="muted">none</span>;
  if (typeof v === 'boolean') return <span>{v ? 'Yes' : 'No'}</span>;
  if (typeof v !== 'object') return <span>{String(v)}</span>;
  if (Array.isArray(v) && v.every((x) => typeof x !== 'object')) return <span>{v.join(', ') || <span className="muted">none</span>}</span>;
  return <details><summary>{Array.isArray(v) ? `${v.length} items` : 'Details'}</summary><GenericReport report={v} /></details>;
}

function GenericReport({ report }: { report: unknown }) {
  if (Array.isArray(report)) {
    if (!report.length) return <p className="empty">Nothing to show.</p>;
    if (report.every((r) => r && typeof r === 'object' && !Array.isArray(r))) {
      const cols = [...new Set(report.slice(0, 50).flatMap((r) => Object.keys(r as object)))].slice(0, 6);
      return (
        <div className="table-wrap">
          <table>
            <thead><tr>{cols.map((c) => <th key={c}>{c}</th>)}</tr></thead>
            <tbody>{report.slice(0, 500).map((r, i) => <tr key={i}>{cols.map((c) => <td key={c}><Value v={(r as Record<string, unknown>)[c]} /></td>)}</tr>)}</tbody>
          </table>
        </div>
      );
    }
    return <ul className="plain">{report.map((r, i) => <li key={i}><Value v={r} /></li>)}</ul>;
  }
  if (report && typeof report === 'object') return <dl className="kv">{Object.entries(report).map(([k, v]) => <div key={k}><dt>{k}</dt><dd><Value v={v} /></dd></div>)}</dl>;
  return <p><Value v={report} /></p>;
}

function PreflightReport({ report }: { report: { passed: boolean; findings: Array<{ ruleId: string; message: string; pageIndex?: number; severity?: string; fixable?: boolean }>; summary: Record<string, number>; limitations: string[] } }) {
  const groups = new Map<string, typeof report.findings>();
  for (const f of report.findings) groups.set(f.ruleId, [...(groups.get(f.ruleId) ?? []), f]);
  return (
    <>
      <p className={report.passed ? 'verdict ok' : 'verdict bad'}>{report.passed ? 'This file conforms.' : `${report.findings.length} problems found.`}</p>
      <ul className="plain findings">
        {[...groups].map(([rule, list]) => (
          <li key={rule}>
            <Status s={list[0].severity === 'warning' ? 'manual' : 'failed'} />
            <div className="grow">{list[0].message}{list.length > 1 && <span className="muted"> ({list.length} places)</span>}{list[0].pageIndex !== undefined && <span className="muted"> Page {list[0].pageIndex + 1}.</span>}<div className="muted mono">{rule}</div></div>
          </li>
        ))}
      </ul>
      {report.limitations?.length > 0 && <details><summary>What this check does not cover</summary><ul>{report.limitations.map((l, i) => <li key={i}>{l}</li>)}</ul></details>}
    </>
  );
}

function A11yReport({ report }: { report: { checks: Array<{ id: string; title?: string; label?: string; status: string; detail?: string; fix?: string; category?: string }> } }) {
  const failed = report.checks.filter((c) => c.status === 'failed');
  const fixes = [...new Set(failed.map((c) => c.fix).filter(Boolean))] as string[];
  return (
    <>
      <p className={failed.length ? 'verdict bad' : 'verdict ok'}>{failed.length ? `${failed.length} of ${report.checks.length} rules failed.` : 'No rule failed.'}</p>
      {fixes.length > 0 && <button className="primary wide" onClick={() => void runCommand('a11y.fix', { fixes }, { label: 'Fix accessibility problems' })}><Wand2 size={15} /> Fix what can be fixed automatically</button>}
      <ul className="plain findings">
        {[...report.checks].sort((a, b) => rank(a.status) - rank(b.status)).map((c) => <li key={c.id}><Status s={c.status} /><div className="grow">{c.title ?? c.label ?? c.id}{c.detail && <div className="muted">{c.detail}</div>}</div></li>)}
      </ul>
    </>
  );
}

const rank = (s: string): number => ({ failed: 0, manual: 1, skipped: 2, passed: 3 })[s] ?? 2;

function CompareReport({ report }: { report: { identical: boolean; summary: Record<string, number>; changes: Array<{ kind: string; oldText?: string; newText?: string; newPage?: number; oldPage?: number; page?: number }> } }) {
  if (report.identical) return <p className="verdict ok">The two files have no differences.</p>;
  return (
    <>
      <dl className="kv">{Object.entries(report.summary).filter(([, v]) => v).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
      <ul className="plain findings">
        {report.changes.slice(0, 500).map((c, i) => (
          <li key={i}><span className="tag">{c.kind}</span><div className="grow">{c.oldText && <del>{c.oldText.slice(0, 200)}</del>} {c.newText && <ins>{c.newText.slice(0, 200)}</ins>}</div></li>
        ))}
      </ul>
    </>
  );
}

export function ResultView({ result }: { result: LastResult }) {
  const r = result.report as never;
  let body: React.ReactNode = r !== undefined ? <GenericReport report={r} /> : null;
  if (result.command === 'preflight.run' || result.command === 'preflight.runProfile') body = <PreflightReport report={r} />;
  else if (result.command === 'a11y.check') body = <A11yReport report={r} />;
  else if (result.command === 'compare.run') body = <CompareReport report={r} />;
  return (
    <section className="result" aria-label="Result">
      <header><h3>{result.title}</h3><button className="icon-mini" aria-label="Close result" onClick={() => set({ result: null })}><XCircle size={15} /></button></header>
      {result.message && !['preflight.run', 'preflight.runProfile', 'a11y.check', 'compare.run'].includes(result.command) && <p className={result.failed ? 'verdict bad' : 'verdict'}>{result.message}</p>}
      {result.files?.map((f) => (
        <button key={f.name} className="file-out" onClick={() => void saveAsFile(f.name, f.data, f.mime)}><Download size={15} /><span className="grow">{f.name}</span><span className="muted">{(f.data.length / 1024).toFixed(1)} KB</span></button>
      ))}
      {result.files && result.files.length > 1 && <button className="wide" onClick={async () => {
        for (const f of result.files!) await saveAsFile(f.name, f.data, f.mime);
      }}>Save all</button>}
      {body}
    </section>
  );
}

// ------------------------------------------------------------------ the panel

export function ToolPanel({ tab }: { tab?: DocTab }) {
  const group = useStore((s) => s.group);
  const commandId = useStore((s) => s.command);
  const commands = useStore((s) => s.commands);
  const result = useStore((s) => s.result);
  const pinned = useStore((s) => s.prefs.pinned);
  const [filter, setFilter] = useState('');
  useEffect(() => setFilter(''), [group]);
  if (!group) return null;
  const Visual = VISUAL[group];
  const meta = GROUPS.find((g) => g.id === group);
  const command = commandId ? commands.find((c) => c.id === commandId) : undefined;
  const list = commands.filter((c) => (group === 'Pinned' ? pinned.includes(c.id) : c.group === group) && `${c.title} ${c.summary}`.toLowerCase().includes(filter.toLowerCase()));
  return (
    <aside className="tool-panel" aria-label={`${meta?.label} tools`}>
      <h2>{command && <button className="icon-mini back" aria-label={t('Back to the list')} onClick={() => set({ command: null })}><ChevronLeft size={16} /></button>}{meta ? t(meta.label) : ''}
        <button className="icon-mini close-panel" aria-label="Close tools" onClick={() => set({ group: null, command: null, tool: null, organizing: false })}><X size={16} /></button>
      </h2>
      <div className="tool-body">
        {group === 'Share' ? <SharePanel tab={tab} /> : command?.id === 'pages.merge' ? <CombineFiles /> : command ? <CommandForm command={command} tab={tab} /> : (
          <>
            {Visual && <Visual tab={tab} />}
            {(filter || list.length > 5) && <input className="filter" aria-label={`Filter ${meta?.label} commands`} placeholder={t('Filter')} value={filter} onChange={(e) => setFilter(e.target.value)} />}
            {filter && !list.length && <p className="empty" role="status">{t('Nothing matches that.')}</p>}
            {group === 'Pinned' && !filter && !list.length && <p className="empty">Pin the tools you use most: open any tool group, and choose the star beside a command.</p>}
            <ul className="command-list">
              {list.map((c) => (
                <li key={c.id}>
                  <button onClick={() => set({ command: c.id, tool: null })}><strong>{t(c.title)}</strong><small>{t(c.summary)}</small></button>
                  <button className="pin" aria-pressed={pinned.includes(c.id)} aria-label={`${pinned.includes(c.id) ? 'Unpin' : 'Pin'} ${c.title}`} title={pinned.includes(c.id) ? 'Unpin' : 'Pin to My tools'} onClick={() => setPrefs({ pinned: pinned.includes(c.id) ? pinned.filter((x) => x !== c.id) : [...pinned, c.id] })}><Star size={14} fill={pinned.includes(c.id) ? 'currentColor' : 'none'} /></button>
                </li>
              ))}
            </ul>
          </>
        )}
        {result && <ResultView result={result} />}
      </div>
    </aside>
  );
}

