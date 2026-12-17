import { beforeEach, describe, expect, it, vi } from 'vitest';
import { run } from '../src/renderer/engine';
import {
  activateTab, activeTab, committedTab, formCommit, get, openDocument, redo, replaceBytes,
  runCommand, saveActive, set, setFormDraft, setNumPages, setPage, setSelected, showHome, undo,
} from '../src/renderer/store';

const save = vi.hoisted(() => vi.fn(async (_path: string, _bytes: Uint8Array) => {}));
vi.mock('../src/renderer/platform', () => ({
  desktop: { saveFile: save, policy: async () => ({ disabledCommands: ['pages.delete'] }) },
  loadPrefs: () => ({ scripting: true }),
}));
vi.mock('../src/renderer/engine', () => ({
  EngineError: class extends Error {},
  listCommands: async () => [
    { id: 'protect.encrypt', title: 'Protect', mutates: true },
    { id: 'pages.delete', title: 'Delete pages', mutates: true },
    { id: 'pages.rotate', title: 'Rotate', mutates: true },
    { id: 'create.blank', title: 'New', creates: true },
  ],
  run: vi.fn(),
}));

const source = new Uint8Array([1]);
const changed = new Uint8Array([2]);

beforeEach(async () => {
  vi.clearAllMocks();
  set({ tabs: [], active: null, result: null, toasts: [] });
  formCommit.fn = null;
  vi.mocked(run).mockImplementation(async (command) =>
    command === 'doc.info' ? { report: { pageCount: 3 } } : { bytes: changed });
  await openDocument('A.pdf', source, 'A.pdf');
});

describe('desktop document changes', () => {
  it('preserves passwords and tracks the actual saved revision through undo and redo', async () => {
    await runCommand('protect.encrypt', { ownerPassword: 'test' });
    expect(activeTab()).toMatchObject({ bytes: changed, password: 'test', dirty: true });
    await saveActive();
    expect(save).toHaveBeenCalledWith('A.pdf', changed);
    undo();
    expect(activeTab()).toMatchObject({ bytes: source, password: undefined, dirty: true });
    redo();
    expect(activeTab()).toMatchObject({ bytes: changed, password: 'test', dirty: false });
  });

  it('keeps the newer revision unsaved if an edit happens during a write', async () => {
    const tab = activeTab()!;
    save.mockImplementationOnce(async () => { replaceBytes(tab.id, changed, 'Edit'); });
    await saveActive();
    expect(activeTab()).toMatchObject({ bytes: changed, savedBytes: source, dirty: true });
    undo();
    expect(activeTab()?.dirty).toBe(false);
  });

  it('retains a draft through Home, a second document and undo/redo', async () => {
    const tab = activeTab()!;
    const draft = new Map([['text', { value: 'Riley' }]]);
    setFormDraft(tab.id, tab.version, draft);
    showHome();
    await openDocument('B.pdf', source);
    expect(activeTab()?.formDraft).toBeUndefined();
    activateTab(tab.id);
    expect(activeTab()).toMatchObject({ formDraft: draft, dirty: true });
    undo();
    expect(activeTab()).toMatchObject({ formDraft: undefined, dirty: false });
    redo();
    formCommit.fn = async () => changed;
    expect(await committedTab(tab.id)).toMatchObject({ formDraft: undefined, dirty: true, bytes: changed });
    undo();
    expect(activeTab()).toMatchObject({ dirty: false, bytes: source });
  });

  it('does not overwrite the file if field validation fails', async () => {
    const tab = activeTab()!;
    setFormDraft(tab.id, tab.version, new Map());
    formCommit.fn = async () => { throw new Error('Enter a date'); };
    await saveActive();
    expect(save).not.toHaveBeenCalled();
    expect(get().toasts.at(-1)?.text).toContain('Enter a date');
    expect(activeTab()?.dirty).toBe(true);
  });

  it('refuses a stale operation if another edit finishes first', async () => {
    const tab = activeTab()!;
    const latest = new Uint8Array([3]);
    vi.mocked(run).mockImplementationOnce(async () => {
      replaceBytes(tab.id, latest, 'Add note');
      return { bytes: changed };
    });
    expect(await runCommand('pages.rotate')).toBeNull();
    expect(activeTab()?.bytes).toBe(latest);
  });

  it('keeps cancelled or failed new documents from changing the active tab', async () => {
    vi.mocked(run).mockResolvedValueOnce({ bytes: changed }).mockRejectedValueOnce(new Error('Unavailable'));
    expect(await runCommand('create.blank')).toBeNull();
    expect(activeTab()).toMatchObject({ name: 'A.pdf', dirty: false, bytes: source });
  });

  it('resets document-specific views and removes invalid selections when pages are deleted', async () => {
    const tab = activeTab()!;
    set({ compare: { name: 'draft.pdf', bytes: source }, showSidePanel: false });
    await openDocument('B.pdf', changed);
    expect(get()).toMatchObject({ compare: null, showSidePanel: true });
    activateTab(tab.id);
    setSelected([1, 3]);
    setPage(3);
    setNumPages(tab.id, 2);
    expect(activeTab()).toMatchObject({ page: 2, selected: [1] });
  });

  it('also enforces disabled commands from toolbar shortcuts', async () => {
    expect(await runCommand('pages.delete')).toBeNull();
    expect(vi.mocked(run).mock.calls.map(([id]) => id)).toEqual(['doc.info']);
  });
});
