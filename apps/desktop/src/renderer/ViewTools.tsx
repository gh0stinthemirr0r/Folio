// Ways of looking closer: a loupe, a small map of the page for panning, zooming by dragging, printing
// with options, and reading aloud with the words marked as they go.
import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { PDF_OPTIONS, pdfjs, run } from './engine';
import { viewerApi } from './Viewer';
import { DocTab, committedTab, get, set, toast, useStore } from './store';
import { desktop, PrinterCaps, saveAsFile } from './platform';

const pageUnder = (x: number, y: number): HTMLElement | null => (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>('.page') ?? null;

/** A lens that follows the pointer, showing the page under it three times larger. */
export function Loupe() {
  const lens = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const size = 220;
    const scale = 3;
    const move = (e: PointerEvent): void => {
      const c = lens.current;
      if (!c) return;
      c.style.left = `${e.clientX + 24}px`;
      c.style.top = `${e.clientY + 24}px`;
      // The lens must not be what is found under the pointer.
      const page = pageUnder(e.clientX, e.clientY);
      const source = page?.querySelector('canvas');
      const g = c.getContext('2d')!;
      g.fillStyle = '#ddd';
      g.fillRect(0, 0, size, size);
      if (!page || !source) return;
      const box = source.getBoundingClientRect();
      const ratio = source.width / box.width;
      const take = (size / scale) * ratio;
      const sx = (e.clientX - box.left) * ratio - take / 2;
      const sy = (e.clientY - box.top) * ratio - take / 2;
      g.imageSmoothingEnabled = true;
      g.drawImage(source, sx, sy, take, take, 0, 0, size, size);
      g.strokeStyle = 'rgb(0 0 0 / 35%)';
      g.strokeRect(size / 2 - 1, size / 2 - 1, 2, 2);
    };
    window.addEventListener('pointermove', move);
    return () => window.removeEventListener('pointermove', move);
  }, []);
  return <canvas ref={lens} className="loupe" width={220} height={220} aria-hidden="true" data-testid="loupe" />;
}

/** The page small, with a box showing what is in view. Dragging the box moves the view. */
export function PanZoomWindow({ onClose }: { onClose: () => void }) {
  const map = useRef<HTMLCanvasElement>(null);
  const [view, setView] = useState({ left: 0, top: 0, width: 0, height: 0 });
  const [zoom, setZoom] = useState(viewerApi.current?.zoomLabel() ?? '');
  const scroller = (): HTMLElement | null => document.querySelector('.viewer-scroll');
  const currentPage = (): HTMLElement | null => document.querySelector<HTMLElement>(`.page[data-page-number="${get().tabs.find((t) => t.id === get().active)?.page ?? 1}"]`);

  useEffect(() => {
    const scale = (): { page: HTMLElement; canvas: HTMLCanvasElement; ratio: number } | null => {
      const page = currentPage();
      const source = page?.querySelector('canvas');
      const out = map.current;
      if (!page || !source || !out) return null;
      const box = page.getBoundingClientRect();
      const ratio = Math.min(180 / box.width, 220 / box.height);
      return { page, canvas: source, ratio };
    };
    const redraw = (): void => {
      const s = scale();
      const out = map.current;
      const sc = scroller();
      if (!s || !out || !sc) return;
      const box = s.page.getBoundingClientRect();
      out.width = Math.max(1, Math.round(box.width * s.ratio));
      out.height = Math.max(1, Math.round(box.height * s.ratio));
      out.getContext('2d')!.drawImage(s.canvas, 0, 0, out.width, out.height);
      const area = sc.getBoundingClientRect();
      setView({
        left: Math.max(0, (area.left - box.left) * s.ratio),
        top: Math.max(0, (area.top - box.top) * s.ratio),
        width: Math.min(out.width, area.width * s.ratio),
        height: Math.min(out.height, area.height * s.ratio),
      });
      setZoom(viewerApi.current?.zoomLabel() ?? '');
    };
    redraw();
    const sc = scroller();
    sc?.addEventListener('scroll', redraw, { passive: true });
    const ticks = setInterval(redraw, 700);
    return () => {
      sc?.removeEventListener('scroll', redraw);
      clearInterval(ticks);
    };
  }, []);

  const moveTo = (clientX: number, clientY: number): void => {
    const out = map.current;
    const sc = scroller();
    const page = currentPage();
    if (!out || !sc || !page) return;
    const m = out.getBoundingClientRect();
    const box = page.getBoundingClientRect();
    const ratio = m.width / box.width;
    const area = sc.getBoundingClientRect();
    sc.scrollLeft += box.left + (clientX - m.left) / ratio - area.width / 2 - area.left;
    sc.scrollTop += box.top + (clientY - m.top) / ratio - area.height / 2 - area.top;
  };

  return (
    <aside className="pan-window" aria-label="Pan and zoom">
      <header className="row between"><strong>Pan and zoom</strong><button className="icon-mini" aria-label="Close" onClick={onClose}><X size={14} /></button></header>
      <div className="pan-map" onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); moveTo(e.clientX, e.clientY); }} onPointerMove={(e) => { if (e.buttons) moveTo(e.clientX, e.clientY); }}>
        <canvas ref={map} aria-hidden="true" />
        <span className="pan-box" style={view} />
      </div>
      <div className="row between">
        <button aria-label="Zoom out" onClick={() => viewerApi.current?.zoomOut()}>-</button>
        <span className="muted" role="status">{zoom}</span>
        <button aria-label="Zoom in" onClick={() => viewerApi.current?.zoomIn()}>+</button>
      </div>
    </aside>
  );
}

/** Drag up to zoom in, and down to zoom out, staying where the drag began. */
export function DynamicZoom() {
  const start = useRef<{ y: number; scale: number } | null>(null);
  return (
    <div
      className="dynamic-zoom"
      data-testid="dynamic-zoom"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current = { y: e.clientY, scale: viewerApi.current?.scale() ?? 1 };
      }}
      onPointerMove={(e) => {
        if (!start.current) return;
        const next = start.current.scale * Math.exp((start.current.y - e.clientY) / 200);
        viewerApi.current?.setZoom(String(Math.min(16, Math.max(0.1, next))));
      }}
      onPointerUp={() => {
        start.current = null;
      }}
    />
  );
}

export interface PrintOptions {
  range: 'all' | 'current' | 'pages';
  pages: string;
  sizing: 'fit' | 'actual' | 'shrink';
  layout: 'single' | 'two' | 'four' | 'six' | 'nine' | 'booklet';
  markup: boolean;
  gray: boolean;
  dpi: number;
  reverse: boolean;
}

const LAYOUTS: Record<string, [number, number] | undefined> = { two: [2, 1], four: [2, 2], six: [3, 2], nine: [3, 3] };

/** Turns one set of options into what goes to the printer: pictures of the sheets, at a chosen resolution. */
export async function printWithOptions(tab: DocTab, o: PrintOptions): Promise<void> {
  set({ busy: 'Preparing to print' });
  const holder = document.createElement('div');
  holder.className = 'print-holder';
  document.body.appendChild(holder);
  try {
    let bytes = tab.bytes;
    const common = { fileName: tab.name, password: tab.password };
    // Chosen pages first, so that a booklet or sheet layout is made of those pages alone.
    const wanted = o.range === 'current' ? String(tab.page) : o.range === 'pages' ? o.pages : '';
    if (wanted) {
      const out = await run('pages.extract', { bytes, ...common, params: { pages: wanted } });
      if (out.bytes) bytes = out.bytes;
    }
    const grid = LAYOUTS[o.layout];
    if (grid) bytes = (await run('pages.nup', { bytes, ...common, params: { columns: grid[0], rows: grid[1] } })).bytes ?? bytes;
    if (o.layout === 'booklet') bytes = (await run('pages.booklet', { bytes, ...common, params: {} })).bytes ?? bytes;
    const doc = await pdfjs.getDocument({ ...PDF_OPTIONS, data: new Uint8Array(bytes), password: tab.password }).promise;
    const order = Array.from({ length: doc.numPages }, (_, i) => i + 1);
    if (o.reverse) order.reverse();
    for (const i of order) {
      const page = await doc.getPage(i);
      const viewport = page.getViewport({ scale: o.dpi / 72 });
      const canvas = document.createElement('canvas');
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      const g = canvas.getContext('2d')!;
      await page.render({ canvas, canvasContext: g, viewport, intent: 'print', annotationMode: o.markup ? pdfjs.AnnotationMode.ENABLE_FORMS : pdfjs.AnnotationMode.DISABLE }).promise;
      if (o.gray) {
        const data = g.getImageData(0, 0, canvas.width, canvas.height);
        for (let p = 0; p < data.data.length; p += 4) {
          const y = 0.299 * data.data[p] + 0.587 * data.data[p + 1] + 0.114 * data.data[p + 2];
          data.data[p] = data.data[p + 1] = data.data[p + 2] = y;
        }
        g.putImageData(data, 0, 0);
      }
      const img = document.createElement('img');
      img.src = canvas.toDataURL('image/jpeg', 0.92);
      img.alt = `Sheet ${i}`;
      const base = page.getViewport({ scale: 1 });
      // Real measurements, for printing at actual size. The sheet decides the rest.
      if (o.sizing === 'actual') img.style.width = `${base.width / 72}in`;
      else if (o.sizing === 'shrink') {
        img.style.maxWidth = '100%';
        img.style.width = `${base.width / 72}in`;
      }
      holder.appendChild(img);
    }
    await doc.loadingTask.destroy();
    set({ busy: null });
    window.print();
  } catch (e) {
    toast((e as Error).message, 'error');
  } finally {
    set({ busy: null });
    holder.remove();
  }
}

interface PressOptions {
  on: boolean;
  separations: boolean;
  negative: boolean;
  mirror: boolean;
  marks: boolean;
  frequency: number;
}

/** Writes a PostScript file for a printer or an imagesetter, in all colors or one page for each ink. */
async function printToPostScript(tab: DocTab, o: PrintOptions, press: PressOptions): Promise<void> {
  set({ busy: 'Writing PostScript' });
  try {
    const pages = o.range === 'all' ? undefined : o.range === 'current' ? String(tab.page) : o.pages;
    let bytes = tab.bytes;
    if (press.marks) {
      const marked = await run('production.marks', { bytes, params: {}, fileName: tab.name, password: tab.password });
      if (marked.bytes) bytes = marked.bytes;
    }
    const screens = press.separations ? { Cyan: { frequency: press.frequency, angle: 15 }, Magenta: { frequency: press.frequency, angle: 75 }, Yellow: { frequency: press.frequency, angle: 0 }, Black: { frequency: press.frequency, angle: 45 } } : undefined;
    const out = await run('export.ps', { bytes, fileName: tab.name, password: tab.password, params: { pages, separations: press.separations, negative: press.negative, mirror: press.mirror, comments: o.markup, screens } });
    const file = out.files?.[0];
    if (file) await saveAsFile(file.name, file.data, 'application/postscript');
    const notes = (out.report as { notes?: string[] } | undefined)?.notes ?? [];
    if (notes.length) toast(notes.join(' '), 'info');
  } catch (e) {
    toast((e as Error).message, 'error');
  } finally {
    set({ busy: null });
  }
}

interface DirectOptions {
  printer: string;
  copies: number;
  collate: boolean;
  duplex: 'auto' | 'none' | 'long' | 'short';
  paper: string;
  orientation: 'auto' | 'portrait' | 'landscape';
  sizing: 'fit' | 'actual' | 'shrink' | 'custom';
  scale: number;
  layout: 'single' | 'multiple' | 'booklet';
  grid: string;
  order: 'across' | 'down' | 'acrossFromRight' | 'downFromRight';
  border: boolean;
  binding: 'left' | 'right';
  sides: 'both' | 'front' | 'back';
  markup: 'documentAndMarkups' | 'document' | 'documentAndStamps' | 'formFieldsOnly';
  subset: 'all' | 'odd' | 'even';
  asImage: boolean;
  toFile: boolean;
  features: Record<string, string>;
}

const GRIDS: Record<string, [number, number]> = { '2': [2, 1], '4': [2, 2], '6': [3, 2], '9': [3, 3], '16': [4, 4] };

/** The job's parameters for the print commands, from what is chosen in the dialog. */
export function printParams(tab: DocTab, o: PrintOptions, d: DirectOptions, caps: PrinterCaps | null): Record<string, unknown> {
  const paper = caps?.papers.find((x) => x.option === d.paper);
  const [columns, rows] = GRIDS[d.grid] ?? [2, 1];
  return {
    pages: o.range === 'current' ? String(tab.page) : o.range === 'pages' ? o.pages : undefined,
    subset: d.subset,
    reverse: o.reverse,
    markup: d.markup,
    paper: paper ? [paper.width, paper.height] : undefined,
    unprintable: caps?.imageable,
    orientation: d.orientation,
    sizing: d.sizing,
    scale: d.scale,
    layout: d.layout,
    columns,
    rows,
    order: d.order,
    border: d.border,
    binding: d.binding,
    sides: d.sides,
    gray: o.gray,
    asImage: d.asImage,
    printer: d.printer,
    copies: d.copies,
    collate: d.collate,
    duplex: d.duplex,
    features: Object.keys(d.features).length ? d.features : undefined,
  };
}

/** Prints straight to the printer's driver: text and paths as they are, and the printer's own settings. */
async function printDirect(tab: DocTab, o: PrintOptions, d: DirectOptions, caps: PrinterCaps | null): Promise<void> {
  const params = printParams(tab, o, d, caps);
  if (d.toFile) {
    const file = await desktop!.choosePrintFile(`${tab.name.replace(/\.[^.]+$/, '')}.pdf`);
    if (!file) return;
    params.outputFile = file;
  }
  set({ busy: `Printing to ${d.printer}` });
  try {
    const out = await run('print.document', { bytes: tab.bytes, fileName: tab.name, password: tab.password, params });
    const report = out.report as { sheets?: number; status?: string; notes?: string[] } | undefined;
    toast([out.message ?? 'Sent to the printer', ...(report?.notes ?? [])].join(' '), 'info');
  } catch (e) {
    toast((e as Error).message, 'error');
  } finally {
    set({ busy: null });
  }
}

export function PrintDialog({ tab, onClose }: { tab: DocTab; onClose: () => void }) {
  const [press, setPress] = useState<PressOptions>({ on: false, separations: false, negative: false, mirror: false, marks: false, frequency: 150 });
  const [o, setO] = useState<PrintOptions>({ range: 'all', pages: '', sizing: 'fit', layout: 'single', markup: true, gray: false, dpi: 200, reverse: false });
  const [d, setD] = useState<DirectOptions>({ printer: '', copies: 1, collate: true, duplex: 'auto', paper: '', orientation: 'auto', sizing: 'fit', scale: 100, layout: 'single', grid: '2', order: 'across', border: false, binding: 'left', sides: 'both', markup: 'documentAndMarkups', subset: 'all', asImage: false, toFile: false, features: {} });
  const [printers, setPrinters] = useState<Array<{ name: string; isDefault: boolean; status?: string; port?: string }> | null>(null);
  const [caps, setCaps] = useState<PrinterCaps | null>(null);
  const [sheets, setSheets] = useState<string>('');
  const set1 = <K extends keyof PrintOptions>(k: K, v: PrintOptions[K]): void => setO({ ...o, [k]: v });
  const setD1 = <K extends keyof DirectOptions>(k: K, v: DirectOptions[K]): void => setD((x) => ({ ...x, [k]: v }));
  const direct = !!desktop && !press.on;
  useEffect(() => {
    if (!desktop) return;
    let gone = false;
    desktop
      .printers()
      .then((list) => {
        if (gone) return;
        setPrinters(list);
        const chosen = list.find((p) => p.isDefault) ?? list[0];
        if (chosen) setD((x) => ({ ...x, printer: chosen.name }));
      })
      .catch(() => setPrinters([]));
    return () => {
      gone = true;
    };
  }, []);
  const loadCaps = (printer: string): void => {
    if (!desktop || !printer) return;
    desktop
      .printerCapabilities(printer)
      .then((c) => {
        setCaps(c);
        const current = c.features.find((f) => f.name === 'psk:PageMediaSize')?.current;
        setD((x) => ({ ...x, paper: c.papers.some((p) => p.option === x.paper) ? x.paper : current ?? c.papers[0]?.option ?? '', features: {} }));
      })
      .catch(() => setCaps(null));
  };
  useEffect(() => loadCaps(d.printer), [d.printer]);
  // How many sheets the choices make, worked out as they change.
  useEffect(() => {
    if (!direct) return;
    let gone = false;
    const t = setTimeout(() => {
      run('print.sheets', { bytes: tab.bytes, fileName: tab.name, password: tab.password, params: printParams(tab, o, d, caps) })
        .then((out) => {
          if (gone) return;
          const r = out.report as { sheets?: number; duplex?: string; notes?: string[] } | undefined;
          const sides = r?.sheets ?? 0;
          const both = d.duplex === 'long' || d.duplex === 'short' || (d.duplex === 'auto' && !!r?.duplex);
          const what = both ? `${sides} ${sides === 1 ? 'side' : 'sides'}, on ${Math.ceil(sides / 2)} ${Math.ceil(sides / 2) === 1 ? 'sheet' : 'sheets'} printed on both sides` : `${sides} ${sides === 1 ? 'sheet' : 'sheets'}`;
          setSheets(sides ? `${what}${d.copies > 1 ? `, ${d.copies} copies` : ''}.${r?.notes?.length ? ` ${r.notes.join(' ')}` : ''}` : '');
        })
        .catch((e: Error) => !gone && setSheets(e.message));
    }, 250);
    return () => {
      gone = true;
      clearTimeout(t);
    };
  }, [direct, o.range, o.pages, o.reverse, d.layout, d.grid, d.sizing, d.scale, d.orientation, d.paper, d.subset, d.sides, d.markup, d.copies, d.duplex, caps]);
  const own = caps?.features.filter((f) => !f.standard && f.options.length > 1) ?? [];
  const submit = (): void => {
    onClose();
    void committedTab(tab.id).then((document) => {
      if (press.on) return printToPostScript(document, o, press);
      return direct ? printDirect(document, o, d, caps) : printWithOptions(document, o);
    }).catch((e: Error) => toast(e.message, 'error'));
  };
  return (
    <div className="scrim">
      <div className="dialog wide print-dialog" role="dialog" aria-modal="true" aria-label="Print" onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}>
      <form onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <h2>Print</h2>
        {direct && (
          <>
            <label className="field"><span>Printer</span>
              <select aria-label="Printer" value={d.printer} onChange={(e) => setD1('printer', e.target.value)}>
                {printers === null && <option value="">Finding printers</option>}
                {printers?.length === 0 && <option value="">No printers here</option>}
                {printers?.map((p) => <option key={p.name} value={p.name}>{p.name}{p.isDefault ? ' (default)' : ''}</option>)}
              </select>
            </label>
            <div className="row">
              <label className="field"><span>Copies</span><input type="number" aria-label="Copies" min={1} max={caps?.maxCopies ?? 999} value={d.copies} onChange={(e) => setD1('copies', Math.max(1, Number(e.target.value) || 1))} /></label>
              <label className="check"><input type="checkbox" checked={d.collate} onChange={(e) => setD1('collate', e.target.checked)} /> Collate</label>
            </div>
          </>
        )}
        <fieldset className="plain">
          <legend>Pages</legend>
          <label className="check"><input type="radio" name="range" checked={o.range === 'all'} onChange={() => set1('range', 'all')} /> All {tab.numPages}</label>
          <label className="check"><input type="radio" name="range" checked={o.range === 'current'} onChange={() => set1('range', 'current')} /> This page ({tab.page})</label>
          <label className="check"><input type="radio" name="range" checked={o.range === 'pages'} onChange={() => set1('range', 'pages')} /> These pages: <input aria-label="Pages to print" placeholder="1-3, 5" value={o.pages} onFocus={() => set1('range', 'pages')} onChange={(e) => setO({ ...o, range: 'pages', pages: e.target.value })} /></label>
          {direct && (
            <label className="field"><span>Odd or even</span>
              <select aria-label="Odd or even pages" value={d.subset} onChange={(e) => setD1('subset', e.target.value as DirectOptions['subset'])}>
                <option value="all">All pages in the range</option>
                <option value="odd">Odd pages only</option>
                <option value="even">Even pages only</option>
              </select>
            </label>
          )}
        </fieldset>
        {direct ? (
          <>
            <label className="field"><span>On each sheet</span>
              <select aria-label="On each sheet" value={d.layout} onChange={(e) => setD1('layout', e.target.value as DirectOptions['layout'])}>
                <option value="single">One page</option>
                <option value="multiple">Several pages</option>
                <option value="booklet">Booklet, for folding</option>
              </select>
            </label>
            {d.layout === 'single' && (
              <div className="row">
                <label className="field"><span>Size</span>
                  <select aria-label="Size" value={d.sizing} onChange={(e) => setD1('sizing', e.target.value as DirectOptions['sizing'])}>
                    <option value="fit">Fit to the printable area</option>
                    <option value="actual">Actual size</option>
                    <option value="shrink">Shrink pages too large</option>
                    <option value="custom">Custom scale</option>
                  </select>
                </label>
                {d.sizing === 'custom' && <label className="field"><span>Percent</span><input type="number" aria-label="Scale in percent" min={1} max={1000} value={d.scale} onChange={(e) => setD1('scale', Number(e.target.value) || 100)} /></label>}
              </div>
            )}
            {d.layout === 'multiple' && (
              <div className="row">
                <label className="field"><span>Pages a sheet</span>
                  <select aria-label="Pages a sheet" value={d.grid} onChange={(e) => setD1('grid', e.target.value)}>
                    {Object.keys(GRIDS).map((k) => <option key={k} value={k}>{k}</option>)}
                  </select>
                </label>
                <label className="field"><span>Order</span>
                  <select aria-label="Page order" value={d.order} onChange={(e) => setD1('order', e.target.value as DirectOptions['order'])}>
                    <option value="across">Across, then down</option>
                    <option value="down">Down, then across</option>
                    <option value="acrossFromRight">Across from the right</option>
                    <option value="downFromRight">Down, from the right</option>
                  </select>
                </label>
                <label className="check"><input type="checkbox" checked={d.border} onChange={(e) => setD1('border', e.target.checked)} /> Border</label>
              </div>
            )}
            {d.layout === 'booklet' && (
              <div className="row">
                <label className="field"><span>Binding</span>
                  <select aria-label="Booklet binding" value={d.binding} onChange={(e) => setD1('binding', e.target.value as DirectOptions['binding'])}>
                    <option value="left">Left</option>
                    <option value="right">Right</option>
                  </select>
                </label>
                <label className="field"><span>Sides</span>
                  <select aria-label="Booklet sides" value={d.sides} onChange={(e) => setD1('sides', e.target.value as DirectOptions['sides'])}>
                    <option value="both">Both sides</option>
                    <option value="front">Front sides only</option>
                    <option value="back">Back sides only</option>
                  </select>
                </label>
              </div>
            )}
            <div className="row">
              <label className="field"><span>Paper</span>
                <select aria-label="Paper" value={d.paper} onChange={(e) => setD1('paper', e.target.value)}>
                  {(caps?.papers ?? []).map((p) => <option key={p.option} value={p.option}>{p.label}</option>)}
                </select>
              </label>
              <label className="field"><span>Orientation</span>
                <select aria-label="Orientation" value={d.orientation} onChange={(e) => setD1('orientation', e.target.value as DirectOptions['orientation'])}>
                  <option value="auto">Turn each page to suit</option>
                  <option value="portrait">Portrait</option>
                  <option value="landscape">Landscape</option>
                </select>
              </label>
            </div>
            <div className="row">
              <label className="field"><span>Both sides</span>
                <select aria-label="Both sides" value={d.duplex} onChange={(e) => setD1('duplex', e.target.value as DirectOptions['duplex'])}>
                  <option value="auto">{d.layout === 'booklet' ? 'Flip on the short edge, for the booklet' : "The printer's own setting"}</option>
                  <option value="none">One side</option>
                  <option value="long" disabled={caps ? !caps.duplex : false}>Flip on the long edge</option>
                  <option value="short" disabled={caps ? !caps.duplex : false}>Flip on the short edge</option>
                </select>
              </label>
              <label className="field"><span>Comments and forms</span>
                <select aria-label="Comments and forms" value={d.markup} onChange={(e) => setD1('markup', e.target.value as DirectOptions['markup'])}>
                  <option value="documentAndMarkups">Document and markups</option>
                  <option value="document">Document</option>
                  <option value="documentAndStamps">Document and stamps</option>
                  <option value="formFieldsOnly">Form fields only</option>
                </select>
              </label>
            </div>
            {caps && !caps.duplex && <p className="hint">This printer does not print on both sides. A booklet can be printed fronts first, then backs, with Booklet sides.</p>}
            <label className="check"><input type="checkbox" checked={o.gray} onChange={(e) => set1('gray', e.target.checked)} /> Print in grayscale</label>
            <label className="check"><input type="checkbox" checked={o.reverse} onChange={(e) => set1('reverse', e.target.checked)} /> Reverse the order</label>
            <details>
              <summary>The printer's own settings</summary>
              {own.length === 0 && <p className="hint">This printer offers nothing beyond the settings above.</p>}
              {own.map((f) => (
                <label key={f.name} className="field"><span>{f.label}</span>
                  <select aria-label={f.label} value={d.features[f.name] ?? f.current ?? ''} onChange={(e) => setD((x) => ({ ...x, features: { ...x.features, [f.name]: e.target.value } }))}>
                    {!f.current && <option value="">As the printer is set</option>}
                    {f.options.map((op) => <option key={op.name} value={op.name}>{op.label}</option>)}
                  </select>
                </label>
              ))}
              <button type="button" onClick={() => void desktop!.printerPreferences(d.printer).then(() => loadCaps(d.printer)).catch((e: Error) => toast(e.message, 'error'))}>Open the driver's own settings</button>
              <label className="check"><input type="checkbox" checked={d.asImage} onChange={(e) => setD1('asImage', e.target.checked)} /> Print as a picture, for a file this printer has trouble with</label>
              <label className="check"><input type="checkbox" checked={d.toFile} onChange={(e) => setD1('toFile', e.target.checked)} /> Write the printer's output to a file, as a PDF printer does, choosing where</label>
            </details>
            <p className="hint" aria-live="polite">{sheets}</p>
          </>
        ) : (
          <>
            <label className="field"><span>On each sheet</span>
              <select value={o.layout} onChange={(e) => set1('layout', e.target.value as PrintOptions['layout'])}>
                <option value="single">One page</option>
                <option value="two">Two pages</option>
                <option value="four">Four pages</option>
                <option value="six">Six pages</option>
                <option value="nine">Nine pages</option>
                <option value="booklet">Booklet, for folding</option>
              </select>
            </label>
            {!press.on && (
              <>
                <label className="field"><span>Size</span>
                  <select value={o.sizing} onChange={(e) => set1('sizing', e.target.value as PrintOptions['sizing'])}>
                    <option value="fit">Fit to the sheet</option>
                    <option value="actual">Actual size</option>
                    <option value="shrink">Shrink pages too large, keep the rest</option>
                  </select>
                </label>
                <label className="field"><span>Resolution</span>
                  <select value={o.dpi} onChange={(e) => set1('dpi', Number(e.target.value))}>
                    <option value={150}>Draft, 150 dpi</option>
                    <option value={200}>Normal, 200 dpi</option>
                    <option value={300}>High, 300 dpi</option>
                  </select>
                </label>
              </>
            )}
            <label className="check"><input type="checkbox" checked={o.markup} onChange={(e) => set1('markup', e.target.checked)} /> Print comments and form fields</label>
            <label className="check"><input type="checkbox" checked={o.gray} onChange={(e) => set1('gray', e.target.checked)} /> Print in grayscale</label>
            <label className="check"><input type="checkbox" checked={o.reverse} onChange={(e) => set1('reverse', e.target.checked)} /> Reverse the order of the sheets</label>
          </>
        )}
        <details open={press.on}>
          <summary>For a press</summary>
          <label className="check"><input type="checkbox" checked={press.on} onChange={(e) => setPress({ ...press, on: e.target.checked })} /> Write a PostScript file instead, with paths, fonts and inks kept</label>
          <label className="check"><input type="checkbox" disabled={!press.on} checked={press.separations} onChange={(e) => setPress({ ...press, separations: e.target.checked })} /> One page for each ink</label>
          <label className="check"><input type="checkbox" disabled={!press.on} checked={press.marks} onChange={(e) => setPress({ ...press, marks: e.target.checked })} /> Add trim and registration marks</label>
          <label className="check"><input type="checkbox" disabled={!press.on} checked={press.negative} onChange={(e) => setPress({ ...press, negative: e.target.checked })} /> Negative</label>
          <label className="check"><input type="checkbox" disabled={!press.on} checked={press.mirror} onChange={(e) => setPress({ ...press, mirror: e.target.checked })} /> Emulsion down</label>
          <label className="field"><span>Screen, lines per inch</span><input type="number" min={30} max={400} disabled={!press.on || !press.separations} value={press.frequency} onChange={(e) => setPress({ ...press, frequency: Number(e.target.value) })} /></label>
        </details>
        <p className="hint">{press.on ? 'A file comes next, to send to the printer or RIP.' : direct ? 'Pages go straight to the printer, with text and lines as they are.' : "The system's print dialog comes next, for the printer, copies and paper."}</p>
        <div className="row end"><button type="button" onClick={onClose}>Cancel</button><button className="primary" type="submit" disabled={direct && !d.printer}>{press.on ? 'Continue' : direct ? 'Print' : 'Continue'}</button></div>
      </form>
      </div>
    </div>
  );
}

let speaking: { stop: () => void } | null = null;

export function stopReading(): void {
  speaking?.stop();
  speaking = null;
  speechSynthesis.cancel();
}

/**
 * Reads a page at a time from what pdf.js has laid out on the page, so that each word can be marked as
 * the voice reaches it. Where a page has no text layer, as with a page not drawn yet, it waits for one.
 */
export async function readAloudMarked(tab: DocTab, onDone: () => void): Promise<void> {
  stopReading();
  let stopped = false;
  let marked: HTMLElement | null = null;
  const unmark = (): void => {
    marked?.classList.remove('speaking');
    marked = null;
  };
  speaking = {
    stop: () => {
      stopped = true;
      unmark();
    },
  };
  const finish = (): void => {
    unmark();
    speaking = null;
    onDone();
  };
  const textOfPage = async (n: number): Promise<HTMLElement[] | null> => {
    viewerApi.current?.goToPage(n);
    for (let tries = 0; tries < 60 && !stopped; tries++) {
      const layer = document.querySelector<HTMLElement>(`.page[data-page-number="${n}"] .textLayer`);
      const spans = layer ? [...layer.querySelectorAll<HTMLElement>('span[role="presentation"], :scope > span')] : [];
      if (spans.some((s) => s.textContent?.trim())) return spans.filter((s) => s.textContent?.trim());
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  };
  const readPage = (n: number): void => {
    if (stopped) return;
    if (n > tab.numPages) return finish();
    void textOfPage(n).then((spans) => {
      if (stopped) return;
      if (!spans) return readPage(n + 1);
      const offsets: Array<{ at: number; el: HTMLElement }> = [];
      let text = '';
      for (const el of spans) {
        offsets.push({ at: text.length, el });
        text += `${el.textContent} `;
      }
      const u = new SpeechSynthesisUtterance(text);
      const { voice, speechRate } = get().prefs;
      u.voice = speechSynthesis.getVoices().find((v) => v.name === voice) ?? null;
      u.rate = speechRate;
      u.onboundary = (e) => {
        if (stopped) return;
        let found = offsets[0];
        for (const o of offsets) {
          if (o.at > e.charIndex) break;
          found = o;
        }
        if (found.el !== marked) {
          unmark();
          marked = found.el;
          marked.classList.add('speaking');
        }
      };
      u.onend = () => {
        unmark();
        readPage(n + 1);
      };
      speechSynthesis.speak(u);
    });
  };
  speechSynthesis.resume();
  readPage(tab.page);
}

/** Lives in the shell, and shows whichever way of looking is switched on. */
export function ViewAids() {
  const aid = useStore((s) => s.viewAid);
  const pan = useStore((s) => s.panWindow);
  return (
    <>
      {aid === 'loupe' && <Loupe />}
      {aid === 'dynamic' && <DynamicZoom />}
      {pan && <PanZoomWindow onClose={() => set({ panWindow: false })} />}
    </>
  );
}
