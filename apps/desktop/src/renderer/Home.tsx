import { useEffect, useState } from 'react';
import { ChevronRight, Eraser, FileDown, FilePenLine, FilePlus2, Signature, Files, FileText, FolderOpen, GitCompare, ScanText, Shrink } from 'lucide-react';
import { t } from './i18n';
import { desktop } from './platform';
import { activeTab, openAny, runCommand, set, toast, useStore } from './store';

interface Task {
  title: string;
  text: string;
  group: string;
  command?: string;
  icon: typeof Files;
  tone: string;
}

const TASKS: Task[] = [
  { title: 'Edit PDF', text: 'Change text and images', group: 'Edit', icon: FilePenLine, tone: 'teal' },
  { title: 'Combine files', text: 'Join PDFs into one', group: 'Organize', command: 'pages.merge', icon: Files, tone: 'blue' },
  { title: 'Export to Word', text: 'Editable .docx from a PDF', group: 'Convert', command: 'export.docx', icon: FileDown, tone: 'violet' },
  { title: 'Fill and sign', text: 'Complete a form and add your name', group: 'Sign', icon: Signature, tone: 'ochre' },
  { title: 'Reduce file size', text: 'Make a PDF smaller', group: 'Optimize', command: 'optimize.run', icon: Shrink, tone: 'blue' },
  { title: 'Make searchable', text: 'Recognize text in scans', group: 'OCR', command: 'ocr.run', icon: ScanText, tone: 'teal' },
  { title: 'Compare', text: 'See what changed between versions', group: 'Compare', icon: GitCompare, tone: 'violet' },
  { title: 'Redact', text: 'Remove sensitive content for good', group: 'Protect', icon: Eraser, tone: 'coral' },
];

/** A page, its picture and a signature, drawn at the current display resolution. */
function PaperStack() {
  return (
    <svg className="paper-stack" aria-hidden="true" viewBox="0 0 320 218" fill="none">
      <ellipse cx="169" cy="192" rx="116" ry="9" fill="#07575b" opacity=".09" />
      <g transform="rotate(-14 122 119)">
        <rect x="55" y="45" width="114" height="142" rx="7" fill="#319b9c" />
        <rect x="65" y="56" width="94" height="70" rx="3" fill="#b2e8dd" />
        <circle cx="87" cy="77" r="10" fill="#fff6c6" />
        <path d="M65 119l23-25 22 20 26-36 23 36v12H65Z" fill="#176f73" />
        <path d="M68 142h58m-58 13h72" stroke="#a5e6df" strokeWidth="4" strokeLinecap="round" />
      </g>
      <g transform="rotate(14 217 117)">
        <rect x="161" y="47" width="108" height="139" rx="7" fill="#f0b16f" />
        <path d="M181 75h68m-68 14h68m-68 14h53" stroke="#fff1cf" strokeWidth="5" strokeLinecap="round" />
      </g>
      <g transform="rotate(3 166 104)">
        <path d="M108 24h89l31 31v124q0 8-8 8H108q-8 0-8-8V32q0-8 8-8Z" fill="#fff" stroke="#93bfbb" strokeWidth="1.5" />
        <path d="M197 24v24q0 7 7 7h24" fill="#cde9e7" stroke="#93bfbb" strokeWidth="1.5" />
        <rect x="118" y="51" width="60" height="8" rx="3" fill="#126d77" />
        <path d="M120 76h86m-86 12h71m-71 12h83m-83 12h53" stroke="#c5d8db" strokeWidth="4" strokeLinecap="round" />
        <path d="M119 162h88" stroke="#c5d8db" strokeWidth="2" />
        <path d="M120 153c21-7 43-33 29-30-14 3-29 40-13 33 15-7 27-30 25-20-5 24-4 12 10 6 7-3-3 15 14 7l9-4" stroke="#116878" strokeWidth="2.7" strokeLinecap="round" strokeLinejoin="round" />
      </g>
      <g transform="rotate(42 227 132)">
        <path d="M219 65q0-6 8-6t8 6v86l-8 18-8-18Z" fill="#153f50" />
        <path d="M219 75h16m-16 69h16" stroke="#9ddad7" strokeWidth="4" />
        <path d="M219 151h16l-8 18Z" fill="#ffd69e" />
        <path d="M224 162h6l-3 7Z" fill="#153f50" />
      </g>
    </svg>
  );
}

export function Home({ open }: { open: () => Promise<void> }) {
  const [over, setOver] = useState(false);
  const [recent, setRecent] = useState<Array<{ path: string; name: string }>>([]);
  const commands = useStore((s) => s.commands);
  const busy = useStore((s) => s.busy);
  const group = useStore((s) => s.group);
  useEffect(() => {
    void desktop?.recent().then(setRecent, () => toast('Could not load recent files.', 'error'));
  }, []);
  const start = async (task: Task) => {
    if (!commands.find((c) => c.id === task.command)?.creates) {
      await open();
      if (!activeTab()) return;
    }
    set({ group: task.group, command: task.command ?? null, result: null, tool: task.group === 'Edit' ? { kind: 'edit' } : null, organizing: false });
  };
  return (
    <main className={`home${over ? ' over' : ''}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false); }} onDrop={() => setOver(false)}>
      <div className="home-inner">
        <div className="home-drop">
          <div>
            <h1>{t('What are you working on?')}</h1>
            <p>{t('Drop any PDF, Word, Excel, PowerPoint, image or text file here')}</p>
            <div className="row">
              <button className="primary" onClick={() => void open()}><FolderOpen size={17} />{t('Open a file')}</button>
              <button disabled={!!busy || !commands.some((c) => c.id === 'create.blank')} onClick={() => void runCommand('create.blank', { pages: 1 }, { label: 'New document', quiet: true, keepResult: true })}><FilePlus2 size={17} />{t('Blank document')}</button>
            </div>
          </div>
          <PaperStack />
        </div>
        <section>
          <h2>{t('Common tasks')}</h2>
          <div className="quick">
            {TASKS.map((task) => (
              <button key={task.group} aria-pressed={group === task.group} disabled={!!busy || !commands.some((c) => task.command ? c.id === task.command : c.group === task.group)} onClick={() => void start(task)}>
                <span className={`task-icon ${task.tone}`}><task.icon size={21} /></span>
                <strong>{t(task.title)}</strong><small>{t(task.text)}</small>
              </button>
            ))}
          </div>
        </section>
        {recent.length > 0 && (
          <section>
            <h2>{t('Recent')}</h2>
            <ul className="recent">{recent.map((r) => <li key={r.path}>
              <button title={r.path} onClick={async () => {
                try {
                  const file = await desktop!.readRecent(r.path);
                  if (file) await openAny(file.name, file.bytes, file.path);
                  else toast(`Could not find ${r.name}. It may have been moved or renamed.`, 'error');
                } catch (e) { toast((e as Error).message, 'error'); }
              }}>
                <FileText size={19} /><span className="grow"><strong>{r.name}</strong><small>{r.path}</small></span><ChevronRight size={16} />
              </button>
            </li>)}</ul>
          </section>
        )}
      </div>
    </main>
  );
}
