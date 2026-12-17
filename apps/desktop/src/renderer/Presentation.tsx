// Full screen, a page at a time, with the transitions the document asks for and timed advance.
import { useCallback, useEffect, useRef, useState } from 'react';
import { PDF_OPTIONS, pdfjs, run } from './engine';
import { DocTab, set } from './store';

interface Transition {
  style?: string;
  duration?: number;
  autoAdvance?: number;
  /** H or V, for Split and Blinds. */
  dimension?: string;
  /** I or O: inward or outward, for Split, Box and Fly. */
  motion?: string;
  /** Degrees counterclockwise from left to right, for Wipe, Glitter, Fly, Cover, Uncover and Push. */
  direction?: number;
}

/** Where something coming from the given direction starts. */
function offsetFor(direction: number): string {
  switch (direction) {
    case 90:
      return 'translate(0, 100%)';
    case 180:
      return 'translate(100%, 0)';
    case 270:
      return 'translate(0, -100%)';
    case 315:
      return 'translate(-100%, -100%)';
    default:
      return 'translate(-100%, 0)';
  }
}

/** Horizontal or vertical stripes, each grown to a share of its own width. */
function stripes(vertical: boolean, share: number): string {
  const count = 8;
  const points: string[] = [];
  for (let i = 0; i < count; i++) {
    const a = (i / count) * 100;
    const b = a + (share / count) * 100;
    if (vertical) points.push(`${a}% 0%`, `${b}% 0%`, `${b}% 100%`, `${a}% 100%`, `${a}% 0%`);
    else points.push(`0% ${a}%`, `100% ${a}%`, `100% ${b}%`, `0% ${b}%`, `0% ${a}%`);
  }
  return `polygon(evenodd, ${points.join(', ')})`;
}

/** Blocks of the new page replace the old one in random order, or in a random sweep across it. */
function blockReveal(incoming: HTMLCanvasElement, outgoing: HTMLCanvasElement, ms: number, sweep: number | null): Promise<void> {
  return new Promise((done) => {
    const layer = document.createElement('canvas');
    layer.width = incoming.width;
    layer.height = incoming.height;
    layer.style.cssText = incoming.style.cssText;
    layer.className = incoming.className;
    const g = layer.getContext('2d')!;
    g.drawImage(outgoing, 0, 0, layer.width, layer.height);
    incoming.parentElement!.appendChild(layer);
    const size = Math.max(8, Math.round(Math.max(layer.width, layer.height) / 48));
    const blocks: Array<{ x: number; y: number; order: number }> = [];
    for (let y = 0; y < layer.height; y += size) {
      for (let x = 0; x < layer.width; x += size) {
        const along = sweep === null ? 0 : sweep === 90 ? 1 - y / layer.height : sweep === 270 ? y / layer.height : sweep === 315 ? (x / layer.width + y / layer.height) / 2 : x / layer.width;
        blocks.push({ x, y, order: sweep === null ? Math.random() : along * 0.7 + Math.random() * 0.3 });
      }
    }
    blocks.sort((a, b) => a.order - b.order);
    const started = performance.now();
    let shown = 0;
    const frame = (now: number): void => {
      const want = Math.min(blocks.length, Math.ceil((blocks.length * (now - started)) / ms));
      for (; shown < want; shown++) {
        const b = blocks[shown];
        g.drawImage(incoming, b.x, b.y, size, size, b.x, b.y, size, size);
      }
      if (shown < blocks.length && document.contains(layer)) requestAnimationFrame(frame);
      else {
        layer.remove();
        done();
      }
    };
    requestAnimationFrame(frame);
  });
}

/** Moves from one page to the next as PDF's page transitions describe, for all twelve styles. */
function playTransition(t: Transition, incoming: HTMLCanvasElement, outgoing: HTMLCanvasElement): Promise<unknown> {
  const options: KeyframeAnimationOptions = { duration: (t.duration ?? 1) * 1000, easing: 'ease-in-out', fill: 'both' };
  const vertical = t.dimension === 'V';
  const inward = t.motion !== 'O';
  const di = t.direction ?? 0;
  const animate = (el: HTMLElement, frames: Keyframe[]): Promise<unknown> => el.animate(frames, options).finished;
  // What goes away has to be on top of what stays.
  const raise = (el: HTMLElement): void => {
    el.style.zIndex = '2';
  };
  switch (t.style) {
    case 'Split':
      if (inward) {
        raise(outgoing);
        return animate(outgoing, [{ clipPath: 'inset(0 0 0 0)' }, { clipPath: vertical ? 'inset(0 50% 0 50%)' : 'inset(50% 0 50% 0)' }]);
      }
      return animate(incoming, [{ clipPath: vertical ? 'inset(0 50% 0 50%)' : 'inset(50% 0 50% 0)' }, { clipPath: 'inset(0 0 0 0)' }]);
    case 'Blinds':
      return animate(incoming, [{ clipPath: stripes(vertical, 0) }, { clipPath: stripes(vertical, 1) }]);
    case 'Box':
      if (inward) {
        raise(outgoing);
        return animate(outgoing, [{ clipPath: 'inset(0 0 0 0)' }, { clipPath: 'inset(50% 50% 50% 50%)' }]);
      }
      return animate(incoming, [{ clipPath: 'inset(50% 50% 50% 50%)' }, { clipPath: 'inset(0 0 0 0)' }]);
    case 'Wipe': {
      const from = di === 90 ? 'inset(100% 0 0 0)' : di === 180 ? 'inset(0 0 0 100%)' : di === 270 ? 'inset(0 0 100% 0)' : 'inset(0 100% 0 0)';
      return animate(incoming, [{ clipPath: from }, { clipPath: 'inset(0 0 0 0)' }]);
    }
    case 'Dissolve':
      return blockReveal(incoming, outgoing, options.duration as number, null);
    case 'Glitter':
      return blockReveal(incoming, outgoing, options.duration as number, di);
    case 'Fly':
      if (inward) return animate(incoming, [{ transform: `${offsetFor(di)} scale(0.5)`, opacity: 0.6 }, { transform: 'translate(0, 0) scale(1)', opacity: 1 }]);
      raise(outgoing);
      return animate(outgoing, [{ transform: 'translate(0, 0) scale(1)', opacity: 1 }, { transform: `${offsetFor((di + 180) % 360)} scale(0.5)`, opacity: 0.6 }]);
    case 'Push':
      return Promise.all([animate(incoming, [{ transform: offsetFor(di) }, { transform: 'translate(0, 0)' }]), animate(outgoing, [{ transform: 'translate(0, 0)' }, { transform: offsetFor((di + 180) % 360) }])]);
    case 'Cover':
      return animate(incoming, [{ transform: offsetFor(di) }, { transform: 'translate(0, 0)' }]);
    case 'Uncover':
      raise(outgoing);
      return animate(outgoing, [{ transform: 'translate(0, 0)' }, { transform: offsetFor((di + 180) % 360) }]);
    case 'Fade':
      return animate(incoming, [{ opacity: 0 }, { opacity: 1 }]);
    default:
      return Promise.resolve();
  }
}

/** Draws a page to fill the screen, and hands back a finished canvas. */
async function draw(doc: pdfjs.PDFDocumentProxy, page: number): Promise<HTMLCanvasElement> {
  const p = await doc.getPage(page);
  const base = p.getViewport({ scale: 1 });
  const scale = Math.min(window.innerWidth / base.width, window.innerHeight / base.height) * Math.min(window.devicePixelRatio || 1, 2);
  const viewport = p.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  await p.render({ canvas, canvasContext: canvas.getContext('2d')!, viewport }).promise;
  canvas.style.maxWidth = '100vw';
  canvas.style.maxHeight = '100vh';
  return canvas;
}

export function Presentation({ tab }: { tab: DocTab }) {
  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState(tab.page || 1);
  const [doc, setDoc] = useState<pdfjs.PDFDocumentProxy | null>(null);
  const [transitions, setTransitions] = useState<Transition[]>([]);
  const previous = useRef(0);
  const close = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen();
    set({ presenting: false });
  }, []);

  useEffect(() => {
    const task = pdfjs.getDocument({ ...PDF_OPTIONS, data: new Uint8Array(tab.bytes), password: tab.password });
    void task.promise.then(setDoc, close);
    void run('pages.transitions', { bytes: tab.bytes, fileName: tab.name, password: tab.password }).then((o) => setTransitions(o.report as Transition[]), () => undefined);
    void root.current?.requestFullscreen().catch(() => undefined);
    const left = (): void => {
      if (!document.fullscreenElement) set({ presenting: false });
    };
    document.addEventListener('fullscreenchange', left);
    return () => {
      document.removeEventListener('fullscreenchange', left);
      void task.destroy();
    };
  }, [close, tab.bytes, tab.name, tab.password]);

  useEffect(() => {
    if (!doc) return;
    let stopped = false;
    void draw(doc, page).then((canvas) => {
      if (stopped || !stage.current) return;
      const t = transitions[page - 1];
      const forward = page >= previous.current;
      previous.current = page;
      canvas.className = 'slide-in';
      const old = [...stage.current.children] as HTMLCanvasElement[];
      stage.current.appendChild(canvas);
      const finish = (): void => old.forEach((c) => c.remove());
      const leaving = old[old.length - 1];
      // Going back, a page simply appears: the transition belongs to arriving at a page in order.
      if (t?.style && t.style !== 'R' && forward && leaving) void playTransition(t, canvas, leaving).then(finish, finish);
      else finish();
    }, () => undefined);
    return () => {
      stopped = true;
    };
  }, [doc, page, transitions]);

  const count = doc?.numPages ?? 1;
  const next = useCallback(() => setPage((p) => Math.min(p + 1, count)), [count]);
  const back = useCallback(() => setPage((p) => Math.max(p - 1, 1)), []);

  // A page can ask to move on by itself after some seconds.
  useEffect(() => {
    const after = transitions[page - 1]?.autoAdvance;
    if (!after || page >= count) return;
    const timer = setTimeout(next, after * 1000);
    return () => clearTimeout(timer);
  }, [count, next, page, transitions]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (['ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter'].includes(e.key)) next();
      else if (['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace'].includes(e.key)) back();
      else if (e.key === 'Home') setPage(1);
      else if (e.key === 'End') setPage(count);
      else if (e.key === 'Escape') close();
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [back, close, count, next]);

  return (
    <div className="presentation" ref={root} role="dialog" aria-label={`Presenting ${tab.name}`} onClick={next} onContextMenu={(e) => {
      e.preventDefault();
      back();
    }}>
      <div className="presentation-stage" ref={stage} aria-live="polite" />
      <p className="presentation-page">{page} / {count}</p>
    </div>
  );
}
