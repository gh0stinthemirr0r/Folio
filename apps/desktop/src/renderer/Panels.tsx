// The left side panels: page thumbnails, bookmarks, comments, attachments, layers, fields,
// signatures, and tags. Also the larger page grid used for organizing.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BookMarked, ChevronDown, ChevronRight, ChevronUp, Eye, EyeOff, FileDown, Plus, RotateCcw, RotateCw, Shield, ShieldAlert, ShieldCheck, Trash2, Copy, Scissors, FilePlus2, Replace, ArrowDownUp } from 'lucide-react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { PDF_OPTIONS, pdfjs, run } from './engine';
import { t } from './i18n';
import { DocTab, Panel, askText, committedTab, rightsLimit, openDocument, toast, runCommand, set, setSelected, useStore } from './store';
import { pickFiles, saveAsFile } from './platform';
import { onDocument, viewerApi } from './Viewer';

type PdfDoc = PDFDocumentProxy;

function useDoc(): PdfDoc | null {
  const [doc, setDoc] = useState<PdfDoc | null>(null);
  useEffect(() => onDocument((d) => setDoc(d as PdfDoc | null)), []);
  return doc;
}

/** Reads something from the engine when the document changes. */
function useEngine<T>(tab: DocTab, command: string, params?: Record<string, unknown>): { data: T | null; error: string | null; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    run(command, { bytes: tab.bytes, params, fileName: tab.name, password: tab.password }).then(
      (out) => {
        if (live) {
          setData(out.report as T);
          setError(null);
        }
      },
      (e: Error) => {
        if (live) setError(e.message);
      },
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, tab.version, command, tick]);
  return { data, error, reload: useCallback(() => setTick((t) => t + 1), []) };
}

// ------------------------------------------------------------------ thumbnails

/** Thumbnails come and go with every edit, so one worker serves them all. */
let thumbnailWorker: pdfjs.PDFWorker | null = null;

/**
 * Thumbnails read their own copy of the document, never the one in the main view. pdf.js keeps a single
 * stream for each annotation's appearance, so drawing the same page twice at once, in different annotation
 * modes, can interleave the two readers and lose drawing operators. A highlight came out as a black bar.
 */
function useThumbnailDoc(tab: DocTab): PdfDoc | null {
  const [doc, setDoc] = useState<PdfDoc | null>(null);
  useEffect(() => {
    let live = true;
    thumbnailWorker ??= new pdfjs.PDFWorker();
    const task = pdfjs.getDocument({ ...PDF_OPTIONS, worker: thumbnailWorker, data: new Uint8Array(tab.bytes), password: tab.password, enableXfa: true });
    void task.promise.then((d) => {
      if (live) setDoc(d);
    }, () => undefined);
    return () => {
      live = false;
      void task.destroy();
    };
  }, [tab.bytes, tab.password]);
  return doc;
}

function Thumb({ doc, page, width, version }: { doc: PdfDoc | null; page: number; width: number; version: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const holder = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setVisible(true);
    }, { rootMargin: '300px' });
    if (holder.current) io.observe(holder.current);
    return () => io.disconnect();
  }, []);
  useEffect(() => {
    if (!visible || !doc) return;
    let task: { cancel(): void } | null = null;
    let stopped = false;
    void doc.getPage(page).then((p) => {
      if (stopped || !canvas.current) return;
      const base = p.getViewport({ scale: 1 });
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const viewport = p.getViewport({ scale: (width / base.width) * dpr });
      const c = canvas.current;
      c.width = viewport.width;
      c.height = viewport.height;
      c.style.width = `${width}px`;
      c.style.height = `${viewport.height / dpr}px`;
      const job = p.render({ canvas: c, canvasContext: c.getContext('2d')!, viewport });
      task = job;
      job.promise.catch(() => {});
    }).catch(() => {});
    return () => {
      stopped = true;
      (task as { cancel(): void } | null)?.cancel();
    };
  }, [doc, page, width, version, visible]);
  return <div ref={holder} className="thumb-canvas" style={{ width, minHeight: width * 1.2 }}><canvas ref={canvas} aria-hidden /></div>;
}

function PageGrid({ tab, doc, width, organizing }: { tab: DocTab; doc: PdfDoc; width: number; organizing?: boolean }) {
  const thumbnails = useThumbnailDoc(tab);
  const [dragging, setDragging] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const selected = new Set(tab.selected);
  const pages = Array.from({ length: doc.numPages }, (_, i) => i + 1);
  const click = (p: number, e: React.MouseEvent): void => {
    if (e.ctrlKey || e.metaKey) setSelected(selected.has(p) ? tab.selected.filter((x) => x !== p) : [...tab.selected, p]);
    else if (e.shiftKey && tab.selected.length) {
      const from = tab.selected.at(-1)!;
      const range = Array.from({ length: Math.abs(p - from) + 1 }, (_, i) => Math.min(p, from) + i);
      setSelected([...new Set([...tab.selected, ...range])]);
    } else {
      setSelected([p]);
      if (!organizing) viewerApi.current?.goToPage(p);
    }
  };
  const drop = (target: number): void => {
    if (dragging === null) return;
    // Dragging a selected page moves the whole selection together.
    const moving = selected.has(dragging) ? [...tab.selected].sort((a, b) => a - b) : [dragging];
    const rest = pages.filter((p) => !moving.includes(p));
    const at = rest.findIndex((p) => p >= target);
    const order = at < 0 ? [...rest, ...moving] : [...rest.slice(0, at), ...moving, ...rest.slice(at)];
    setDragging(null);
    setOver(null);
    if (order.join() !== pages.join()) void runCommand('pages.reorder', { order: order.join(',') }, { quiet: true, label: 'Move pages', keepResult: true });
  };
  return (
    <div className={`page-grid${organizing ? ' large' : ''}`} role="listbox" aria-multiselectable aria-label={t('Pages')}>
      {pages.map((p) => (
        <div
          key={p}
          role="option"
          tabIndex={0}
          aria-selected={selected.has(p)}
          aria-label={`Page ${p}`}
          draggable
          className={`thumb${p === tab.page && !organizing ? ' current' : ''}${selected.has(p) ? ' selected' : ''}${over === p ? ' drop' : ''}`}
          onClick={(e) => click(p, e)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              click(p, e as unknown as React.MouseEvent);
            }
          }}
          onDoubleClick={() => {
            set({ organizing: false });
            setTimeout(() => viewerApi.current?.goToPage(p), 50);
          }}
          onDragStart={() => setDragging(p)}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(p);
          }}
          onDragEnd={() => {
            setDragging(null);
            setOver(null);
          }}
          onDrop={(e) => {
            e.preventDefault();
            drop(p);
          }}
        >
          <Thumb doc={thumbnails} page={p} width={width} version={tab.version} />
          <span className="thumb-label">{p}</span>
        </div>
      ))}
    </div>
  );
}

function selectionSpec(tab: DocTab): string {
  return (tab.selected.length ? [...tab.selected] : [tab.page]).sort((a, b) => a - b).join(',');
}

async function exportSelection(tab: DocTab): Promise<void> {
  const limit = rightsLimit(tab, 'pages.extract', false);
  if (limit) throw new Error(limit);
  tab = await committedTab(tab.id);
  const out = await run('pages.extract', { bytes: tab.bytes, params: { pages: selectionSpec(tab) }, fileName: tab.name, password: tab.password });
  if (out.bytes) await saveAsFile(`${tab.name.replace(/\.pdf$/i, '')} (pages ${selectionSpec(tab)}).pdf`, out.bytes, 'application/pdf');
}

export function PageActions({ tab }: { tab: DocTab }) {
  const pages = selectionSpec(tab);
  const count = tab.selected.length || 1;
  return (
    <div className="page-actions" role="toolbar" aria-label="Page actions">
      <span className="count">{tab.selected.length ? `${count} selected` : `Page ${tab.page}`}</span>
      <button title="Rotate left" aria-label="Rotate left" onClick={() => void runCommand('pages.rotate', { pages, degrees: -90 }, { quiet: true, label: 'Rotate', keepResult: true })}><RotateCcw size={16} /></button>
      <button title="Rotate right" aria-label="Rotate right" onClick={() => void runCommand('pages.rotate', { pages, degrees: 90 }, { quiet: true, label: 'Rotate', keepResult: true })}><RotateCw size={16} /></button>
      <button title={t('Delete')} aria-label="Delete pages" onClick={() => {
        void runCommand('pages.delete', { pages }, { quiet: true, label: 'Delete pages', keepResult: true });
        setSelected([]);
      }}><Trash2 size={16} /></button>
      <button title="Save as a new file" aria-label="Save pages as a new file" onClick={() => void exportSelection(tab).catch((e: Error) => toast(e.message, 'error'))}><FileDown size={16} /></button>
      <button title="Copy to a new tab" aria-label="Copy pages to a new tab" onClick={() => void runCommand('pages.extract', { pages }, { quiet: true, keepResult: true })}><Copy size={16} /></button>
      <button title="Insert blank page after" aria-label="Insert blank page after" onClick={() => void runCommand('pages.insertBlank', { after: tab.selected.length ? Math.max(...tab.selected) : tab.page }, { quiet: true, label: 'Insert page', keepResult: true })}><Plus size={16} /></button>
      <button title="Insert pages from a file" aria-label="Insert pages from a file" onClick={async () => {
        const [f] = await pickFiles('.pdf');
        if (f) await runCommand('pages.insert', { file: f.bytes, after: tab.selected.length ? Math.max(...tab.selected) : tab.page }, { quiet: true, label: 'Insert file', keepResult: true });
      }}><FilePlus2 size={16} /></button>
      <button title="Replace with pages from a file" aria-label="Replace with pages from a file" onClick={async () => {
        const [f] = await pickFiles('.pdf');
        if (f) await runCommand('pages.replace', { file: f.bytes, pages, fromPages: `1-${count}` }, { quiet: true, label: 'Replace pages', keepResult: true });
      }}><Replace size={16} /></button>
      <button title="Split into a file per page" aria-label="Split document" onClick={() => void runCommand('pages.split', { mode: 'pages', pagesPerFile: 1 }, { label: 'Split' })}><Scissors size={16} /></button>
      <button title="Reverse page order" aria-label="Reverse page order" onClick={() => void runCommand('pages.reverse', {}, { quiet: true, label: 'Reverse', keepResult: true })}><ArrowDownUp size={16} /></button>
    </div>
  );
}

export function OrganizeView({ tab }: { tab: DocTab }) {
  const doc = useDoc();
  return (
    <div className="organize">
      <PageActions tab={tab} />
      <p className="hint">Drag pages to move them. Ctrl or Shift selects several. Double-click to open a page.</p>
      {doc && <PageGrid tab={tab} doc={doc} width={170} organizing />}
    </div>
  );
}

// ------------------------------------------------------------------ bookmarks

interface Bookmark {
  title: string;
  pageIndex: number | null;
  top?: number;
  children: Bookmark[];
  open?: boolean;
}

function BookmarkRow({ b, depth }: { b: Bookmark; depth: number }) {
  const [open, setOpen] = useState(b.open !== false);
  return (
    <li>
      <div className="tree-row" style={{ paddingLeft: depth * 14 + 4 }}>
        {b.children.length ? <button className="twisty" aria-expanded={open} aria-label={open ? 'Collapse' : 'Expand'} onClick={() => setOpen(!open)}>{open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</button> : <span className="twisty" />}
        <button className="tree-label" onClick={() => b.pageIndex !== null && viewerApi.current?.goToPage(b.pageIndex + 1)}>{b.title}</button>
      </div>
      {open && b.children.length > 0 && <ul>{b.children.map((c, i) => <BookmarkRow key={i} b={c} depth={depth + 1} />)}</ul>}
    </li>
  );
}

function Bookmarks({ tab }: { tab: DocTab }) {
  const { data, error } = useEngine<Bookmark[]>(tab, 'bookmarks.list');
  const add = async (): Promise<void> => {
    const title = await askText('Bookmark title', `Page ${tab.page}`);
    if (title) void runCommand('bookmarks.set', { items: [...strip(data ?? []), { title, pageIndex: tab.page - 1, children: [] }] }, { quiet: true, label: 'Add bookmark', keepResult: true });
  };
  return (
    <>
      <div className="panel-tools">
        <button onClick={() => void add()}><Plus size={14} /> Add for this page</button>
        <button onClick={() => void runCommand('bookmarks.fromHeadings', {}, { label: 'Bookmarks from headings' })}><BookMarked size={14} /> From headings</button>
      </div>
      {error && <p className="empty">{error}</p>}
      {data && !data.length && <p className="empty">This document has no bookmarks.</p>}
      <ul className="tree">{data?.map((b, i) => <BookmarkRow key={i} b={b} depth={0} />)}</ul>
    </>
  );
}

const strip = (list: Bookmark[]): Bookmark[] => list.map((b) => ({ title: b.title, pageIndex: b.pageIndex, top: b.top, children: strip(b.children) } as Bookmark));

// ------------------------------------------------------------------ comments

interface CommentView {
  id: string;
  type: string;
  pageIndex: number;
  author?: string;
  contents?: string;
  modified?: string;
  replies?: CommentView[];
  state?: string;
}

function CommentCard({ c }: { c: CommentView }) {
  const [reply, setReply] = useState('');
  const author = useStore((s) => s.prefs.author);
  const label = c.type === 'Text' ? 'Note' : c.type === 'FreeText' ? 'Text box' : c.type;
  return (
    <article className="comment" onClick={() => viewerApi.current?.goToPage(c.pageIndex + 1)}>
      <header>
        <strong>{c.author || 'Unknown author'}</strong>
        <span className="tag">{label}</span>
        <span className="muted">p. {c.pageIndex + 1}</span>
        <button className="icon-mini" title={t('Delete')} aria-label={`Delete comment by ${c.author ?? 'unknown'}`} onClick={(e) => {
          e.stopPropagation();
          void runCommand('comments.delete', { id: c.id }, { quiet: true, label: 'Delete comment', keepResult: true });
        }}><Trash2 size={13} /></button>
      </header>
      {c.contents && <p>{c.contents}</p>}
      {c.replies?.map((r) => <div className="reply" key={r.id}><strong>{r.author || 'Unknown'}</strong> {r.contents}{r.state ? <span className="tag">{r.state}</span> : null}</div>)}
      <form
        className="reply-form"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          if (reply.trim()) void runCommand('comments.reply', { id: c.id, text: reply, author: author || undefined }, { quiet: true, label: 'Reply', keepResult: true });
          setReply('');
        }}
      >
        <input aria-label="Reply" placeholder="Reply" value={reply} onChange={(e) => setReply(e.target.value)} />
      </form>
    </article>
  );
}

function Comments({ tab }: { tab: DocTab }) {
  const { data, error } = useEngine<CommentView[]>(tab, 'comments.list');
  const [filter, setFilter] = useState('');
  const shown = (data ?? []).filter((c) => !filter || `${c.author} ${c.contents} ${c.type}`.toLowerCase().includes(filter.toLowerCase()));
  return (
    <>
      <div className="panel-tools">
        <input aria-label="Filter comments" placeholder="Filter comments" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </div>
      {error && <p className="empty">{error}</p>}
      {data && !data.length && <p className="empty">No comments yet. Open Comment in the tool rail to add some.</p>}
      <div className="comment-list">{shown.map((c) => <CommentCard key={c.id} c={c} />)}</div>
    </>
  );
}

// ------------------------------------------------------------------ attachments, layers, fields

function Attachments({ tab }: { tab: DocTab }) {
  const { data, error } = useEngine<Array<{ name: string; fileName: string; size?: number; description?: string }>>(tab, 'attachments.list');
  return (
    <>
      <div className="panel-tools">
        <button onClick={async () => {
          const [f] = await pickFiles();
          if (f) await runCommand('attachments.add', { file: f.bytes, fileName: f.name }, { quiet: true, label: 'Add attachment', keepResult: true });
        }}><Plus size={14} /> Attach a file</button>
      </div>
      {error && <p className="empty">{error}</p>}
      {data && !data.length && <p className="empty">Nothing is attached.</p>}
      <ul className="plain">
        {data?.map((a) => (
          <li key={a.name}>
            <div className="grow"><strong>{a.fileName || a.name}</strong>{a.size !== undefined && <span className="muted"> {formatSize(a.size)}</span>}{a.description && <div className="muted">{a.description}</div>}</div>
            {/\.pdf$/i.test(a.fileName || a.name) && <button className="icon-mini" title="Open in a new tab" aria-label={`Open ${a.name}`} onClick={async () => {
              const out = await runCommand('attachments.extract', { name: a.name }, { quiet: true, keepResult: true });
              if (out?.files?.[0]) await openDocument(a.fileName || a.name, out.files[0].data);
            }}><Eye size={14} /></button>}
            <button className="icon-mini" title={t('Save')} aria-label={`Save ${a.name}`} onClick={async () => {
              const out = await runCommand('attachments.extract', { name: a.name }, { quiet: true, keepResult: true });
              if (out?.files?.[0]) await saveAsFile(a.fileName || a.name, out.files[0].data);
            }}><FileDown size={14} /></button>
            <button className="icon-mini" title="Remove" aria-label={`Remove ${a.name}`} onClick={() => void runCommand('attachments.remove', { name: a.name }, { quiet: true, label: 'Remove attachment', keepResult: true })}><Trash2 size={14} /></button>
          </li>
        ))}
      </ul>
    </>
  );
}

const formatSize = (n: number): string => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

function Layers({ tab }: { tab: DocTab }) {
  const { data, error } = useEngine<Array<{ id: string; name: string; visible: boolean }>>(tab, 'layers.list');
  return (
    <>
      {error && <p className="empty">{error}</p>}
      {data && !data.length && <p className="empty">This document has no layers.</p>}
      <ul className="plain">
        {data?.map((l) => (
          <li key={l.id}>
            <button className="icon-mini" aria-pressed={l.visible} aria-label={`${l.visible ? 'Hide' : 'Show'} ${l.name}`} onClick={() => void runCommand('layers.setVisible', { id: l.id, visible: !l.visible }, { quiet: true, label: 'Layer visibility', keepResult: true })}>{l.visible ? <Eye size={15} /> : <EyeOff size={15} />}</button>
            <span className="grow">{l.name}</span>
          </li>
        ))}
      </ul>
      {data && data.length > 0 && <div className="panel-tools"><button onClick={() => void runCommand('layers.flatten', {}, { label: 'Flatten layers' })}>Flatten layers</button></div>}
    </>
  );
}

function Fields({ tab }: { tab: DocTab }) {
  const { data, error } = useEngine<{ xfa: boolean; fields: Array<{ name: string; type: string; value: unknown; required: boolean; imageField?: boolean; widgets: Array<{ pageIndex: number }> }> }>(tab, 'forms.list');
  return (
    <>
      {error && <p className="empty">{error}</p>}
      {data?.xfa && <p className="notice">This form also has XFA data. Folio edits its AcroForm fields.</p>}
      {data && !data.fields.length && <p className="empty">This document has no form fields. Use Forms in the tool rail to add or detect them.</p>}
      <ul className="plain">
        {data?.fields.map((f) => (
          <li key={f.name} className="clickable" onClick={() => f.widgets[0] && viewerApi.current?.goToPage(f.widgets[0].pageIndex + 1)}>
            <div className="grow"><strong>{f.name}</strong>{f.required && <span className="req"> *</span>}<div className="muted">{f.imageField ? 'image' : f.type}{f.value ? `: ${String(f.value).slice(0, 40)}` : ''}</div></div>
            {f.imageField && <button title="Choose a picture" aria-label={`Choose a picture for ${f.name}`} onClick={async (e) => {
              e.stopPropagation();
              const [image] = await pickFiles('image/png,image/jpeg');
              if (image) await runCommand('forms.setImage', { name: f.name, image: image.bytes }, { quiet: true, label: 'Set picture', keepResult: true });
            }}>Picture</button>}
            <button className="icon-mini" title="Remove field" aria-label={`Remove field ${f.name}`} onClick={(e) => {
              e.stopPropagation();
              void runCommand('forms.remove', { name: f.name }, { quiet: true, label: 'Remove field', keepResult: true });
            }}><Trash2 size={14} /></button>
          </li>
        ))}
      </ul>
    </>
  );
}

// ------------------------------------------------------------------ signatures

interface SignatureView {
  field: string;
  verdict: string;
  summary: string;
  signer?: string;
  signerName?: string;
  signingTime?: string;
  timeSource: string;
  identity: string;
  identityDetail: string;
  reason?: string;
  location?: string;
  kind: string;
  ltvEnabled: boolean;
  certificationLevel?: number;
  revocation: { status: string; source: string };
  modifications: { none: boolean; details: string[] };
  warnings: string[];
}

interface ProvenanceView {
  present: boolean;
  status: string;
  summary: string;
  active?: { generator?: string; signedBy?: string; issuer?: string; title?: string; actions: Array<{ action: string; when?: string; digitalSourceType?: string }>; ingredients: Array<{ title?: string }> };
  manifests: unknown[];
  problems: string[];
}

const ACTION_WORDS: Record<string, string> = { 'c2pa.created': 'Created', 'c2pa.opened': 'Opened from an earlier version', 'c2pa.edited': 'Edited', 'c2pa.converted': 'Converted', 'c2pa.published': 'Published', 'c2pa.redacted': 'Redacted', 'c2pa.placed': 'Content placed', 'c2pa.removed': 'Content removed' };

/** Who says they made this file, and how, by the C2PA standard. Quiet when a file says nothing. */
function ContentCredentials({ tab, trust }: { tab: DocTab; trust: Uint8Array[] }) {
  const { data } = useEngine<ProvenanceView>(tab, 'provenance.read', useMemo(() => ({ trust }), [trust]));
  if (!data?.present) return null;
  const good = data.status === 'valid';
  const a = data.active;
  return (
    <article className="comment sig" data-testid="content-credentials">
      <header>{good ? <ShieldCheck size={18} className="ok" /> : data.status === 'untrusted' ? <Shield size={18} className="warn" /> : <ShieldAlert size={18} className="bad" />}<strong>Content Credentials</strong></header>
      <p>{data.summary}</p>
      {a && (
        <dl>
          {a.signedBy && <><dt>Signed by</dt><dd>{a.signedBy}</dd></>}
          {a.issuer && <><dt>Issued by</dt><dd>{a.issuer}</dd></>}
          {a.generator && <><dt>Made with</dt><dd>{a.generator}</dd></>}
          {a.actions.length > 0 && <><dt>What was done</dt><dd>{a.actions.map((x) => ACTION_WORDS[x.action] ?? x.action).join(', ')}{a.actions.some((x) => /trainedAlgorithmicMedia/.test(x.digitalSourceType ?? '')) ? ', generated by software' : ''}</dd></>}
          {data.manifests.length > 1 && <><dt>History</dt><dd>{data.manifests.length} signed stages</dd></>}
        </dl>
      )}
      {data.problems.map((w, i) => <p className="notice" key={i}>{w}</p>)}
    </article>
  );
}

function Signatures({ tab }: { tab: DocTab }) {
  const trusted = useStore((s) => s.prefs.trustedCertificates);
  const machine = useStore((s) => s.machineCertificates);
  const trust = useMemo(() => [...trusted, ...machine].map((b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))), [trusted, machine]);
  const systemTrust = useStore((s) => !!s.prefs.trustSystemRoots);
  const params = { trust, systemTrust };
  const { data, error } = useEngine<SignatureView[]>(tab, 'sign.verify', params);
  if (error) return <p className="empty">{error}</p>;
  if (data && !data.length) return <><ContentCredentials tab={tab} trust={trust} /><p className="empty">This document has no signatures.</p></>;
  const iconFor = (v: string): React.ReactNode => (v === 'valid' ? <ShieldCheck size={18} className="ok" /> : v === 'valid-unknown-identity' ? <Shield size={18} className="warn" /> : <ShieldAlert size={18} className="bad" />);
  const headline: Record<string, string> = { valid: 'Valid', 'valid-unknown-identity': 'Intact, but the signer is not trusted', modified: 'Changed after signing', invalid: 'Invalid' };
  return (
    <div className="comment-list">
      {data?.map((s) => (
        <article className="comment sig" key={s.field}>
          <header>{iconFor(s.verdict)}<strong>{headline[s.verdict] ?? s.verdict}</strong></header>
          <p>{s.summary}</p>
          <dl>
            <dt>Signer</dt><dd>{s.signerName ?? s.signer ?? 'Unknown'}</dd>
            <dt>Kind</dt><dd>{s.kind}{s.certificationLevel ? `, level ${s.certificationLevel}` : ''}</dd>
            {s.signingTime && <><dt>Signed</dt><dd>{new Date(s.signingTime).toLocaleString()} ({s.timeSource})</dd></>}
            <dt>Identity</dt><dd>{s.identityDetail || s.identity}</dd>
            <dt>Revocation</dt><dd>{s.revocation.status}{s.revocation.source !== 'none' ? ` (${s.revocation.source})` : ''}</dd>
            <dt>Long-term</dt><dd>{s.ltvEnabled ? 'Enabled' : 'Not enabled'}</dd>
            {s.reason && <><dt>Reason</dt><dd>{s.reason}</dd></>}
          </dl>
          {s.warnings.map((w, i) => <p className="notice" key={i}>{w}</p>)}
        </article>
      ))}
      <ContentCredentials tab={tab} trust={trust} />
    </div>
  );
}

// ------------------------------------------------------------------ tags

interface TagNode {
  id: string;
  role: string;
  alt?: string;
  title?: string;
  text?: string;
  children: TagNode[];
}

function TagRow({ n, depth }: { n: TagNode; depth: number }) {
  const [open, setOpen] = useState(depth < 2);
  return (
    <li>
      <div className="tree-row" style={{ paddingLeft: depth * 14 + 4 }}>
        {n.children?.length ? <button className="twisty" aria-expanded={open} aria-label={open ? 'Collapse' : 'Expand'} onClick={() => setOpen(!open)}>{open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</button> : <span className="twisty" />}
        <span className="tag">{n.role}</span>
        <span className="tree-label static">{n.title ?? n.alt ?? ''}</span>
      </div>
      {open && n.children?.length > 0 && <ul>{n.children.map((c) => <TagRow key={c.id} n={c} depth={depth + 1} />)}</ul>}
    </li>
  );
}

function Tags({ tab }: { tab: DocTab }) {
  const { data, error } = useEngine<TagNode | null>(tab, 'a11y.tree');
  if (error) return <p className="empty">{error}</p>;
  if (data === null || !data?.children?.length) {
    return (
      <>
        <p className="empty">This document has no tags, so screen readers cannot follow its structure.</p>
        <div className="panel-tools"><button onClick={() => void runCommand('a11y.autotag', { language: 'en-US', title: tab.name.replace(/\.pdf$/i, '') }, { label: 'Autotag' })}>Add tags automatically</button></div>
      </>
    );
  }
  return (
    <>
      <ReadingOrder tab={tab} />
      <ul className="tree">{data.children.map((c) => <TagRow key={c.id} n={c} depth={0} />)}</ul>
    </>
  );
}

interface OrderEntry {
  id: string;
  role: string;
  order: number;
  text: string;
  alt?: string;
}

/** The tags on this page, in the order a screen reader meets them, with their boxes shown on the page. */
function ReadingOrder({ tab }: { tab: DocTab }) {
  const on = useStore((s) => s.showReadingOrder);
  const params = useMemo(() => ({ page: tab.page }), [tab.page]);
  const { data, reload } = useEngine<OrderEntry[]>(tab, 'a11y.readingOrder', params);
  const move = async (entry: OrderEntry, delta: number): Promise<void> => {
    const index = Number(entry.id.split('.').pop()) + delta;
    if (index < 0) return;
    await runCommand('a11y.moveTag', { id: entry.id, index }, { label: 'Change reading order' });
    reload();
  };
  return (
    <section className="reading-order" aria-label="Reading order">
      <label className="check"><input type="checkbox" checked={on} onChange={(e) => set({ showReadingOrder: e.target.checked })} /> Show reading order on the page</label>
      {on && (
        <ol className="plain">
          {(data ?? []).map((e) => (
            <li key={e.id}>
              <span className="order-number">{e.order}</span>
              <span className="tag">{e.role}</span>
              <span className="grow tree-label static">{e.alt ?? e.text}</span>
              <button className="icon-mini" aria-label={`Read ${e.role} ${e.order} sooner`} onClick={() => void move(e, -1)}><ChevronUp size={14} /></button>
              <button className="icon-mini" aria-label={`Read ${e.role} ${e.order} later`} onClick={() => void move(e, 1)}><ChevronDown size={14} /></button>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function Destinations({ tab }: { tab: DocTab }) {
  const { data } = useEngine<Array<{ name: string; pageIndex: number | null }>>(tab, 'destinations.list');
  return (
    <>
      <div className="panel-tools"><button onClick={async () => {
        const name = await askText('Destination name');
        if (name) void runCommand('destinations.set', { name, page: tab.page }, { quiet: true, label: 'Add destination', keepResult: true });
      }}><Plus size={14} /> Add for this page</button></div>
      {data && !data.length && <p className="empty">No named destinations.</p>}
      <ul className="plain">{data?.map((d) => <li key={d.name} className="clickable" onClick={() => d.pageIndex !== null && viewerApi.current?.goToPage(d.pageIndex + 1)}><span className="grow">{d.name}</span><span className="muted">{d.pageIndex !== null ? `p. ${d.pageIndex + 1}` : ''}</span></li>)}</ul>
    </>
  );
}

const TITLES: Record<Exclude<Panel, null>, string> = { pages: 'Pages', bookmarks: 'Bookmarks', comments: 'Comments', attachments: 'Attachments', layers: 'Layers', fields: 'Form fields', signatures: 'Signatures', tags: 'Tags', destinations: 'Destinations' };

export function SidePanel({ tab }: { tab: DocTab }) {
  const panel = useStore((s) => s.panel);
  const doc = useDoc();
  if (!panel) return null;
  return (
    <aside className="side-panel" aria-label={t(TITLES[panel])}>
      <h2>{t(TITLES[panel])}</h2>
      <div className="side-body">
        {panel === 'pages' && doc && (
          <>
            <PageActions tab={tab} />
            <PageGrid tab={tab} doc={doc} width={126} />
          </>
        )}
        {panel === 'bookmarks' && <Bookmarks tab={tab} />}
        {panel === 'comments' && <Comments tab={tab} />}
        {panel === 'attachments' && <Attachments tab={tab} />}
        {panel === 'layers' && <Layers tab={tab} />}
        {panel === 'fields' && <Fields tab={tab} />}
        {panel === 'signatures' && <Signatures tab={tab} />}
        {panel === 'tags' && <Tags tab={tab} />}
        {panel === 'destinations' && <Destinations tab={tab} />}
      </div>
    </aside>
  );
}

