import { PdfDocument } from './document';
import { readInfo } from './meta';
import { pagesOf } from './pages';
import { extractPageText } from './text/extract';

/**
 * Full-text index across many PDFs: the role of Acrobat's Catalog and its .pdx index, in a portable
 * JSON format. Ranking is BM25; multi-word queries get proximity via phrase checks.
 */

const STOP = new Set(['a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'he', 'in', 'is', 'it', 'its', 'of', 'on', 'that', 'the', 'to', 'was', 'were', 'will', 'with']);

export function tokenizeForIndex(text: string): string[] {
  return (text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length > 1 || /\d/.test(t));
}

interface IndexedPage {
  doc: number;
  page: number;
  length: number;
  text?: string;
}

export interface IndexedDocument {
  path: string;
  title?: string;
  author?: string;
  subject?: string;
  keywords?: string;
  pages: number;
  modified?: number;
  size?: number;
}

export interface SearchIndexData {
  version: 1;
  created: string;
  documents: IndexedDocument[];
  pages: IndexedPage[];
  /** term -> flat [pageId, freq, pageId, freq...] */
  postings: Record<string, number[]>;
  stopWords: boolean;
}

export interface IndexOptions {
  /** Keep page text for snippets. Makes the index larger. */
  storeText?: boolean;
  removeStopWords?: boolean;
}

export interface IndexRefresh {
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  errors: Array<{ path: string; error: string }>;
}

/**
 * Brings an index up to date with files as they are now, as a scheduled rebuild of a catalog does: files it has not seen are added,
 * those changed since, by time or size, are read again, those gone are taken out, and the rest are left as they are.
 */
export function refreshSearchIndex(idx: SearchIndex, files: Array<{ path: string; modified: number; size: number }>, read: (path: string) => Uint8Array, o: { password?: string } = {}): IndexRefresh {
  const out: IndexRefresh = { added: 0, updated: 0, removed: 0, unchanged: 0, errors: [] };
  const wanted = new Set(files.map((f) => f.path));
  const gone = new Set(idx.data.documents.filter((d) => !wanted.has(d.path)).map((d) => d.path));
  out.removed = gone.size;
  const known = new Map(idx.data.documents.map((d) => [d.path, d]));
  const changed = files.filter((f) => {
    const was = known.get(f.path);
    return !(was && was.modified === f.modified && was.size === f.size);
  });
  // What is gone, or about to be read again, comes out in one pass.
  idx.removeDocuments(new Set([...gone, ...changed.filter((f) => known.has(f.path)).map((f) => f.path)]));
  out.unchanged = files.length - changed.length;
  for (const f of changed) {
    try {
      idx.addDocument(f.path, read(f.path), { modified: f.modified, password: o.password });
      if (known.has(f.path)) out.updated++;
      else out.added++;
    } catch (e) {
      out.errors.push({ path: f.path, error: (e as Error).message });
    }
  }
  return out;
}

export class SearchIndex {
  data: SearchIndexData;
  constructor(data?: SearchIndexData, private opts: IndexOptions = {}) {
    this.data = data ?? { version: 1, created: new Date().toISOString(), documents: [], pages: [], postings: {}, stopWords: opts.removeStopWords !== false };
  }

  static fromJSON(json: string): SearchIndex {
    // Index files from before were written as JSON inside a JSON string, and still open.
    let parsed = JSON.parse(json) as unknown;
    if (typeof parsed === 'string') parsed = JSON.parse(parsed);
    const d = parsed as SearchIndexData;
    if (d.version !== 1) throw new Error('Unsupported index version');
    return new SearchIndex(d);
  }
  toJSON(): string {
    return JSON.stringify(this.data);
  }

  has(path: string): boolean {
    return this.data.documents.some((d) => d.path === path);
  }

  /** Adds or re-indexes one document. Returns the number of pages indexed. */
  addDocument(path: string, bytes: Uint8Array, meta: { modified?: number; password?: string } = {}): number {
    this.removeDocument(path);
    const doc = PdfDocument.load(bytes, { password: meta.password });
    const info = readInfo(doc);
    const tree = pagesOf(doc);
    const docId = this.data.documents.length;
    this.data.documents.push({ path, title: info.title, author: info.author, subject: info.subject, keywords: info.keywords, pages: tree.count, modified: meta.modified, size: bytes.length });
    for (let i = 0; i < tree.count; i++) {
      let text = '';
      try {
        text = extractPageText(doc, tree.page(i).dict, i).text;
      } catch {
        continue;
      }
      this.addPageText(docId, i, text);
    }
    return tree.count;
  }

  addPageText(docId: number, pageIndex: number, text: string): void {
    const tokens = tokenizeForIndex(text).filter((t) => !this.data.stopWords || !STOP.has(t));
    const pageId = this.data.pages.length;
    const page: IndexedPage = { doc: docId, page: pageIndex, length: tokens.length };
    if (this.opts.storeText !== false) page.text = text;
    this.data.pages.push(page);
    const freq = new Map<string, number>();
    for (const t of tokens) freq.set(t, (freq.get(t) ?? 0) + 1);
    for (const [t, f] of freq) (this.data.postings[t] ??= []).push(pageId, f);
  }

  removeDocument(path: string): void {
    this.removeDocuments(new Set([path]));
  }

  /** Takes several documents out at once, which costs one pass over the index however many there are. */
  removeDocuments(paths: Set<string>): void {
    const gone = new Set<number>();
    this.data.documents.forEach((d, i) => {
      if (paths.has(d.path)) gone.add(i);
    });
    if (!gone.size) return;
    // Rebuilding from stored text is simplest and keeps ids dense.
    const old = this.data;
    const next: SearchIndexData = { version: 1, created: old.created, documents: [], pages: [], postings: {}, stopWords: old.stopWords };
    this.data = next;
    const map = new Map<number, number>();
    old.documents.forEach((d, i) => {
      if (gone.has(i)) return;
      map.set(i, next.documents.length);
      next.documents.push(d);
    });
    const pageMap = new Map<number, number>();
    old.pages.forEach((p, i) => {
      if (gone.has(p.doc)) return;
      pageMap.set(i, next.pages.length);
      next.pages.push({ ...p, doc: map.get(p.doc)! });
    });
    for (const [t, list] of Object.entries(old.postings)) {
      const out: number[] = [];
      for (let i = 0; i < list.length; i += 2) {
        const np = pageMap.get(list[i]);
        if (np !== undefined) out.push(np, list[i + 1]);
      }
      if (out.length) next.postings[t] = out;
    }
  }

  search(query: string, o: { limit?: number; matchAll?: boolean; phrase?: boolean; caseSensitive?: boolean; pathPrefix?: string; title?: string; author?: string } = {}): SearchResult[] {
    const terms = tokenizeForIndex(query).filter((t) => !this.data.stopWords || !STOP.has(t));
    if (!terms.length) return [];
    const N = this.data.pages.length || 1;
    const avg = this.data.pages.reduce((a, p) => a + p.length, 0) / N || 1;
    const k1 = 1.2;
    const b = 0.75;
    const scores = new Map<number, number>();
    const hits = new Map<number, Set<string>>();
    for (const t of new Set(terms)) {
      const list = this.data.postings[t];
      if (!list) continue;
      const df = list.length / 2;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      for (let i = 0; i < list.length; i += 2) {
        const pid = list[i];
        const tf = list[i + 1];
        const len = this.data.pages[pid].length || 1;
        scores.set(pid, (scores.get(pid) ?? 0) + (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * len) / avg)));
        let s = hits.get(pid);
        if (!s) {
          s = new Set();
          hits.set(pid, s);
        }
        s.add(t);
      }
    }
    const needed = new Set(terms);
    let out: SearchResult[] = [...scores.entries()].map(([pid, score]) => {
      const p = this.data.pages[pid];
      const d = this.data.documents[p.doc];
      return { path: d.path, title: d.title, page: p.page, score, snippet: p.text ? makeSnippet(p.text, terms) : undefined, matched: hits.get(pid)!.size, text: p.text };
    });
    if (o.matchAll || o.phrase) out = out.filter((r) => r.matched === needed.size);
    if (o.phrase) {
      const re = new RegExp(query.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'), o.caseSensitive ? '' : 'i');
      out = out.filter((r) => r.text && re.test(r.text));
    }
    if (o.pathPrefix) out = out.filter((r) => r.path.startsWith(o.pathPrefix!));
    if (o.title) out = out.filter((r) => (r.title ?? '').toLowerCase().includes(o.title!.toLowerCase()));
    if (o.author) out = out.filter((r) => this.data.documents.find((x) => x.path === r.path)?.author?.toLowerCase().includes(o.author!.toLowerCase()));
    out.sort((x, y) => y.score - x.score);
    return out.slice(0, o.limit ?? 50).map((r) => {
      const { text, ...rest } = r;
      void text;
      return rest;
    });
  }

  get stats(): { documents: number; pages: number; terms: number } {
    return { documents: this.data.documents.length, pages: this.data.pages.length, terms: Object.keys(this.data.postings).length };
  }
}

export interface SearchResult {
  path: string;
  title?: string;
  page: number;
  score: number;
  snippet?: string;
  matched: number;
  text?: string;
}

function makeSnippet(text: string, terms: string[]): string {
  const lower = text.toLowerCase();
  let at = -1;
  for (const t of terms) {
    at = lower.indexOf(t);
    if (at >= 0) break;
  }
  if (at < 0) return text.slice(0, 160);
  const start = Math.max(0, at - 70);
  const end = Math.min(text.length, at + 90);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ')}${end < text.length ? '…' : ''}`;
}
