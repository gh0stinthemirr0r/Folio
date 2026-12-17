// Documents whose key a Folio server holds: protecting one for named people, and afterwards changing who may open it and until when,
// withdrawing it, and seeing each time it was opened or refused.
import { useCallback, useEffect, useState } from 'react';
import { Ban, History, KeyRound, RefreshCw } from 'lucide-react';
import { multipart } from './Collab';
import { saveAsFile, server } from './platform';
import { DocTab, askText, committedTab, toast } from './store';
import { t } from './i18n';

interface RightsPolicy {
  users: string[];
  print: boolean;
  copy: boolean;
  modify: boolean;
  expiresAt: string | null;
}

interface RightsItem {
  id: string;
  name: string;
  policy: RightsPolicy;
  status: 'active' | 'expired' | 'revoked';
  revokeNote: string | null;
  createdAt: string;
  opens: number;
  refusals: number;
}

interface RightsEvent {
  at: string;
  actor: string;
  action: string;
  detail: { reason?: string } | null;
}

const decoder = new TextDecoder();

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const payload = body === undefined ? undefined : new TextEncoder().encode(JSON.stringify(body));
  const reply = await server.request(method, path, payload, payload ? 'application/json' : undefined);
  const data = reply.body.length ? (JSON.parse(decoder.decode(reply.body)) as T & { message?: string }) : ({} as T & { message?: string });
  if (reply.status >= 400) throw new Error(data.message ?? `The server answered ${reply.status}`);
  return data;
}

const ACTIONS: Record<string, string> = {
  'rights.protected': 'Protected',
  'rights.opened': 'Opened',
  'rights.denied': 'Refused',
  'rights.changed': 'Changed',
  'rights.revoked': 'Withdrawn',
};

const REASONS: Record<string, string> = {
  not_allowed: 'not named',
  expired: 'past its date',
  revoked: 'withdrawn',
  auth: 'not signed in',
  not_found: 'unknown',
};

function dayOf(iso: string | null): string {
  return iso ? iso.slice(0, 10) : '';
}

/** Protecting through the server, and the documents protected so far. */
export function ServerRights({ tab }: { tab?: DocTab }) {
  const [signedIn, setSignedIn] = useState<string | null>(null);
  const [items, setItems] = useState<RightsItem[]>([]);
  const [people, setPeople] = useState('');
  const [print, setPrint] = useState(true);
  const [copy, setCopy] = useState(false);
  const [modify, setModify] = useState(false);
  const [until, setUntil] = useState('');
  const [busy, setBusy] = useState(false);
  const [events, setEvents] = useState<{ id: string; list: RightsEvent[] } | null>(null);

  const refresh = useCallback(async () => {
    const status = await server.status().catch(() => null);
    setSignedIn(status?.email ?? null);
    if (!status?.email) return;
    setItems(await call<RightsItem[]>('GET', '/v1/rights').catch(() => []));
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!signedIn) {
    return (
      <section data-testid="server-rights">
        <h3>{t('Protect through a server')}</h3>
        <p className="hint">{t('Sign in to a Folio server under Share to protect documents that you can withdraw or let run out after they are sent.')}</p>
      </section>
    );
  }

  const protect = async (): Promise<void> => {
    if (!tab) return;
    const users = people.split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
    if (!users.length) {
      toast(t('Name at least one person, or a domain such as @example.com'), 'error');
      return;
    }
    setBusy(true);
    try {
      const policy = { users, print, copy, modify, expiresAt: until ? new Date(`${until}T23:59:59`).toISOString() : null, name: tab.name };
      const body = multipart({ policy: JSON.stringify(policy) }, [{ name: 'file', filename: tab.name, type: 'application/pdf', data: (await committedTab(tab.id)).bytes }]);
      const reply = await server.request('POST', '/v1/rights', body.data, body.type);
      if (reply.status !== 201) {
        const data = JSON.parse(decoder.decode(reply.body)) as { message?: string };
        throw new Error(data.message ?? `The server answered ${reply.status}`);
      }
      const saved = await saveAsFile(tab.name.replace(/\.pdf$/i, ' (protected).pdf'), reply.body, 'application/pdf');
      toast(saved ? `${t('Saved')} ${saved.name}. ${t('It opens only for the people named, through this server.')}` : t('The protected copy was not saved'), saved ? 'success' : 'info');
      setPeople('');
      await refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const change = async (item: RightsItem, patch: Partial<RightsPolicy>): Promise<void> => {
    try {
      await call('PATCH', `/v1/rights/${item.id}`, patch);
      await refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const withdraw = async (item: RightsItem): Promise<void> => {
    const note = await askText(t('Withdraw it, for everyone. Anything to tell those who try to open it?'), '');
    if (note === null) return;
    try {
      await call('POST', `/v1/rights/${item.id}/revoke`, { note: note || undefined });
      toast(`${item.name}: ${t('withdrawn')}`, 'success');
      await refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const showEvents = async (item: RightsItem): Promise<void> => {
    if (events?.id === item.id) {
      setEvents(null);
      return;
    }
    const detail = await call<{ events: RightsEvent[] }>('GET', `/v1/rights/${item.id}`).catch((e: Error) => {
      toast(e.message, 'error');
      return null;
    });
    if (detail) setEvents({ id: item.id, list: detail.events });
  };

  return (
    <section data-testid="server-rights">
      <h3>{t('Protect through a server')}</h3>
      <p className="hint">{t('The server keeps the key and gives it only to the people named, each time they open the file, until you withdraw it or its date passes. A program that had the key once could keep it.')}</p>
      <form onSubmit={(e) => {
        e.preventDefault();
        void protect();
      }}>
        <label>{t('Who may open it')} <input value={people} placeholder="pat@example.com, @example.com" onChange={(e) => setPeople(e.target.value)} /></label>
        <label className="check"><input type="checkbox" checked={print} onChange={(e) => setPrint(e.target.checked)} /> {t('Allow printing')}</label>
        <label className="check"><input type="checkbox" checked={copy} onChange={(e) => setCopy(e.target.checked)} /> {t('Allow copying')}</label>
        <label className="check"><input type="checkbox" checked={modify} onChange={(e) => setModify(e.target.checked)} /> {t('Allow changes')}</label>
        <label>{t('Until')} <input type="date" value={until} onChange={(e) => setUntil(e.target.value)} /></label>
        <button type="submit" className="primary" disabled={!tab || busy}><KeyRound size={14} /> {t('Protect and save a copy')}</button>
      </form>
      <div className="row">
        <h4>{t('Protected through the server')}</h4>
        <button type="button" className="icon-mini" aria-label={t('Refresh')} onClick={() => void refresh()}><RefreshCw size={14} /></button>
      </div>
      {items.length === 0 ? <p className="hint">{t('None yet.')}</p> : (
        <ul className="plain" data-testid="rights-list">
          {items.map((item) => (
            <li key={item.id}>
              <div className="row wrap">
                <strong>{item.name}</strong>
                <span className={`badge ${item.status}`}>{t(item.status === 'active' ? 'Active' : item.status === 'expired' ? 'Expired' : 'Withdrawn')}</span>
                <small>{item.opens} {t('opened')}, {item.refusals} {t('refused')}</small>
              </div>
              <small className="hint">{item.policy.users.join(', ')}{item.policy.expiresAt ? ` · ${t('until')} ${dayOf(item.policy.expiresAt)}` : ''}{item.revokeNote ? ` · ${item.revokeNote}` : ''}</small>
              <div className="row wrap">
                {item.status !== 'revoked' && (
                  <>
                    <button type="button" onClick={() => void askText(t('Who may open it'), item.policy.users.join(', ')).then((v) => {
                      if (v !== null) void change(item, { users: v.split(/[,;\s]+/).filter(Boolean) });
                    })}>{t('People')}</button>
                    <input type="date" aria-label={`${t('Until')} ${item.name}`} value={dayOf(item.policy.expiresAt)} onChange={(e) => void change(item, { expiresAt: e.target.value ? new Date(`${e.target.value}T23:59:59`).toISOString() : null })} />
                    <button type="button" onClick={() => void withdraw(item)}><Ban size={14} /> {t('Withdraw')}</button>
                  </>
                )}
                <button type="button" onClick={() => void showEvents(item)}><History size={14} /> {t('Activity')}</button>
              </div>
              {events?.id === item.id && (
                <ol className="plain" data-testid="rights-events">
                  {events.list.map((e, i) => (
                    <li key={i}><small>{e.at.replace('T', ' ').slice(0, 16)} · {t(ACTIONS[e.action] ?? e.action)} · {e.actor}{e.detail?.reason ? ` (${t(REASONS[e.detail.reason] ?? e.detail.reason)})` : ''}</small></li>
                  ))}
                </ol>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The key for a document a Folio server holds, asked of the server signed in to. Null, having said why, when it cannot be had. */
export async function rightsKey(name: string, where: { server: string; id: string }): Promise<{ password: string; permissions: { print: boolean; copy: boolean; modify: boolean }; expiresAt: string | null; owner: boolean } | null> {
  const status = await server.status().catch(() => null);
  if (!status?.email) {
    toast(`${name} ${t('opens through the Folio server at')} ${where.server}. ${t('Sign in to it under Share, then open the file again.')}`, 'error');
    return null;
  }
  try {
    return await call('POST', `/v1/rights/${encodeURIComponent(where.id)}/open`);
  } catch (e) {
    const elsewhere = status.origin && new URL(where.server, 'http://x').origin !== new URL(status.origin, 'http://x').origin;
    toast(`${name}: ${(e as Error).message}${elsewhere ? ` ${t('It belongs to the server at')} ${where.server}.` : ''}`, 'error');
    return null;
  }
}
