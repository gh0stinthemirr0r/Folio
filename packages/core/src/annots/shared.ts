// Comments as plain data, which is what a shared review passes between people's copies of a document.
// Each copy keeps a record of the comments as last agreed with the server, which is how a sync can
// tell what changed here from what changed elsewhere.
import { PdfDocument } from '../document';
import { isRef } from '../objects';
import { pagesOf } from '../pages';
import { CommentData, annotationSpecFrom, createAnnotation, deleteAnnotation, describeAnnotation, moveAnnotation, replyToAnnotation, updateAnnotation } from './annotations';

/** Every comment in the document that can be shared. */
export function exportSharedComments(doc: PdfDocument, pages?: number[]): CommentData[] {
  const all = pagesOf(doc).list();
  const indices = pages ?? all.map((_, i) => i);
  const idOf = new Map<number, string>();
  const found: Array<{ dict: NonNullable<ReturnType<PdfDocument['dictOf']>>; pageIndex: number; id: string }> = [];
  for (const i of indices) {
    for (const a of doc.arrayOf(all[i].dict.get('Annots')) ?? []) {
      const d = doc.dictOf(a);
      if (!d) continue;
      // A comment from other software may have no identifier. Its object number will do within a document.
      const id = doc.textOf(d.get('NM')) || (isRef(a) ? `${a.num}R` : '');
      if (isRef(a)) idOf.set(a.num, id);
      found.push({ dict: d, pageIndex: i, id });
    }
  }
  const out: CommentData[] = [];
  for (const { dict, pageIndex, id } of found) {
    const irt = dict.get('IRT');
    const c = describeAnnotation(doc, dict, pageIndex, isRef(irt) ? idOf.get(irt.num) : undefined);
    if (c && id) out.push({ ...c, id });
  }
  return out;
}

const sorted = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(sorted);
  if (typeof v === 'number') return Math.round(v * 100) / 100;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return Object.fromEntries(Object.keys(o).sort().map((k) => [k, sorted(o[k])]));
  }
  return v;
};

/**
 * What a comment says and where it is, for telling whether it changed. Authors are left out, because
 * the server records who really wrote each comment, and small differences in position are rounded away.
 */
export function commentFingerprint(c: CommentData): string {
  const { author: _author, bounds: _bounds, ...rest } = c;
  // Where these are given, the rectangle is worked out from them.
  if (rest.quads || rest.line || rest.vertices || rest.strokes) delete rest.rect;
  return JSON.stringify(sorted(rest));
}

/** Adds comments to the document, or brings existing ones up to date. Bad data is reported, never applied. */
export function applySharedComments(doc: PdfDocument, comments: CommentData[]): { created: number; updated: number; errors: string[] } {
  const existing = new Map(exportSharedComments(doc).map((c) => [c.id, c]));
  const r = { created: 0, updated: 0, errors: [] as string[] };
  // The comments being answered have to be there first.
  for (const c of [...comments.filter((x) => !x.replyTo), ...comments.filter((x) => x.replyTo)]) {
    try {
      if (typeof c.id !== 'string' || !c.id || c.id.length > 200) throw new Error('It has no usable identifier');
      const spec = annotationSpecFrom(c);
      const old = existing.get(c.id);
      if (old) {
        if (commentFingerprint(old) === commentFingerprint(c)) continue;
        updateAnnotation(doc, c.id, { contents: c.contents ?? '', author: c.author, subject: c.subject, color: (c.color ?? undefined) as never, opacity: c.opacity });
        if (c.bounds && JSON.stringify(sorted(old.bounds)) !== JSON.stringify(sorted(c.bounds))) moveAnnotation(doc, c.id, c.bounds);
        r.updated++;
      } else if (c.replyTo) {
        const state = c.state && c.stateModel ? { model: c.stateModel as 'Review', value: c.state } : undefined;
        if (!replyToAnnotation(doc, c.replyTo, c.contents ?? '', c.author, state, c.id)) throw new Error('The comment it answers is not in this document');
        r.created++;
      } else {
        if (c.pageIndex >= pagesOf(doc).count) throw new Error(`It is on page ${c.pageIndex + 1}, but the document has ${pagesOf(doc).count}`);
        createAnnotation(doc, spec);
        r.created++;
      }
      existing.set(c.id, c);
    } catch (e) {
      r.errors.push(`${c.id}: ${(e as Error).message}`);
    }
  }
  return r;
}

export function removeSharedComments(doc: PdfDocument, ids: string[]): number {
  return ids.filter((id) => deleteAnnotation(doc, id)).length;
}

export interface KnownComment {
  fingerprint: string;
  /** The server's sequence number for this comment. Zero means it came with the document. */
  seq: number;
  comment: CommentData;
}

export type KnownComments = Record<string, KnownComment>;

export interface IncomingComment {
  id: string;
  seq: number;
  deleted: boolean;
  comment: CommentData;
}

export interface CommentSyncPlan {
  /** New here, for the server. */
  send: CommentData[];
  /** Changed here, for the server. */
  change: CommentData[];
  /** Deleted here, for the server. */
  remove: string[];
  /** To add or update in this copy. */
  apply: CommentData[];
  /** To delete from this copy. */
  removeHere: string[];
  /** Changes made here that did not stand: someone else changed the comment too, or it is someone else's. */
  overruled: string[];
}

/** The comments already in a document when it joins a review. Others have them too, so they are not sent. */
export function baselineComments(local: CommentData[]): KnownComments {
  return Object.fromEntries(local.map((c) => [c.id, { fingerprint: commentFingerprint(c), seq: 0, comment: c }]));
}

/**
 * Works out what a sync has to do. `me` is the name the server records for this person.
 *
 * A comment that has gone missing here is deleted on the server only if it is this person's own.
 * Other people's are put back, because an undo can also take them out, and that is not a decision to delete them.
 */
export function planCommentSync(local: CommentData[], known: KnownComments, incoming: IncomingComment[], me: string): CommentSyncPlan {
  const here = new Map(local.map((c) => [c.id, c]));
  // The server sends back what this copy sent it, which is not news.
  const fresh = incoming.filter((i) => (known[i.id]?.seq ?? -1) < i.seq);
  const touched = new Set(fresh.map((i) => i.id));
  const plan: CommentSyncPlan = { send: [], change: [], remove: [], apply: [], removeHere: [], overruled: [] };
  const someoneElses = (k: KnownComment): boolean => !!k.comment.author && k.comment.author !== me;
  for (const i of fresh) {
    const mine = here.get(i.id);
    const k = known[i.id];
    if (mine && k && commentFingerprint(mine) !== k.fingerprint) plan.overruled.push(i.id);
    if (i.deleted) {
      if (mine) plan.removeHere.push(i.id);
    } else if (!mine || commentFingerprint(mine) !== commentFingerprint(i.comment)) plan.apply.push(i.comment);
  }
  for (const c of local) {
    if (touched.has(c.id)) continue;
    const k = known[c.id];
    if (!k) plan.send.push(c);
    else if (commentFingerprint(c) !== k.fingerprint) {
      if (someoneElses(k)) {
        plan.overruled.push(c.id);
        plan.apply.push(k.comment);
      } else plan.change.push(c);
    }
  }
  for (const [id, k] of Object.entries(known)) {
    if (here.has(id) || touched.has(id)) continue;
    if (someoneElses(k)) plan.apply.push(k.comment);
    else plan.remove.push(id);
  }
  return plan;
}

/** The record to keep after a sync has been carried out. `sent` gives the sequence number the server gave each comment it took. */
export function settleCommentSync(known: KnownComments, plan: CommentSyncPlan, incoming: IncomingComment[], sent: Record<string, number>, localAfter: CommentData[], me: string): KnownComments {
  const next: KnownComments = { ...known };
  for (const id of [...plan.remove, ...plan.removeHere]) delete next[id];
  const seqOf = new Map(incoming.map((i) => [i.id, i.seq]));
  const deleted = new Set(incoming.filter((i) => i.deleted).map((i) => i.id));
  for (const id of deleted) delete next[id];
  const after = new Map(localAfter.map((c) => [c.id, c]));
  // The record holds what is really in this copy, so that the next sync sees only new changes.
  for (const c of plan.apply) {
    const now = after.get(c.id);
    if (now) next[c.id] = { fingerprint: commentFingerprint(now), seq: Math.max(seqOf.get(c.id) ?? 0, known[c.id]?.seq ?? 0), comment: { ...now, author: c.author } };
  }
  for (const i of incoming) {
    const now = after.get(i.id);
    if (now && !i.deleted && !next[i.id]) next[i.id] = { fingerprint: commentFingerprint(now), seq: i.seq, comment: { ...now, author: i.comment.author ?? now.author } };
    else if (next[i.id] && !i.deleted && i.seq > next[i.id].seq) next[i.id] = { ...next[i.id], seq: i.seq };
  }
  for (const c of [...plan.send, ...plan.change]) {
    if (sent[c.id] !== undefined) next[c.id] = { fingerprint: commentFingerprint(after.get(c.id) ?? c), seq: sent[c.id], comment: { ...c, author: me } };
  }
  return next;
}
