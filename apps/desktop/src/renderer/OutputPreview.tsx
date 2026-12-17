// Output preview: a page as its plates print. Inks show and hide, overprinting shows as it will on paper, the pointer reads
// how much of each ink is under it, and a click says what is painted there. The ink manager and trap presets sit alongside.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Eye } from 'lucide-react';
import { compositePlates, type PlateRaster } from '@folio/core';
import { run } from './engine';
import { DocTab, runCommand, set, setPrefs, toast, useStore } from './store';

interface InkRow {
  name: string;
  kind: 'process' | 'spot';
  alternate?: [number, number, number];
  coverage: number;
  highest: number;
}

interface Loaded {
  tab: string;
  version: number;
  page: number;
  width: number;
  height: number;
  plates: PlateRaster[];
  inks: InkRow[];
  totalInk: { highest: number; average: number };
  notes: string[];
}

interface Inspected {
  kind: string;
  fill?: { space: string; inks: Record<string, number> };
  stroke?: { space: string; inks: Record<string, number> };
  overprintFill: boolean;
  overprintStroke: boolean;
  opacity: number;
  blendMode: string;
  lineWidth?: number;
  text?: { value: string; font: string; embedded: boolean; size: number };
  image?: { pixelWidth: number; pixelHeight: number; ppi: number; colorSpace: string; filter: string };
}

// What the panel and the page share while the preview is on.
const shared = {
  loaded: null as Loaded | null,
  hidden: new Set<string>(),
  limit: 300,
  warn: false,
  reading: '' as string,
  inspected: null as Inspected[] | null,
  busy: false,
};
const listeners = new Set<() => void>();
let stamp = 0;
const changed = (): void => {
  stamp++;
  for (const f of listeners) f();
};
const useShared = (): number => useSyncExternalStore((f) => {
  listeners.add(f);
  return () => listeners.delete(f);
}, () => stamp);

async function loadPlates(tab: DocTab, page: number): Promise<void> {
  const current = shared.loaded;
  if (current && current.tab === tab.id && current.version === tab.version && current.page === page) return;
  if (shared.busy) return;
  shared.busy = true;
  shared.inspected = null;
  shared.reading = '';
  changed();
  try {
    const out = await run('production.plates', { bytes: tab.bytes, params: { page, dpi: 100 }, fileName: tab.name, password: tab.password });
    const report = out.report as { width: number; height: number; inks: InkRow[]; totalInk: { highest: number; average: number }; notes: string[] };
    const plates: PlateRaster[] = [];
    for (let i = 0; i < report.inks.length; i++) {
      const bitmap = await createImageBitmap(new Blob([(out.files?.[i]?.data ?? new Uint8Array(0)) as BlobPart], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(report.width, report.height);
      const g = canvas.getContext('2d')!;
      g.drawImage(bitmap, 0, 0);
      const pixels = g.getImageData(0, 0, report.width, report.height).data;
      const data = new Uint8Array(report.width * report.height);
      for (let k = 0; k < data.length; k++) data[k] = 255 - pixels[k * 4];
      plates.push({ name: report.inks[i].name, kind: report.inks[i].kind, alternate: report.inks[i].alternate, data });
    }
    shared.loaded = { tab: tab.id, version: tab.version, page, width: report.width, height: report.height, plates, inks: report.inks, totalInk: report.totalInk, notes: report.notes };
  } catch (e) {
    toast((e as Error).message, 'error');
  } finally {
    shared.busy = false;
    changed();
  }
}

/** Drawn over the page while the preview is on. */
export function OutputLayer({ page, tab, view }: { page: number; tab: DocTab; view: { viewport: { width: number; height: number; convertToPdfPoint(x: number, y: number): number[] } } }) {
  useShared();
  const canvas = useRef<HTMLCanvasElement>(null);
  const showing = tab.page === page;
  useEffect(() => {
    if (showing) void loadPlates(tab, page);
  }, [showing, page, tab.version]);
  const loaded = shared.loaded;
  const ready = loaded && loaded.page === page && loaded.tab === tab.id ? loaded : null;
  const hiddenKey = [...shared.hidden].join('|');
  useEffect(() => {
    const el = canvas.current;
    if (!el || !ready) return;
    el.width = ready.width;
    el.height = ready.height;
    const shown = ready.plates.filter((p) => !shared.hidden.has(p.name));
    const rgba = compositePlates(ready.width, ready.height, shown);
    if (shared.warn) {
      const limit = (shared.limit / 100) * 255;
      for (let i = 0; i < ready.width * ready.height; i++) {
        let total = 0;
        for (const p of ready.plates) total += p.data[i];
        if (total > limit) {
          rgba[i * 4] = 255;
          rgba[i * 4 + 1] = 0;
          rgba[i * 4 + 2] = 200;
        }
      }
    }
    el.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(rgba), ready.width, ready.height), 0, 0);
  }, [ready, hiddenKey, shared.warn, shared.limit]);
  return (
    <canvas
      ref={canvas}
      className="output-layer"
      data-testid="output-layer"
      style={{ position: 'absolute', inset: 0, width: view.viewport.width, height: view.viewport.height, cursor: 'crosshair' }}
      onPointerMove={(e) => {
        if (!ready) return;
        const box = e.currentTarget.getBoundingClientRect();
        const x = Math.floor(((e.clientX - box.left) / box.width) * ready.width);
        const y = Math.floor(((e.clientY - box.top) / box.height) * ready.height);
        const at = y * ready.width + x;
        let total = 0;
        const parts = ready.plates.map((p) => {
          const v = Math.round(((p.data[at] ?? 0) / 255) * 100);
          total += v;
          return `${p.name} ${v}%`;
        });
        shared.reading = `${parts.join('  ')}  Total ${total}%`;
        changed();
      }}
      onClick={(e) => {
        const box = e.currentTarget.getBoundingClientRect();
        const [x, y] = view.viewport.convertToPdfPoint(e.clientX - box.left, e.clientY - box.top);
        void run('production.inspect', { bytes: tab.bytes, params: { page, x, y }, fileName: tab.name, password: tab.password }).then((out) => {
          shared.inspected = out.report as Inspected[];
          changed();
        }, (err) => toast((err as Error).message, 'error'));
      }}
    />
  );
}

const inkText = (inks: Record<string, number>): string => Object.entries(inks).map(([k, v]) => `${k} ${v}%`).join(', ') || 'No ink';

function describe(o: Inspected): string[] {
  const out: string[] = [];
  if (o.text) out.push(`${o.text.font}${o.text.embedded ? '' : ' (not embedded)'}, ${o.text.size} pt: ${o.text.value.slice(0, 40)}`);
  if (o.image) out.push(`${o.image.pixelWidth} by ${o.image.pixelHeight} pixels, ${o.image.ppi} ppi, ${o.image.colorSpace}, ${o.image.filter}`);
  if (o.fill) out.push(`Fill: ${o.fill.space}, ${inkText(o.fill.inks)}${o.overprintFill ? ', overprinting' : ''}`);
  if (o.stroke) out.push(`Stroke: ${o.stroke.space}, ${inkText(o.stroke.inks)}${o.overprintStroke ? ', overprinting' : ''}${o.lineWidth !== undefined ? `, ${o.lineWidth} pt` : ''}`);
  if (o.opacity < 1) out.push(`Opacity ${Math.round(o.opacity * 100)}%`);
  if (o.blendMode !== 'Normal' && o.blendMode !== 'Compatible') out.push(`Blends as ${o.blendMode}`);
  return out;
}

const INK_TYPES = ['Normal', 'Transparent', 'Opaque', 'OpaqueIgnore'];
const INK_TYPE_LABELS: Record<string, string> = { Normal: 'Normal', Transparent: 'Transparent, no traps', Opaque: 'Opaque', OpaqueIgnore: 'Opaque, no traps' };
const DEFAULT_DENSITY: Record<string, number> = { Cyan: 0.61, Magenta: 0.76, Yellow: 0.16, Black: 1.7 };

interface TrapDraft {
  name: string;
  defaultWidth: number;
  blackWidth: number;
  stepLimit: number;
  blackColorLimit: number;
  blackDensityLimit: number;
  trapColorReduction: number;
  imageTrap: string;
  join: string;
  end: string;
}

const STARTING_PRESET: TrapDraft = { name: 'Default', defaultWidth: 0.25, blackWidth: 0.5, stepLimit: 10, blackColorLimit: 100, blackDensityLimit: 1.6, trapColorReduction: 100, imageTrap: 'Neutral', join: 'Miter', end: 'Miter' };

/** The top of the Print panel. */
export function PrintTools({ tab }: { tab?: DocTab }) {
  useShared();
  const tool = useStore((s) => s.tool);
  const prefs = useStore((s) => s.prefs) as unknown as { trapPresets?: TrapDraft[]; inkSettings?: Record<string, { density?: number; type?: string }> };
  const on = tool?.kind === 'output';
  const [draft, setDraft] = useState<TrapDraft>(prefs.trapPresets?.[0] ?? STARTING_PRESET);
  const [inkList, setInkList] = useState<Array<{ name: string; kind: string }>>([]);
  const inkSettings = prefs.inkSettings ?? {};
  useEffect(() => {
    if (!tab) return;
    void run('production.inks', { bytes: tab.bytes, params: {}, fileName: tab.name, password: tab.password }).then((out) => setInkList(out.report as Array<{ name: string; kind: string }>), () => undefined);
  }, [tab?.id, tab?.version]);
  if (!tab) return null;
  const loaded = shared.loaded && shared.loaded.tab === tab.id ? shared.loaded : null;
  const number = (key: keyof TrapDraft, label: string, step: number) => (
    <label className="field compact"><span>{label}</span><input type="number" step={step} min={0} value={draft[key] as number} onChange={(e) => setDraft({ ...draft, [key]: Number(e.target.value) })} /></label>
  );
  const presets = prefs.trapPresets ?? [];
  return (
    <div className="print-tools" data-testid="print-tools">
      <h3>Output preview</h3>
      <div className="tool-grid">
        <button className={`tool-btn${on ? ' on' : ''}`} aria-pressed={on} onClick={() => {
          set({ tool: on ? null : { kind: 'output' }, organizing: false });
          if (on) shared.loaded = null;
        }}><Eye size={18} /><span>Preview inks on this page</span></button>
      </div>
      {on && shared.busy && <p className="hint" role="status">Drawing the plates of page {tab.page}.</p>}
      {on && loaded && (
        <>
          <table className="ink-table">
            <thead><tr><th>Ink</th><th>Covers</th></tr></thead>
            <tbody>
              {loaded.inks.map((ink) => (
                <tr key={ink.name}>
                  <td><label className="check"><input type="checkbox" aria-label={`Show ${ink.name}`} checked={!shared.hidden.has(ink.name)} onChange={(e) => {
                    if (e.target.checked) shared.hidden.delete(ink.name);
                    else shared.hidden.add(ink.name);
                    changed();
                  }} /> {ink.name}</label></td>
                  <td>{ink.coverage}%</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="hint" data-testid="total-ink">Total ink on this page goes up to {loaded.totalInk.highest}%.</p>
          <label className="check"><input type="checkbox" checked={shared.warn} onChange={(e) => {
            shared.warn = e.target.checked;
            changed();
          }} /> Mark where total ink is over</label>
          <label className="field compact"><span>Limit, percent</span><input type="number" min={100} max={500} step={10} value={shared.limit} onChange={(e) => {
            shared.limit = Number(e.target.value);
            changed();
          }} /></label>
          <p className="hint ink-reading" data-testid="ink-reading" aria-live="off">{shared.reading || 'Move over the page to read its inks. Click to see what is painted there.'}</p>
          {loaded.notes.map((n) => <p key={n} className="notice">{n}</p>)}
          {shared.inspected && (
            <div data-testid="inspected">
              <h4>At that point, from the top</h4>
              {!shared.inspected.length && <p className="hint">Nothing is painted there.</p>}
              <ol className="inspected">
                {shared.inspected.map((o, i) => (
                  <li key={i}><strong>{o.kind}</strong>{describe(o).map((line) => <div key={line}>{line}</div>)}</li>
                ))}
              </ol>
            </div>
          )}
        </>
      )}
      <details>
        <summary>Ink manager</summary>
        <p className="hint">How dark each ink is decides which way colors trap. Varnishes and the like can be left out.</p>
        <table className="ink-table">
          <thead><tr><th>Ink</th><th>Density</th><th>Type</th></tr></thead>
          <tbody>
            {inkList.map((ink) => (
              <tr key={ink.name}>
                <td>{ink.name}</td>
                <td><input aria-label={`Density of ${ink.name}`} type="number" step={0.01} min={0} value={inkSettings[ink.name]?.density ?? DEFAULT_DENSITY[ink.name] ?? 1} onChange={(e) => setPrefs({ inkSettings: { ...inkSettings, [ink.name]: { ...inkSettings[ink.name], density: Number(e.target.value) } } } as never)} /></td>
                <td><select aria-label={`Type of ${ink.name}`} value={inkSettings[ink.name]?.type ?? 'Normal'} onChange={(e) => setPrefs({ inkSettings: { ...inkSettings, [ink.name]: { ...inkSettings[ink.name], type: e.target.value } } } as never)}>
                  {INK_TYPES.map((t) => <option key={t} value={t}>{INK_TYPE_LABELS[t]}</option>)}
                </select></td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
      <details>
        <summary>Trapping</summary>
        {presets.length > 0 && (
          <label className="field compact"><span>Preset</span>
            <select aria-label="Trap preset" value={draft.name} onChange={(e) => {
              const found = presets.find((p) => p.name === e.target.value);
              if (found) setDraft(found);
            }}>
              {presets.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
            </select>
          </label>
        )}
        <label className="field compact"><span>Name</span><input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
        {number('defaultWidth', 'Width, points', 0.05)}
        {number('blackWidth', 'Width by black, points', 0.05)}
        {number('stepLimit', 'Colors differ by, percent', 1)}
        {number('blackColorLimit', 'Black from, percent', 1)}
        {number('blackDensityLimit', 'Black from density', 0.1)}
        {number('trapColorReduction', 'Trap color kept, percent', 5)}
        <label className="field compact"><span>By images</span><select value={draft.imageTrap} onChange={(e) => setDraft({ ...draft, imageTrap: e.target.value })}>{['Neutral', 'Normal', 'Spread', 'Choke'].map((v) => <option key={v}>{v}</option>)}</select></label>
        <label className="field compact"><span>Corners</span><select value={draft.join} onChange={(e) => setDraft({ ...draft, join: e.target.value })}>{['Miter', 'Round', 'Bevel'].map((v) => <option key={v}>{v}</option>)}</select></label>
        <div className="row">
          <button onClick={() => setPrefs({ trapPresets: [...presets.filter((p) => p.name !== draft.name), draft] } as never)}>Save preset</button>
          <button className="primary" onClick={() => {
            const inks: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(inkSettings)) inks[k] = v;
            const { name: _name, ...settings } = draft;
            void runCommand('production.trap', { ...settings, inks }, { label: 'Trap colors', keepResult: true }).then((out) => {
              const r = out?.report as { traps?: number } | undefined;
              if (r) toast(`${r.traps} traps added.`, 'info');
              shared.loaded = null;
              changed();
            });
          }}>Trap this document</button>
        </div>
      </details>
    </div>
  );
}

