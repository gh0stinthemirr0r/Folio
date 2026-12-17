// Building an action by choosing steps, instead of writing it out, and running it on one document or on many.
import { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Bug, Copy, Download, FolderInput, Play, Plus, Trash2, Upload } from 'lucide-react';
import type { ParamSpec } from '@folio/commands';
import { strToU8, zipSync } from 'fflate';
import { t } from './i18n';
import { CommandInfo, run } from './engine';
import { pickFiles, saveAsFile, type SavedAction, type SavedStep } from './platform';
import { DocTab, askText, checkWorkflowAllowed, runCommand, setPrefs, toast, useStore } from './store';
import { ParamInput } from './Tools';
import { DebuggerDialog } from './Debugger';

interface Builtin {
  name: string;
  description?: string;
  steps: SavedStep[];
}

/** A step that must have a file would carry that file in the action, so those are left to their own forms. */
const usable = (c: CommandInfo): boolean => !!c.mutates && c.id !== 'workflow.run' && !c.params.some((p: ParamSpec) => p.required && (p.type === 'file' || p.type === 'files'));

const clean = (a: SavedAction): SavedAction => ({ name: a.name, description: a.description, steps: a.steps });

export function AutomateTools({ tab }: { tab?: DocTab }) {
  const commands = useStore((s) => s.commands);
  const actions = useStore((s) => s.prefs.actions);
  const busy = useStore((s) => s.busy);
  const [builtins, setBuiltins] = useState<Builtin[]>([]);
  const [labels, setLabels] = useState<Map<string, string>>(new Map());
  const [current, setCurrent] = useState<number | null>(null);
  const [adding, setAdding] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const [asking, setAsking] = useState<{ steps: SavedStep[]; index: number; files?: Array<{ name: string; bytes: Uint8Array }> } | null>(null);
  const [rows, setRows] = useState<Array<{ name: string; state: string; ok?: boolean; bytes?: Uint8Array }>>([]);
  const [debugging, setDebugging] = useState(false);

  useEffect(() => {
    void run('workflow.builtins', { params: {} }).then((o) => setBuiltins(o.report as Builtin[]));
    void run('workflow.actions', { params: {} }).then((o) => setLabels(new Map((o.report as Array<{ id: string; label: string }>).map((a) => [a.id, a.label]))));
  }, []);

  const palette = useMemo(() => {
    const groups = new Map<string, CommandInfo[]>();
    for (const c of commands.filter(usable)) groups.set(c.group, [...(groups.get(c.group) ?? []), c]);
    return [...groups];
  }, [commands]);
  const action = current === null ? null : actions[current] ?? null;
  const save = (next: SavedAction): void => {
    if (current === null) return;
    setPrefs({ actions: actions.map((a, i) => (i === current ? next : a)) });
  };
  const titleOf = (step: SavedStep): string => step.label ?? commands.find((c) => c.id === step.action)?.title ?? labels.get(step.action) ?? (step.action === 'instruction' ? 'Show an instruction' : step.action);

  const create = async (from?: Builtin): Promise<void> => {
    const name = await askText('Name this action', from ? `${from.name} (my copy)` : 'New action');
    if (!name) return;
    setPrefs({ actions: [...actions, { name, description: from?.description, steps: from ? from.steps.map((s) => ({ ...s })) : [] }] });
    setCurrent(actions.length);
  };

  const importAction = async (): Promise<void> => {
    const [file] = await pickFiles('.json,.sequ');
    if (!file) return;
    try {
      let imported: SavedAction;
      if (/\.sequ$/i.test(file.name)) {
        const out = await run('workflow.importSequence', { params: { file: file.bytes } });
        const r = out.report as { workflow: SavedAction; unsupported: string[] };
        imported = r.workflow;
        if (r.unsupported.length) toast(`These steps have no match in Folio and were left out: ${r.unsupported.join(', ')}`, 'info');
      } else {
        imported = JSON.parse(new TextDecoder().decode(file.bytes)) as SavedAction;
        if (typeof imported.name !== 'string' || !Array.isArray(imported.steps) || imported.steps.some((s) => typeof s.action !== 'string')) throw new Error('This is not a Folio action');
      }
      setPrefs({ actions: [...actions, clean(imported)] });
      setCurrent(actions.length);
    } catch (e) {
      toast(`That could not be imported: ${(e as Error).message}`, 'error');
    }
  };

  /** Runs the steps as they stand now, after anything a step asks for has been answered. */
  const runOn = async (steps: SavedStep[], files?: Array<{ name: string; bytes: Uint8Array }>): Promise<void> => {
    const workflow = { name: action?.name ?? 'Action', steps: steps.filter((s) => s.action !== 'instruction').map(({ prompt: _prompt, ...s }) => s) };
    if (files) {
      try {
        checkWorkflowAllowed(workflow);
      } catch (e) {
        toast((e as Error).message, 'error');
        return;
      }
    } else {
      const out = await runCommand('workflow.run', { workflow }, { label: workflow.name });
      const report = out?.report as { ok: boolean; results: Array<{ action: string; ok: boolean; message?: string }> } | undefined;
      if (report && !report.ok) toast(report.results.find((r) => !r.ok)?.message ?? 'A step failed', 'error');
      return;
    }
    // One after another. One failing leaves the others to finish, and its row says why.
    const state: typeof rows = files.map((f) => ({ name: f.name, state: 'Waiting' }));
    setRows(state);
    const update = (i: number, patch: Partial<(typeof rows)[number]>): void => {
      state[i] = { ...state[i], ...patch };
      setRows([...state]);
    };
    for (const [i, f] of files.entries()) {
      update(i, { state: 'Running' });
      try {
        const pdf = /\.pdf$/i.test(f.name) ? f.bytes : (await run('create.fromFile', { params: { file: f.bytes, fileName: f.name } })).bytes!;
        const out = await run('workflow.run', { bytes: pdf, params: { workflow }, fileName: f.name });
        const report = out.report as { ok: boolean; results: Array<{ action: string; ok: boolean; message?: string }> };
        if (report.ok) update(i, { state: 'Done', ok: true, bytes: out.bytes });
        else update(i, { state: report.results.find((r) => !r.ok)?.message ?? 'A step failed', ok: false });
      } catch (e) {
        update(i, { state: (e as Error).message, ok: false });
      }
    }
  };

  const start = async (files?: Array<{ name: string; bytes: Uint8Array }>): Promise<void> => {
    if (!action) return;
    if (action.steps.some((s) => s.prompt || s.action === 'instruction')) setAsking({ steps: action.steps.map((s) => ({ ...s })), index: action.steps.findIndex((s) => s.prompt || s.action === 'instruction'), files });
    else await runOn(action.steps, files);
  };
  const nextQuestion = (): void => {
    if (!asking) return;
    const after = asking.steps.findIndex((s, i) => i > asking.index && (s.prompt || s.action === 'instruction'));
    if (after >= 0) setAsking({ ...asking, index: after });
    else {
      setAsking(null);
      void runOn(asking.steps, asking.files);
    }
  };

  const saveAll = async (): Promise<void> => {
    const finished = rows.filter((r) => r.bytes);
    const names = new Set<string>();
    const zip: Record<string, Uint8Array> = {};
    for (const r of finished) {
      let name = `${r.name.replace(/\.[^.]+$/, '')}.pdf`;
      for (let n = 2; names.has(name); n++) name = `${r.name.replace(/\.[^.]+$/, '')} (${n}).pdf`;
      names.add(name);
      zip[name] = r.bytes!;
    }
    zip['report.txt'] = strToU8(rows.map((r) => `${r.name}: ${r.state}`).join('\n'));
    await saveAsFile(`${action?.name ?? 'Action'} results.zip`, zipSync(zip, { level: 0 }), 'application/zip');
  };

  const askingStep = asking?.steps[asking.index];
  const askingCommand = askingStep && commands.find((c) => c.id === askingStep.action);

  return (
    <div className="action-builder">
      <h3>JavaScript</h3>
      <p className="hint">Step through a script forward and back, on a copy of this document.</p>
      <div className="row wrap"><button type="button" onClick={() => setDebugging(true)}><Bug size={14} /> Open the debugger</button></div>
      {debugging && <DebuggerDialog tab={tab} onClose={() => setDebugging(false)} />}
      <h3>{t('Actions')}</h3>
      <p className="hint">Steps that run in order, on one document or on many.</p>
      <label className="field">
        <span>Action</span>
        <select aria-label="Action" value={current ?? ''} onChange={(e) => { setCurrent(e.target.value === '' ? null : Number(e.target.value)); setOpen(null); }}>
          <option value="">Choose...</option>
          {actions.map((a, i) => <option key={i} value={i}>{a.name}</option>)}
        </select>
      </label>
      <div className="row wrap">
        <button type="button" onClick={() => void create()}><Plus size={14} /> New</button>
        <button type="button" onClick={() => void importAction()}><Upload size={14} /> Import</button>
        {action && <button type="button" onClick={() => void saveAsFile(`${action.name}.json`, strToU8(JSON.stringify(clean(action), null, 2)), 'application/json')}><Download size={14} /> Export</button>}
        {action && <button type="button" onClick={() => { setPrefs({ actions: actions.filter((_, i) => i !== current) }); setCurrent(null); }}><Trash2 size={14} /> Delete</button>}
      </div>
      {!action && builtins.length > 0 && (
        <details>
          <summary>Start from a ready-made action</summary>
          <ul className="plain">
            {builtins.map((b) => (
              <li key={b.name}>
                <div className="grow"><strong>{b.name}</strong><div className="muted">{b.description}</div></div>
                <button type="button" className="icon-mini" title="Make my own copy" aria-label={`Make my own copy of ${b.name}`} onClick={() => void create(b)}><Copy size={14} /></button>
              </li>
            ))}
          </ul>
        </details>
      )}
      {action && (
        <>
          <ol className="steps">
            {action.steps.map((step, i) => {
              const command = commands.find((c) => c.id === step.action);
              const change = (patch: Partial<SavedStep>): void => save({ ...action, steps: action.steps.map((s, k) => (k === i ? { ...s, ...patch } : s)) });
              const move = (by: number): void => {
                const steps = [...action.steps];
                [steps[i], steps[i + by]] = [steps[i + by], steps[i]];
                save({ ...action, steps });
                setOpen(null);
              };
              return (
                <li key={`${i}-${step.action}`}>
                  <div className="row between">
                    <button type="button" className="step-name" aria-expanded={open === i} onClick={() => setOpen(open === i ? null : i)}><span className="step-number">{i + 1}</span> {titleOf(step)}</button>
                    <span className="row">
                      <button type="button" className="icon-mini" aria-label={`Move ${titleOf(step)} up`} disabled={i === 0} onClick={() => move(-1)}><ArrowUp size={14} /></button>
                      <button type="button" className="icon-mini" aria-label={`Move ${titleOf(step)} down`} disabled={i === action.steps.length - 1} onClick={() => move(1)}><ArrowDown size={14} /></button>
                      <button type="button" className="icon-mini" aria-label={`Remove ${titleOf(step)}`} onClick={() => save({ ...action, steps: action.steps.filter((_, k) => k !== i) })}><Trash2 size={14} /></button>
                    </span>
                  </div>
                  {open === i && (
                    <div className="step-settings">
                      {step.action === 'instruction' ? (
                        <label className="field"><span>What to show</span><textarea rows={2} value={step.instruction ?? ''} onChange={(e) => change({ instruction: e.target.value })} /></label>
                      ) : command ? (
                        command.params.filter((p: ParamSpec) => p.type !== 'file' && p.type !== 'files').map((p: ParamSpec) => <ParamInput key={p.name} spec={p} tab={tab} value={step.params?.[p.name]} onChange={(v) => change({ params: { ...step.params, [p.name]: v } })} />)
                      ) : (
                        <label className="field"><span>Settings, as JSON</span><textarea rows={3} className="mono" spellCheck={false} defaultValue={JSON.stringify(step.params ?? {}, null, 1)} onBlur={(e) => {
                          try {
                            change({ params: JSON.parse(e.target.value || '{}') as Record<string, unknown> });
                          } catch {
                            toast('Those settings are not valid JSON', 'error');
                          }
                        }} /></label>
                      )}
                      {step.action !== 'instruction' && <label className="check"><input type="checkbox" checked={!!step.prompt} onChange={(e) => change({ prompt: e.target.checked })} /> Ask for these when it runs</label>}
                      {step.action !== 'instruction' && <label className="check"><input type="checkbox" checked={!!step.continueOnError} onChange={(e) => change({ continueOnError: e.target.checked })} /> Keep going if this step fails</label>}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
          {!action.steps.length && <p className="empty">Add the first step below.</p>}
          <div className="row">
            <select aria-label="Step to add" className="grow" value={adding} onChange={(e) => setAdding(e.target.value)}>
              <option value="">Add a step...</option>
              <option value="instruction">Show an instruction</option>
              {palette.map(([group, list]) => <optgroup key={group} label={group}>{list.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}</optgroup>)}
            </select>
            <button type="button" aria-label="Add this step" disabled={!adding} onClick={() => {
              const defaults = Object.fromEntries((commands.find((c) => c.id === adding)?.params ?? []).filter((p: ParamSpec) => p.default !== undefined).map((p: ParamSpec) => [p.name, p.default]));
              save({ ...action, steps: [...action.steps, { action: adding, params: adding === 'instruction' ? undefined : defaults }] });
              setOpen(action.steps.length);
              setAdding('');
            }}><Plus size={14} /></button>
          </div>
          {askingStep && (
            <form className="command-form asking" onSubmit={(e) => { e.preventDefault(); nextQuestion(); }}>
              <h3>{titleOf(askingStep)}</h3>
              {askingStep.action === 'instruction' && <p>{askingStep.instruction}</p>}
              {askingCommand?.params.filter((p: ParamSpec) => p.type !== 'file' && p.type !== 'files').map((p: ParamSpec) => <ParamInput key={p.name} spec={p} tab={tab} value={askingStep.params?.[p.name]} onChange={(v) => setAsking({ ...asking!, steps: asking!.steps.map((s, k) => (k === asking!.index ? { ...s, params: { ...s.params, [p.name]: v } } : s)) })} />)}
              <div className="row end">
                <button type="button" onClick={() => setAsking(null)}>{t('Cancel')}</button>
                <button type="submit" className="primary">Continue</button>
              </div>
            </form>
          )}
          <button type="button" className="primary wide" disabled={!!busy || !tab || !action.steps.length} onClick={() => void start()}><Play size={15} /> Run on this document</button>
          <button type="button" className="wide" disabled={!!busy || !action.steps.length} onClick={async () => {
            const files = await pickFiles('.pdf,.docx,.xlsx,.pptx,.doc,.xls,.ppt,.rtf,.txt,.md,.csv,image/*', true);
            if (files.length) await start(files);
          }}><FolderInput size={15} /> Run on several files...</button>
        </>
      )}
      {rows.length > 0 && (
        <div className="batch">
          <div className="row between"><strong>{rows.filter((r) => r.ok).length} of {rows.length} done</strong>{rows.some((r) => r.bytes) && rows.every((r) => r.ok !== undefined) && <button type="button" onClick={() => void saveAll()}><Download size={14} /> Save all</button>}</div>
          <ul className="plain small" aria-label={t('Results')}>
            {rows.map((r, i) => <li key={i}><span className="grow">{r.name}</span><span className={r.ok === false ? 'bad' : 'muted'}>{r.state}</span></li>)}
          </ul>
        </div>
      )}
    </div>
  );
}
