// Working with a Folio server: documents and versions, shared reviews whose comments sync between
// people, sending documents for signature, web forms, and running the server for those who administer it.
import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle, CloudUpload, Copy, History, LogOut, RefreshCw, Send, ShieldCheck, Trash2, Users } from 'lucide-react';
import { CommentData, IncomingComment, KnownComments, baselineComments, planCommentSync, settleCommentSync } from '@folio/core';
import { run } from './engine';
import { pickFiles, saveAsFile, server } from './platform';
import { DocTab, Rect, committedTab, askText, get, openDocument, replaceBytes, set, setPrefs, toast, useStore } from './store';

class ServerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const encoder = new TextEncoder();

const count = (n: number, thing: string): string => `${n} ${thing}${n === 1 ? '' : 's'}`;

/** A request body with files in it. Built by hand, because it may have to cross the bridge to the desktop process as bytes. */
export function multipart(fields: Record<string, string>, files: Array<{ name: string; filename: string; type: string; data: Uint8Array }>): { data: Uint8Array; type: string } {
  const boundary = `folio${crypto.randomUUID().replace(/-/g, '')}`;
  const parts: Uint8Array[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) {
    parts.push(encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename.replace(/["\r\n]/g, '_')}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.data, encoder.encode('\r\n'));
  }
  parts.push(encoder.encode(`--${boundary}--\r\n`));
  const data = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    data.set(p, at);
    at += p.length;
  }
  return { data, type: `multipart/form-data; boundary=${boundary}` };
}

interface Me {
  id: string;
  email: string;
  name: string;
  role: string;
}

class Api {
  constructor(readonly onSignedOut: () => void) {}

  async call<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    let data: Uint8Array | undefined;
    let type: string | undefined;
    if (body instanceof Uint8Array) {
      data = body;
      type = 'application/pdf';
    } else if (body && typeof body === 'object' && 'data' in body && 'type' in body && (body as { data: unknown }).data instanceof Uint8Array) {
      ({ data, type } = body as { data: Uint8Array; type: string });
    } else if (body !== undefined) {
      data = encoder.encode(JSON.stringify(body));
      type = 'application/json';
    }
    const r = await server.request(method, path, data, type);
    const json = r.contentType.includes('json');
    const text = (): string => new TextDecoder().decode(r.body);
    if (r.status >= 400) {
      let message = `The server answered ${r.status}`;
      if (json) message = (JSON.parse(text()) as { message?: string }).message ?? message;
      if (r.status === 401) this.onSignedOut();
      throw new ServerError(r.status, message);
    }
    return (json ? JSON.parse(text()) : r.body) as T;
  }
}

/** What an open tab has to do with the server. */
interface TabLink {
  documentId?: string;
  version?: number;
  /** The bytes as last saved to the server, for telling whether there is anything new to save. */
  savedBytes?: Uint8Array;
  reviewId?: string;
  cursor: number;
  known: KnownComments;
}

const links = new Map<string, TabLink>();
const linkOf = (tabId: string): TabLink => {
  let l = links.get(tabId);
  if (!l) links.set(tabId, (l = { cursor: 0, known: {} }));
  return l;
};

const sharedComments = async (t: DocTab): Promise<CommentData[]> => (await run('comments.shared', { bytes: t.bytes, params: {}, fileName: t.name, password: t.password })).report as CommentData[];

const liveTab = (id: string): DocTab | undefined => get().tabs.find((t) => t.id === id);

/** A review to open once the person is signed in, from a link in an invitation. */
let pendingReview: string | null = null;
/** The same, for a document someone shared. */
let pendingDocument: string | null = null;

/** Follows the links the server sends people to: review invitations, and the way back from single sign-on. */
export async function followServerLink(hash: string): Promise<void> {
  const m = /^#\/(reviews|documents|sso)\/([\w-]+)/.exec(hash);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (m[1] === 'reviews') pendingReview = m[2];
  else if (m[1] === 'documents') pendingDocument = m[2];
  else {
    try {
      await server.finishSso(m[2]);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }
  // Last, because the panel looks for a sign-in as it opens.
  set({ group: 'Share', command: null });
}

function SignIn({ onDone }: { onDone: () => void }) {
  const [address, setAddress] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [fixed, setFixed] = useState(!server.needsAddress);
  const [methods, setMethods] = useState<{ oidc: boolean; passwords: boolean } | null>(null);
  const check = useCallback((where: string) => {
    if (server.needsAddress && !where) return;
    setError('');
    void server.config(where).then(setMethods, (e: Error) => {
      setMethods(null);
      if (where || !server.needsAddress) setError(e.message);
    });
  }, []);
  useEffect(() => {
    void server.status().then((s) => {
      if (s.fixed) setFixed(true);
      setAddress(s.origin ?? '');
      check(s.origin ?? '');
    });
  }, [check]);
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setError('');
    try {
      await server.signIn(address, email, password);
      setPassword('');
      onDone();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <form className="command-form" onSubmit={(e) => void submit(e)}>
      <h3><Users size={16} /> Connect to a Folio server</h3>
      <p className="summary">Share documents, review them together, send them for signature and publish web forms.</p>
      {!fixed && <label className="field"><span>Server address</span><input type="url" placeholder="https://folio.example.com" value={address} onChange={(e) => setAddress(e.target.value)} onBlur={() => check(address)} /></label>}
      {methods?.passwords !== false && (
        <>
          <label className="field"><span>Email</span><input type="email" required autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
          <label className="field"><span>Password</span><input type="password" required autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></label>
        </>
      )}
      {error && <p className="notice" role="alert">{error}</p>}
      {methods?.passwords !== false && <button className="primary wide" type="submit">Sign in</button>}
      {methods?.oidc && <button className="wide" type="button" onClick={() => void server.signInSso(address).then(onDone, (e: Error) => setError(e.message))}>Sign in with your organization</button>}
    </form>
  );
}

/** Puts the open document on the server, as a new document or a new version, if it has changed. */
async function saveToServer(api: Api, tab: DocTab): Promise<TabLink> {
  tab = await committedTab(tab.id);
  const link = linkOf(tab.id);
  if (link.documentId && link.savedBytes === tab.bytes) return link;
  if (link.documentId) {
    const d = await api.call<{ current_version: number }>('POST', `/v1/documents/${link.documentId}/versions?base=${link.version}&message=${encodeURIComponent('Saved from Folio')}`, tab.bytes);
    link.version = d.current_version;
  } else {
    const d = await api.call<{ id: string; current_version: number }>('POST', `/v1/documents?name=${encodeURIComponent(tab.name)}`, tab.bytes);
    link.documentId = d.id;
    link.version = d.current_version;
  }
  link.savedBytes = tab.bytes;
  return link;
}

interface DocumentRow {
  id: string;
  name: string;
  current_version: number;
  updated_at: string;
}

interface DocumentDetail extends DocumentRow {
  versions: Array<{ version: number; size: number; message: string | null; created_at: string }>;
  shares: Array<{ email: string; access: string }>;
}

interface SpaceDetail {
  id: string;
  name: string;
  mine: boolean;
  documents: Array<{ id: string; name: string; pages: number }>;
  members: Array<{ id: string; email: string; name: string }>;
}

/** Full-text search across documents in a shared space. */
function Spaces({ api, tick, can }: { api: Api; tick: number; can: (p: string) => boolean }) {
  const [spaces, setSpaces] = useState<Array<{ id: string; name: string; documents: number }>>([]);
  const [space, setSpace] = useState<SpaceDetail | null>(null);
  const [mine, setMine] = useState<DocumentRow[]>([]);
  const [query, setQuery] = useState('');
  const [member, setMember] = useState('');
  const [hits, setHits] = useState<Array<{ document: string; page: number; snippet: string }>>([]);
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(() => void api.call<typeof spaces>('GET', '/v1/spaces').then(setSpaces, () => setSpaces([])), [api]);
  useEffect(refresh, [refresh, tick]);
  const open = useCallback(async (id: string) => {
    setSpace(await api.call<SpaceDetail>('GET', `/v1/spaces/${id}`));
    setMine(await api.call<DocumentRow[]>('GET', '/v1/documents'));
    setQuery('');
    setHits([]);
  }, [api]);
  const guard = (work: () => Promise<void>) => (): void => {
    setBusy(true);
    void work().catch((e: Error) => toast(e.message, 'error')).finally(() => setBusy(false));
  };
  return (
    <details>
      <summary>Spaces ({spaces.length})</summary>
      <p className="hint">Search across the documents you keep together.</p>
      {can('docs.write') && <button type="button" className="wide" onClick={guard(async () => {
        const name = await askText('Name this space');
        if (!name) return;
        const made = await api.call<{ id: string }>('POST', '/v1/spaces', { name });
        refresh();
        await open(made.id);
      })}>New space</button>}
      <ul className="plain">
        {spaces.map((s) => <li key={s.id}><button type="button" className="row-link" disabled={busy} aria-pressed={space?.id === s.id} onClick={guard(() => open(s.id))}><span className="grow">{s.name}</span><span className="muted">{count(s.documents, 'document')}</span></button></li>)}
      </ul>
      {space && (
        <div className="space">
          <h4>{space.name}</h4>
          <ul className="plain small">
            {space.documents.map((d) => (
              <li key={d.id}>
                <span className="grow">{d.name}<small className="muted"> {count(d.pages, 'page')}</small></span>
                <button className="icon-mini" title="Take out of this space" aria-label={`Take ${d.name} out of this space`} onClick={guard(async () => {
                  await api.call('DELETE', `/v1/spaces/${space.id}/documents/${d.id}`);
                  await open(space.id);
                  refresh();
                })}><Trash2 size={14} /></button>
              </li>
            ))}
          </ul>
          <select aria-label="Add a document to this space" value="" onChange={(e) => {
            const documentId = e.target.value;
            if (documentId) guard(async () => {
              await api.call('POST', `/v1/spaces/${space.id}/documents`, { documentId });
              await open(space.id);
              refresh();
            })();
          }}>
            <option value="">Add a document...</option>
            {mine.filter((d) => !space.documents.some((x) => x.id === d.id)).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
          {space.mine && (
            <form className="row" onSubmit={(e) => {
              e.preventDefault();
              guard(async () => {
                await api.call('POST', `/v1/spaces/${space.id}/members`, { email: member });
                setMember('');
                await open(space.id);
              })();
            }}>
              <input className="grow" aria-label="Add someone to this space" type="email" placeholder="Add someone by email" value={member} onChange={(e) => setMember(e.target.value)} />
              <button type="submit" disabled={!member}>Add</button>
            </form>
          )}
          {space.members.length > 0 && <p className="muted small">With {space.members.map((m) => m.email).join(', ')}</p>}
          <form className="row" onSubmit={(event) => {
            event.preventDefault();
            if (!query.trim() || busy) return;
            guard(async () => {
              const matches = await api.call<typeof hits>('POST', `/v1/spaces/${space.id}/search`, { query: query.trim() });
              setHits(matches);
              if (!matches.length) toast('No matches in this space.');
            })();
          }}>
            <input className="grow" type="search" aria-label="Search this space" placeholder="Search this space" value={query} disabled={busy} onChange={(e) => { setQuery(e.target.value); setHits([]); }} />
            <button type="submit" className="primary" disabled={!query.trim() || busy}>Search</button>
          </form>
          {hits.length > 0 && <ul className="plain small">{hits.map((h, i) => <li key={i}><span className="grow"><strong>{h.document}, page {h.page}</strong><br />{h.snippet}</span></li>)}</ul>}
        </div>
      )}
    </details>
  );
}

function Documents({ api, tab, tick, can }: { api: Api; tab?: DocTab; tick: number; can: (p: string) => boolean }) {
  const [docs, setDocs] = useState<DocumentRow[]>([]);
  const [detail, setDetail] = useState<DocumentDetail | null>(null);
  const [shareWith, setShareWith] = useState('');
  const [access, setAccess] = useState('view');
  const refresh = useCallback(() => void api.call<DocumentRow[]>('GET', '/v1/documents').then(setDocs, (e: Error) => toast(e.message, 'error')), [api]);
  useEffect(refresh, [refresh, tick]);
  const documentId = tab ? links.get(tab.id)?.documentId : undefined;
  const refreshDetail = useCallback(() => {
    if (documentId) void api.call<DocumentDetail>('GET', `/v1/documents/${documentId}`).then(setDetail, () => setDetail(null));
    else setDetail(null);
  }, [api, documentId]);
  useEffect(refreshDetail, [refreshDetail, tab?.bytes]);
  const open = async (id: string, name: string, version?: number): Promise<void> => {
    try {
      const bytes = await api.call<Uint8Array>('GET', `/v1/documents/${id}/content${version ? `?version=${version}` : ''}`);
      const t = await openDocument(version ? `${name.replace(/\.pdf$/i, '')} (version ${version}).pdf` : name, bytes);
      if (t && !version) {
        const d = await api.call<DocumentDetail>('GET', `/v1/documents/${id}`);
        links.set(t.id, { documentId: id, version: d.current_version, savedBytes: t.bytes, cursor: 0, known: {} });
      }
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  // A link in a sharing notice names a document to open.
  useEffect(() => {
    const id = pendingDocument;
    if (!id) return;
    pendingDocument = null;
    void api.call<DocumentRow>('GET', `/v1/documents/${id}`).then((d) => open(d.id, d.name), (e: Error) => toast(e.message, 'error'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);
  return (
    <section>
      <h3>Documents</h3>
      {tab && can('docs.write') && (
        <button className="wide" onClick={async () => {
          try {
            const before = linkOf(tab.id).documentId;
            const link = await saveToServer(api, tab);
            toast(before ? `Saved as version ${link.version}` : `${tab.name} is on the server`, 'success');
            refresh();
            refreshDetail();
          } catch (e) {
            toast(e instanceof ServerError && e.status === 409 ? `${e.message}. Open the latest version to carry on.` : (e as Error).message, 'error');
          }
        }}><CloudUpload size={15} /> {documentId ? 'Save a new version' : 'Save to the server'}</button>
      )}
      {detail && (
        <>
          {can('docs.share') && <form className="row" onSubmit={async (e) => {
            e.preventDefault();
            try {
              await api.call('POST', `/v1/documents/${detail.id}/shares`, { email: shareWith.trim(), access });
              setShareWith('');
              refreshDetail();
            } catch (err) {
              toast((err as Error).message, 'error');
            }
          }}>
            <input className="full" type="email" required aria-label="Share with" placeholder="Share with (email)" value={shareWith} onChange={(e) => setShareWith(e.target.value)} />
            <select aria-label="Access" value={access} onChange={(e) => setAccess(e.target.value)}><option value="view">Can view</option><option value="edit">Can edit</option></select>
            <button type="submit">Share</button>
          </form>}
          {can('docs.share') && <button type="button" disabled={!shareWith.trim()} onClick={async () => {
            try {
              await api.call('POST', `/v1/documents/${detail.id}/email`, { to: shareWith.trim() });
              toast(`A copy is on its way to ${shareWith.trim()}`);
              setShareWith('');
            } catch (err) {
              toast((err as Error).message, 'error');
            }
          }}>Email a copy</button>}
          {can('docs.share') && detail.shares.length > 0 && <ul className="plain">{detail.shares.map((s) => <li key={s.email}><span className="grow">{s.email}</span><span className="muted">{s.access}</span><button className="icon-mini" title="Stop sharing" aria-label={`Stop sharing with ${s.email}`} onClick={async () => {
            await api.call('DELETE', `/v1/documents/${detail.id}/shares/${encodeURIComponent(s.email)}`);
            refreshDetail();
          }}><Trash2 size={14} /></button></li>)}</ul>}
          <details>
            <summary><History size={13} /> Version history ({detail.versions.length})</summary>
            <ul className="plain">{[...detail.versions].reverse().map((v) => <li key={v.version}><button type="button" className="row-link" onClick={() => void open(detail.id, detail.name, v.version)}><span className="grow">Version {v.version}{v.message ? `: ${v.message}` : ''}</span><span className="muted">{new Date(v.created_at).toLocaleDateString()}</span></button></li>)}</ul>
          </details>
        </>
      )}
      <ul className="plain">
        {docs.map((d) => <li key={d.id}><button type="button" className="row-link" onClick={() => void open(d.id, d.name)}><span className="grow">{d.name}</span><span className="muted">v{d.current_version}</span></button></li>)}
      </ul>
      {!docs.length && <p className="empty">Nothing here yet.</p>}
    </section>
  );
}

interface ReviewRow {
  id: string;
  doc_id: string;
  title: string;
  status: string;
  deadline: string | null;
  kind: string;
}

interface Tracker {
  title: string;
  status: string;
  kind: string;
  manager: boolean;
  member: boolean;
  members: Array<{ email: string; status: string; comments: number; decision: string | null }>;
}

/** Brings this copy and the server into step. */
async function syncReview(api: Api, tabId: string, me: Me): Promise<{ sent: number; received: number; overruled: number; errors: string[] }> {
  const link = linkOf(tabId);
  const start = liveTab(tabId);
  if (!start || !link.reviewId) return { sent: 0, received: 0, overruled: 0, errors: [] };
  const incoming = await api.call<{ cursor: number; comments: IncomingComment[] }>('GET', `/v1/reviews/${link.reviewId}/comments?since=${link.cursor}`);
  const plan = planCommentSync(await sharedComments(start), link.known, incoming.comments, me.name);
  const errors: string[] = [];
  let tab = start;
  if (plan.apply.length || plan.removeHere.length) {
    const out = await run('comments.applyShared', { bytes: tab.bytes, params: { comments: plan.apply, remove: plan.removeHere }, fileName: tab.name, password: tab.password });
    errors.push(...((out.report as { errors: string[] }).errors));
    // If the person changed the document while this ran, what they did stands, and the next sync picks up from there.
    if (liveTab(tabId)?.bytes !== start.bytes) return { sent: 0, received: 0, overruled: 0, errors };
    if (out.bytes) {
      replaceBytes(tabId, out.bytes, 'Sync comments');
      tab = liveTab(tabId) ?? tab;
    }
  }
  const sent: Record<string, number> = {};
  const base = `/v1/reviews/${link.reviewId}/comments`;
  for (const c of plan.send) sent[c.id] = (await api.call<{ seq: number }>('POST', base, c)).seq;
  for (const c of plan.change) {
    try {
      sent[c.id] = (await api.call<{ seq: number }>('PATCH', `${base}/${encodeURIComponent(c.id)}`, c)).seq;
    } catch (e) {
      // A comment that came with the document is new to the server.
      if (e instanceof ServerError && e.status === 404) sent[c.id] = (await api.call<{ seq: number }>('POST', base, c)).seq;
      else throw e;
    }
  }
  for (const id of plan.remove) {
    await api.call('DELETE', `${base}/${encodeURIComponent(id)}`).catch((e: unknown) => {
      if (!(e instanceof ServerError && e.status === 404)) throw e;
    });
  }
  link.known = settleCommentSync(link.known, plan, incoming.comments, sent, await sharedComments(tab), me.name);
  link.cursor = incoming.cursor;
  return { sent: plan.send.length + plan.change.length + plan.remove.length, received: plan.apply.length + plan.removeHere.length - plan.overruled.length, overruled: plan.overruled.length, errors };
}

function Reviews({ api, tab, me, tick, can }: { api: Api; tab?: DocTab; me: Me; tick: number; can: (p: string) => boolean }) {
  const [list, setList] = useState<ReviewRow[]>([]);
  const [members, setMembers] = useState('');
  const [deadline, setDeadline] = useState('');
  const [kind, setKind] = useState('review');
  const [tracker, setTracker] = useState<Tracker | null>(null);
  const [syncing, setSyncing] = useState(false);
  const refresh = useCallback(() => void api.call<ReviewRow[]>('GET', '/v1/reviews').then(setList, () => setList([])), [api]);
  useEffect(refresh, [refresh, tick]);
  const reviewId = tab ? links.get(tab.id)?.reviewId : undefined;
  const tabId = tab?.id;
  const refreshTracker = useCallback(() => {
    if (reviewId) void api.call<Tracker>('GET', `/v1/reviews/${reviewId}`).then(setTracker, () => setTracker(null));
    else setTracker(null);
  }, [api, reviewId]);
  useEffect(refreshTracker, [refreshTracker, tick]);

  const sync = useCallback(async (quiet: boolean): Promise<void> => {
    if (!tabId || !links.get(tabId)?.reviewId || get().busy) return;
    setSyncing(true);
    try {
      const r = await syncReview(api, tabId, me);
      const words = [`Sent ${r.sent}`, `received ${r.received}`];
      if (r.overruled) words.push(`${count(r.overruled, 'change')} did not stand, because the comment is someone else's or was changed since`);
      if (r.errors.length) toast(`Some comments could not be shown here. ${r.errors[0]}`, 'error');
      if (!quiet || r.received || r.overruled) toast(words.join(', '), 'success');
      refreshTracker();
    } catch (e) {
      if (!quiet) toast((e as Error).message, 'error');
    } finally {
      setSyncing(false);
    }
  }, [api, me, refreshTracker, tabId]);

  // Comments keep moving while the panel is open, as they do in a shared review.
  const open = tracker?.status === 'open';
  useEffect(() => {
    if (!reviewId || !open) return;
    const timer = setInterval(() => void sync(true), 30000);
    return () => clearInterval(timer);
  }, [open, reviewId, sync]);

  const openReview = useCallback(async (r: Pick<ReviewRow, 'id' | 'doc_id'>): Promise<void> => {
    try {
      const d = await api.call<DocumentRow>('GET', `/v1/documents/${r.doc_id}`);
      const bytes = await api.call<Uint8Array>('GET', `/v1/documents/${r.doc_id}/content`);
      const t = await openDocument(d.name, bytes);
      if (!t) return;
      links.set(t.id, { documentId: r.doc_id, version: d.current_version, savedBytes: t.bytes, reviewId: r.id, cursor: 0, known: baselineComments(await sharedComments(t)) });
      const out = await syncReview(api, t.id, me);
      toast(`Opened, with ${count(out.received, 'comment')} from the review`, 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }, [api, me]);

  // An invitation link names a review to go to.
  useEffect(() => {
    const id = pendingReview;
    if (!id) return;
    pendingReview = null;
    void api.call<Tracker & { doc_id: string; id: string }>('GET', `/v1/reviews/${id}`).then((r) => openReview({ id, doc_id: r.doc_id }), (e: Error) => toast(e.message, 'error'));
  }, [api, openReview]);

  const decide = async (decision: string): Promise<void> => {
    try {
      await sync(true);
      await api.call('POST', `/v1/reviews/${reviewId}/decision`, { decision });
      toast('Your decision is recorded', 'success');
      refreshTracker();
      refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  return (
    <section>
      <h3>Reviews</h3>
      {tab && !reviewId && can('reviews.manage') && (
        <form onSubmit={async (e) => {
          e.preventDefault();
          try {
            const link = await saveToServer(api, tab);
            const r = await api.call<{ id: string }>('POST', '/v1/reviews', { documentId: link.documentId, title: tab.name, kind, members: members.split(/[\s,;]+/).filter(Boolean), deadline: deadline ? new Date(`${deadline}T23:59:59`).toISOString() : undefined });
            link.reviewId = r.id;
            link.cursor = 0;
            link.known = baselineComments(await sharedComments(tab));
            setMembers('');
            toast(kind === 'approval' ? 'Sent for approval' : 'Review started. Invitations are on their way.', 'success');
            refresh();
            refreshTracker();
          } catch (err) {
            toast((err as Error).message, 'error');
          }
        }}>
          <label className="field"><span>Ask people about this document</span><input aria-label="Reviewers" placeholder="Email addresses" value={members} onChange={(e) => setMembers(e.target.value)} /></label>
          <div className="row">
            <label className="field grow"><span>Kind</span><select value={kind} onChange={(e) => setKind(e.target.value)}><option value="review">Review</option><option value="approval">Approval</option></select></label>
            <label className="field grow"><span>Deadline</span><input type="date" value={deadline} onChange={(e) => setDeadline(e.target.value)} /></label>
          </div>
          <button type="submit" className="wide" disabled={!members.trim()}><Send size={15} /> Start</button>
        </form>
      )}
      {reviewId && tracker && (
        <div className="tracker">
          <p className="row between"><strong>{tracker.title}</strong><span className="tag">{tracker.status}</span></p>
          <dl className="kv">{tracker.members.map((m) => <div key={m.email}><dt>{m.email}</dt><dd>{m.decision ?? m.status}, {count(m.comments, 'comment')}</dd></div>)}</dl>
          {tracker.status === 'open' && <small className="hint">Comments sync every 30 seconds while this panel is open.</small>}
          <div className="row">
            {tracker.status === 'open' && <button className="grow" disabled={syncing} onClick={() => void sync(false)}><RefreshCw size={15} /> Sync now</button>}
            {tracker.member && tracker.status === 'open' && tracker.kind !== 'approval' && <button onClick={() => void decide('done')}><CheckCircle size={15} /> I am done</button>}
            {tracker.member && tracker.status === 'open' && tracker.kind === 'approval' && (
              <>
                <button onClick={() => void decide('approved')}>Approve</button>
                <button onClick={() => void decide('rejected')}>Reject</button>
              </>
            )}
            {tracker.manager && ['open', 'closed', 'approved'].includes(tracker.status) && (
              <button onClick={async () => {
                try {
                  await sync(true);
                  const r = await api.call<{ merged: number; version: number; errors: string[] }>('POST', `/v1/reviews/${reviewId}/merge`, {});
                  const link = linkOf(tab!.id);
                  const bytes = await api.call<Uint8Array>('GET', `/v1/documents/${link.documentId}/content`);
                  replaceBytes(tab!.id, bytes, 'Merge review');
                  link.reviewId = undefined;
                  link.version = r.version;
                  link.savedBytes = liveTab(tab!.id)?.bytes;
                  toast(`Merged ${count(r.merged, 'comment')} into version ${r.version}${r.errors.length ? `. ${r.errors.length} could not be merged.` : ''}`, r.errors.length ? 'error' : 'success');
                  refresh();
                  refreshTracker();
                } catch (e) {
                  toast((e as Error).message, 'error');
                }
              }}>Merge and close</button>
            )}
          </div>
        </div>
      )}
      <ul className="plain">
        {list.map((r) => <li key={r.id}><button type="button" className="row-link" onClick={() => void openReview(r)}><span className="grow">{r.title}{r.deadline && <small className="muted"> due {new Date(r.deadline).toLocaleDateString()}</small>}</span><span className="tag">{r.kind === 'approval' ? `approval ${r.status}` : r.status}</span></button></li>)}
      </ul>
    </section>
  );
}

interface Recipient {
  name: string;
  email: string;
  accessCode: string;
  phone: string;
  /** Has the server's identity service check who they are, by an ID or questions, before they see the document. */
  idCheck: boolean;
  fields: Array<{ kind: string; page: number; rect: Rect; label?: string; required?: boolean }>;
}

const NO_ONE: Recipient = { name: '', email: '', accessCode: '', phone: '', idCheck: false, fields: [] };

function Envelopes({ api, tab, tick }: { api: Api; tab?: DocTab; tick: number }) {
  const [recipients, setRecipients] = useState<Recipient[]>([NO_ONE]);
  const [message, setMessage] = useState('');
  const [sent, setSent] = useState<Array<{ id: string; name: string; status: string; payment?: { status: string } | null }>>([]);
  const [links_, setLinks] = useState<Array<{ email: string; url: string }>>([]);
  const [textTags, setTextTags] = useState(false);
  const [shareTemplate, setShareTemplate] = useState(false);
  const [brand, setBrand] = useState({ company: '', color: '#0b6e78', consentText: '', logo: '' });
  const [payment, setPayment] = useState({ amount: '', currency: 'usd', description: '' });
  const [templates, setTemplates] = useState<Array<{ id: string; name: string; message: string | null; mine: boolean; shared: number; roles: Array<{ role: string; fields: Recipient['fields'] }> }>>([]);
  const refreshTemplates = useCallback(() => void api.call<typeof templates>('GET', '/v1/templates').then(setTemplates, () => setTemplates([])), [api]);
  useEffect(refreshTemplates, [refreshTemplates, tick]);
  const refresh = useCallback(() => void api.call<typeof sent>('GET', '/v1/envelopes').then(setSent, () => setSent([])), [api]);
  useEffect(refresh, [refresh, tick]);
  const update = (i: number, patch: Partial<Recipient>): void => setRecipients((list) => list.map((r, n) => (n === i ? { ...r, ...patch } : r)));
  // People can see on the page where each signer's places are, until the envelope goes.
  useEffect(() => {
    set({ marks: recipients.flatMap((r, i) => r.fields.map((f) => ({ page: f.page, rect: f.rect, label: `${r.name || `Signer ${i + 1}`}: ${f.kind}` }))) });
    return () => set({ marks: [] });
  }, [recipients]);
  const place = (i: number, kind: string): void => set({ tool: { kind: 'pick', label: kind, hint: `Drag where ${recipients[i].name || 'this person'}'s ${kind} goes.`, onPick: ({ page, rect }) => setRecipients((list) => list.map((r, n) => (n === i ? { ...r, fields: [...r.fields, { kind, page, rect, ...(kind === 'text' || kind === 'checkbox' ? { label: kind === 'text' ? 'Text' : 'I agree', required: true } : {}) }] } : r))) } });
  const send = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!tab) return;
    try {
      const branding = brand.company || brand.consentText || brand.logo ? { company: brand.company || undefined, color: brand.color, consentText: brand.consentText || undefined, logo: brand.logo || undefined } : undefined;
      const noDecimals = ['jpy', 'krw', 'vnd', 'clp', 'isk', 'huf'].includes(payment.currency.toLowerCase());
      const paying = payment.amount.trim() ? { amount: Math.round(Number(payment.amount) * (noDecimals ? 1 : 100)), currency: payment.currency, description: payment.description || undefined } : undefined;
      const envelope = { name: tab.name, message: message || undefined, textTags, branding, payment: paying, recipients: recipients.map((r, i) => ({ name: r.name, email: r.email, step: i + 1, accessCode: r.accessCode || undefined, phone: r.phone || undefined, idCheck: r.idCheck || undefined, fields: r.fields })) };
      const body = multipart({ envelope: JSON.stringify(envelope) }, [{ name: 'file', filename: tab.name, type: 'application/pdf', data: (await committedTab(tab.id)).bytes }]);
      const r = await api.call<{ links: Array<{ email: string; url: string }> }>('POST', '/v1/envelopes', body);
      setLinks(r.links);
      toast(`Sent to ${r.links.map((l) => l.email).join(', ')}`, 'success');
      setRecipients([NO_ONE]);
      setMessage('');
      refresh();
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  };
  return (
    <section>
      <h3>Send for signature</h3>
      <button type="button" className="wide" onClick={async () => {
        try {
          const cert = await api.call<Uint8Array>('GET', '/v1/pki/ca.cer');
          const value = btoa(String.fromCharCode(...cert));
          const { trustedCertificates } = get().prefs;
          if (!trustedCertificates.includes(value)) setPrefs({ trustedCertificates: [...trustedCertificates, value] });
          toast('Documents this server seals now show as trusted on this device', 'success');
        } catch (e) {
          toast((e as Error).message, 'error');
        }
      }}><ShieldCheck size={15} /> Trust documents sealed by this server</button>
      {tab ? (
        <form onSubmit={(e) => void send(e)}>
          {recipients.map((r, i) => (
            <fieldset key={i} className="recipient">
              <legend>Signer {i + 1}{recipients.length > 1 && <button type="button" className="icon-mini" title="Remove this signer" aria-label={`Remove signer ${i + 1}`} onClick={() => setRecipients(recipients.filter((_, n) => n !== i))}><Trash2 size={13} /></button>}</legend>
              <input aria-label="Signer name" required placeholder="Name" value={r.name} onChange={(e) => update(i, { name: e.target.value })} />
              <input aria-label="Signer email" required type="email" placeholder="Email" value={r.email} onChange={(e) => update(i, { email: e.target.value })} />
              <input aria-label="Access code, optional" placeholder="Access code (optional)" autoComplete="off" value={r.accessCode} onChange={(e) => update(i, { accessCode: e.target.value })} />
              <input aria-label="Phone for a texted code, optional" placeholder="Or phone, for a texted code" type="tel" autoComplete="off" value={r.phone} onChange={(e) => update(i, { phone: e.target.value })} />
              <label className="check" title="The server's identity service checks a government ID, or asks questions only they could answer, before they see the document"><input type="checkbox" checked={r.idCheck} onChange={(e) => update(i, { idCheck: e.target.checked })} /> Check their ID first</label>
              <div className="row">
                <button type="button" onClick={() => place(i, 'signature')}>Signature</button>
                <button type="button" onClick={() => place(i, 'initials')}>Initials</button>
                <button type="button" onClick={() => place(i, 'date')}>Date</button>
                <button type="button" onClick={() => place(i, 'text')}>Text</button>
                <button type="button" onClick={() => place(i, 'checkbox')}>Check box</button>
              </div>
              {r.fields.length ? (
                <div className="row">{r.fields.map((f, n) => (
                  <span key={n} className="place">
                    <button type="button" className="chip" title="Remove this place" aria-label={`Remove the ${f.kind} on page ${f.page}`} onClick={() => update(i, { fields: r.fields.filter((_, x) => x !== n) })}>{f.kind}, page {f.page} ×</button>
                    {f.label !== undefined && <input aria-label={`What the signer is asked for on page ${f.page}`} value={f.label} onChange={(e) => update(i, { fields: r.fields.map((x, y) => (y === n ? { ...x, label: e.target.value } : x)) })} />}
                  </span>
                ))}</div>
              ) : <small className="hint">Mark where this person signs, or a place is added on the last page.</small>}
            </fieldset>
          ))}
          <button type="button" className="wide" onClick={() => setRecipients([...recipients, NO_ONE])}>Add a signer, after these</button>
          <label className="field"><span>Message</span><textarea rows={2} value={message} onChange={(e) => setMessage(e.target.value)} /></label>
          <label className="check"><input type="checkbox" checked={textTags} onChange={(e) => setTextTags(e.target.checked)} /> Use text tags in the document, like {'{{Sig_es_:signer1:signature}}'}</label>
          <details>
            <summary>Branding</summary>
            <input aria-label="Company name" placeholder="Company name" value={brand.company} onChange={(e) => setBrand({ ...brand, company: e.target.value })} />
            <label className="field inline"><span>Color</span><input type="color" value={brand.color} onChange={(e) => setBrand({ ...brand, color: e.target.value })} /></label>
            <textarea rows={2} aria-label="Consent wording" placeholder="Consent wording (optional)" value={brand.consentText} onChange={(e) => setBrand({ ...brand, consentText: e.target.value })} />
            <div className="row">
              <button type="button" onClick={async () => {
                const [file] = await pickFiles('.png,.jpg,.jpeg');
                if (!file) return;
                let text = '';
                for (let i = 0; i < file.bytes.length; i += 8192) text += String.fromCharCode(...file.bytes.subarray(i, i + 8192));
                setBrand({ ...brand, logo: btoa(text) });
              }}>{brand.logo ? 'Change the logo' : 'Add a logo'}</button>
              {brand.logo && <button type="button" onClick={() => setBrand({ ...brand, logo: '' })}>Remove the logo</button>}
            </div>
          </details>
          <details>
            <summary>Collect a payment</summary>
            <p className="hint">The last signer pays on the payment service's page, once everyone has signed. An administrator has to set up the service.</p>
            <div className="row">
              <input aria-label="Amount" placeholder="Amount" inputMode="decimal" value={payment.amount} onChange={(e) => setPayment({ ...payment, amount: e.target.value })} />
              <input aria-label="Currency" placeholder="usd" size={4} value={payment.currency} onChange={(e) => setPayment({ ...payment, currency: e.target.value })} />
            </div>
            <input aria-label="What the payment is for" placeholder="What it is for (optional)" value={payment.description} onChange={(e) => setPayment({ ...payment, description: e.target.value })} />
          </details>
          <button type="submit" className="primary wide"><Send size={15} /> Send</button>
          <button type="button" className="wide" onClick={async () => {
            const [csv] = await pickFiles('.csv');
            if (!csv) return;
            try {
              const body = multipart({ envelope: JSON.stringify({ name: tab.name, message: message || undefined }) }, [{ name: 'file', filename: tab.name, type: 'application/pdf', data: (await committedTab(tab.id)).bytes }, { name: 'recipients', filename: csv.name, type: 'text/csv', data: csv.bytes }]);
              const r = await api.call<{ envelopes: unknown[]; errors: Array<{ row: number; error: string }> }>('POST', '/v1/envelopes/bulk', body);
              toast(`Sent ${count(r.envelopes.length, 'separate copy').replace('copys', 'copies')}${r.errors.length ? `. ${count(r.errors.length, 'row')} had problems.` : ''}`, r.errors.length ? 'error' : 'success');
              refresh();
            } catch (err) {
              toast((err as Error).message, 'error');
            }
          }}>Send to a list (CSV of name, email)</button>
        </form>
      ) : <p className="empty">Open a document to send it.</p>}
      <details>
        <summary>Templates ({templates.length})</summary>
        {tab && <button type="button" className="wide" onClick={async () => {
          const name = await askText('Name this template', tab.name.replace(/\.pdf$/i, ''));
          if (!name) return;
          try {
            const roles = recipients.map((r, i) => ({ role: r.name || `Signer ${i + 1}`, fields: r.fields }));
            await api.call('POST', '/v1/templates', multipart({ template: JSON.stringify({ name, roles, message: message || undefined, shared: shareTemplate }) }, [{ name: 'file', filename: tab.name, type: 'application/pdf', data: (await committedTab(tab.id)).bytes }]));
            toast('Template saved', 'success');
            refreshTemplates();
          } catch (e) {
            toast((e as Error).message, 'error');
          }
        }}>Save this as a template</button>}
        {tab && <label className="check"><input type="checkbox" checked={shareTemplate} onChange={(e) => setShareTemplate(e.target.checked)} /> Share it with everyone who sends documents</label>}
        <ul className="plain">
          {templates.map((t) => (
            <li key={t.id}>
              <button type="button" className="row-link" onClick={async () => {
                try {
                  await openDocument(`${t.name}.pdf`, await api.call<Uint8Array>('GET', `/v1/templates/${t.id}/document`));
                  setRecipients(t.roles.map((r) => ({ ...NO_ONE, fields: r.fields ?? [] })));
                  setMessage(t.message ?? '');
                  toast(`Fill in who signs as: ${t.roles.map((r) => r.role).join(', ')}`, 'success');
                } catch (e) {
                  toast((e as Error).message, 'error');
                }
              }}><span className="grow">{t.name}</span><span className="muted">{count(t.roles.length, 'signer')}</span></button>
              {t.mine && <button className="icon-mini" title="Delete this template" aria-label={`Delete ${t.name}`} onClick={async () => {
                await api.call('DELETE', `/v1/templates/${t.id}`);
                refreshTemplates();
              }}><Trash2 size={14} /></button>}
            </li>
          ))}
        </ul>
      </details>
      {links_.length > 0 && (
        <div className="notice">
          <p>Signing links, in case email does not reach someone:</p>
          <ul className="plain">{links_.map((l) => <li key={l.url}><span className="grow">{l.email}</span><button className="icon-mini" title="Copy link" aria-label={`Copy the link for ${l.email}`} onClick={() => void navigator.clipboard.writeText(l.url).then(() => toast('Copied', 'success'))}><Copy size={14} /></button></li>)}</ul>
        </div>
      )}
      <ul className="plain">
        {sent.map((s) => (
          <li key={s.id}>
            <span className="grow">{s.name}</span><span className="tag">{s.status}</span>
            {s.payment && <span className="tag">{s.payment.status === 'paid' ? 'paid' : 'payment due'}</span>}
            {s.status === 'completed' && <button onClick={async () => openDocument(`${s.name.replace(/\.pdf$/i, '')} (signed).pdf`, await api.call<Uint8Array>('GET', `/v1/envelopes/${s.id}/document`))}>Open</button>}
            {s.status === 'out' && (
              <>
                <button onClick={async () => {
                  const r = await api.call<{ reminded: number }>('POST', `/v1/envelopes/${s.id}/remind`, {});
                  toast(`Reminded ${r.reminded}`, 'success');
                }}>Remind</button>
                <button className="icon-mini" title="Cancel this envelope" aria-label={`Cancel ${s.name}`} onClick={async () => {
                  await api.call('POST', `/v1/envelopes/${s.id}/void`, { reason: 'Cancelled by the sender' });
                  refresh();
                }}><Trash2 size={14} /></button>
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function WebForms({ api, tab, tick }: { api: Api; tab?: DocTab; tick: number }) {
  const [forms, setForms] = useState<Array<{ id: string; title: string; status: string; url: string; responses: number }>>([]);
  const refresh = useCallback(() => void api.call<typeof forms>('GET', '/v1/webforms').then(setForms, () => setForms([])), [api]);
  useEffect(refresh, [refresh, tick]);
  return (
    <section>
      <h3>Web forms</h3>
      {tab && (
        <button className="wide" onClick={async () => {
          try {
            const link = await saveToServer(api, tab);
            const r = await api.call<{ url: string }>('POST', '/v1/webforms', { documentId: link.documentId, title: tab.name });
            await navigator.clipboard.writeText(r.url).catch(() => undefined);
            toast('Published. The link is on the clipboard.', 'success');
            refresh();
          } catch (e) {
            toast((e as Error).message, 'error');
          }
        }}>Publish this form to the web</button>
      )}
      <ul className="plain">
        {forms.map((f) => (
          <li key={f.id}>
            <span className="grow">{f.title} <small className="muted">{count(f.responses, 'response')}</small></span><span className="tag">{f.status}</span>
            <button className="icon-mini" title="Copy link" aria-label={`Copy the link to ${f.title}`} onClick={() => void navigator.clipboard.writeText(f.url).then(() => toast('Copied', 'success'))}><Copy size={14} /></button>
            <button onClick={async () => {
              const csv = await api.call<Uint8Array>('GET', `/v1/webforms/${f.id}/responses?format=csv`);
              await saveAsFile(`${f.title.replace(/\.pdf$/i, '')} responses.csv`, csv, 'text/csv');
            }}>CSV</button>
            {f.status === 'open' && <button onClick={async () => {
              await api.call('POST', `/v1/webforms/${f.id}/close`, {});
              refresh();
            }}>Close</button>}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Administration({ api, me, tick }: { api: Api; me: Me; tick: number }) {
  const [users, setUsers] = useState<Array<{ id: string; email: string; name: string; role: string; disabled: boolean }>>([]);
  const [audit, setAudit] = useState<Array<{ seq: number; at: string; actor: string; action: string; target: string | null }>>([]);
  const [verdict, setVerdict] = useState('');
  const [policy, setPolicy] = useState('');
  const [mail, setMail] = useState<Array<{ id: string; recipient: string; subject: string; sent_at: string | null; attempts: number; error: string | null }>>([]);
  const [draft, setDraft] = useState({ email: '', name: '', role: 'editor', password: '' });
  const refresh = useCallback(() => {
    if (document.querySelector('.share textarea.mono:focus')) return;
    void api.call<typeof users>('GET', '/v1/admin/users').then(setUsers, () => undefined);
    void api.call<typeof audit>('GET', '/v1/admin/audit?limit=5000').then((a) => setAudit(a.slice(-25).reverse()), () => undefined);
    void api.call<Record<string, unknown>>('GET', '/v1/admin/policy').then((p) => setPolicy(JSON.stringify(p, null, 2)), () => undefined);
    void api.call<typeof mail>('GET', '/v1/admin/outbox').then((m) => setMail(m.slice(0, 25)), () => undefined);
  }, [api]);
  useEffect(refresh, [refresh, tick]);
  const change = async (id: string, patch: Record<string, unknown>): Promise<void> => {
    try {
      await api.call('PATCH', `/v1/admin/users/${id}`, patch);
      refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  return (
    <section>
      <h3><ShieldCheck size={15} /> Administration</h3>
      <details>
        <summary>People ({users.length})</summary>
        <ul className="plain">
          {users.map((u) => (
            <li key={u.id}>
              <span className="grow">{u.email}{!!u.disabled && <small className="muted"> disabled</small>}</span>
              <select aria-label={`Role of ${u.email}`} value={u.role} disabled={u.id === me.id} onChange={(e) => void change(u.id, { role: e.target.value })}>{['admin', 'editor', 'reviewer', 'viewer'].map((r) => <option key={r}>{r}</option>)}</select>
              <button disabled={u.id === me.id} onClick={() => void change(u.id, { disabled: !u.disabled })}>{u.disabled ? 'Enable' : 'Disable'}</button>
            </li>
          ))}
        </ul>
        <form onSubmit={async (e) => {
          e.preventDefault();
          try {
            await api.call('POST', '/v1/admin/users', draft);
            setDraft({ email: '', name: '', role: 'editor', password: '' });
            refresh();
          } catch (err) {
            toast((err as Error).message, 'error');
          }
        }}>
          <input aria-label="New person's email" type="email" required placeholder="Email" value={draft.email} onChange={(e) => setDraft({ ...draft, email: e.target.value })} />
          <input aria-label="New person's name" required placeholder="Name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          <input aria-label="New person's password" type="password" required autoComplete="new-password" placeholder="Password" value={draft.password} onChange={(e) => setDraft({ ...draft, password: e.target.value })} />
          <div className="row">
            <select className="grow" aria-label="New person's role" value={draft.role} onChange={(e) => setDraft({ ...draft, role: e.target.value })}>{['admin', 'editor', 'reviewer', 'viewer'].map((r) => <option key={r}>{r}</option>)}</select>
            <button type="submit">Add</button>
          </div>
        </form>
      </details>
      <details>
        <summary>Audit log</summary>
        <button className="wide" onClick={async () => {
          const r = await api.call<{ ok: boolean; records: number; firstBad?: number; reason?: string }>('GET', '/v1/admin/audit/verify');
          setVerdict(r.ok ? `Intact. ${r.records} entries checked.` : `Altered at entry ${r.firstBad}. ${r.reason ?? ''}`);
        }}>Check that the log has not been altered</button>
        {verdict && <p className="notice" role="status">{verdict}</p>}
        <ul className="plain small">{audit.map((a) => <li key={a.seq}><span className="grow">{a.action}{a.target ? ` ${a.target.slice(0, 18)}` : ''}<small className="muted"> {a.actor}</small></span><span className="muted">{new Date(a.at).toLocaleTimeString()}</span></li>)}</ul>
      </details>
      <details>
        <summary>Outgoing mail</summary>
        <ul className="plain small">{mail.map((m) => <li key={m.id} title={m.error ?? undefined}><span className="grow">{m.subject}<small className="muted"> {m.recipient}</small></span><span className="tag">{m.sent_at ? 'sent' : m.error ? `retry ${m.attempts}` : 'waiting'}</span></li>)}</ul>
      </details>
      <details>
        <summary>Policy</summary>
        <textarea aria-label="Server policy" rows={10} spellCheck={false} className="mono" value={policy} onChange={(e) => setPolicy(e.target.value)} />
        <button className="wide" onClick={async () => {
          try {
            await api.call('PUT', '/v1/admin/policy', JSON.parse(policy));
            toast('Policy saved', 'success');
            refresh();
          } catch (e) {
            toast((e as Error).message, 'error');
          }
        }}>Save policy</button>
      </details>
    </section>
  );
}

export function SharePanel({ tab }: { tab?: DocTab }) {
  const [me, setMe] = useState<(Me & { permissions: string[] }) | null>(null);
  const [state, setState] = useState<'checking' | 'out' | 'in' | 'disabled'>('checking');
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const again = (): void => setTick((n) => n + 1);
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, []);
  useStore((s) => s.tabs);
  const signedOut = useRef((): void => undefined);
  const api = useRef(new Api(() => signedOut.current())).current;
  const load = useCallback(async (): Promise<void> => {
    const s = await server.status();
    if (s.disabled) return setState('disabled');
    if (!s.email) return setState('out');
    try {
      const r = await api.call<{ user: Me; permissions: string[] }>('GET', '/v1/auth/me');
      setMe({ ...r.user, permissions: r.permissions });
      // A comment made here should say who made it, as it will on the server.
      if (!get().prefs.author) setPrefs({ author: r.user.name });
      setState('in');
    } catch (e) {
      if (!(e instanceof ServerError && e.status === 401)) toast((e as Error).message, 'error');
      setState('out');
    }
  }, [api]);
  signedOut.current = () => {
    void server.signOut();
    setMe(null);
    setState('out');
  };
  useEffect(() => void load(), [load]);
  if (state === 'checking') return <p className="empty">Connecting…</p>;
  if (state === 'disabled') return <p className="notice">An administrator has turned off connecting to a server.</p>;
  if (state === 'out' || !me) return <SignIn onDone={() => void load()} />;
  const can = (p: string): boolean => me.permissions.includes(p);
  return (
    <div className="share">
      <div className="row between"><span className="muted grow">{me.name} ({me.role})</span><button className="icon-mini" title="Refresh" aria-label="Refresh" onClick={() => setTick((n) => n + 1)}><RefreshCw size={15} /></button><button className="icon-mini" title="Sign out" aria-label="Sign out" onClick={() => signedOut.current()}><LogOut size={15} /></button></div>
      <Documents api={api} tab={tab} tick={tick} can={can} />
      <Reviews api={api} tab={tab} me={me} tick={tick} can={can} />
      <Spaces api={api} tick={tick} can={can} />
      {can('envelopes.send') && <Envelopes api={api} tab={tab} tick={tick} />}
      {can('forms.manage') && <WebForms api={api} tab={tab} tick={tick} />}
      {can('admin') && <Administration api={api} me={me} tick={tick} />}
    </div>
  );
}
