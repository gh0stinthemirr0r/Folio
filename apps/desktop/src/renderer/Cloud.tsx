// Opening from, and saving to, the places people keep files. The desktop process holds the sign-ins, as it does for
// the Folio server, and this page only ever sees file names and contents.
import { useCallback, useEffect, useState } from 'react';
import { ChevronLeft, CloudUpload, File, Folder, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { t } from './i18n';
import { desktop } from './platform';
import { DocTab, committedTab, askText, openAny, toast } from './store';

interface Connection {
  id: string;
  name: string;
  kind: string;
  connected: boolean;
  managed: boolean;
}

interface Entry {
  id: string;
  name: string;
  folder: boolean;
  size?: number;
}

const KINDS: Array<{ id: string; label: string }> = [{ id: 'webdav', label: 'WebDAV, Nextcloud or ownCloud' }, { id: 'onedrive', label: 'OneDrive or SharePoint' }, { id: 'dropbox', label: 'Dropbox' }, { id: 'googledrive', label: 'Google Drive' }];

const sizeOf = (n?: number): string => (n === undefined ? '' : n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export function CloudStorage({ tab }: { tab?: DocTab }) {
  const [connections, setConnections] = useState<Connection[]>([]);
  const [current, setCurrent] = useState<string>('');
  const [trail, setTrail] = useState<Array<{ id?: string; name: string }>>([]);
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState('');
  const [draft, setDraft] = useState({ name: '', url: '', username: '', password: '', clientId: '', tenant: '' });

  const guard = useCallback(async (work: () => Promise<void>): Promise<void> => {
    setBusy(true);
    try {
      await work();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }, []);
  const refresh = useCallback(async (): Promise<Connection[]> => {
    const list = (await desktop?.cloudList()) ?? [];
    setConnections(list);
    return list;
  }, []);
  useEffect(() => void refresh(), [refresh]);

  const browse = useCallback(async (id: string, path: Array<{ id?: string; name: string }>): Promise<void> => {
    setEntries(await desktop!.cloudBrowse(id, path[path.length - 1]?.id));
    setTrail(path);
  }, []);
  const choose = (id: string): void => {
    setCurrent(id);
    setEntries(null);
    setTrail([]);
    const c = connections.find((x) => x.id === id);
    if (c?.connected) void guard(() => browse(id, [{ name: c.name }]));
  };

  if (!desktop) return null;
  const connection = connections.find((c) => c.id === current);
  return (
    <details className="cloud">
      <summary>{t('Cloud storage')}</summary>
      <div className="row">
        <select className="grow" aria-label="Storage" value={current} onChange={(e) => choose(e.target.value)}>
          <option value="">Choose a place...</option>
          {connections.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <select aria-label="Add a place" value={adding} onChange={(e) => setAdding(e.target.value)}>
          <option value="">Add...</option>
          {KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
        </select>
      </div>
      {adding && (
        <form className="command-form" onSubmit={(e) => {
          e.preventDefault();
          void guard(async () => {
            const id = adding === 'webdav'
              ? await desktop!.cloudAddWebDav(draft.name || 'WebDAV', draft.url, draft.username, draft.password)
              : await desktop!.cloudAddOAuth(adding, draft.name || KINDS.find((k) => k.id === adding)!.label, draft.clientId, draft.tenant || undefined);
            setAdding('');
            setDraft({ name: '', url: '', username: '', password: '', clientId: '', tenant: '' });
            await refresh();
            setCurrent(id);
          });
        }}>
          <label className="field"><span>Name</span><input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
          {adding === 'webdav' ? (
            <>
              <label className="field"><span>Address</span><input type="url" required placeholder="https://cloud.example.com/remote.php/dav/files/me/" value={draft.url} onChange={(e) => setDraft({ ...draft, url: e.target.value })} /></label>
              <label className="field"><span>User name</span><input autoComplete="off" required value={draft.username} onChange={(e) => setDraft({ ...draft, username: e.target.value })} /></label>
              <label className="field"><span>{t('Password')}</span><input type="password" autoComplete="off" required value={draft.password} onChange={(e) => setDraft({ ...draft, password: e.target.value })} /></label>
            </>
          ) : (
            <>
              <label className="field"><span>Application ID</span><input required value={draft.clientId} onChange={(e) => setDraft({ ...draft, clientId: e.target.value })} /><small className="hint">From an app your organization has registered with this service, with http://localhost/folio-oauth as its address.</small></label>
              {adding === 'onedrive' && <label className="field"><span>Tenant (optional)</span><input value={draft.tenant} onChange={(e) => setDraft({ ...draft, tenant: e.target.value })} /></label>}
            </>
          )}
          <div className="row end"><button type="button" onClick={() => setAdding('')}>{t('Cancel')}</button><button type="submit" className="primary" disabled={busy}>Add</button></div>
        </form>
      )}
      {connection && !connection.connected && (
        <button type="button" className="primary wide" disabled={busy} onClick={() => void guard(async () => {
          await desktop!.cloudConnect(connection.id);
          await refresh();
          await browse(connection.id, [{ name: connection.name }]);
        })}>Sign in to {connection.name}</button>
      )}
      {connection && entries && (
        <>
          <div className="row between">
            <span className="row">
              <button type="button" className="icon-mini" aria-label="Up a folder" disabled={trail.length < 2 || busy} onClick={() => void guard(() => browse(connection.id, trail.slice(0, -1)))}><ChevronLeft size={14} /></button>
              <strong className="trail">{trail[trail.length - 1]?.name}</strong>
            </span>
            <span className="row">
              <button type="button" className="icon-mini" aria-label="Refresh" disabled={busy} onClick={() => void guard(() => browse(connection.id, trail))}><RefreshCw size={14} /></button>
              {!connection.managed && <button type="button" className="icon-mini" aria-label={`Remove ${connection.name}`} title="Remove this place" onClick={() => void guard(async () => {
                await desktop!.cloudRemove(connection.id);
                setCurrent('');
                setEntries(null);
                await refresh();
              })}><Trash2 size={14} /></button>}
            </span>
          </div>
          <ul className="plain small" aria-label="Files">
            {entries.map((e) => (
              <li key={e.id} className="clickable" tabIndex={0} role="button" onClick={() => void guard(async () => {
                if (e.folder) await browse(connection.id, [...trail, { id: e.id, name: e.name }]);
                else {
                  const file = await desktop!.cloudOpen(connection.id, e.id);
                  await openAny(e.name, file);
                }
              })}>
                {e.folder ? <Folder size={14} /> : <File size={14} />}
                <span className="grow">{e.name}</span>
                <span className="muted">{sizeOf(e.size)}</span>
              </li>
            ))}
            {!entries.length && <li><span className="muted">This folder is empty.</span></li>}
          </ul>
          <button type="button" className="wide" disabled={!tab || busy} onClick={() => void guard(async () => {
            const name = await askText('Save here as', tab!.name);
            if (!name) return;
            await desktop!.cloudSave(connection.id, trail[trail.length - 1]?.id, /\.pdf$/i.test(name) ? name : `${name}.pdf`, (await committedTab(tab!.id)).bytes);
            toast(`Saved to ${connection.name}`, 'success');
            await browse(connection.id, trail);
          })}><CloudUpload size={15} /> Save this document here</button>
        </>
      )}
      {!connections.length && !adding && <p className="hint"><Plus size={12} /> Add a place to open and save documents there.</p>}
    </details>
  );
}
