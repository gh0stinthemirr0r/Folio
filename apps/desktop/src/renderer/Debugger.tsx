// The JavaScript debugger. A script runs once on a copy of the document, in the usual sandbox, and every
// statement is recorded. Stepping moves through that record, so it can go back as well as forward.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CornerDownRight, FastForward, Play, Plus, RotateCcw, StepBack, StepForward, Trash2, X } from 'lucide-react';
import type { DebugRun } from '@folio/script';
import { run } from './engine';
import { DocTab, toast } from './store';

interface ScriptEntry {
  kind?: string;
  name?: string;
  label?: string;
  source: string;
}

export function DebuggerDialog({ tab, onClose }: { tab?: DocTab; onClose: () => void }) {
  const [code, setCode] = useState('var total = 0;\nfor (var i = 1; i <= 3; i++) {\n  total = add(total, i);\n}\nfunction add(a, b) {\n  return a + b;\n}\nconsole.println("Total: " + total);\ntotal;\n');
  const [scripts, setScripts] = useState<ScriptEntry[]>([]);
  const [trace, setTrace] = useState<DebugRun | null>(null);
  const [at, setAt] = useState(0);
  const [breakpoints, setBreakpoints] = useState<Set<number>>(new Set());
  const [watches, setWatches] = useState<string[]>([]);
  const [newWatch, setNewWatch] = useState('');
  const [running, setRunning] = useState(false);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!tab) return;
    void run('script.list', { bytes: tab.bytes, password: tab.password }).then((o) => setScripts((o.report as ScriptEntry[]) ?? [])).catch(() => setScripts([]));
  }, [tab]);

  const start = useCallback(async (nextWatches: string[], keepPlace = false): Promise<void> => {
    setRunning(true);
    try {
      const o = await run('script.debug', { bytes: tab?.bytes, password: tab?.password, fileName: tab?.name, params: { code, watches: nextWatches } });
      const r = o.report as DebugRun;
      setTrace(r);
      if (!keepPlace) {
        const first = r.steps.findIndex((s) => breakpoints.has(s.line));
        setAt(first >= 0 ? first : 0);
      }
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setRunning(false);
    }
  }, [code, tab, breakpoints]);

  const steps = trace?.steps ?? [];
  const step = steps[at];
  const depth = step?.stack.length ?? 0;
  const go = (i: number): void => setAt(Math.max(0, Math.min(steps.length - 1, i)));
  const into = (): void => go(at + 1);
  const back = (): void => go(at - 1);
  const over = (): void => {
    for (let i = at + 1; i < steps.length; i++) {
      if (steps[i].stack.length <= depth) return go(i);
    }
    go(steps.length - 1);
  };
  const out = (): void => {
    for (let i = at + 1; i < steps.length; i++) {
      if (steps[i].stack.length < depth) return go(i);
    }
    go(steps.length - 1);
  };
  const resume = (): void => {
    for (let i = at + 1; i < steps.length; i++) {
      if (breakpoints.has(steps[i].line)) return go(i);
    }
    go(steps.length - 1);
  };
  const backToBreak = (): void => {
    for (let i = at - 1; i >= 0; i--) {
      if (breakpoints.has(steps[i].line)) return go(i);
    }
    go(0);
  };
  const toggle = (line: number): void => {
    const next = new Set(breakpoints);
    if (next.has(line)) next.delete(line);
    else next.add(line);
    setBreakpoints(next);
  };
  const addWatch = (): void => {
    const w = newWatch.trim();
    if (!w || watches.includes(w)) return;
    const next = [...watches, w];
    setWatches(next);
    setNewWatch('');
    // Running again gives the same steps, now with this one's value at each. Scripts do not read the clock often enough to matter.
    if (trace) void start(next, true);
  };
  const removeWatch = (w: string): void => {
    const next = watches.filter((x) => x !== w);
    setWatches(next);
    if (trace) void start(next, true);
  };

  useEffect(() => {
    const key = (e: KeyboardEvent): void => {
      if (e.key === 'F5') {
        e.preventDefault();
        if (e.shiftKey) backToBreak();
        else if (trace) resume();
        else void start(watches);
      } else if (e.key === 'F10') {
        e.preventDefault();
        over();
      } else if (e.key === 'F11') {
        e.preventDefault();
        if (e.shiftKey) out();
        else into();
      } else if (e.key === 'Escape') onClose();
    };
    const el = panel.current;
    el?.addEventListener('keydown', key);
    return () => el?.removeEventListener('keydown', key);
  });

  const lines = useMemo(() => code.split('\n'), [code]);
  const errorLine = trace?.syntaxError?.line ?? (trace && !trace.ok ? steps[steps.length - 1]?.line : undefined);
  const lineRefs = useRef(new Map<number, HTMLLIElement>());
  useEffect(() => {
    if (step) lineRefs.current.get(step.line)?.scrollIntoView({ block: 'nearest' });
  }, [step]);

  const consoleLines = trace ? trace.console.slice(0, step?.consoleLines ?? trace.console.length) : [];

  return (
    <div className="scrim">
      <div className="dialog debugger" role="dialog" aria-modal="true" aria-label="JavaScript debugger" ref={panel} tabIndex={-1}>
        <header className="row between">
          <h2>JavaScript debugger</h2>
          <button className="icon" aria-label="Close" onClick={onClose}><X size={16} /></button>
        </header>
        <div className="row debug-bar">
          <button className="primary" disabled={running} onClick={() => void start(watches)} title="Run, from the start (F5)"><Play size={14} /> {trace ? 'Run again' : 'Run'}</button>
          {trace && !trace.syntaxError && (
            <>
              <button disabled={!steps.length || !at} onClick={() => go(0)} title="Back to the first step"><RotateCcw size={14} /> Start</button>
              <button disabled={!steps.length || !at} onClick={back} title="One step back"><StepBack size={14} /> Back</button>
              <button disabled={at >= steps.length - 1} onClick={into} title="Step into (F11)"><StepForward size={14} /> Into</button>
              <button disabled={at >= steps.length - 1} onClick={over} title="Step over (F10)"><CornerDownRight size={14} /> Over</button>
              <button disabled={at >= steps.length - 1 || !depth} onClick={out} title="Step out (Shift+F11)">Out</button>
              <button disabled={at >= steps.length - 1} onClick={resume} title="To the next breakpoint (F5)"><FastForward size={14} /> Continue</button>
              <span className="muted" role="status">{steps.length ? `Step ${at + 1} of ${steps.length}${trace.truncated ? ', and more not recorded' : ''}` : 'Nothing ran'}</span>
            </>
          )}
          {scripts.length > 0 && (
            <select aria-label="Load a script from the document" value="" onChange={(e) => { const s = scripts[Number(e.target.value)]; if (s) { setCode(s.source); setTrace(null); } }}>
              <option value="">Load a script from the document</option>
              {scripts.map((s, i) => <option key={i} value={i}>{s.name ?? s.label ?? s.kind ?? `Script ${i + 1}`}</option>)}
            </select>
          )}
        </div>
        <div className="debug-body">
          <div className="debug-source">
            {trace ? (
              <ol aria-label="Source">
                {lines.map((text, i) => {
                  const n = i + 1;
                  const cls = [step?.line === n ? 'current' : '', errorLine === n ? 'error' : ''].filter(Boolean).join(' ');
                  return (
                    <li key={n} className={cls} ref={(el) => { if (el) lineRefs.current.set(n, el); else lineRefs.current.delete(n); }} aria-current={step?.line === n ? 'step' : undefined}>
                      <button className={`gutter${breakpoints.has(n) ? ' on' : ''}`} aria-pressed={breakpoints.has(n)} aria-label={`Breakpoint on line ${n}`} onClick={() => toggle(n)}>{n}</button>
                      <code>{text || ' '}</code>
                    </li>
                  );
                })}
              </ol>
            ) : (
              <textarea aria-label="Code" spellCheck={false} value={code} onChange={(e) => setCode(e.target.value)} />
            )}
          </div>
          <aside className="debug-side">
            {trace?.syntaxError && <p className="notice">Line {trace.syntaxError.line}: {trace.syntaxError.message}</p>}
            {trace && !trace.syntaxError && !trace.ok && <p className="notice">{trace.error}{errorLine ? `, at or just after line ${errorLine}` : ''}</p>}
            {trace?.ok && at === steps.length - 1 && trace.value !== undefined && <p className="muted">Result: {JSON.stringify(trace.value)}</p>}
            <h3>Call stack</h3>
            {step ? (
              <ul className="debug-list">
                {[...step.stack].reverse().map((f, i) => <li key={i}>{f.name} <span className="muted">line {f.line}</span></li>)}
                <li>(script)</li>
              </ul>
            ) : <p className="muted">Not running.</p>}
            <h3>Variables</h3>
            <dl className="debug-values">
              {step && Object.entries(step.variables).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
            </dl>
            <h3>Watches</h3>
            <dl className="debug-values">
              {watches.map((w) => (
                <div key={w}>
                  <dt>{w}</dt>
                  <dd>{step?.watches[w] ?? 'not evaluated yet'}</dd>
                  <button className="icon" aria-label={`Stop watching ${w}`} onClick={() => removeWatch(w)}><Trash2 size={12} /></button>
                </div>
              ))}
            </dl>
            <form className="row" onSubmit={(e) => { e.preventDefault(); addWatch(); }}>
              <input aria-label="Expression to watch" placeholder="Expression" value={newWatch} onChange={(e) => setNewWatch(e.target.value)} />
              <button className="icon" aria-label="Add this watch" type="submit"><Plus size={14} /></button>
            </form>
            <h3>Console</h3>
            <pre className="debug-console" aria-label="Console">{consoleLines.join('\n')}</pre>
            {trace && <button onClick={() => setTrace(null)}>Edit the code</button>}
          </aside>
        </div>
        <p className="muted small">The script runs once, on a copy of the document, and each step is a record of that run. Nothing reaches the document.</p>
      </div>
    </div>
  );
}
