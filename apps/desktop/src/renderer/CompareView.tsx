// Two versions of a document, seen together: side by side, or one over the other with a slider, or as a
// picture of just what differs. The list of changes comes from the same comparison the report uses.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { PDF_OPTIONS, pdfjs, run } from './engine';
import { DocTab, Rect, set } from './store';

type Mode = 'side' | 'overlay' | 'difference';

interface Change {
  id: number;
  kind: string;
  oldPage?: number;
  newPage?: number;
  oldRects: Rect[];
  newRects: Rect[];
  oldText?: string;
  newText?: string;
}

interface Report {
  identical: boolean;
  changes: Change[];
  pageAlignment: Array<{ oldPage: number | null; newPage: number | null }>;
}

const COLORS: Record<string, string> = { insert: '#1d9a4a', delete: '#d7263d', replace: '#e08e0b', move: '#6d4fc4', format: '#0a84c6' };

function PageCanvas({ doc, page, width, marks, className, clip }: { doc: pdfjs.PDFDocumentProxy | null; page: number | null | undefined; width: number; marks: Array<{ rect: Rect; kind: string }>; className?: string; clip?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [view, setView] = useState<{ convertToViewportPoint(x: number, y: number): number[] } | null>(null);
  useEffect(() => {
    if (!doc || page === null || page === undefined || !width || !canvas.current) return;
    let task: { cancel(): void } | null = null;
    let stopped = false;
    void doc.getPage(page + 1).then((p) => {
      if (stopped || !canvas.current) return;
      const scale = width / p.getViewport({ scale: 1 }).width;
      const viewport = p.getViewport({ scale });
      canvas.current.width = Math.ceil(viewport.width);
      canvas.current.height = Math.ceil(viewport.height);
      setView(viewport);
      const job = p.render({ canvas: canvas.current, canvasContext: canvas.current.getContext('2d')!, viewport });
      task = job;
      job.promise.catch(() => undefined);
    }, () => undefined);
    return () => {
      stopped = true;
      task?.cancel();
    };
  }, [doc, page, width]);
  if (page === null || page === undefined) return <div className={`compare-page none ${className ?? ''}`} style={{ width, minHeight: width * 1.2 }}><p>No matching page</p></div>;
  return (
    <div className={`compare-page ${className ?? ''}`} style={{ width, clipPath: clip }}>
      <canvas ref={canvas} />
      {view && marks.map((m, i) => {
        const [x0, y0] = view.convertToViewportPoint(m.rect.x0, m.rect.y0);
        const [x1, y1] = view.convertToViewportPoint(m.rect.x1, m.rect.y1);
        return <span key={i} className="compare-mark" style={{ left: Math.min(x0, x1), top: Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0), borderColor: COLORS[m.kind] ?? COLORS.replace, background: `${COLORS[m.kind] ?? COLORS.replace}22` }} />;
      })}
    </div>
  );
}

export function CompareView({ tab, older, olderName }: { tab: DocTab; older: Uint8Array; olderName: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<Mode>('side');
  const [slider, setSlider] = useState(50);
  const [row, setRow] = useState(0);
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState('');
  const [docs, setDocs] = useState<{ a: pdfjs.PDFDocumentProxy; b: pdfjs.PDFDocumentProxy } | null>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const seen = new ResizeObserver(() => setWidth(host.current?.clientWidth ?? 0));
    if (host.current) seen.observe(host.current);
    return () => seen.disconnect();
  }, []);

  useEffect(() => {
    let live = true;
    const tasks = [pdfjs.getDocument({ ...PDF_OPTIONS, data: new Uint8Array(older) }), pdfjs.getDocument({ ...PDF_OPTIONS, data: new Uint8Array(tab.bytes), password: tab.password })];
    void Promise.all(tasks.map((t) => t.promise)).then(([a, b]) => {
      if (live) setDocs({ a, b });
    }, (e: Error) => setError(e.message));
    void run('compare.run', { bytes: tab.bytes, params: { old: older, result: 'report', oldName: olderName }, fileName: tab.name, password: tab.password }).then((o) => {
      if (live) setReport(o.report as Report);
    }, (e: Error) => setError(e.message));
    return () => {
      live = false;
      tasks.forEach((t) => void t.destroy());
    };
  }, [older, olderName, tab.bytes, tab.name, tab.password]);

  const rows = report?.pageAlignment ?? [];
  const current = rows[row] ?? { oldPage: 0, newPage: 0 };
  const marksFor = useCallback((side: 'old' | 'new') => (report?.changes ?? []).flatMap((c) => {
    if ((side === 'old' ? c.oldPage : c.newPage) !== (side === 'old' ? current.oldPage : current.newPage)) return [];
    return (side === 'old' ? c.oldRects : c.newRects).map((rect) => ({ rect, kind: c.kind }));
  }), [report, current.oldPage, current.newPage]);
  const goTo = (c: Change): void => {
    const at = rows.findIndex((r) => (c.newPage !== undefined && r.newPage === c.newPage) || (c.oldPage !== undefined && r.oldPage === c.oldPage));
    if (at >= 0) setRow(at);
  };
  // With little room, the list of changes goes under the pages.
  const narrow = width < 720;
  const space = Math.max(0, width - (narrow ? 32 : 300));
  const one = mode === 'side' ? Math.floor((space - 16) / 2) : Math.min(space, 900);

  return (
    <div className="compare-view" ref={host} role="region" aria-label="Compare documents">
      <header className="row between compare-bar">
        <div className="row">
          {(['side', 'overlay', 'difference'] as Mode[]).map((m) => <button key={m} aria-pressed={mode === m} className={mode === m ? 'on' : ''} onClick={() => setMode(m)}>{{ side: 'Side by side', overlay: 'Overlay', difference: 'Differences' }[m]}</button>)}
          {mode === 'overlay' && <label className="slider">Older<input type="range" min={0} max={100} value={slider} aria-label="Slide between the two versions" onChange={(e) => setSlider(Number(e.target.value))} />Newer</label>}
        </div>
        <div className="row">
          <button aria-label="Previous page" disabled={row === 0} onClick={() => setRow(row - 1)}><ChevronLeft size={15} /></button>
          <span className="muted">{rows.length ? `${row + 1} of ${rows.length}` : ''}</span>
          <button aria-label="Next page" disabled={row >= rows.length - 1} onClick={() => setRow(row + 1)}><ChevronRight size={15} /></button>
          <button aria-label="Close compare" title="Close compare" onClick={() => set({ compare: null, showSidePanel: true })}><X size={15} /></button>
        </div>
      </header>
      {error && <p className="notice" role="alert">{error}</p>}
      <div className={`compare-body${narrow ? ' narrow' : ''}`}>
        <div className={`compare-pages ${mode}`}>
          {mode === 'side' ? (
            <>
              <figure><figcaption>{olderName}</figcaption><PageCanvas doc={docs?.a ?? null} page={current.oldPage} width={one} marks={marksFor('old')} /></figure>
              <figure><figcaption>{tab.name}</figcaption><PageCanvas doc={docs?.b ?? null} page={current.newPage} width={one} marks={marksFor('new')} /></figure>
            </>
          ) : (
            <div className={`compare-stack ${mode}`} style={{ width: one }}>
              <PageCanvas doc={docs?.a ?? null} page={current.oldPage} width={one} marks={[]} />
              <PageCanvas doc={docs?.b ?? null} page={current.newPage} width={one} marks={[]} className="top" clip={mode === 'overlay' ? `inset(0 0 0 ${100 - slider}%)` : undefined} />
            </div>
          )}
        </div>
        <aside className="compare-list" aria-label="Changes">
          <h3>{report ? (report.identical ? 'No differences' : `${report.changes.length} ${report.changes.length === 1 ? 'change' : 'changes'}`) : 'Comparing...'}</h3>
          <ul className="plain">
            {report?.changes.map((c) => (
              <li key={c.id}>
                <button type="button" className="row-link" onClick={() => goTo(c)}>
                  <span className="tag" style={{ color: COLORS[c.kind] ?? undefined }}>{c.kind}</span>
                  <span className="grow">{(c.newText ?? c.oldText ?? '').slice(0, 70) || `Page ${(c.newPage ?? c.oldPage ?? 0) + 1}`}</span>
                </button>
              </li>
            ))}
          </ul>
        </aside>
      </div>
    </div>
  );
}
