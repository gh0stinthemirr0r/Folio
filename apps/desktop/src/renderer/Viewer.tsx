// The document view: pdf.js's viewer for pages, text selection, links and form filling, with one
// overlay on each page for Folio's own tools.
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import 'pdfjs-dist/legacy/web/pdf_viewer.css';
import { PDF_OPTIONS, assetBase, pdfjs, run } from './engine';
import { DocTab, formCommit, get, set, setFormDraft, setNumPages, setPage, toast, useStore } from './store';
import { PageOverlay, applyMarkupFromSelection } from './Overlay';

(globalThis as unknown as { pdfjsLib: typeof pdfjs }).pdfjsLib = pdfjs;
const lib = await import('pdfjs-dist/legacy/web/pdf_viewer.mjs');

export interface ViewerApi {
  goToPage(n: number, top?: number): void;
  zoomIn(): void;
  zoomOut(): void;
  setZoom(v: string): void;
  /** Where a point on the screen falls on a page, in the page's own coordinates. */
  pointOnPage(clientX: number, clientY: number): { page: number; x: number; y: number } | null;
  /** Fills the view with one area of a page. */
  zoomToArea(page: number, rect: { x0: number; y0: number; x1: number; y1: number }): void;
  zoomLabel(): string;
  scale(): number;
  rotate(delta: number): void;
  find(query: string, opts?: { caseSensitive?: boolean; wholeWord?: boolean; previous?: boolean; again?: boolean }): void;
  onMatches(listener: (matches: { current: number; total: number } | null) => void): () => void;
  closeFind(): void;
  setLayout(scroll: number, spread: number): void;
  doc(): pdfjs.PDFDocumentProxy | null;
}

export const viewerApi: { current: ViewerApi | null } = { current: null };
const docListeners = new Set<(doc: pdfjs.PDFDocumentProxy | null) => void>();
let currentDoc: pdfjs.PDFDocumentProxy | null = null;

const PAGE_COLORS: Record<string, { background: string; foreground: string }> = {
  highContrast: { background: '#000000', foreground: '#ffffff' },
  dark: { background: '#1c2026', foreground: '#e6e8eb' },
  sepia: { background: '#f4ecd8', foreground: '#3b2f1e' },
};

export function onDocument(l: (doc: pdfjs.PDFDocumentProxy | null) => void): () => void {
  docListeners.add(l);
  l(currentDoc);
  return () => docListeners.delete(l);
}

interface PageSlot {
  el: HTMLElement;
  view: { viewport: { convertToPdfPoint(x: number, y: number): number[]; convertToViewportPoint(x: number, y: number): number[]; width: number; height: number; scale: number; rotation: number } };
}

/** Reject a failed validation before replacing the PDF, so entries stay available for correction. */
async function writeFields(doc: pdfjs.PDFDocumentProxy, tab: DocTab): Promise<Uint8Array> {
  const base = { fileName: tab.name, password: tab.password };
  if (doc.isPureXfa) {
    const bytes = await doc.saveDocument();
    if (!get().prefs.scripting || get().disabledCommands.includes('forms.xfaRun')) return bytes;
    const out = await run('forms.xfaRun', { ...base, bytes, params: { opening: false } });
    const report = out.report as { invalid?: Array<{ message: string }>; alerts?: string[] } | undefined;
    if (report?.invalid?.length) throw new Error(report.invalid[0].message);
    if (report?.alerts?.length) toast(report.alerts[0]);
    return out.bytes ?? bytes;
  }
  const fields = await doc.getFieldObjects();
  const values: Record<string, unknown> = Object.create(null);
  for (const [name, widgets] of fields ?? []) {
    for (const w of widgets as Array<{ id: string; type?: string; exportValues?: string }>) {
      const entry = doc.annotationStorage.getRawValue(w.id) as { value?: unknown } | undefined;
      if (entry?.value === undefined) continue;
      if (w.type === 'radiobutton' && typeof entry.value === 'boolean') {
        if (entry.value) values[name] = w.exportValues ?? 'Yes';
      } else values[name] = entry.value;
    }
  }
  if (!Object.keys(values).length) return doc.saveDocument();
  const out = await run('forms.fill', { ...base, bytes: tab.bytes, params: { values }, scripting: get().prefs.scripting });
  const rejected = (out.report as { rejected?: Array<{ name: string; reason?: string }> } | undefined)?.rejected?.[0];
  if (rejected) throw new Error(`Check the entry in ${rejected.name}. ${rejected.reason ?? ''}`);
  if (!out.bytes || out.failed) throw new Error(out.message || 'The form could not be filled.');
  return out.bytes;
}

export function Viewer({ tab }: { tab: DocTab }) {
  const container = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const api = useRef<{ viewer: InstanceType<typeof lib.PDFViewer>; link: InstanceType<typeof lib.PDFLinkService>; bus: InstanceType<typeof lib.EventBus> } | null>(null);
  const [slots, setSlots] = useState<Map<number, PageSlot>>(new Map());
  const scripting = useStore((s) => s.prefs.scripting);
  const defaultZoom = useStore((s) => s.prefs.zoom);
  const pageColors = useStore((s) => s.prefs.pageColors);
  const tool = useStore((s) => s.tool);
  const restore = useRef<{ page: number; scale: string } | null>(null);

  useEffect(() => {
    const bus = new lib.EventBus();
    const link = new lib.PDFLinkService({ eventBus: bus, externalLinkTarget: lib.LinkTarget.BLANK, externalLinkRel: 'noopener noreferrer nofollow' });
    const find = new lib.PDFFindController({ eventBus: bus, linkService: link });
    const scriptingManager = scripting ? new lib.PDFScriptingManager({ eventBus: bus, sandboxBundleSrc: `${assetBase}pdfjs/pdf.sandbox.min.mjs`, wasmUrl: `${assetBase}pdfjs/wasm/` } as never) : undefined;
    const viewer = new lib.PDFViewer({ container: container.current!, viewer: inner.current!, eventBus: bus, linkService: link, findController: find, scriptingManager, enablePermissions: !!tab.rights && !tab.rights.owner, annotationMode: pdfjs.AnnotationMode.ENABLE_FORMS, pageColors: PAGE_COLORS[pageColors] ?? null, imageResourcesPath: `${assetBase}pdfjs/images/`, textLayerMode: 1, removePageBorders: false, maxCanvasPixels: 32 * 1024 * 1024 });
    link.setViewer(viewer);
    scriptingManager?.setViewer(viewer);
    api.current = { viewer, link, bus };
    bus.on('pagesinit', () => {
      const r = restore.current;
      viewer.spreadMode = get().twoPages ? 1 : 0;
      viewer.currentScaleValue = r?.scale || defaultZoom;
      viewer.currentPageNumber = Math.min(r?.page ?? tab.page, viewer.pagesCount);
      set({ zoomLabel: `${Math.round(viewer.currentScale * 100)}%` });
    });
    bus.on('scalechanging', ({ scale }: { scale: number }) => {
      if (get().active === tab.id) set({ zoomLabel: `${Math.round(scale * 100)}%` });
    });
    bus.on('pagechanging', (e: { pageNumber: number }) => {
      if (get().active === tab.id) setPage(e.pageNumber);
    });
    const restoredFields = new WeakSet<HTMLElement>();
    bus.on('annotationlayerrendered', (e: { source: { div: HTMLElement } }) => {
      e.source.div.querySelectorAll<HTMLInputElement>('.annotationLayer input, .annotationLayer select, .annotationLayer textarea').forEach((field) => {
        if (!field.getAttribute('aria-label') && !field.title && field.name) field.setAttribute('aria-label', field.name.replace(/[_.]+/g, ' '));
        const id = field.dataset.elementId;
        if (!id || !field.closest('.textWidgetAnnotation') || restoredFields.has(field)) return;
        // PDF.js can reuse the original appearance when there is no formatted value.
        // Prefer the draft even when the user intentionally cleared a prefilled field.
        const restoreValue = () => {
          const draft = viewer.pdfDocument?.annotationStorage.getRawValue(id) as { value?: unknown; formattedValue?: string } | undefined;
          if (typeof draft?.value === 'string' && field !== document.activeElement) field.value = draft.formattedValue ?? draft.value;
        };
        restoredFields.add(field);
        restoreValue();
        field.addEventListener('blur', restoreValue);
      });
    });
    // Named zooms follow the space available, as panels open and close.
    const fit = new ResizeObserver(() => {
      if (!container.current?.clientWidth) return;
      if (['page-width', 'page-fit', 'auto'].includes(viewer.currentScaleValue) && viewer.pdfDocument) viewer.currentScaleValue = viewer.currentScaleValue;
    });
    fit.observe(container.current!);
    bus.on('pagerendered', (e: { pageNumber: number; source: PageSlot['view'] & { div: HTMLElement } }) => {
      setSlots((prev) => {
        const next = new Map(prev);
        let el = e.source.div.querySelector<HTMLElement>(':scope > .folio-overlay');
        if (!el) {
          el = document.createElement('div');
          el.className = 'folio-overlay';
          e.source.div.appendChild(el);
        }
        next.set(e.pageNumber, { el, view: e.source });
        return next;
      });
    });
    viewerApi.current = {
      goToPage: (n, top) => {
        if (!Number.isInteger(n) || n < 1 || n > viewer.pagesCount) return;
        if (top !== undefined) viewer.scrollPageIntoView({ pageNumber: n, destArray: [null, { name: 'XYZ' }, null, top, null] });
        else viewer.currentPageNumber = n;
      },
      pointOnPage: (clientX, clientY) => {
        const el = (document.elementFromPoint(clientX, clientY) as HTMLElement | null)?.closest<HTMLElement>('.page[data-page-number]');
        if (!el) return null;
        const page = Number(el.dataset.pageNumber);
        const view = viewer.getPageView(page - 1) as { viewport: { convertToPdfPoint(x: number, y: number): number[] }; div: HTMLElement } | undefined;
        if (!view) return null;
        const box = view.div.getBoundingClientRect();
        const [x, y] = view.viewport.convertToPdfPoint(clientX - box.left, clientY - box.top);
        return { page, x, y };
      },
      zoomIn: () => viewer.increaseScale(),
      zoomOut: () => viewer.decreaseScale(),
      zoomToArea: (page, rect) => {
        const { viewer } = api.current!;
        const box = container.current!;
        viewer.currentScale = Math.min(box.clientWidth / (rect.x1 - rect.x0), box.clientHeight / (rect.y1 - rect.y0)) * 0.95;
        viewer.scrollPageIntoView({ pageNumber: page, destArray: [null, { name: 'XYZ' }, rect.x0, rect.y1, null] });
      },
      setZoom: (v) => {
        viewer.currentScaleValue = v;
      },
      zoomLabel: () => `${Math.round(viewer.currentScale * 100)}%`,
      scale: () => viewer.currentScale,
      rotate: (delta) => {
        viewer.pagesRotation = (viewer.pagesRotation + delta + 360) % 360;
      },
      find: (query, o = {}) => bus.dispatch('find', { source: null, type: o.again ? 'again' : '', query, caseSensitive: !!o.caseSensitive, entireWord: !!o.wholeWord, findPrevious: !!o.previous, highlightAll: true, matchDiacritics: false }),
      onMatches: (listener) => {
        const update = (e: { matchesCount: { current: number; total: number }; state?: number }) =>
          listener(e.state === lib.FindState.PENDING ? null : e.matchesCount);
        bus.on('updatefindmatchescount', update);
        bus.on('updatefindcontrolstate', update);
        return () => {
          bus.off('updatefindmatchescount', update);
          bus.off('updatefindcontrolstate', update);
        };
      },
      closeFind: () => bus.dispatch('findbarclose', { source: null }),
      setLayout: (scroll, spread) => {
        viewer.scrollMode = scroll;
        viewer.spreadMode = spread;
        set({ twoPages: spread !== 0 });
      },
      doc: () => currentDoc,
    };
    return () => {
      viewerApi.current = null;
      fit.disconnect();
      void scriptingManager?.destroyPromise;
      viewer.setDocument(null as never);
    };
    // The viewer is rebuilt only for a different document, or if scripting is switched.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, scripting]);

  useEffect(() => {
    const a = api.current;
    if (!a) return;
    let cancelled = false;
    let loaded: pdfjs.PDFDocumentProxy | undefined;
    const task = pdfjs.getDocument({ ...PDF_OPTIONS, data: new Uint8Array(tab.bytes), password: tab.password, enableXfa: true });
    task.promise.then(
      (doc) => {
        if (cancelled) return;
        loaded = doc;
        const storage = doc.annotationStorage;
        // Restore before widgets render, including after a tab, theme or language change.
        if (tab.formDraft) for (const [id, value] of tab.formDraft) storage.setValue(id, { ...value });
        storage.resetModified();
        (storage as unknown as { onSetModified: () => void }).onSetModified = () => {
          // Each revision gets a new identity so a late save cannot discard newer input.
          setFormDraft(tab.id, tab.version, { [Symbol.iterator]: () => storage[Symbol.iterator]() });
        };
        formCommit.fn = async (current) => {
          if (current.id !== tab.id || current.version !== tab.version) throw new Error('The form is still loading.');
          storage.resetModified();
          return writeFields(doc, current);
        };
        setSlots(new Map());
        a.viewer.setDocument(doc);
        a.link.setDocument(doc);
        currentDoc = doc;
        docListeners.forEach((l) => l(doc));
        setNumPages(tab.id, doc.numPages);
      },
      (e: Error) => {
        if (!cancelled) toast(`This document could not be displayed: ${e.message}`, 'error');
      },
    );
    return () => {
      cancelled = true;
      if (loaded && loaded === currentDoc) {
        loaded.annotationStorage.onSetModified = null;
        if (a.viewer.pdfDocument) {
          restore.current = { page: a.viewer.currentPageNumber, scale: a.viewer.currentScaleValue };
          a.viewer.setDocument(null as never);
        }
        currentDoc = null;
        formCommit.fn = null;
        docListeners.forEach((l) => l(null));
      }
      void task.destroy();
    };
  }, [tab.id, tab.version, tab.bytes, tab.password, scripting]);

  const onMouseUp = (): void => {
    if (tool?.kind === 'markup') void applyMarkupFromSelection(tool.type);
  };

  return (
    <div className={`viewer-scroll${tool?.kind === 'markup' ? ' tool-markup' : ''}`} ref={container} onMouseUp={onMouseUp} role="region" tabIndex={0} aria-label={`Pages of ${tab.name}`}>
      <div className="pdfViewer" ref={inner} />
      {[...slots].map(([pageNumber, slot]) => createPortal(<PageOverlay key={pageNumber} page={pageNumber} slot={slot} tab={tab} />, slot.el, `overlay-${pageNumber}`))}
    </div>
  );
}

/** A second, independent look at the same document, for reading two places at once. It has its own copy, and is not for editing. */
export function SecondView({ tab }: { tab: DocTab }) {
  const container = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const bus = new lib.EventBus();
    const link = new lib.PDFLinkService({ eventBus: bus, externalLinkTarget: lib.LinkTarget.BLANK, externalLinkRel: 'noopener noreferrer nofollow' });
    const viewer = new lib.PDFViewer({ container: container.current!, viewer: inner.current!, eventBus: bus, linkService: link, enablePermissions: !!tab.rights && !tab.rights.owner, annotationMode: pdfjs.AnnotationMode.ENABLE, textLayerMode: 1, removePageBorders: false, imageResourcesPath: `${assetBase}pdfjs/images/` });
    link.setViewer(viewer);
    bus.on('pagesinit', () => {
      viewer.currentScaleValue = 'page-width';
    });
    const fit = new ResizeObserver(() => {
      if (viewer.pdfDocument) viewer.currentScaleValue = viewer.currentScaleValue;
    });
    fit.observe(container.current!);
    const task = pdfjs.getDocument({ ...PDF_OPTIONS, data: new Uint8Array(tab.bytes), password: tab.password, enableXfa: true });
    task.promise.then((doc) => {
      viewer.setDocument(doc);
      link.setDocument(doc);
    }, () => undefined);
    return () => {
      fit.disconnect();
      viewer.setDocument(null as never);
      void task.destroy();
    };
  }, [tab.bytes, tab.password]);
  return (
    <div className="viewer-scroll" ref={container} role="region" tabIndex={0} aria-label={`Second view of ${tab.name}`}>
      <div className="pdfViewer" ref={inner} />
    </div>
  );
}
