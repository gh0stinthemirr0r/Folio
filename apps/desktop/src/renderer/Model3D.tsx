// 3D models in the document: a list of them, and a view of a U3D or PRC model that opens the way its PDF says (the view it opens with:
// its camera, which parts show, the configuration, how it is drawn and lit), offers the PDF's other views by name, turns any way, zooms
// and pans, shows its faces solid, as a wire frame or with their outlines, with the colors at their corners, draws the model's own
// lines and points, gives its size, area and volume, and measures the straight distance between points picked on its surface. The
// model is read in the engine's thread; the view draws it with WebGL, through the same camera the engine measures with.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Move3d, Ruler, RotateCcw, X } from 'lucide-react';
import { clipMatrix, distance3d, drawModeOf, featureEdges, hitModel, litBy, orbitCamera, panCamera, projectPoint, rayAt, summarize3d, unpackGeometry, zoomCamera, zoomOf, type Camera3d, type DrawMode, type Geometry3d } from '@folio/core';
import { run } from './engine';
import type { DocTab } from './store';
import { t } from './i18n';

const inTab = (tab: DocTab, params: Record<string, unknown> = {}): { bytes: Uint8Array; fileName: string; password?: string; params: Record<string, unknown> } => ({ bytes: tab.bytes, fileName: tab.name, password: tab.password, params });

interface ListedModel {
  id: string;
  pageIndex: number;
  format: string;
  fileName?: string;
  title?: string;
  size: number;
  views: string[];
  defaultView?: string;
}

const nameOf = (m: ListedModel): string => m.title ?? m.fileName ?? `${m.format} model`;

/** The 3D models in the document, each with a way to look at it. */
export function Models3D({ tab }: { tab?: DocTab }) {
  const [models, setModels] = useState<ListedModel[]>([]);
  const [open, setOpen] = useState<ListedModel | null>(null);
  const bytes = tab?.bytes;
  useEffect(() => {
    if (!tab) return;
    let live = true;
    void run('media.list3d', inTab(tab)).then((o) => {
      if (live) setModels((o.report as ListedModel[]) ?? []);
    }).catch(() => undefined);
    return () => {
      live = false;
    };
  }, [bytes]);
  if (!tab || !models.length) return null;
  return (
    <section data-testid="models-3d">
      <h3>{t('3D models')}</h3>
      <ul className="plain">
        {models.map((m) => (
          <li key={m.id} className="row">
            <span className="grow">{nameOf(m)}, {t('page')} {m.pageIndex + 1}</span>
            {m.format === 'U3D' || m.format === 'PRC' ? (
              <button onClick={() => setOpen(m)} aria-label={`${t('View in 3D')}: ${nameOf(m)}`}><Box size={15} /> {t('View in 3D')}</button>
            ) : (
              <small className="hint">{t('Shown as its picture')}</small>
            )}
          </li>
        ))}
      </ul>
      {open && <ModelViewer tab={tab} model={open} onClose={() => setOpen(null)} />}
    </section>
  );
}

const DEFAULT_COLOR = [0.72, 0.75, 0.8, 1];
const DEFAULT_BACKGROUND: [number, number, number] = [0.97, 0.97, 0.98];
const INK = [0.2, 0.2, 0.25, 1];

/** The model's own lines (segment ends) or points, with the color of each end. */
function wiresOf(list: Geometry3d['lines']): { positions: Float32Array; colors: Float32Array } {
  const count = (list ?? []).reduce((n, l) => n + l.positions.length / 3, 0);
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 4);
  let at = 0;
  for (const l of list ?? []) {
    positions.set(l.positions, at * 3);
    const c = l.color ? [l.color[0], l.color[1], l.color[2], 1] : INK;
    for (let i = 0; i < l.positions.length / 3; i++) colors.set(c, (at + i) * 4);
    at += l.positions.length / 3;
  }
  return { positions, colors };
}

interface Triangles {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
}

/** Faces as separate triangles, each with its own normal so that it reads flat, opaque ones apart from those a material or a view makes
 * see-through; and the edges once each for the wire frame. */
function buffersOf(g: Geometry3d): { opaque: Triangles; clear: Triangles; edges: Float32Array } {
  const alphaOf = (m: Geometry3d['meshes'][number]): number => Math.max(0, Math.min(1, (m.opacity ?? 1) * (m.color?.[3] ?? 1)));
  const make = (meshes: Geometry3d['meshes']): Triangles => {
    const count = meshes.reduce((n, m) => n + m.faces.length, 0);
    const out: Triangles = { positions: new Float32Array(count * 3), normals: new Float32Array(count * 3), colors: new Float32Array(count * 4) };
    let at = 0;
    for (const m of meshes) {
      const p = m.positions;
      const alpha = alphaOf(m);
      for (let f = 0; f < m.faces.length; f += 3) {
        const corners = [m.faces[f], m.faces[f + 1], m.faces[f + 2]];
        const [a, b, c] = corners.map((i) => [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]]);
        const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        const len = Math.hypot(n[0], n[1], n[2]) || 1;
        for (let k = 0; k < 3; k++) {
          out.positions.set([a, b, c][k], at * 3);
          out.normals.set([n[0] / len, n[1] / len, n[2] / len], at * 3);
          const cc = m.cornerColors;
          const rgb = cc ? [cc[(f + k) * 4], cc[(f + k) * 4 + 1], cc[(f + k) * 4 + 2]] : m.color ? [m.color[0], m.color[1], m.color[2]] : DEFAULT_COLOR;
          out.colors.set([rgb[0], rgb[1], rgb[2], alpha], at * 4);
          at++;
        }
      }
    }
    return out;
  };
  const edgeList: number[] = [];
  for (const m of g.meshes) {
    const p = m.positions;
    const seen = new Set<string>();
    for (let f = 0; f < m.faces.length; f += 3) {
      for (let k = 0; k < 3; k++) {
        const i = m.faces[f + k];
        const j = m.faces[f + ((k + 1) % 3)];
        const key = i < j ? `${i},${j}` : `${j},${i}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edgeList.push(p[i * 3], p[i * 3 + 1], p[i * 3 + 2], p[j * 3], p[j * 3 + 1], p[j * 3 + 2]);
      }
    }
  }
  return { opaque: make(g.meshes.filter((m) => alphaOf(m) >= 1)), clear: make(g.meshes.filter((m) => alphaOf(m) < 1)), edges: Float32Array.from(edgeList) };
}

const VERTEX = `
attribute vec3 aPos;
attribute vec3 aNor;
attribute vec4 aCol;
uniform mat4 uMvp;
uniform vec3 uBack;
uniform float uLit;
varying vec4 vCol;
varying float vLight;
void main() {
  gl_Position = uMvp * vec4(aPos, 1.0);
  gl_PointSize = 5.0;
  vLight = uLit > 0.5 ? 0.3 + 0.7 * abs(dot(aNor, uBack)) : 1.0;
  vCol = aCol;
}`;
const FRAGMENT = `
precision mediump float;
varying vec4 vCol;
varying float vLight;
uniform float uLine;
void main() {
  // 0: lit faces; 1: the wire frame's edges and outlines; 2: the model's own lines and points, in their colors.
  gl_FragColor = uLine > 1.5 ? vec4(vCol.rgb, 1.0) : uLine > 0.5 ? vec4(0.12, 0.15, 0.2, 1.0) : vec4(vCol.rgb * vLight, vCol.a);
}`;

const MODES: Array<{ mode: DrawMode; label: string }> = [
  { mode: 'solid', label: 'Solid' },
  { mode: 'wire', label: 'Wire frame' },
  { mode: 'both', label: 'Solid with edges' },
  { mode: 'outline', label: 'Solid with outlines' },
];

function ModelViewer({ tab, model, onClose }: { tab: DocTab; model: ListedModel; onClose: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [geometry, setGeometry] = useState<Geometry3d | null>(null);
  const [error, setError] = useState('');
  const [camera, setCamera] = useState<Camera3d | null>(null);
  const [home, setHome] = useState<Camera3d | null>(null);
  const [mode, setMode] = useState<DrawMode>('solid');
  const [measuring, setMeasuring] = useState(false);
  const [picked, setPicked] = useState<Array<[number, number, number]>>([]);
  const [size, setSize] = useState({ w: 800, h: 520 });
  const [viewName, setViewName] = useState<string | undefined>(undefined);
  const [configuration, setConfiguration] = useState<string | undefined>(undefined);
  /** The view whose camera the window took last: a new view brings its camera, another configuration keeps the one turned to. */
  const cameraOf = useRef<string | null>(null);
  const gl = useRef<{ ctx: WebGLRenderingContext; program: WebGLProgram; buffers: Record<string, WebGLBuffer>; counts: { opaque: number; clear: number; edges: number; outlines: number; wires: number; dots: number } } | null>(null);
  const drag = useRef<{ x: number; y: number; moved: boolean; pan: boolean } | null>(null);

  useEffect(() => {
    let live = true;
    const params: Record<string, unknown> = { id: model.id };
    if (viewName !== undefined) params.view = viewName;
    if (configuration !== undefined) params.configuration = configuration;
    void run('media.geometry3d', inTab(tab, params))
      .then((o) => {
        if (!live) return;
        const g = unpackGeometry(o.files![0].data);
        const p = g.presentation;
        setGeometry(g);
        setPicked([]);
        if (p && cameraOf.current !== (p.view ?? '')) {
          cameraOf.current = p.view ?? '';
          setCamera(p.camera);
          setHome(p.camera);
          setMode(drawModeOf(p.renderMode));
        }
      })
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [model.id, viewName, configuration]);

  const summary = useMemo(() => (geometry ? summarize3d(geometry) : null), [geometry]);
  const presentation = geometry?.presentation;
  const background = presentation?.background ?? DEFAULT_BACKGROUND;

  // The canvas follows its box, at the screen's own resolution.
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const fit = (): void => {
      const r = el.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      setSize({ w: Math.max(1, Math.round(r.width * dpr)), h: Math.max(1, Math.round(r.height * dpr)) });
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [geometry]);

  // WebGL, once the model is read.
  useEffect(() => {
    const el = canvas.current;
    if (!el || !geometry) return;
    const ctx = el.getContext('webgl', { antialias: true, preserveDrawingBuffer: true });
    if (!ctx) {
      setError(t('This computer cannot draw 3D here.'));
      return;
    }
    const shader = (type: number, source: string): WebGLShader => {
      const s = ctx.createShader(type)!;
      ctx.shaderSource(s, source);
      ctx.compileShader(s);
      return s;
    };
    const program = ctx.createProgram()!;
    ctx.attachShader(program, shader(ctx.VERTEX_SHADER, VERTEX));
    ctx.attachShader(program, shader(ctx.FRAGMENT_SHADER, FRAGMENT));
    ctx.linkProgram(program);
    const data = buffersOf(geometry);
    const outlines = featureEdges(geometry, geometry.presentation?.crease);
    const buffer = (array: Float32Array): WebGLBuffer => {
      const b = ctx.createBuffer()!;
      ctx.bindBuffer(ctx.ARRAY_BUFFER, b);
      ctx.bufferData(ctx.ARRAY_BUFFER, array, ctx.STATIC_DRAW);
      return b;
    };
    const wires = wiresOf(geometry.lines);
    const dots = wiresOf(geometry.points);
    gl.current = {
      ctx,
      program,
      buffers: {
        positions: buffer(data.opaque.positions),
        normals: buffer(data.opaque.normals),
        colors: buffer(data.opaque.colors),
        clearPositions: buffer(data.clear.positions),
        clearNormals: buffer(data.clear.normals),
        clearColors: buffer(data.clear.colors),
        edges: buffer(data.edges),
        outlines: buffer(outlines),
        wires: buffer(wires.positions),
        wireColors: buffer(wires.colors),
        dots: buffer(dots.positions),
        dotColors: buffer(dots.colors),
      },
      counts: { opaque: data.opaque.positions.length / 3, clear: data.clear.positions.length / 3, edges: data.edges.length / 3, outlines: outlines.length / 3, wires: wires.positions.length / 3, dots: dots.positions.length / 3 },
    };
    return () => {
      for (const b of Object.values(gl.current?.buffers ?? {})) ctx.deleteBuffer(b);
      ctx.deleteProgram(program);
      gl.current = null;
    };
  }, [geometry]);

  // Draws whenever the camera, the mode or the size changes.
  useEffect(() => {
    const g = gl.current;
    const el = canvas.current;
    if (!g || !el || !geometry || !camera) return;
    el.width = size.w;
    el.height = size.h;
    const { ctx, program, buffers, counts } = g;
    ctx.viewport(0, 0, size.w, size.h);
    ctx.clearColor(background[0], background[1], background[2], 1);
    ctx.clear(ctx.COLOR_BUFFER_BIT | ctx.DEPTH_BUFFER_BIT);
    ctx.enable(ctx.DEPTH_TEST);
    ctx.depthMask(true);
    ctx.disable(ctx.BLEND);
    ctx.useProgram(program);
    ctx.uniformMatrix4fv(ctx.getUniformLocation(program, 'uMvp'), false, clipMatrix(camera, size.w, size.h, geometry));
    ctx.uniform3f(ctx.getUniformLocation(program, 'uBack'), -camera.forward[0], -camera.forward[1], -camera.forward[2]);
    ctx.uniform1f(ctx.getUniformLocation(program, 'uLit'), litBy(presentation?.lighting) ? 1 : 0);
    const attribute = (name: string, b: WebGLBuffer | null, size_: number, constant?: number[]): void => {
      const loc = ctx.getAttribLocation(program, name);
      if (loc < 0) return;
      if (b) {
        ctx.bindBuffer(ctx.ARRAY_BUFFER, b);
        ctx.enableVertexAttribArray(loc);
        ctx.vertexAttribPointer(loc, size_, ctx.FLOAT, false, 0, 0);
      } else {
        ctx.disableVertexAttribArray(loc);
        if (constant) ctx.vertexAttrib4f(loc, constant[0], constant[1], constant[2], constant[3] ?? 1);
      }
    };
    const line = ctx.getUniformLocation(program, 'uLine');
    if (mode !== 'wire' && counts.opaque) {
      ctx.enable(ctx.POLYGON_OFFSET_FILL);
      ctx.polygonOffset(1, 1);
      ctx.uniform1f(line, 0);
      attribute('aPos', buffers.positions, 3);
      attribute('aNor', buffers.normals, 3);
      attribute('aCol', buffers.colors, 4);
      ctx.drawArrays(ctx.TRIANGLES, 0, counts.opaque);
      ctx.disable(ctx.POLYGON_OFFSET_FILL);
    }
    const edgeSet = mode === 'wire' || mode === 'both' ? { buffer: buffers.edges, count: counts.edges } : mode === 'outline' ? { buffer: buffers.outlines, count: counts.outlines } : null;
    if (edgeSet?.count) {
      ctx.uniform1f(line, 1);
      attribute('aPos', edgeSet.buffer, 3);
      attribute('aNor', null, 3, [0, 0, 1, 0]);
      attribute('aCol', null, 4, [0, 0, 0, 1]);
      ctx.drawArrays(ctx.LINES, 0, edgeSet.count);
    }
    // The model's own lines and points show in every mode.
    ctx.uniform1f(line, 2);
    attribute('aNor', null, 3, [0, 0, 1, 0]);
    if (counts.wires) {
      attribute('aPos', buffers.wires, 3);
      attribute('aCol', buffers.wireColors, 4);
      ctx.drawArrays(ctx.LINES, 0, counts.wires);
    }
    if (counts.dots) {
      attribute('aPos', buffers.dots, 3);
      attribute('aCol', buffers.dotColors, 4);
      ctx.drawArrays(ctx.POINTS, 0, counts.dots);
    }
    // Faces that are not opaque last, over everything, without hiding what is behind them.
    if (mode !== 'wire' && counts.clear) {
      ctx.enable(ctx.BLEND);
      ctx.blendFunc(ctx.SRC_ALPHA, ctx.ONE_MINUS_SRC_ALPHA);
      ctx.depthMask(false);
      ctx.uniform1f(line, 0);
      attribute('aPos', buffers.clearPositions, 3);
      attribute('aNor', buffers.clearNormals, 3);
      attribute('aCol', buffers.clearColors, 4);
      ctx.drawArrays(ctx.TRIANGLES, 0, counts.clear);
      ctx.depthMask(true);
      ctx.disable(ctx.BLEND);
    }
  }, [camera, mode, size, geometry]);

  // Where a point of the model falls on the canvas, in page pixels.
  const toScreen = (p: [number, number, number]): { x: number; y: number } | null => {
    if (!camera) return null;
    const q = projectPoint(camera, size.w, size.h, p);
    const dpr = window.devicePixelRatio || 1;
    return q ? { x: q.x / dpr, y: q.y / dpr } : null;
  };

  /** The point under a click, through the same ray the engine's measuring uses. */
  const pick = (clientX: number, clientY: number): void => {
    const el = canvas.current;
    if (!el || !geometry || !camera) return;
    const r = el.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const ray = rayAt(geometry, camera, size.w, size.h, (clientX - r.left) * dpr, (clientY - r.top) * dpr);
    const hit = hitModel(geometry, ray.from, ray.dir);
    if (!hit) return;
    setPicked((old) => (old.length >= 2 ? [hit.point] : [...old, hit.point]));
  };

  /** Zooming by a factor, within reach of the view's own camera. */
  const zoomBy = (c: Camera3d, factor: number): Camera3d => {
    const next = zoomCamera(c, factor);
    const z = home ? zoomOf(next, home) : 1;
    return z < 0.05 || z > 200 ? c : next;
  };

  const measure = picked.length === 2 && geometry ? distance3d(picked[0], picked[1], geometry.unitsScale) : null;
  const n = (v: number): string => (Math.abs(v) >= 1000 || Math.abs(v) < 0.001 ? v.toExponential(4) : v.toPrecision(5));
  const screenPoints = picked.map(toScreen);
  const views = presentation?.views ?? model.views;

  return (
    <div className="scrim" onClick={onClose}>
      <div className="dialog model3d" role="dialog" aria-modal="true" aria-label={`${t('3D model')}: ${nameOf(model)}`} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => {
        const tag = (e.target as HTMLElement).tagName;
        if (e.key === 'Escape') onClose();
        else if (camera && tag !== 'INPUT' && tag !== 'SELECT') {
          const turns: Record<string, [number, number]> = { ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, 10], ArrowDown: [0, -10] };
          const zooms: Record<string, number> = { '+': 1.2, '=': 1.2, '-': 1 / 1.2 };
          if (turns[e.key]) {
            e.preventDefault();
            setCamera(orbitCamera(camera, turns[e.key][0], turns[e.key][1]));
          } else if (zooms[e.key]) {
            e.preventDefault();
            setCamera(zoomBy(camera, zooms[e.key]));
          }
        }
      }}>
        <div className="row">
          <h2 className="grow">{nameOf(model)}</h2>
          <button onClick={onClose} aria-label={t('Close')}><X size={16} /></button>
        </div>
        <div className="row model3d-tools" role="toolbar" aria-label={t('3D view')}>
          {MODES.map((m) => (
            <button key={m.mode} aria-pressed={mode === m.mode} onClick={() => setMode(m.mode)}>{t(m.label)}</button>
          ))}
          <button aria-pressed={measuring} data-testid="model3d-measure" onClick={() => {
            setMeasuring(!measuring);
            setPicked([]);
          }}><Ruler size={15} /> {t('Measure distance')}</button>
          <button onClick={() => home && setCamera(home)}><RotateCcw size={15} /> {t('Reset view')}</button>
          {views.length > 0 && (
            <label>
              {t('View')}{' '}
              <select data-testid="model3d-view" value={presentation?.view ?? ''} onChange={(e) => {
                setViewName(e.target.value);
                setConfiguration(undefined);
              }}>
                {!presentation?.view && <option value="">{t('As the model is')}</option>}
                {views.map((v) => (
                  <option key={v} value={v}>{v}</option>
                ))}
              </select>
            </label>
          )}
          {geometry?.configurations && geometry.configurations.length > 1 && (
            <label>
              {t('Configuration')}{' '}
              <select data-testid="model3d-configuration" value={geometry.configuration} onChange={(e) => setConfiguration(e.target.value)}>
                {geometry.configurations.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </label>
          )}
        </div>
        <div className="model3d-body">
          <div className="model3d-stage">
            {error ? <p className="hint" role="alert">{error}</p> : !geometry ? <p className="hint">{t('Reading the model')}…</p> : null}
            <canvas
              ref={canvas}
              data-testid="model3d-canvas"
              data-background={background.map((c) => Math.round(c * 255)).join(',')}
              role="img"
              tabIndex={0}
              aria-label={summary ? `${nameOf(model)}: ${summary.faces} ${t('faces')}. ${t('Drag to turn it, scroll to zoom, drag with the right button or Shift to move it.')}` : t('3D model')}
              style={{ cursor: measuring ? 'crosshair' : drag.current ? 'grabbing' : 'grab' }}
              onContextMenu={(e) => e.preventDefault()}
              onPointerDown={(e) => {
                (e.target as HTMLElement).setPointerCapture(e.pointerId);
                drag.current = { x: e.clientX, y: e.clientY, moved: false, pan: e.button === 2 || e.shiftKey };
              }}
              onPointerMove={(e) => {
                const d = drag.current;
                if (!d) return;
                const dx = e.clientX - d.x;
                const dy = e.clientY - d.y;
                if (Math.abs(dx) + Math.abs(dy) < 3 && !d.moved) return;
                d.moved = true;
                d.x = e.clientX;
                d.y = e.clientY;
                const dpr = window.devicePixelRatio || 1;
                setCamera((c) => (!c ? c : d.pan ? panCamera(c, dx * dpr, dy * dpr, size.w, size.h) : orbitCamera(c, dx * 0.5, dy * 0.5)));
              }}
              onPointerUp={(e) => {
                const d = drag.current;
                drag.current = null;
                if (d && !d.moved && measuring && e.button === 0) pick(e.clientX, e.clientY);
              }}
              onWheel={(e) => setCamera((c) => (c ? zoomBy(c, Math.exp(-e.deltaY * 0.0015)) : c))}
            />
            {screenPoints.length > 0 && (
              <svg className="model3d-marks" aria-hidden="true">
                {screenPoints.length === 2 && screenPoints[0] && screenPoints[1] && <line x1={screenPoints[0].x} y1={screenPoints[0].y} x2={screenPoints[1].x} y2={screenPoints[1].y} />}
                {screenPoints.map((p, i) => p && <circle key={i} cx={p.x} cy={p.y} r={5} />)}
              </svg>
            )}
          </div>
          {summary && (
            <div className="model3d-side">
              <dl className="model3d-info" data-testid="model3d-info">
                <dt>{t('Faces')}</dt>
                <dd>{summary.faces}</dd>
                {summary.segments > 0 && (
                  <>
                    <dt>{t('Lines')}</dt>
                    <dd>{summary.segments}</dd>
                  </>
                )}
                {summary.points > 0 && (
                  <>
                    <dt>{t('Points')}</dt>
                    <dd>{summary.points}</dd>
                  </>
                )}
                <dt>{t('Size')}</dt>
                <dd>{summary.size ? summary.size.map(n).join(' × ') : '—'}</dd>
                <dt>{t('Surface area')}</dt>
                <dd>{n(summary.area)}</dd>
                <dt>{t('Volume')}</dt>
                <dd>{summary.volume === undefined ? t('Not closed') : n(summary.volume)}</dd>
                {summary.unitsScale && (
                  <>
                    <dt>{t('One unit')}</dt>
                    <dd>{n(summary.unitsScale)} m</dd>
                  </>
                )}
              </dl>
              {/* Shapes that may be missing are said where they show; what was read past is a click away. */}
              {summary.partial && <p className="hint" data-testid="model3d-partial">{t('Only part of this model could be read.')}</p>}
              {summary.problems.length > 0 && (
                <details className="model3d-notes">
                  <summary>
                    {t('What Folio could not read or show')} ({summary.problems.length})
                  </summary>
                  <ul>
                    {summary.problems.slice(0, 10).map((problem) => (
                      <li key={problem} data-testid="model3d-problem">{problem}</li>
                    ))}
                    {summary.problems.length > 10 && <li>{`${t('More')}: ${summary.problems.length - 10}`}</li>}
                  </ul>
                </details>
              )}
            </div>
          )}
        </div>
        <p className="hint" aria-live="polite" data-testid="model3d-readout">
          {measuring
            ? picked.length === 0
              ? t('Click a point on the model.')
              : picked.length === 1
                ? t('Click a second point.')
                : measure && `${t('Distance')}: ${n(measure.units)}${measure.metres !== undefined ? ` (${n(measure.metres)} m)` : ''}`
            : <><Move3d size={14} /> {t('Drag to turn it, scroll to zoom, drag with the right button or Shift to move it.')}</>}
        </p>
      </div>
    </div>
  );
}
