// What happens on a page while a tool is active: drawing shapes, marking text, placing fields,
// measuring, signing, and editing page content directly.
import { useEffect, useRef, useState } from 'react';
import { Play } from 'lucide-react';
import { run } from './engine';
import { DocTab, Rect, askText, get, runCommand, set, toast, useStore } from './store';
import { desktop } from './platform';
import { viewerApi } from './Viewer';
import { EditBlock, TextBlockEditor } from './TextEditor';
import { OutputLayer } from './OutputPreview';

interface Slot {
  view: { viewport: { convertToPdfPoint(x: number, y: number): number[]; convertToViewportPoint(x: number, y: number): number[]; width: number; height: number; scale: number } };
}

const author = (): string | undefined => get().prefs.author || undefined;

function pdfRect(view: Slot['view'], a: [number, number], b: [number, number]): Rect {
  const [x0, y0] = view.viewport.convertToPdfPoint(a[0], a[1]);
  const [x1, y1] = view.viewport.convertToPdfPoint(b[0], b[1]);
  return { x0: Math.min(x0, x1), y0: Math.min(y0, y1), x1: Math.max(x0, x1), y1: Math.max(y0, y1) };
}

/** The screen box of a rectangle in page coordinates. */
function screenBox(view: Slot['view'], r: Rect): { left: number; top: number; width: number; height: number } {
  const [ax, ay] = view.viewport.convertToViewportPoint(r.x0, r.y0);
  const [bx, by] = view.viewport.convertToViewportPoint(r.x1, r.y1);
  return { left: Math.min(ax, bx), top: Math.min(ay, by), width: Math.abs(bx - ax), height: Math.abs(by - ay) };
}

/** Marks the current text selection, across lines. Called when the mouse lifts in markup mode. */
export async function applyMarkupFromSelection(type: string): Promise<void> {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return;
  const rects = [...sel.getRangeAt(0).getClientRects()].filter((r) => r.width > 1 && r.height > 1);
  const byPage = new Map<number, number[]>();
  const pages = [...document.querySelectorAll<HTMLElement>('.pdfViewer .page')];
  const doc = viewerApi.current?.doc();
  if (!doc) return;
  for (const r of rects) {
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const el = pages.find((p) => {
      const b = p.getBoundingClientRect();
      return cx >= b.left && cx <= b.right && cy >= b.top && cy <= b.bottom;
    });
    if (!el) continue;
    const pageNumber = Number(el.dataset.pageNumber);
    const page = await doc.getPage(pageNumber);
    const b = el.getBoundingClientRect();
    // The DOM rects are in screen pixels of a page drawn at this width.
    const viewport = page.getViewport({ scale: b.width / page.getViewport({ scale: 1 }).width });
    const [x0, y0] = viewport.convertToPdfPoint(r.left - b.left, r.bottom - b.top);
    const [x1, y1] = viewport.convertToPdfPoint(r.right - b.left, r.top - b.top);
    const quads = byPage.get(pageNumber) ?? [];
    quads.push(Math.min(x0, x1), Math.max(y0, y1), Math.max(x0, x1), Math.max(y0, y1), Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.min(y0, y1));
    byPage.set(pageNumber, quads);
  }
  sel.removeAllRanges();
  for (const [page, quads] of byPage) {
    const spec = { quads };
    if (type === 'Redact') await runCommand('comments.add', { type: 'Text', page, spec: { type: 'Redact', ...spec } }, { quiet: true, label: 'Mark for redaction', keepResult: true });
    else await runCommand('comments.add', { type, page, author: author(), spec }, { quiet: true, label: type, keepResult: true });
  }
}

/** A point moved onto a guide, when it comes within a few pixels of one. */
export function snapToGuides(view: Slot['view'], p: [number, number]): [number, number] {
  const near = 6;
  let [x, y] = p;
  for (const g of get().guides) {
    const [gx, gy] = view.viewport.convertToViewportPoint(g.axis === 'x' ? g.at : 0, g.axis === 'y' ? g.at : 0);
    if (g.axis === 'x' && Math.abs(gx - x) <= near) x = gx;
    if (g.axis === 'y' && Math.abs(gy - y) <= near) y = gy;
  }
  return [x, y];
}

function usePointerDrag(onFinish: (a: [number, number], b: [number, number]) => void, adjust: (p: [number, number]) => [number, number] = (p) => p): { box: { left: number; top: number; width: number; height: number } | null; handlers: Record<string, (e: React.PointerEvent<HTMLDivElement>) => void> } {
  const start = useRef<[number, number] | null>(null);
  const [box, setBox] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const local = (e: React.PointerEvent<HTMLDivElement>): [number, number] => {
    const b = e.currentTarget.getBoundingClientRect();
    return adjust([e.clientX - b.left, e.clientY - b.top]);
  };
  return {
    box,
    handlers: {
      onPointerDown: (e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current = local(e);
        setBox({ left: start.current[0], top: start.current[1], width: 0, height: 0 });
      },
      onPointerMove: (e) => {
        if (!start.current) return;
        const [x, y] = local(e);
        const [sx, sy] = start.current;
        setBox({ left: Math.min(x, sx), top: Math.min(y, sy), width: Math.abs(x - sx), height: Math.abs(y - sy) });
      },
      onPointerUp: (e) => {
        if (!start.current) return;
        const a = start.current;
        const b = local(e);
        start.current = null;
        setBox(null);
        onFinish(a, b);
      },
    },
  };
}

const big = (a: [number, number], b: [number, number]): boolean => Math.abs(a[0] - b[0]) > 4 || Math.abs(a[1] - b[1]) > 4;

let fieldCounter = 1;

/** Plays clips in place. A clip stays in the document until someone asks for it, and only then becomes a player. */
interface ClipInfo {
  id: string;
  pageIndex: number;
  rect: Rect;
  mimeType: string;
  title?: string;
  fileName: string;
  url?: string;
  play: { autoplay: boolean; repeat: number; volume: number; controls: boolean; fit: 'meet' | 'slice' | 'fill' | 'scroll' | 'hidden'; start?: number; end?: number };
}

const CLIP_FITS = { meet: 'contain', slice: 'cover', fill: 'fill', scroll: 'none', hidden: 'contain' } as const;

/** Plays one clip the way the document says to: where it starts and ends, how often, how loud, with or without controls. */
function ClipPlayer({ clip, url, box, onStop }: { clip: ClipInfo; url: string; box: React.CSSProperties; onStop: () => void }) {
  const times = useRef(0);
  const set = (el: HTMLMediaElement | null): void => {
    if (el && !el.dataset.ready) {
      el.dataset.ready = '1';
      el.volume = Math.max(0, Math.min(1, clip.play.volume / 100));
    }
  };
  const at = {
    onLoadedMetadata: (e: React.SyntheticEvent<HTMLMediaElement>) => {
      if (clip.play.start) e.currentTarget.currentTime = clip.play.start;
    },
    onTimeUpdate: (e: React.SyntheticEvent<HTMLMediaElement>) => {
      if (clip.play.end !== undefined && e.currentTarget.currentTime >= clip.play.end) ended(e.currentTarget);
    },
    onEnded: (e: React.SyntheticEvent<HTMLMediaElement>) => ended(e.currentTarget),
    onClick: (e: React.MouseEvent<HTMLMediaElement>) => {
      // With no controls to press, the picture itself is the pause button.
      if (clip.play.controls) return;
      if (e.currentTarget.paused) void e.currentTarget.play();
      else e.currentTarget.pause();
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLMediaElement>) => {
      if (e.key === 'Escape') onStop();
    },
  };
  function ended(el: HTMLMediaElement): void {
    times.current++;
    if (clip.play.repeat === 0 || times.current < clip.play.repeat) {
      el.currentTime = clip.play.start ?? 0;
      void el.play();
    } else {
      el.pause();
      if (!clip.play.controls) onStop();
    }
  }
  const label = clip.title ?? clip.fileName;
  if (clip.mimeType.startsWith('audio/') || clip.play.fit === 'hidden') {
    return <audio ref={set} className="clip-player" style={{ ...box, height: Math.max(Number(box.height ?? 0), 40) }} src={url} controls={clip.play.controls} autoPlay tabIndex={0} aria-label={label} {...at} />;
  }
  return <video ref={set} className="clip-player" style={{ ...box, objectFit: CLIP_FITS[clip.play.fit] }} src={url} controls={clip.play.controls} autoPlay tabIndex={0} aria-label={label} {...at} />;
}

function Clips({ page, view, tab }: { page: number; view: Slot['view']; tab: DocTab }) {
  const [clips, setClips] = useState<ClipInfo[]>([]);
  const [playing, setPlaying] = useState<{ id: string; url: string; own: boolean } | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const allowAuto = useStore((s) => s.prefs.clipsStartThemselves);
  const streamsOff = useStore((s) => s.streamsOff);
  useEffect(() => {
    let live = true;
    const pageProxy = (view as unknown as { pdfPage?: { getAnnotations(): Promise<Array<{ subtype: string }>> } }).pdfPage;
    void pageProxy?.getAnnotations().then((list) => {
      if (!list.some((a) => a.subtype === 'Screen' || a.subtype === 'RichMedia' || a.subtype === 'Movie')) return;
      void run('media.list', { bytes: tab.bytes, fileName: tab.name, password: tab.password }).then((o) => {
        if (live) setClips((o.report as ClipInfo[]).filter((c) => c.pageIndex === page - 1));
      }, () => undefined);
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [page, tab.bytes, tab.name, tab.password, view]);
  useEffect(() => () => {
    if (playing?.own) URL.revokeObjectURL(playing.url);
  }, [playing]);
  const start = async (c: ClipInfo): Promise<void> => {
    if (c.url) {
      setAsking(null);
      setPlaying({ id: c.id, url: c.url, own: false });
      return;
    }
    const out = await run('media.extract', { bytes: tab.bytes, params: { id: c.id }, fileName: tab.name, password: tab.password });
    const data = out.files?.[0]?.data;
    if (data) setPlaying({ id: c.id, url: URL.createObjectURL(new Blob([data as BlobPart], { type: c.mimeType })), own: true });
  };
  // A document asking to start by itself gets its way only if the person has said so, and never for something on the network.
  useEffect(() => {
    const first = clips.find((c) => c.play.autoplay && !c.url);
    if (allowAuto && first && !playing) void start(first);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clips, allowAuto]);
  const hostOf = (url: string): string => {
    try {
      return new URL(url).hostname;
    } catch {
      return url;
    }
  };
  // Plain http is refused by the app's own rules, apart from this machine in a development build.
  const playable = (c: ClipInfo): boolean => !/x-shockwave-flash|x-flv|x-msvideo|x-ms-wmv|mpegurl|dash\+xml/.test(c.mimeType) && (!c.url || /^(https:|http:\/\/127\.0\.0\.1[:/])/i.test(c.url));
  return (
    <>
      {clips.map((c) => {
        const box = screenBox(view, c.rect);
        const name = c.title ?? c.fileName;
        if (playing?.id === c.id) return <ClipPlayer key={c.id} clip={c} url={playing.url} box={box} onStop={() => setPlaying(null)} />;
        if (!playable(c) || (c.url && streamsOff)) {
          return <div key={c.id} className="clip-note" style={box} role="note">{c.url && streamsOff ? (desktop ? `An administrator has turned off playing clips from the network. This one is at ${hostOf(c.url)}.` : `This clip plays from ${hostOf(c.url)}, which only the desktop app can do.`) : c.url ? `${name} plays from an address that is not secure, so it does not play here.` : `${name} is in a form that cannot be played here. It can be saved with "Save a clip".`}</div>;
        }
        if (asking === c.id && c.url) {
          return (
            <div key={c.id} className="clip-note" style={box} role="alertdialog" aria-label={`Play ${name} from ${hostOf(c.url)}?`}>
              <p>This plays from {hostOf(c.url)}, which will see that you opened it.</p>
              <div className="row"><button className="primary" onClick={() => void start(c)}>Play</button><button onClick={() => setAsking(null)}>Not now</button></div>
            </div>
          );
        }
        return (
          <button key={c.id} className="clip-play" style={box} aria-label={`Play ${name}`} title={`Play ${name}`} onClick={() => {
            if (c.url) setAsking(c.id);
            else void start(c).catch((e: Error) => toast(e.message, 'error'));
          }}><Play size={22} /></button>
        );
      })}
    </>
  );
}

const RULER_UNITS: Record<string, { points: number; every: number; ticks: number }> = {
  in: { points: 72, every: 1, ticks: 4 },
  cm: { points: 72 / 2.54, every: 1, ticks: 2 },
  mm: { points: 72 / 25.4, every: 10, ticks: 2 },
  pt: { points: 1, every: 72, ticks: 2 },
};

/** Rulers along the page's top and left, in a choice of units. Clicking one adds a guide there. */
function Rulers({ view }: { view: Slot['view'] }) {
  const unit = useStore((s) => s.rulerUnit);
  const u = RULER_UNITS[unit];
  const step = u.points * u.every * view.viewport.scale;
  const across = Array.from({ length: Math.floor(view.viewport.width / step) + 1 }, (_, i) => i);
  const down = Array.from({ length: Math.floor(view.viewport.height / step) + 1 }, (_, i) => i);
  const add = (axis: 'x' | 'y', e: React.MouseEvent<HTMLButtonElement>): void => {
    const r = e.currentTarget.getBoundingClientRect();
    const [x, y] = view.viewport.convertToPdfPoint(e.clientX - r.left, e.clientY - r.top);
    set((s) => ({ guides: [...s.guides, { axis, at: axis === 'x' ? x : y }] }));
  };
  const ticks = { backgroundSize: `${step / u.ticks}px ${step / u.ticks}px` };
  const units = Object.keys(RULER_UNITS) as Array<keyof typeof RULER_UNITS>;
  return (
    <>
      <button className="ruler across" style={ticks} title="Click to add a guide" aria-label="Horizontal ruler. Click to add a guide." onClick={(e) => add('x', e)}>{across.map((i) => <span key={i} style={{ left: i * step }}>{i * u.every}</span>)}</button>
      <button className="ruler down" style={ticks} title="Click to add a guide" aria-label="Vertical ruler. Click to add a guide." onClick={(e) => add('y', e)}>{down.map((i) => <span key={i} style={{ top: i * step }}>{i * u.every}</span>)}</button>
      <button className="ruler corner" title="Change the ruler's units" aria-label={`Ruler units: ${unit}. Choose to change them.`} onClick={() => set({ rulerUnit: units[(units.indexOf(unit) + 1) % units.length] as never })}>{unit}</button>
    </>
  );
}

function ReadingOrderBoxes({ page, view, tab }: { page: number; view: Slot['view']; tab: DocTab }) {
  const [entries, setEntries] = useState<Array<{ id: string; order: number; role: string; rect: Rect }>>([]);
  useEffect(() => {
    let live = true;
    void run('a11y.readingOrder', { bytes: tab.bytes, fileName: tab.name, password: tab.password, params: { page } }).then((o) => {
      if (live) setEntries(o.report as typeof entries);
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [page, tab.bytes, tab.name, tab.password]);
  return <>{entries.map((e) => <div key={e.id} className="order-box" style={screenBox(view, e.rect)} title={e.role}><span>{e.order}</span></div>)}</>;
}

export function PageOverlay({ page, slot, tab }: { page: number; slot: Slot; tab: DocTab }) {
  const tool = useStore((s) => s.tool);
  const marks = useStore((s) => s.marks);
  const rulers = useStore((s) => s.rulers);
  const guides = useStore((s) => s.guides);
  const readingOrder = useStore((s) => s.showReadingOrder);
  const color = useStore((s) => (s as unknown as { color?: string }).color) ?? '#d7263d';
  const [text, setText] = useState<{ rect: Rect; box: ReturnType<typeof screenBox>; kind: 'FreeText' | 'Text'; callout?: number[] } | null>(null);
  const view = slot.view;

  const finishDrag = async (a: [number, number], b: [number, number]): Promise<void> => {
    if (!tool) return;
    if (tool.kind === 'pick') {
      if (!big(a, b)) return;
      set({ tool: null });
      tool.onPick({ page, rect: pdfRect(view, a, b) });
      return;
    }
    if (tool.kind === 'field') {
      if (!big(a, b)) return;
      const rect = pdfRect(view, a, b);
      const base = { text: 'Text', date: 'Date', image: 'Image', checkbox: 'Check', radio: 'Radio', combo: 'Dropdown', list: 'List', pushbutton: 'Button', signature: 'Signature' }[tool.type] ?? 'Field';
      const name = await askText('Field name', `${base}${fieldCounter++}`);
      if (!name) return;
      await runCommand('forms.add', { name, type: tool.type, page, rect, options: tool.type === 'combo' || tool.type === 'list' ? ['Choice 1', 'Choice 2'] : undefined }, { quiet: true, label: 'Add field', keepResult: true });
      return;
    }
    if (tool.kind !== 'drag' || !big(a, b)) return;
    const rect = pdfRect(view, a, b);
    switch (tool.type) {
      case 'Square':
      case 'Circle':
        await runCommand('comments.add', { type: tool.type, page, rect, color, author: author() }, { quiet: true, label: tool.type, keepResult: true });
        break;
      case 'Line':
      case 'Arrow': {
        const [x0, y0] = view.viewport.convertToPdfPoint(a[0], a[1]);
        const [x1, y1] = view.viewport.convertToPdfPoint(b[0], b[1]);
        await runCommand('comments.add', { type: 'Line', page, color, author: author(), spec: { line: [x0, y0, x1, y1], endEnding: tool.type === 'Arrow' ? 'OpenArrow' : undefined } }, { quiet: true, label: tool.type, keepResult: true });
        break;
      }
      case 'FreeText':
        setText({ rect, box: screenBox(view, rect), kind: 'FreeText' });
        break;
      case 'Callout': {
        // The drag starts at what is pointed to, and ends where the box goes.
        const [tipX, tipY] = view.viewport.convertToPdfPoint(a[0], a[1]);
        const [atX, atY] = view.viewport.convertToPdfPoint(b[0], b[1]);
        const box = { x0: atX, y0: atY - 44, x1: atX + 170, y1: atY };
        const near = atX > tipX ? box.x0 : box.x1;
        setText({ rect: box, box: screenBox(view, box), kind: 'FreeText', callout: [tipX, tipY, (tipX + near) / 2, atY - 22, near, atY - 22] });
        break;
      }
      case 'Redact':
        await runCommand('redact.mark', { page, rect }, { quiet: true, label: 'Mark for redaction', keepResult: true });
        break;
      case 'Link': {
        const uri = await askText('Link address', 'https://');
        if (uri && uri !== 'https://') await runCommand('comments.add', { type: 'Link', page, rect, uri }, { quiet: true, label: 'Add link', keepResult: true });
        break;
      }
    }
  };

  // What is drawn by dragging lines up with guides.
  const drag = usePointerDrag((a, b) => void finishDrag(a, b), (p) => snapToGuides(view, p));

  // Freehand ink, one stroke per press.
  const [stroke, setStroke] = useState<Array<[number, number]> | null>(null);
  const inkHandlers = {
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
      e.currentTarget.setPointerCapture(e.pointerId);
      const b = e.currentTarget.getBoundingClientRect();
      setStroke([[e.clientX - b.left, e.clientY - b.top]]);
    },
    onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => {
      if (!stroke) return;
      const b = e.currentTarget.getBoundingClientRect();
      setStroke((s) => [...(s ?? []), [e.clientX - b.left, e.clientY - b.top]]);
    },
    onPointerUp: () => {
      if (stroke && stroke.length > 1) {
        const points = stroke.flatMap(([x, y]) => view.viewport.convertToPdfPoint(x, y));
        void runCommand('comments.add', { type: 'Ink', page, color, author: author(), spec: { strokes: [points] } }, { quiet: true, label: 'Ink', keepResult: true });
      }
      setStroke(null);
    },
  };

  // Clicked point lists: polygons, polylines, and to-scale measures.
  const [points, setPoints] = useState<Array<[number, number]>>([]);
  useEffect(() => setPoints([]), [tool]);
  const scale = useStore((s) => (s as unknown as { measureScale?: unknown }).measureScale);
  const finishPoints = async (list: Array<[number, number]>): Promise<void> => {
    setPoints([]);
    if (!tool) return;
    const flat = list.flatMap(([x, y]) => view.viewport.convertToPdfPoint(x, y));
    if (tool.kind === 'measure' && list.length === 2) {
      const r = await runCommand('measure.distance', { page, line: flat, scale }, { quiet: true, label: 'Measure distance', keepResult: true });
      if (r) toast(`Distance: ${(r.report as { label: string }).label}`, 'success');
    } else if (tool.kind === 'polygon' && list.length >= 3) {
      if (tool.type === 'Area' || tool.type === 'Perimeter') {
        const r = await runCommand(tool.type === 'Area' ? 'measure.area' : 'measure.perimeter', { page, points: flat, scale }, { quiet: true, label: `Measure ${tool.type.toLowerCase()}`, keepResult: true });
        if (r) toast(`${tool.type}: ${(r.report as { label: string }).label}`, 'success');
      } else await runCommand('comments.add', { type: tool.type, page, color, author: author(), spec: { vertices: flat } }, { quiet: true, label: tool.type, keepResult: true });
    }
  };

  const onPlace = async (e: React.MouseEvent<HTMLDivElement>): Promise<void> => {
    if (!tool) return;
    const b = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - b.left;
    const y = e.clientY - b.top;
    if (tool.kind === 'measure' || tool.kind === 'polygon') {
      const next = [...points, [x, y] as [number, number]];
      if (tool.kind === 'measure' && next.length === 2) void finishPoints(next);
      else setPoints(next);
      return;
    }
    const [px, py] = view.viewport.convertToPdfPoint(x, y);
    if (tool.kind === 'click' && tool.type === 'Text') {
      const rect = { x0: px, y0: py - 24, x1: px + 24, y1: py };
      setText({ rect, box: { left: x, top: y, width: 240, height: 90 }, kind: 'Text' });
    } else if (tool.kind === 'click' && tool.type === 'File') {
      const [px, py] = view.viewport.convertToPdfPoint(x, y);
      await runCommand('comments.add', { type: 'FileAttachment', page, rect: { x0: px, y0: py - 22, x1: px + 18, y1: py }, author: author(), file: tool.file, fileName: tool.fileName, contents: tool.fileName }, { quiet: true, label: 'Attach a file', keepResult: true });
    } else if (tool.kind === 'click' && tool.type === 'Stamp') {
      const rect = { x0: px - 90, y0: py - 25, x1: px + 90, y1: py + 25 };
      // A dated stamp says who placed it and when, as a dynamic stamp does.
      const spec = tool.image ? { image: tool.image } : tool.dated ? { subtitle: `${author() ?? ''} ${new Date().toLocaleString()}`.trim() } : undefined;
      await runCommand('comments.add', { type: 'Stamp', page, rect, stamp: tool.image ? undefined : (tool.stamp ?? 'Approved'), author: author(), spec }, { quiet: true, label: 'Stamp', keepResult: true });
    } else if (tool.kind === 'sign') {
      const offsetX = px;
      const pageHeight = (await viewerApi.current!.doc()!.getPage(page)).getViewport({ scale: 1 }).height;
      const offsetY = pageHeight - py;
      if (tool.image) await runCommand('edit.stampImage', { image: tool.image, width: 160, anchor: 'top-left', offsetX, offsetY, pages: String(page) }, { quiet: true, label: 'Place signature', keepResult: true });
      else if (tool.text) await runCommand('edit.stampText', { text: tool.text, fontSize: 18, fontFamily: 'Times-Italic', anchor: 'top-left', offsetX, offsetY, pages: String(page), color: [0.05, 0.1, 0.4] }, { quiet: true, label: 'Place signature', keepResult: true });
      set({ tool: null });
    }
  };

  const commitText = async (value: string): Promise<void> => {
    const t = text;
    setText(null);
    if (!t || !value.trim()) return;
    if (t.kind === 'FreeText') await runCommand('comments.add', { type: 'FreeText', page, author: author(), color: [1, 1, 0.8], rect: t.rect, spec: { text: value, fontSize: 12, callout: t.callout } }, { quiet: true, label: t.callout ? 'Callout' : 'Text box', keepResult: true });
    else await runCommand('comments.add', { type: 'Text', page, rect: t.rect, contents: value, author: author(), color: [1, 0.85, 0.2] }, { quiet: true, label: 'Sticky note', keepResult: true });
  };

  const placed = (
    <>
      {marks.filter((m) => m.page === page).map((m, i) => <div key={i} className="pick-mark" style={screenBox(view, m.rect)}>{m.label}</div>)}
      {rulers && <Rulers view={view} />}
      {readingOrder && <ReadingOrderBoxes page={page} view={view} tab={tab} />}
      <Clips page={page} view={view} tab={tab} />
      {guides.map((g) => {
        const [x, y] = view.viewport.convertToViewportPoint(g.axis === 'x' ? g.at : 0, g.axis === 'y' ? g.at : 0);
        return <button key={`${g.axis}${g.at}`} className={`guide ${g.axis}`} style={g.axis === 'x' ? { left: x } : { top: y }} title="Remove this guide" aria-label="Remove this guide" onClick={() => set((s) => ({ guides: s.guides.filter((o) => o !== g) }))} />;
      })}
    </>
  );
  if (tool?.kind === 'edit') return <EditLayer page={page} slot={slot} tab={tab} />;
  if (tool?.kind === 'output') return <OutputLayer page={page} tab={tab} view={slot.view} />;
  if (!tool || tool.kind === 'markup') return placed;

  const dragging = tool.kind === 'drag' || tool.kind === 'pick' || tool.kind === 'field';
  const clicking = tool.kind === 'click' || tool.kind === 'measure' || tool.kind === 'polygon' || tool.kind === 'sign';
  const handlers = dragging ? drag.handlers : tool.kind === 'ink' ? inkHandlers : {};
  const pathOf = (list: Array<[number, number]>): string => list.map(([x, y], i) => `${i ? 'L' : 'M'}${x} ${y}`).join(' ');
  return (
    <>
    {placed}
    <div className={`overlay-active${dragging ? ' cross' : ''}${clicking ? ' place' : ''}`} {...handlers} onClick={clicking && !text ? (e) => void onPlace(e) : undefined} onDoubleClick={tool.kind === 'polygon' ? () => void finishPoints(points) : undefined}>
      {drag.box && <div className="drag-box" style={drag.box} />}
      <svg className="ink-preview">
        {stroke && <path d={pathOf(stroke)} fill="none" stroke={color} strokeWidth={2} />}
        {points.length > 0 && <path d={pathOf(points)} fill="none" stroke={color} strokeWidth={2} strokeDasharray="4 3" />}
        {points.map(([x, y], i) => <circle key={i} cx={x} cy={y} r={3} fill={color} />)}
      </svg>
      {text && (
        <textarea
          className="inline-text"
          autoFocus
          aria-label={text.kind === 'FreeText' ? 'Text box contents' : 'Note text'}
          placeholder={text.kind === 'Text' ? 'Write a note. Click away to finish.' : 'Type here. Click away to finish.'}
          style={text.box}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onBlur={(e) => void commitText(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setText(null);
          }}
        />
      )}
    </div>
    </>
  );
}

interface EditModel {
  blocks: EditBlock[];
  objects: Array<{ id: string; kind: string; rect: Rect; ppi?: number }>;
}

const imageEdits = new Map<string, { tabId: string; page: number; object: string }>();
let listening = false;

/** Opens an image in whichever program handles that kind of file. Each save there comes back into the document. */
async function editInAnotherProgram(tab: DocTab, page: number, object: string): Promise<void> {
  try {
    const out = await run('edit.objectImage', { bytes: tab.bytes, params: { page, id: object }, fileName: tab.name, password: tab.password });
    const file = out.files?.[0];
    if (!file || !desktop) return;
    if (!listening) {
      listening = true;
      desktop.onImageChanged((id, bytes) => {
        const edit = imageEdits.get(id);
        const open = edit && get().tabs.find((t) => t.id === edit.tabId);
        if (!edit || !open || get().active !== edit.tabId) {
          // The document has gone, or is not the one in front, and a change should not land in the wrong place.
          if (edit && !open) {
            imageEdits.delete(id);
            void desktop?.stopImageEdit(id);
          }
          return;
        }
        void runCommand('edit.objectReplaceImage', { page: edit.page, id: edit.object, image: bytes }, { quiet: true, label: 'Edit image', keepResult: true }).then(() => toast('Image updated', 'success'));
      });
    }
    const id = `${tab.id}-${page}-${object}`.replace(/[^\w-]/g, '_').slice(0, 64);
    imageEdits.set(id, { tabId: tab.id, page, object });
    await desktop.editImage(id, file.name, file.data);
    toast('Opened in your image program. Save it there and it updates here.', 'info');
  } catch (e) {
    toast((e as Error).message, 'error');
  }
}

/** Direct editing: text blocks can be rewritten in place, and objects moved or removed. */
function EditLayer({ page, slot, tab }: { page: number; slot: Slot; tab: DocTab }) {
  const [model, setModel] = useState<EditModel | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const moving = useRef<{ id: string; x: number; y: number } | null>(null);
  const [offset, setOffset] = useState<{ dx: number; dy: number } | null>(null);
  const view = slot.view;

  useEffect(() => {
    let live = true;
    void runCommand('edit.model', { page }, { quiet: true, keepResult: true, label: 'Read page' }).then((out) => {
      if (live && out) setModel(out.report as EditModel);
    });
    return () => {
      live = false;
    };
  }, [page, tab.version]);

  useEffect(() => {
    if (!selected) return;
    const onKey = (e: KeyboardEvent): void => {
      if ((e.key === 'Delete' || e.key === 'Backspace') && !(e.target instanceof HTMLTextAreaElement)) {
        void runCommand('edit.objectDelete', { page, id: selected }, { quiet: true, label: 'Delete object', keepResult: true });
        setSelected(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected, page]);

  if (!model) return null;
  const scale = view.viewport.scale;
  return (
    <div className="edit-layer" onClick={() => setSelected(null)}>
      {model.blocks.map((b) => {
        const box = screenBox(view, b.rect);
        if (editing === b.id) {
          const at = model.blocks.indexOf(b);
          return <TextBlockEditor key={b.id} page={page} block={b} next={model.blocks[at + 1]} box={box} scale={scale} tab={tab} onClose={() => setEditing(null)} />;
        }
        return <button key={b.id} className="edit-box text" title={`${b.fontName}, ${b.fontSize.toFixed(1)} pt${b.fontEmbedded ? '' : ' (not embedded)'}`} aria-label={`Edit text: ${b.text.slice(0, 60)}`} style={box} onClick={(e) => { e.stopPropagation(); setEditing(b.id); setSelected(null); }} />;
      })}
      {model.objects.filter((o) => o.kind !== 'path').map((o) => {
        const box = screenBox(view, o.rect);
        const shifted = selected === o.id && offset ? { ...box, left: box.left + offset.dx, top: box.top + offset.dy } : box;
        return (
          <div
            key={o.id}
            role="button"
            tabIndex={0}
            aria-label={`${o.kind} object. Drag to move, Delete to remove.`}
            title={o.ppi ? `${o.kind}, ${Math.round(o.ppi)} ppi. Drag to move, Delete to remove.` : `${o.kind}. Drag to move, Delete to remove.`}
            className={`edit-box object${selected === o.id ? ' selected' : ''}`}
            style={shifted}
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => {
              e.stopPropagation();
              e.currentTarget.setPointerCapture(e.pointerId);
              setSelected(o.id);
              moving.current = { id: o.id, x: e.clientX, y: e.clientY };
            }}
            onPointerMove={(e) => {
              if (moving.current) setOffset({ dx: e.clientX - moving.current.x, dy: e.clientY - moving.current.y });
            }}
            onPointerUp={(e) => {
              const m = moving.current;
              moving.current = null;
              let dx = m ? e.clientX - m.x : 0;
              let dy = m ? e.clientY - m.y : 0;
              setOffset(null);
              // Its top left corner lands on a guide, if one is close.
              const corner = view.viewport.convertToViewportPoint(o.rect.x0, o.rect.y1) as [number, number];
              const landed = snapToGuides(view, [corner[0] + dx, corner[1] + dy]);
              dx = landed[0] - corner[0];
              dy = landed[1] - corner[1];
              if (m && (Math.abs(dx) > 2 || Math.abs(dy) > 2)) void runCommand('edit.objectMove', { page, id: o.id, dx: dx / scale, dy: -dy / scale }, { quiet: true, label: 'Move object', keepResult: true });
            }}
          />
        );
      })}
      {desktop && (() => {
        const chosen = model.objects.find((o) => o.id === selected && o.kind === 'image');
        if (!chosen || offset) return null;
        const box = screenBox(view, chosen.rect);
        return <button className="edit-chip" style={{ left: box.left, top: box.top + box.height + 4 }} onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); void editInAnotherProgram(tab, page, chosen.id); }}>Edit in another program</button>;
      })()}
    </div>
  );
}

