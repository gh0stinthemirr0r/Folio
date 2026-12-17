// Smaller tools that sit beside the generated forms: following an article, browsing a portfolio, where the
// pointer is on a map, spoken comments, named tool sets, and security policies to apply again and again.
import { useEffect, useRef, useState } from 'react';
import { Camera, Crosshair, FileText, Mic, Play, ShieldCheck, SpellCheck, Square, Trash2 } from 'lucide-react';
import { CUSTOM_CHECKS, CustomProfile, CustomRule, GeoViewport, OCR_LANGUAGES, PROFILES, customProfileProblems, pageToGeo } from '@folio/core';
import { run } from './engine';
import { desktop, pickFiles } from './platform';
import { DocTab, get, openAny, runCommand, setPrefs, toast, useStore } from './store';
import { viewerApi } from './Viewer';
import { t } from './i18n';

const inTab = (tab: DocTab, params: Record<string, unknown> = {}): { bytes: Uint8Array; fileName: string; password?: string; params: Record<string, unknown> } => ({ bytes: tab.bytes, fileName: tab.name, password: tab.password, params });

// ------------------------------------------------------------------ articles

interface Article {
  title: string;
  boxes: Array<{ page: number; rect: { x0: number; y0: number; x1: number; y1: number }; text: string }>;
}

/** Reads an article thread from box to box, across whatever pages it runs over. */
export function ArticleReader({ tab }: { tab?: DocTab }) {
  const [articles, setArticles] = useState<Article[]>([]);
  const [chosen, setChosen] = useState(0);
  const [box, setBox] = useState(0);
  const bytes = tab?.bytes;
  useEffect(() => {
    if (!tab) return;
    let live = true;
    void run('threads.text', inTab(tab)).then((o) => {
      if (live) setArticles((o.report as Article[]) ?? []);
    }).catch(() => undefined);
    return () => {
      live = false;
    };
  }, [bytes]);
  if (!articles.length) return null;
  const article = articles[Math.min(chosen, articles.length - 1)];
  const go = (i: number): void => {
    setBox(i);
    const b = article.boxes[i];
    if (b) viewerApi.current?.zoomToArea(b.page, b.rect);
  };
  return (
    <section data-testid="article-reader">
      <h3>{t('Articles')}</h3>
      {articles.length > 1 && <select aria-label={t('Article')} value={chosen} onChange={(e) => { setChosen(Number(e.target.value)); setBox(0); }}>{articles.map((a, i) => <option key={i} value={i}>{a.title || `${t('Article')} ${i + 1}`}</option>)}</select>}
      <div className="row">
        <button disabled={box <= 0} onClick={() => go(box - 1)}>{t('Previous box')}</button>
        <span className="muted">{box + 1} / {article.boxes.length}</span>
        <button disabled={box >= article.boxes.length - 1} onClick={() => go(box + 1)}>{t('Next box')}</button>
      </div>
      <article className="article-text" aria-label={article.title}>
        {article.boxes.map((b, i) => <p key={i} className={i === box ? 'article-current' : undefined} onClick={() => go(i)}>{b.text || <em className="muted">{t('This box has no text.')}</em>}</p>)}
      </article>
    </section>
  );
}

// ------------------------------------------------------------------ portfolios

interface PortfolioList {
  isPortfolio: boolean;
  view?: 'D' | 'T' | 'H' | 'C';
  colors?: { background?: string; cardBackground?: string; cardBorder?: string; primaryText?: string; secondaryText?: string };
  sortKey?: string;
  sortAscending?: boolean;
  initialDocument?: string;
  fields?: Array<{ key: string; name: string; type: string; visible?: boolean }>;
  items: Array<{ name: string; fileName: string; folder?: string; description?: string; size: number; mimeType?: string; values?: Record<string, string | number> }>;
}

const sizeText = (n: number): string => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);

/** The files in a portfolio by folder, each one opening in its own tab. */
type PortfolioEntry = PortfolioList['items'][number];

/** What a column of a portfolio's list holds for a file, going by the kind of field it is. */
function portfolioCell(field: { key: string; type: string }, item: PortfolioEntry): string {
  switch (field.type) {
    case 'F': return item.fileName;
    case 'Desc': return item.description ?? '';
    case 'Size': return sizeText(item.size);
    default: return String(item.values?.[field.key] ?? '');
  }
}

function PortfolioBrowser({ list, layout, onOpen, Folder = 'h4' }: { list: PortfolioList; layout: string; onOpen: (item: PortfolioEntry) => void; Folder?: 'h3' | 'h4' }) {
  const [sort, setSort] = useState<{ key: string; ascending: boolean }>({ key: list.sortKey ?? 'FileName', ascending: list.sortAscending !== false });
  const fields = (list.fields?.length ? list.fields : [{ key: 'FileName', name: 'Name', type: 'F' }, { key: 'Size', name: 'Size', type: 'Size' }]).filter((f) => (f as { visible?: boolean }).visible !== false);
  const sortField = fields.find((f) => f.key === sort.key) ?? { key: 'FileName', type: 'F', name: 'Name' };
  const value = (i: PortfolioEntry): string | number => (sortField.type === 'Size' ? i.size : portfolioCell(sortField, i));
  const items = [...list.items].sort((a, b) => {
    const [x, y] = [value(a), value(b)];
    const order = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
    return sort.ascending ? order : -order;
  });
  const folders = [...new Set(items.map((i) => i.folder ?? ''))].sort();
  const colors = list.colors ?? {};
  const style = { '--pf-background': colors.background, '--pf-card': colors.cardBackground, '--pf-border': colors.cardBorder, '--pf-primary': colors.primaryText, '--pf-secondary': colors.secondaryText } as React.CSSProperties;
  return (
    <div className="portfolio-browser" data-layout={layout} style={style}>
      {folders.map((folder) => {
        const inside = items.filter((i) => (i.folder ?? '') === folder);
        return (
          <div key={folder}>
            {folder && <Folder>{folder}</Folder>}
            {layout === 'T' ? (
              <ul className="portfolio-tiles">
                {inside.map((i) => (
                  <li key={i.name}>
                    <button type="button" className="portfolio-tile" title={i.description ?? i.fileName} onClick={() => onOpen(i)}>
                      <FileText size={28} aria-hidden="true" />
                      <span>{i.fileName}</span>
                      <small>{sizeText(i.size)}</small>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <table>
                <thead>
                  <tr>
                    {fields.map((f) => (
                      <th key={f.key} aria-sort={sort.key === f.key ? (sort.ascending ? 'ascending' : 'descending') : 'none'}>
                        <button type="button" onClick={() => setSort((x) => ({ key: f.key, ascending: x.key === f.key ? !x.ascending : true }))}>{f.name}</button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {inside.map((i) => (
                    <tr key={i.name}>
                      {fields.map((f, n) => <td key={f.key}>{n === 0 ? <button type="button" className="row-link" onClick={() => onOpen(i)}><FileText size={14} aria-hidden="true" /> <span>{portfolioCell(f, i)}</span></button> : portfolioCell(f, i)}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function PortfolioView({ tab }: { tab?: DocTab }) {
  const [list, setList] = useState<PortfolioList | null>(null);
  const [layout, setLayout] = useState<string | null>(null);
  const [whole, setWhole] = useState(false);
  const bytes = tab?.bytes;
  useEffect(() => {
    if (!tab) return;
    let live = true;
    void run('portfolio.list', inTab(tab)).then((o) => {
      if (live) {
        setList(o.report as PortfolioList);
        setLayout(null);
      }
    }).catch(() => undefined);
    return () => {
      live = false;
    };
  }, [bytes]);
  if (!tab || !list?.items.length) return null;
  const shown = layout ?? (list.view === 'T' || list.view === 'C' ? 'T' : 'D');
  const open = (item: PortfolioEntry): void => {
    void run('attachments.extract', inTab(tab, { name: item.name })).then((out) => {
      const file = out.files?.[0];
      return file ? openAny(item.fileName, file.data) : undefined;
    }).catch((e: Error) => toast(e.message, 'error'));
  };
  const switcher = (
    <div className="row" role="group" aria-label={t('Layout')}>
      <button aria-pressed={shown === 'D'} onClick={() => setLayout('D')}>{t('List')}</button>
      <button aria-pressed={shown === 'T'} onClick={() => setLayout('T')}>{t('Tiles')}</button>
      <button onClick={() => setWhole(true)}>{t('Full view')}</button>
    </div>
  );
  return (
    <section data-testid="portfolio-view">
      <h3>{list.isPortfolio ? t('In this portfolio') : t('Attached files')}</h3>
      {switcher}
      <PortfolioBrowser list={list} layout={shown} onOpen={open} />
      {list.initialDocument && <p className="hint">{t('Opens first')}: {list.items.find((i) => i.name === list.initialDocument)?.fileName ?? list.initialDocument}</p>}
      {whole && (
        <div className="scrim" onClick={() => setWhole(false)}>
          <div className="dialog portfolio-full" role="dialog" aria-modal="true" aria-label={t('In this portfolio')} onClick={(e) => e.stopPropagation()}>
            <h2>{tab.name}</h2>
            <PortfolioBrowser list={list} layout={shown} Folder="h3" onOpen={(i) => {
              setWhole(false);
              open(i);
            }} />
            <div className="row end"><button onClick={() => setLayout(shown === 'T' ? 'D' : 'T')}>{shown === 'T' ? t('List') : t('Tiles')}</button><button className="primary" onClick={() => setWhole(false)}>{t('Done')}</button></div>
          </div>
        </div>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ maps

const degrees = (v: number, positive: string, negative: string): string => `${Math.abs(v).toFixed(6)}° ${v >= 0 ? positive : negative}`;

/** Says where on the earth the pointer is, over any part of a page registered as a map. */
export function GeoReadout({ tab }: { tab?: DocTab }) {
  const [maps, setMaps] = useState<GeoViewport[]>([]);
  const [on, setOn] = useState(false);
  const [where, setWhere] = useState('');
  const bytes = tab?.bytes;
  useEffect(() => {
    if (!tab) return;
    let live = true;
    void run('measure.geoMaps', inTab(tab)).then((o) => {
      if (live) setMaps((o.report as GeoViewport[]) ?? []);
    }).catch(() => undefined);
    return () => {
      live = false;
    };
  }, [bytes]);
  useEffect(() => {
    if (!on || !maps.length) return;
    const convert = maps.map((m) => ({ map: m, at: pageToGeo(m) }));
    const move = (e: PointerEvent): void => {
      const point = viewerApi.current?.pointOnPage(e.clientX, e.clientY);
      const found = point && convert.find(({ map }) => map.pageIndex === point.page - 1 && point.x >= map.bbox.x0 && point.x <= map.bbox.x1 && point.y >= map.bbox.y0 && point.y <= map.bbox.y1);
      if (!point || !found) {
        setWhere('');
        return;
      }
      const { lat, lon } = found.at(point.x, point.y);
      setWhere(`${degrees(lat, 'N', 'S')}, ${degrees(lon, 'E', 'W')}`);
    };
    window.addEventListener('pointermove', move);
    return () => window.removeEventListener('pointermove', move);
  }, [on, maps]);
  if (!maps.length) return null;
  return (
    <section data-testid="geo-readout">
      <h3>{t('Map')}</h3>
      <button aria-pressed={on} onClick={() => setOn(!on)}><Crosshair size={15} /> {t('Show the location under the pointer')}</button>
      {on && <p className="hint" aria-live="polite" data-testid="geo-where">{where || t('Move the pointer over the map.')}</p>}
    </section>
  );
}

// ------------------------------------------------------------------ spoken comments

function pcmToWav(samples: Float32Array, rate: number): Uint8Array {
  const out = new Uint8Array(44 + samples.length * 2);
  const v = new DataView(out.buffer);
  const text = (at: number, s: string): void => {
    for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i);
  };
  text(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  text(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  text(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  samples.forEach((s, i) => v.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round(s * 32767))), true));
  return out;
}

/** What was recorded, as a WAV file. The browser's own recorder only gives compressed sound, which PDF does not hold. */
async function toWav(blob: Blob): Promise<Uint8Array> {
  const context = new AudioContext({ sampleRate: 22050 });
  try {
    const decoded = await context.decodeAudioData(await blob.arrayBuffer());
    const mono = new Float32Array(decoded.length);
    for (let c = 0; c < decoded.numberOfChannels; c++) {
      const data = decoded.getChannelData(c);
      for (let i = 0; i < data.length; i++) mono[i] += data[i] / decoded.numberOfChannels;
    }
    return pcmToWav(mono, decoded.sampleRate);
  } finally {
    void context.close();
  }
}

/** Records a comment by voice, and plays back the ones in the file. */
export function SoundComments({ tab }: { tab?: DocTab }) {
  const [recording, setRecording] = useState(false);
  const [sounds, setSounds] = useState<Array<{ id: string; page: number; author?: string }>>([]);
  const recorder = useRef<MediaRecorder | null>(null);
  const bytes = tab?.bytes;
  useEffect(() => {
    if (!tab) return;
    let live = true;
    void run('comments.list', inTab(tab)).then((o) => {
      if (live) setSounds(((o.report as Array<{ id: string; type: string; pageIndex?: number; page?: number; author?: string }>) ?? []).filter((c) => c.type === 'Sound').map((c) => ({ id: c.id, page: (c.page ?? (c.pageIndex ?? 0) + 1), author: c.author })));
    }).catch(() => undefined);
    return () => {
      live = false;
    };
  }, [bytes]);
  const start = async (): Promise<void> => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const r = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      r.ondataavailable = (e) => chunks.push(e.data);
      r.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        void toWav(new Blob(chunks, { type: r.mimeType }))
          .then((wav) => runCommand('comments.addSound', { page: get().tabs.find((x) => x.id === get().active)?.page ?? 1, audio: wav, author: get().prefs.author || undefined }, { label: 'Spoken comment' }))
          .catch((e: Error) => toast(e.message, 'error'));
      };
      recorder.current = r;
      r.start();
      setRecording(true);
    } catch (e) {
      toast(`The microphone could not be used: ${(e as Error).message}`, 'error');
    }
  };
  const stop = (): void => {
    recorder.current?.stop();
    recorder.current = null;
    setRecording(false);
  };
  const play = async (id: string): Promise<void> => {
    if (!tab) return;
    const out = await run('comments.readSound', inTab(tab, { id }));
    const file = out.files?.[0];
    if (!file) return;
    const url = URL.createObjectURL(new Blob([file.data as BlobPart], { type: 'audio/wav' }));
    const audio = new Audio(url);
    audio.onended = () => URL.revokeObjectURL(url);
    await audio.play();
  };
  return (
    <section data-testid="sound-comments">
      <h3>{t('Spoken comments')}</h3>
      {recording
        ? <button onClick={stop} aria-label={t('Stop recording')}><Square size={15} /> {t('Stop recording')}</button>
        : <button disabled={!tab} onClick={() => void start()} aria-label={t('Record a comment')}><Mic size={15} /> {t('Record a comment')}</button>}
      {sounds.length > 0 && <ul className="plain">{sounds.map((s) => (
        <li key={s.id}><button type="button" className="row-link" onClick={() => void play(s.id).catch((e: Error) => toast(e.message, 'error'))}><Play size={14} /> {t('Page')} {s.page}{s.author ? `, ${s.author}` : ''}</button></li>
      ))}</ul>}
    </section>
  );
}

// ------------------------------------------------------------------ tool sets

/** Pinned tools by name, to switch between sets of them for different kinds of work. */
export function ToolSets() {
  const pinned = useStore((s) => s.prefs.pinned);
  const sets = useStore((s) => s.prefs.toolSets) ?? [];
  const [name, setName] = useState('');
  return (
    <section data-testid="tool-sets">
      <h3>{t('Tool sets')}</h3>
      {sets.length > 0 && <ul className="plain">{sets.map((set) => (
        <li key={set.name}>
          <button type="button" className="row-link" aria-pressed={set.commands.join() === pinned.join()} onClick={() => setPrefs({ pinned: set.commands })}>{set.name} <small className="muted">{set.commands.length}</small></button>
          <button type="button" className="icon-mini" aria-label={`${t('Delete')} ${set.name}`} onClick={() => setPrefs({ toolSets: sets.filter((x) => x !== set) })}><Trash2 size={14} /></button>
        </li>
      ))}</ul>}
      <form className="row" onSubmit={(e) => {
        e.preventDefault();
        const clean = name.trim();
        if (!clean) return;
        setPrefs({ toolSets: [...sets.filter((x) => x.name !== clean), { name: clean, commands: pinned }] });
        setName('');
      }}>
        <input aria-label={t('Name for this tool set')} placeholder={t('Name for this tool set')} value={name} onChange={(e) => setName(e.target.value)} />
        <button type="submit" disabled={!pinned.length || !name.trim()}>{t('Save')}</button>
      </form>
    </section>
  );
}

// ------------------------------------------------------------------ security policies

export interface SavedPolicy {
  name: string;
  kind?: 'password' | 'certificates';
  cipher?: string;
  print?: string;
  copy?: boolean;
  modify?: boolean;
  annotate?: boolean;
  fillForms?: boolean;
  recipients?: string[];
  /** Who it came from, for showing; those from an administrator cannot be deleted here. */
  managed?: boolean;
}

/** Protection settings saved by name, or handed out by an administrator, and applied with passwords given each time. */
export function SecurityPolicies({ tab }: { tab?: DocTab }) {
  const mine: SavedPolicy[] = useStore((s) => s.prefs.securityPolicies) ?? [];
  const [managed, setManaged] = useState<SavedPolicy[]>([]);
  const [draft, setDraft] = useState<SavedPolicy>({ name: '', cipher: 'aes-256', print: 'high', copy: true, modify: false, annotate: false });
  const [open, setOpen] = useState('');
  const [owner, setOwner] = useState('');
  useEffect(() => {
    let live = true;
    void (async () => {
      const found: SavedPolicy[] = [];
      try {
        const list = (await desktop?.policy())?.securityPolicies;
        if (Array.isArray(list)) found.push(...(list as SavedPolicy[]));
      } catch {
        /* an administrator's file is optional */
      }
      try {
        const reply = await desktop?.serverRequest('GET', '/v1/security-policies');
        if (reply && reply.status === 200) found.push(...(JSON.parse(new TextDecoder().decode(reply.body)) as SavedPolicy[]));
      } catch {
        /* not signed in to a server */
      }
      if (live) setManaged(found.map((p) => ({ ...p, managed: true })));
    })();
    return () => {
      live = false;
    };
  }, []);
  const all: SavedPolicy[] = [...managed, ...mine];
  const apply = async (policy: SavedPolicy): Promise<void> => {
    const { managed: _m, ...plain } = policy;
    await runCommand('protect.applyPolicy', { policy: plain, userPassword: open || undefined, ownerPassword: owner || undefined }, { label: `Apply ${policy.name}` });
    setOpen('');
    setOwner('');
  };
  return (
    <section data-testid="security-policies">
      <h3>{t('Security policies')}</h3>
      <p className="hint">{t('A policy holds settings, and passwords are given each time.')}</p>
      <div className="row wrap">
        <input type="password" autoComplete="new-password" aria-label={t('Password to open')} placeholder={t('Password to open')} value={open} onChange={(e) => setOpen(e.target.value)} />
        <input type="password" autoComplete="new-password" aria-label={t('Password to change permissions')} placeholder={t('Password to change permissions')} value={owner} onChange={(e) => setOwner(e.target.value)} />
      </div>
      {all.length > 0 && <ul className="plain">{all.map((p) => (
        <li key={`${p.managed ? 'm' : 'u'}${p.name}`}>
          <button type="button" className="row-link" disabled={!tab} onClick={() => void apply(p).catch((e: Error) => toast(e.message, 'error'))}><ShieldCheck size={14} /> {p.name}{p.managed && <small className="muted"> {t('from your organization')}</small>}</button>
          {!p.managed && <button type="button" className="icon-mini" aria-label={`${t('Delete')} ${p.name}`} onClick={() => setPrefs({ securityPolicies: mine.filter((x) => x !== p) })}><Trash2 size={14} /></button>}
        </li>
      ))}</ul>}
      <details>
        <summary>{t('New policy')}</summary>
        <form onSubmit={(e) => {
          e.preventDefault();
          const clean = draft.name.trim();
          if (!clean) return;
          setPrefs({ securityPolicies: [...mine.filter((x) => x.name !== clean), { ...draft, name: clean }] });
          setDraft({ ...draft, name: '' });
        }}>
          <label>{t('Name')} <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
          <label>{t('Printing')} <select value={draft.print} onChange={(e) => setDraft({ ...draft, print: e.target.value })}><option value="high">{t('Allowed')}</option><option value="low">{t('Low quality only')}</option><option value="none">{t('Not allowed')}</option></select></label>
          <label className="check"><input type="checkbox" checked={!!draft.copy} onChange={(e) => setDraft({ ...draft, copy: e.target.checked })} /> {t('Allow copying')}</label>
          <label className="check"><input type="checkbox" checked={!!draft.modify} onChange={(e) => setDraft({ ...draft, modify: e.target.checked })} /> {t('Allow changes')}</label>
          <label className="check"><input type="checkbox" checked={!!draft.annotate} onChange={(e) => setDraft({ ...draft, annotate: e.target.checked })} /> {t('Allow comments')}</label>
          <button type="submit" disabled={!draft.name.trim()}>{t('Save')}</button>
        </form>
      </details>
    </section>
  );
}

// ------------------------------------------------------------------ spelling

interface SpellIssue {
  word: string;
  suggestions: string[];
  where: 'page' | 'comment' | 'field';
  pageIndex: number;
  owner?: string;
}

/** Goes through the misspelled words one at a time, from where they are on the page to what they should be. */
export function SpellTools({ tab }: { tab?: DocTab }) {
  const prefs = useStore((s) => s.prefs);
  const [issues, setIssues] = useState<SpellIssue[] | null>(null);
  const [change, setChange] = useState('');
  const [working, setWorking] = useState(false);
  const current = issues?.[0];
  const ignored = prefs.spellIgnore ?? [];
  useEffect(() => {
    setChange(current?.suggestions[0] ?? '');
    if (current) viewerApi.current?.goToPage(current.pageIndex + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.word, current?.pageIndex, current?.owner]);
  useEffect(() => setIssues(null), [tab?.id]);
  if (!tab) return null;
  const check = async (): Promise<void> => {
    setWorking(true);
    try {
      const out = await run('spell.check', inTab(tab, { languages: prefs.spellLanguages ?? ['en'], ignoreWords: ignored }));
      const found = out.report as SpellIssue[];
      setIssues(found);
      if (!found.length) toast('No misspellings found');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setWorking(false);
    }
  };
  const fix = async (everywhere: boolean): Promise<void> => {
    if (!current || !change.trim()) return;
    const places = everywhere ? (['page', 'comment', 'field'] as const).filter((w) => issues!.some((i) => i.where === w && i.word === current.word)) : [current.where];
    for (const where of places) {
      await runCommand('spell.fix', { word: current.word, replacement: change, where, ...(everywhere ? {} : { page: current.pageIndex + 1, owner: current.owner }) }, { quiet: true, label: `Correct "${current.word}"` });
    }
    setIssues((list) => list!.filter((i) => (everywhere ? i.word !== current.word : !(i.word === current.word && i.where === current.where && i.pageIndex === current.pageIndex && i.owner === current.owner))));
  };
  return (
    <>
      <h3>Check spelling</h3>
      <div className="row"><button onClick={() => void check()} disabled={working}><SpellCheck size={15} /> {working ? 'Checking' : issues ? 'Check again' : 'Check this document'}</button></div>
      {issues && !current && <p className="hint">Nothing left to look at.</p>}
      {current && (
        <div className="spell-card" role="group" aria-label="Misspelled word">
          <p><strong>{current.word}</strong> <small className="hint">{current.where === 'page' ? 'on' : `in a ${current.where === 'comment' ? 'comment' : 'form field'} on`} page {current.pageIndex + 1}. {issues!.length} to go.</small></p>
          <label className="field"><span>Change to</span><input value={change} onChange={(e) => setChange(e.target.value)} /></label>
          {current.suggestions.length > 0 && (
            <div className="spell-suggestions" role="listbox" aria-label="Suggestions">
              {current.suggestions.map((w) => <button key={w} role="option" aria-selected={w === change} onClick={() => setChange(w)}>{w}</button>)}
            </div>
          )}
          <div className="row">
            <button className="primary" disabled={!change.trim()} onClick={() => void fix(false)}>Change</button>
            <button disabled={!change.trim()} onClick={() => void fix(true)}>Change all</button>
          </div>
          <div className="row">
            <button onClick={() => setIssues((list) => list!.slice(1))}>Skip</button>
            <button onClick={() => {
              setPrefs({ spellIgnore: [...ignored, current.word] });
              setIssues((list) => list!.filter((i) => i.word !== current.word));
            }}>Always leave alone</button>
          </div>
        </div>
      )}
    </>
  );
}

const nameOfSpellLanguage = (code: string): string => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
};

/** In Preferences: spelling as you type, the dictionaries for checking a document, and recognition languages. */
export function LanguageSettings() {
  const prefs = useStore((s) => s.prefs);
  const [typing, setTyping] = useState<{ enabled: boolean; languages: string[]; available: string[]; downloads: boolean } | null>(null);
  const [dictionaries, setDictionaries] = useState<string[]>(['en']);
  const [recognition, setRecognition] = useState<{ installed: string[]; downloads: boolean }>({ installed: ['eng'], downloads: false });
  const [wanted, setWanted] = useState('deu');
  const [busy, setBusy] = useState('');
  useEffect(() => {
    void desktop?.spellState().then(setTyping);
    void desktop?.dictionaries().then(setDictionaries);
    void desktop?.ocrLanguages().then(setRecognition);
  }, []);
  if (!desktop) return null;
  const chosen = prefs.spellLanguages ?? ['en'];
  const setSpelling = async (change: { enabled?: boolean; languages?: string[] }): Promise<void> => {
    const r = await desktop!.setSpelling(change);
    setTyping((x) => (x ? { ...x, ...r } : x));
  };
  const addDictionary = async (): Promise<void> => {
    const files = await pickFiles('.aff,.dic', true);
    const aff = files.find((f) => /\.aff$/i.test(f.name));
    const dic = files.find((f) => /\.dic$/i.test(f.name));
    if (!aff || !dic) return toast('Choose both the .aff and the .dic file of a dictionary', 'error');
    const language = aff.name.replace(/\.aff$/i, '');
    await desktop!.addDictionary(language, aff.bytes, dic.bytes);
    setDictionaries(await desktop!.dictionaries());
    setPrefs({ spellLanguages: [...new Set([...chosen, language])] });
    toast(`Added a dictionary for ${language}`);
  };
  const getLanguage = async (data?: Uint8Array): Promise<void> => {
    setBusy(wanted);
    try {
      const r = await desktop!.installOcrLanguage(wanted, data);
      setRecognition(await desktop!.ocrLanguages());
      toast(`Added ${OCR_LANGUAGES.find((l) => l.code === r.language)?.name ?? r.language}, ${(r.bytes / 1048576).toFixed(1)} MB`);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy('');
    }
  };
  return (
    <>
      <label className="field check"><input type="checkbox" checked={!!prefs.clipsStartThemselves} onChange={(e) => setPrefs({ clipsStartThemselves: e.target.checked })} /> <span>{t('Let video and sound start by themselves when a page opens')}</span></label>
      {typing && (
        <div className="field">
          <span>{t('Spelling as you type')}</span>
          <label className="check"><input type="checkbox" checked={typing.enabled} onChange={(e) => void setSpelling({ enabled: e.target.checked })} /> <span>{t('Underline misspelled words where you type')}</span></label>
          <small className="hint">Right click an underlined word for corrections. A language Windows does not have already is fetched from Google's servers when you choose it{typing.downloads ? '' : ', which an administrator has turned off here'}.</small>
          <select multiple size={4} aria-label={t('Languages for spelling as you type')} value={typing.languages} onChange={(e) => void setSpelling({ languages: [...e.target.selectedOptions].map((o) => o.value) })}>
            {typing.available.map((l) => <option key={l} value={l}>{nameOfSpellLanguage(l)} ({l})</option>)}
          </select>
        </div>
      )}
      <div className="field">
        <span>{t('Dictionaries for checking a document')}</span>
        <div className="check-list">
          {dictionaries.map((d) => (
            <label key={d} className="check"><input type="checkbox" checked={chosen.includes(d)} onChange={(e) => setPrefs({ spellLanguages: e.target.checked ? [...chosen, d] : chosen.filter((x) => x !== d) })} /> <span>{nameOfSpellLanguage(d)}</span></label>
          ))}
        </div>
        <div className="row"><button onClick={() => void addDictionary()}>{t('Add a dictionary')}</button></div>
        <small className="hint">Any Hunspell dictionary works: choose its .aff and .dic files together.</small>
      </div>
      <div className="field">
        <span>{t('Languages for recognizing text')}</span>
        <small className="hint">Here now: {recognition.installed.map((c) => OCR_LANGUAGES.find((l) => l.code === c)?.name ?? c).join(', ')}.</small>
        <select aria-label={t('Language to add')} value={wanted} onChange={(e) => setWanted(e.target.value)}>
          {OCR_LANGUAGES.filter((l) => !recognition.installed.includes(l.code)).map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
        </select>
        <div className="row">
          {recognition.downloads && <button disabled={!!busy} onClick={() => void getLanguage()}>{busy ? 'Downloading' : t('Download it')}</button>}
          <button disabled={!!busy} onClick={async () => {
            const [file] = await pickFiles('.traineddata,.gz', false);
            if (file) await getLanguage(file.bytes);
          }}>{t('Add from a file')}</button>
        </div>
        <small className="hint">Nothing is downloaded until you ask for it.</small>
      </div>
    </>
  );
}

// ------------------------------------------------------------------ screen capture

interface CaptureSource {
  id: string;
  name: string;
  kind: 'screen' | 'window';
  picture: string | null;
}

const pictureUrl = (bytes: Uint8Array): string => URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/png' }));

/** Picks a screen or window, then, if wanted, an area of it by dragging across the picture. */
export function ScreenCapture() {
  const [sources, setSources] = useState<CaptureSource[] | null>(null);
  const [shot, setShot] = useState<{ name: string; bytes: Uint8Array; url: string; width: number; height: number } | null>(null);
  const [area, setArea] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [hideApp, setHideApp] = useState(true);
  const dragging = useRef(false);
  const shown = useRef<HTMLImageElement>(null);
  if (!desktop) return null;
  const close = (): void => {
    for (const s of sources ?? []) if (s.picture) URL.revokeObjectURL(s.picture);
    if (shot) URL.revokeObjectURL(shot.url);
    setSources(null);
    setShot(null);
    setArea(null);
  };
  const open = async (): Promise<void> => {
    try {
      const list = await desktop!.captureSources();
      setSources(list.map((s) => ({ id: s.id, name: s.name, kind: s.kind, picture: s.thumbnail ? pictureUrl(s.thumbnail) : null })));
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const take = async (source: CaptureSource): Promise<void> => {
    try {
      const bytes = await desktop!.captureScreen(source.id, { hideApp: hideApp && source.kind === 'screen' });
      const url = pictureUrl(bytes);
      const image = new Image();
      image.src = url;
      await image.decode();
      setShot({ name: source.name, bytes, url, width: image.naturalWidth, height: image.naturalHeight });
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  // Pointer positions come in as shown, and the area is held in pixels of the capture.
  const at = (e: React.PointerEvent): { x: number; y: number } => {
    const box = shown.current!.getBoundingClientRect();
    const scale = shot!.width / box.width;
    return { x: Math.round(Math.min(box.width, Math.max(0, e.clientX - box.left)) * scale), y: Math.round(Math.min(box.height, Math.max(0, e.clientY - box.top)) * scale) };
  };
  const chosen = area && Math.abs(area.x1 - area.x0) > 4 && Math.abs(area.y1 - area.y0) > 4 ? { left: Math.min(area.x0, area.x1), top: Math.min(area.y0, area.y1), width: Math.abs(area.x1 - area.x0), height: Math.abs(area.y1 - area.y0) } : null;
  const create = async (): Promise<void> => {
    if (!shot) return;
    const made = await runCommand('create.screenshot', { picture: shot.bytes, area: chosen ? [chosen.left, chosen.top, chosen.width, chosen.height] : undefined, fileName: shot.name || 'Screen capture' }, { label: 'From screen capture', quiet: true, keepResult: true });
    if (made) close();
  };
  return (
    <>
      <button className="wide" onClick={() => void open()}><Camera size={15} /> Create PDF from a screen capture</button>
      {sources && (
        <div className="scrim" onClick={close}>
          <div className="dialog capture" role="dialog" aria-modal="true" aria-label="Screen capture" onClick={(e) => e.stopPropagation()}>
            {!shot ? (
              <>
                <h2>Capture what?</h2>
                <label className="check"><input type="checkbox" checked={hideApp} onChange={(e) => setHideApp(e.target.checked)} /> <span>Hide Folio while capturing a screen</span></label>
                <ul className="capture-sources">
                  {sources.map((s) => (
                    <li key={s.id}><button onClick={() => void take(s)}>{s.picture ? <img src={s.picture} alt="" /> : <span className="capture-blank" />}<small>{s.name}</small></button></li>
                  ))}
                </ul>
                <div className="row end"><button onClick={close}>Cancel</button></div>
              </>
            ) : (
              <>
                <h2>{shot.name}</h2>
                <p className="hint">Drag across the picture to keep only that area. {chosen ? `${chosen.width} by ${chosen.height} pixels.` : `The whole of it is ${shot.width} by ${shot.height} pixels.`}</p>
                <div className="capture-stage" onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  dragging.current = true;
                  const p = at(e);
                  setArea({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
                }} onPointerMove={(e) => {
                  if (!dragging.current) return;
                  const p = at(e);
                  setArea((a) => (a ? { ...a, x1: p.x, y1: p.y } : a));
                }} onPointerUp={() => (dragging.current = false)}>
                  <img ref={shown} src={shot.url} alt={`Capture of ${shot.name}`} draggable={false} />
                  {chosen && <div className="capture-area" style={{ left: `${(chosen.left / shot.width) * 100}%`, top: `${(chosen.top / shot.height) * 100}%`, width: `${(chosen.width / shot.width) * 100}%`, height: `${(chosen.height / shot.height) * 100}%` }} />}
                </div>
                <div className="row end">
                  <button onClick={() => {
                    setShot(null);
                    setArea(null);
                  }}>Back</button>
                  <button className="primary" onClick={() => void create()}>Create PDF</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}

// ------------------------------------------------------------------ preflight profiles

const EMPTY_PROFILE: CustomProfile = { name: 'My profile', rules: [] };

/** Writes a preflight profile from a standard and checks of its own, keeps it, runs it, and passes it around as a file. */
export function PreflightProfiles({ tab }: { tab?: DocTab }) {
  const saved = (useStore((s) => s.prefs.preflightProfiles) ?? []) as unknown as CustomProfile[];
  const [draft, setDraft] = useState<CustomProfile | null>(null);
  const [adding, setAdding] = useState(CUSTOM_CHECKS[0].check);
  const update = (change: Partial<CustomProfile>): void => setDraft((d) => (d ? { ...d, ...change } : d));
  const setRule = (index: number, change: Partial<CustomRule>): void => setDraft((d) => (d ? { ...d, rules: (d.rules ?? []).map((r, i) => (i === index ? { ...r, ...change } : r)) } : d));
  const keep = (list: CustomProfile[]): void => setPrefs({ preflightProfiles: list as never });
  const runIt = async (profile: CustomProfile): Promise<void> => {
    const problems = customProfileProblems(profile);
    if (problems.length) return toast(problems.join(' '), 'error');
    await runCommand('preflight.runProfile', { profile }, { label: `Preflight: ${profile.name}` });
  };
  return (
    <section data-testid="preflight-profiles">
      <h3>{t('Your own profiles')}</h3>
      {saved.length > 0 && (
        <ul className="plain">
          {saved.map((p) => (
            <li key={p.name} className="row">
              <span className="grow">{p.name}</span>
              <button disabled={!tab} onClick={() => void runIt(p)}>{t('Run')}</button>
              <button onClick={() => setDraft(structuredClone(p))}>{t('Change')}</button>
              <button aria-label={`Delete ${p.name}`} onClick={() => keep(saved.filter((x) => x.name !== p.name))}><Trash2 size={14} /></button>
            </li>
          ))}
        </ul>
      )}
      <div className="row">
        <button onClick={() => setDraft(structuredClone(EMPTY_PROFILE))}>{t('New profile')}</button>
        <button onClick={async () => {
          const [file] = await pickFiles('.json', false);
          if (!file) return;
          try {
            const profile = JSON.parse(new TextDecoder().decode(file.bytes)) as CustomProfile;
            const problems = customProfileProblems(profile);
            if (problems.length) throw new Error(problems.join(' '));
            setDraft(profile);
          } catch (e) {
            toast(`That profile could not be read. ${(e as Error).message}`, 'error');
          }
        }}>{t('Import')}</button>
      </div>
      {draft && (
        <div className="scrim" onClick={() => setDraft(null)}>
          <div className="dialog wide profile-editor" role="dialog" aria-modal="true" aria-label={t('Preflight profile')} onClick={(e) => e.stopPropagation()}>
            <h2>{t('Preflight profile')}</h2>
            <label className="field"><span>{t('Name')}</span><input value={draft.name} onChange={(e) => update({ name: e.target.value })} /></label>
            <label className="field"><span>{t('Begin from a standard')}</span>
              <select value={draft.basedOn ?? ''} onChange={(e) => update({ basedOn: e.target.value || undefined })}>
                <option value="">{t('Nothing, only the checks below')}</option>
                {PROFILES.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
            {(draft.rules ?? []).map((rule, index) => {
              const info = CUSTOM_CHECKS.find((c) => c.check === rule.check)!;
              return (
                <fieldset key={index} className="profile-rule">
                  <legend>{info.title}</legend>
                  <small className="hint">{info.summary}</small>
                  {info.params.map((param) => (
                    <label key={param.name} className="field"><span>{param.label}</span>
                      {param.type === 'list' && param.choices ? (
                        <select multiple size={Math.min(5, param.choices.length)} value={(rule[param.name] as string[] | undefined) ?? []} onChange={(e) => setRule(index, { [param.name]: [...e.target.selectedOptions].map((o) => o.value) })}>
                          {param.choices.map((c) => <option key={c} value={c}>{c}</option>)}
                        </select>
                      ) : param.type === 'list' ? (
                        <input value={((rule[param.name] as string[] | undefined) ?? []).join(', ')} placeholder={t('Separated by commas')} onChange={(e) => setRule(index, { [param.name]: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} />
                      ) : param.type === 'number' ? (
                        <input type="number" value={(rule[param.name] as number | undefined) ?? ''} onChange={(e) => setRule(index, { [param.name]: e.target.value === '' ? undefined : Number(e.target.value) })} />
                      ) : (
                        <input value={(rule[param.name] as string | undefined) ?? ''} onChange={(e) => setRule(index, { [param.name]: e.target.value })} />
                      )}
                    </label>
                  ))}
                  <div className="row">
                    <label className="field grow"><span>{t('Counts as')}</span>
                      <select value={rule.severity ?? 'error'} onChange={(e) => setRule(index, { severity: e.target.value as CustomRule['severity'] })}>
                        <option value="error">{t('A failure')}</option>
                        <option value="warning">{t('A warning')}</option>
                        <option value="info">{t('Just a note')}</option>
                      </select>
                    </label>
                    <button aria-label={`Remove ${info.title}`} onClick={() => update({ rules: (draft.rules ?? []).filter((_, i) => i !== index) })}><Trash2 size={14} /></button>
                  </div>
                </fieldset>
              );
            })}
            <div className="row">
              <select aria-label={t('Check to add')} className="grow" value={adding} onChange={(e) => setAdding(e.target.value)}>
                {CUSTOM_CHECKS.map((c) => <option key={c.check} value={c.check}>{c.title}</option>)}
              </select>
              <button onClick={() => update({ rules: [...(draft.rules ?? []), { check: adding }] })}>{t('Add check')}</button>
            </div>
            <div className="row end">
              <button onClick={() => setDraft(null)}>{t('Cancel')}</button>
              <button onClick={() => {
                const data = new TextEncoder().encode(JSON.stringify(draft, null, 2));
                void desktop?.saveAs(`${draft.name}.json`, data);
              }}>{t('Export')}</button>
              {tab && <button onClick={() => void runIt(draft)}>{t('Try it')}</button>}
              <button className="primary" onClick={() => {
                const problems = customProfileProblems(draft);
                if (problems.length) return toast(problems.join(' '), 'error');
                keep([...saved.filter((x) => x.name !== draft.name), draft]);
                setDraft(null);
              }}>{t('Save')}</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ trusted identities

interface FoundIdentityView { file?: string; format: string; subject: string; issuer: string; sha256: string; notAfter: string; ca: boolean; selfSigned: boolean; expired: boolean }

const commonName = (dn: string): string => /CN=([^,]+)/.exec(dn)?.[1] ?? dn;

/**
 * In Preferences: the computer's own trusted roots, as an option, and identities already trusted elsewhere, from
 * Acrobat's own files or any certificate file, brought in after she has seen whose they are.
 */
export function TrustedIdentities() {
  const systemRoots = useStore((s) => !!s.prefs.trustSystemRoots);
  const [found, setFound] = useState<{ identities: FoundIdentityView[]; skipped: Array<{ file?: string; subject: string; reason: string }>; certificates: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const look = async (params: Record<string, unknown>): Promise<void> => {
    setBusy(true);
    try {
      const out = await run('trust.importIdentities', { params });
      const report = out.report as { identities: FoundIdentityView[]; skipped: Array<{ file?: string; subject: string; reason: string }> };
      const pem = out.files?.[0] ? new TextDecoder().decode(out.files[0].data) : '';
      const certificates = [...pem.matchAll(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g)].map((m) => m[1].replace(/\s+/g, ''));
      setFound({ identities: report.identities, skipped: report.skipped, certificates });
      if (!report.identities.length) toast(out.message ?? 'No identities were found', 'error');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="field">
      <span>{t('Trusted identities from elsewhere')}</span>
      {desktop && (
        <label className="field check">
          <input type="checkbox" checked={systemRoots} onChange={(e) => setPrefs({ trustSystemRoots: e.target.checked })} />
          <span>{t('Also trust what this computer trusts')}</span>
          <small className="hint">Signatures that chain to a root certificate the operating system trusts, as browsers use them, show as trusted. Many companies and agencies sign with certificates from these roots.</small>
        </label>
      )}
      <small className="hint">Brings in identities you already trust in Acrobat, from its address book or an exported .fdf, or any .cer, .pem or .p7b file. You see whose they are before any is trusted. Identities from Adobe's own list stay with Adobe's software.</small>
      <div className="row">
        <button disabled={busy} onClick={async () => {
          const files = await pickFiles('.acrodata,.fdf,.acrobatsecuritysettings,.cer,.crt,.der,.pem,.p7b,.p7c', true);
          if (files.length) await look({ files: files.map((f) => f.bytes), names: files.map((f) => f.name) });
        }}>{t('Import identities')}</button>
        {desktop && <button disabled={busy} onClick={() => void look({ fromAcrobat: true })}>{t('From Acrobat on this computer')}</button>}
      </div>
      {found && (
        <div className="notice" role="dialog" aria-label="Trust these identities?">
          {found.identities.length > 0 ? (
            <>
              <p>{found.identities.length === 1 ? 'This identity was found:' : `These ${found.identities.length} identities were found:`}</p>
              <ul className="plain">
                {found.identities.map((i) => (
                  <li key={i.sha256}>
                    <strong>{commonName(i.subject)}</strong> <small className="muted">{i.ca ? 'issues certificates' : 'signs'}, {i.selfSigned ? 'vouches for itself' : `issued by ${commonName(i.issuer)}`}, {i.expired ? 'expired' : 'valid until'} {i.notAfter.slice(0, 10)}</small>
                  </li>
                ))}
              </ul>
            </>
          ) : <p>No identities were found in those files.</p>}
          {found.skipped.length > 0 && <p className="hint">Left out, because they came from Adobe's or the EU's lists: {found.skipped.map((s) => s.subject).join(', ')}. The EU's lists can be fetched from the EU under Trusted lists.</p>}
          <div className="row">
            {found.certificates.length > 0 && (
              <button className="primary" onClick={() => {
                const have = get().prefs.trustedCertificates;
                const fresh = found.certificates.filter((c) => !have.includes(c));
                setPrefs({ trustedCertificates: [...have, ...fresh] });
                toast(`Trusted ${fresh.length} ${fresh.length === 1 ? 'identity' : 'identities'}`);
                setFound(null);
              }}>{t('Trust these')}</button>
            )}
            <button onClick={() => setFound(null)}>{t('Cancel')}</button>
          </div>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ trusted lists

const EU_LIST = 'https://ec.europa.eu/tools/lotl/eu-lotl.xml';

/** In Preferences: lists of who may issue qualified signatures, kept here and checked before they are believed. */
export function TrustedLists() {
  const [lists, setLists] = useState<Array<{ id: string; territory?: string; operator?: string; certificates: number; nextUpdate?: string; signerExpected: boolean }>>([]);
  const [asking, setAsking] = useState<{ message: string; params: Record<string, unknown> } | null>(null);
  const [address, setAddress] = useState(EU_LIST);
  const [busy, setBusy] = useState(false);
  const refresh = (): void => void run('trust.lists', {}).then((o) => setLists(o.report as typeof lists), () => undefined);
  useEffect(refresh, []);
  if (!desktop) return null;
  const take = async (params: Record<string, unknown>): Promise<void> => {
    setBusy(true);
    setAsking(null);
    try {
      const out = await run('trust.importList', { params });
      toast(out.message ?? 'Kept the list');
      refresh();
    } catch (e) {
      const message = (e as Error).message;
      if (/fingerprint/.test(message)) setAsking({ message, params });
      else toast(message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="field">
      <span>{t('Trusted lists')}</span>
      <small className="hint">Signatures that chain to the certificates a list vouches for show as trusted. A list is only kept if its own signature holds.</small>
      {lists.map((l) => {
        const due = l.nextUpdate && new Date(l.nextUpdate).getTime() < Date.now();
        return (
          <div key={l.id} className="row">
            <span className="grow">{l.territory ?? l.id}: {l.certificates} certificates{due ? '. A newer list is due' : ''}{l.signerExpected ? '' : '. Its signer was taken on your word'}</span>
            <button aria-label={`Remove the list for ${l.territory ?? l.id}`} onClick={() => void run('trust.removeList', { params: { id: l.id } }).then(refresh)}><Trash2 size={14} /></button>
          </div>
        );
      })}
      <div className="row">
        <button disabled={busy} onClick={async () => {
          const [file] = await pickFiles('.xml,.xtsl', false);
          if (file) await take({ file: file.bytes });
        }}>{t('Import a list')}</button>
      </div>
      <label className="field"><span>{t('Or fetch one, and any it points to')}</span><input value={address} onChange={(e) => setAddress(e.target.value)} /></label>
      <div className="row"><button disabled={busy} onClick={() => void take({ url: address, follow: true })}>{busy ? 'Working' : t('Fetch')}</button></div>
      <small className="hint">Fetching needs an administrator to have allowed these addresses.</small>
      {asking && (
        <div className="notice" role="alertdialog" aria-label="Take this signer?">
          <p>{asking.message}</p>
          <div className="row">
            <button onClick={async () => {
              const files = await pickFiles('.cer,.crt,.der', true);
              if (files.length) await take({ ...asking.params, expected: files.map((f) => f.bytes) });
            }}>{t('Give the certificate')}</button>
            <button onClick={() => void take({ ...asking.params, acceptSigner: true })}>{t('I have checked it')}</button>
            <button onClick={() => setAsking(null)}>{t('Cancel')}</button>
          </div>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ plug-ins

/** What an administrator has added, and any that would not load. Each one's commands follow in the usual list. */
export function PluginList() {
  const [list, setList] = useState<Array<{ name: string; version: string; description?: string; commands: string[]; error?: string }> | null>(null);
  useEffect(() => {
    void run('plugins.list', {}).then((o) => setList(o.report as never), () => undefined);
  }, []);
  if (!list) return null;
  if (!list.length) return <p className="hint">No plug-ins are in place. An administrator can add them by naming a folder of them in policy.</p>;
  return (
    <ul className="plain">
      {list.map((p) => (
        <li key={p.name}>
          <strong>{p.name}</strong> {p.version && <small className="muted">{p.version}</small>}
          {p.description && <small className="hint">{p.description}</small>}
          {p.error && <p className="notice" role="alert">This one did not load. {p.error}</p>}
        </li>
      ))}
    </ul>
  );
}
