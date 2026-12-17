// Video and sound placed on a page, as Screen annotations with a rendition action (ISO 32000 13.2).
// The clip is embedded in the file. pdf.js does not play these, so Folio's own viewer shows the
// poster and offers the clip to save, while viewers with a media player play it in place.
import type { PdfDocument } from './document';
import { N, PdfDict, PdfStream, Str, formatNumber as fmt, latin1Bytes } from './objects';
import { setStreamData } from './filters';
import { pagesOf } from './pages';
import type { Rect } from './geometry';
import { makeFileSpec } from './nav';
import { views3dOf, type View3d } from './view3d';

/** How a clip plays, as a document's rendition sets it out (ISO 32000 13.2.6). */
export interface MediaPlay {
  /** Starts by itself when its page opens. Folio only honors this if the person has allowed it. */
  autoplay: boolean;
  /** How many times through. 0 means for as long as it is on the page. */
  repeat: number;
  /** From 0 to 100. */
  volume: number;
  controls: boolean;
  fit: 'meet' | 'slice' | 'fill' | 'scroll' | 'hidden';
  /** Where in the clip to begin and end, in seconds. */
  start?: number;
  end?: number;
}

export const DEFAULT_MEDIA_PLAY: MediaPlay = { autoplay: false, repeat: 1, volume: 100, controls: true, fit: 'meet' };

export interface MediaItem {
  id: string;
  pageIndex: number;
  rect: Rect;
  fileName: string;
  mimeType: string;
  title?: string;
  play: MediaPlay;
  /** Where the clip plays from when it is not in the file. Nothing is fetched unless someone asks. */
  url?: string;
  /** The form it is held in, which says what can change it. */
  kind: 'screen' | 'richmedia' | 'movie';
}

const MEDIA_TYPES: Record<string, string> = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', ogv: 'video/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac', swf: 'application/x-shockwave-flash', flv: 'video/x-flv', avi: 'video/x-msvideo', wmv: 'video/x-ms-wmv', m3u8: 'application/vnd.apple.mpegurl', mpd: 'application/dash+xml' };

const typeOfName = (name: string): string | undefined => MEDIA_TYPES[name.split(/[?#]/)[0].split('.').pop()?.toLowerCase() ?? ''];

const FITS: Array<MediaPlay['fit']> = ['meet', 'slice', 'fill', 'scroll', 'hidden'];

function playParameters(play: Partial<MediaPlay>): PdfDict {
  const be = new PdfDict({ Type: N('MediaPlayParams') });
  const merged = { ...DEFAULT_MEDIA_PLAY, ...play };
  be.set('V', Math.max(0, Math.min(100, merged.volume)));
  be.set('C', merged.controls);
  be.set('F', Math.max(0, FITS.indexOf(merged.fit)));
  be.set('RC', Math.max(0, merged.repeat));
  be.set('A', true);
  return new PdfDict({ Type: N('MediaPlayParams'), BE: be });
}

const timeOffset = (seconds: number): PdfDict => new PdfDict({ Type: N('MediaOffset'), S: N('T'), T: new PdfDict({ Type: N('Timespan'), S: N('S'), V: seconds }) });

/** The clip itself, with a section around it if only part of it plays. */
function clipWithSection(clip: PdfDict, play: Partial<MediaPlay>): PdfDict {
  if (play.start === undefined && play.end === undefined) return clip;
  const section = new PdfDict({ Type: N('MediaClip'), S: N('MCS'), D: clip });
  const be = new PdfDict({});
  if (play.start !== undefined) be.set('B', timeOffset(play.start));
  if (play.end !== undefined) be.set('E', timeOffset(play.end));
  section.set('BE', be);
  return section;
}

export function addMedia(doc: PdfDocument, pageIndex: number, rect: Rect, o: { fileName?: string; data?: Uint8Array; url?: string; mimeType?: string; title?: string; play?: Partial<MediaPlay> }): string {
  const fileName = o.fileName ?? o.url?.split(/[?#]/)[0].split('/').pop() ?? 'clip';
  const mime = o.mimeType ?? typeOfName(fileName) ?? (o.url ? 'video/mp4' : undefined);
  if (!mime) throw new Error(`Folio does not know the media type of ${fileName}`);
  if (!o.data && !o.url) throw new Error('A clip needs a file or an address to play from');
  if (o.url && !/^https?:\/\//i.test(o.url)) throw new Error('A clip can only play from a web address');
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex);
  const w = rect.x1 - rect.x0;
  const h = rect.y1 - rect.y0;
  // A poster with a play mark, so the page reads correctly in every viewer.
  const s = Math.min(w, h) * 0.2;
  const poster = new PdfStream(new PdfDict({ Type: N('XObject'), Subtype: N('Form'), BBox: [0, 0, w, h], Resources: new PdfDict({}) }), new Uint8Array(0));
  setStreamData(poster, latin1Bytes(`0.12 0.14 0.17 rg 0 0 ${fmt(w)} ${fmt(h)} re f\n0.95 g ${fmt(w / 2 - s / 2)} ${fmt(h / 2 - s)} m ${fmt(w / 2 + s)} ${fmt(h / 2)} l ${fmt(w / 2 - s / 2)} ${fmt(h / 2 + s)} l h f\n`));
  const id = `media-${Math.random().toString(36).slice(2, 10)}`;
  const spec = o.data ? makeFileSpec(doc, fileName, o.data, { mimeType: mime }) : new PdfDict({ Type: N('Filespec'), FS: N('URL'), F: Str(o.url!) });
  const annot = new PdfDict({
    Type: N('Annot'),
    Subtype: N('Screen'),
    Rect: [rect.x0, rect.y0, rect.x1, rect.y1],
    P: page.ref,
    F: 4,
    NM: Str(id),
    T: Str(o.title ?? fileName),
    Contents: Str(o.title ?? fileName),
    AP: new PdfDict({ N: doc.alloc(poster) }),
    MK: new PdfDict({}),
  });
  const ref = doc.alloc(annot);
  const clip = new PdfDict({ Type: N('MediaClip'), S: N('MCD'), CT: Str(mime), N: Str(fileName), D: spec, P: new PdfDict({ TF: Str('TEMPACCESS') }) });
  const rendition = new PdfDict({ Type: N('Rendition'), S: N('MR'), N: Str(fileName), C: clipWithSection(clip, o.play ?? {}), P: playParameters(o.play ?? {}) });
  const action = new PdfDict({ Type: N('Action'), S: N('Rendition'), OP: 0, AN: ref, R: rendition });
  annot.set('A', action);
  if (o.play?.autoplay) annot.set('AA', new PdfDict({ PO: new PdfDict({ Type: N('Action'), S: N('Rendition'), OP: 0, AN: ref, R: rendition }) }));
  const annots = doc.arrayOf(page.dict.get('Annots')) ?? [];
  annots.push(ref);
  page.dict.set('Annots', annots);
  return id;
}

function renditionOf(doc: PdfDocument, d: PdfDict): PdfDict | undefined {
  const actions = [d.get('A'), ...['PO', 'PV', 'E', 'D', 'U', 'Fo'].map((k) => doc.dictOf(d.get('AA'))?.get(k))];
  for (const a of actions) {
    const action = doc.dictOf(a);
    if (action && doc.nameOf(action.get('S')) === 'Rendition') {
      const r = doc.dictOf(action.get('R'));
      if (r) return r;
    }
  }
  return undefined;
}

/** A selector rendition offers several, and the first one with a clip is the one to play. */
function mediaRendition(doc: PdfDocument, r: PdfDict | undefined, depth = 0): PdfDict | undefined {
  if (!r || depth > 8) return undefined;
  if (doc.nameOf(r.get('S')) !== 'SR') return r;
  for (const inner of doc.arrayOf(r.get('R')) ?? []) {
    const found = mediaRendition(doc, doc.dictOf(inner), depth + 1);
    if (found?.get('C')) return found;
  }
  return undefined;
}

function secondsOf(doc: PdfDocument, offset: PdfDict | undefined): number | undefined {
  const span = doc.dictOf(offset?.get('T'));
  const v = span?.get('V');
  return span && v !== undefined ? doc.numberOf(v, 0) : undefined;
}

function readClip(doc: PdfDocument, c: PdfDict | undefined, depth = 0): { clip?: PdfDict; start?: number; end?: number } {
  if (!c || depth > 8) return {};
  if (doc.nameOf(c.get('S')) !== 'MCS') return { clip: c };
  const inner = readClip(doc, doc.dictOf(c.get('D')), depth + 1);
  const be = doc.dictOf(c.get('BE')) ?? doc.dictOf(c.get('MH'));
  return { clip: inner.clip, start: secondsOf(doc, doc.dictOf(be?.get('B'))) ?? inner.start, end: secondsOf(doc, doc.dictOf(be?.get('E'))) ?? inner.end };
}

function readPlay(doc: PdfDocument, r: PdfDict, annot: PdfDict): MediaPlay {
  const p = doc.dictOf(r.get('P'));
  const play = { ...DEFAULT_MEDIA_PLAY };
  // Best-effort settings first, and the ones that must be honored over them.
  for (const part of [doc.dictOf(p?.get('BE')), doc.dictOf(p?.get('MH'))]) {
    if (!part) continue;
    if (part.get('V') !== undefined) play.volume = doc.numberOf(part.get('V'), 100);
    if (part.get('C') !== undefined) play.controls = doc.resolve(part.get('C')) === true;
    if (part.get('RC') !== undefined) play.repeat = doc.numberOf(part.get('RC'), 1);
    if (part.get('F') !== undefined) play.fit = FITS[doc.numberOf(part.get('F'), 0)] ?? 'meet';
  }
  const triggers = doc.dictOf(annot.get('AA'));
  play.autoplay = !!(triggers && (doc.dictOf(triggers.get('PO')) || doc.dictOf(triggers.get('PV'))));
  return play;
}

const fileSpecAddress = (doc: PdfDocument, spec: PdfDict | undefined): string | undefined => {
  if (!spec) return undefined;
  const name = doc.textOf(spec.get('UF')) ?? doc.textOf(spec.get('F'));
  // Only web addresses. A document can name anything here, and a file on this machine is none of its business.
  return name && /^https?:\/\//i.test(name) ? name : undefined;
};

/** Finds what a page's annotation plays, whichever of the three forms it takes. */
function clipOfAnnotation(doc: PdfDocument, d: PdfDict): { item: Omit<MediaItem, 'id' | 'pageIndex' | 'rect'>; spec?: PdfDict } | null {
  const subtype = doc.nameOf(d.get('Subtype'));
  const title = doc.textOf(d.get('T')) ?? doc.textOf(d.get('Contents'));
  if (subtype === 'Screen') {
    const r = mediaRendition(doc, renditionOf(doc, d));
    if (!r) return null;
    const { clip, start, end } = readClip(doc, doc.dictOf(r.get('C')));
    if (!clip) return null;
    const spec = doc.dictOf(clip.get('D'));
    const fileName = doc.textOf(clip.get('N')) ?? doc.textOf(spec?.get('UF')) ?? doc.textOf(spec?.get('F')) ?? 'media';
    const play = readPlay(doc, r, d);
    if (start !== undefined) play.start = start;
    if (end !== undefined) play.end = end;
    return { item: { fileName, mimeType: doc.textOf(clip.get('CT')) ?? typeOfName(fileName) ?? 'application/octet-stream', title, play, url: spec?.get('EF') ? undefined : fileSpecAddress(doc, spec), kind: 'screen' }, spec };
  }
  if (subtype === 'RichMedia') {
    const content = doc.dictOf(d.get('RichMediaContent'));
    const settings = doc.dictOf(d.get('RichMediaSettings'));
    for (const c of doc.arrayOf(content?.get('Configurations')) ?? []) {
      const config = doc.dictOf(c);
      for (const i of doc.arrayOf(config?.get('Instances')) ?? []) {
        const instance = doc.dictOf(i);
        const kind = doc.nameOf(instance?.get('Subtype')) ?? doc.nameOf(config?.get('Subtype'));
        if (kind !== 'Video' && kind !== 'Sound') continue;
        const spec = doc.dictOf(instance?.get('Asset'));
        if (!spec) continue;
        const fileName = doc.textOf(spec.get('UF')) ?? doc.textOf(spec.get('F')) ?? 'media';
        const stream = doc.resolve(doc.dictOf(spec.get('EF'))?.get('F'));
        const embedded = stream instanceof PdfStream ? doc.nameOf(stream.dict.get('Subtype')) : undefined;
        const condition = doc.nameOf(doc.dictOf(settings?.get('Activation'))?.get('Condition'));
        return { item: { fileName, mimeType: embedded ?? typeOfName(fileName) ?? (kind === 'Sound' ? 'audio/mpeg' : 'video/mp4'), title, play: { ...DEFAULT_MEDIA_PLAY, autoplay: condition === 'PO' || condition === 'PV' }, url: stream instanceof PdfStream ? undefined : fileSpecAddress(doc, spec), kind: 'richmedia' }, spec };
      }
    }
    return null;
  }
  if (subtype === 'Movie') {
    const movie = doc.dictOf(d.get('Movie'));
    const spec = doc.dictOf(movie?.get('F'));
    if (!spec) return null;
    const fileName = doc.textOf(spec.get('UF')) ?? doc.textOf(spec.get('F')) ?? 'movie';
    const activation = doc.dictOf(d.get('A'));
    const play = { ...DEFAULT_MEDIA_PLAY };
    if (activation) {
      if (activation.get('ShowControls') !== undefined) play.controls = doc.resolve(activation.get('ShowControls')) === true;
      const mode = doc.nameOf(activation.get('Mode'));
      if (mode === 'Repeat') play.repeat = 0;
      if (activation.get('Volume') !== undefined) play.volume = Math.round(Math.max(0, Math.min(1, doc.numberOf(activation.get('Volume'), 1))) * 100);
    }
    return { item: { fileName, mimeType: typeOfName(fileName) ?? 'video/mp4', title, play, url: spec.get('EF') ? undefined : fileSpecAddress(doc, spec), kind: 'movie' }, spec };
  }
  return null;
}

/** A clip's id: its name in the file, or where it is on the page when it has none, as files from elsewhere often do not. */
const clipId = (doc: PdfDocument, d: PdfDict, pageIndex: number, index: number): string => doc.textOf(d.get('NM')) || `clip-${pageIndex + 1}-${index}`;

export function listMedia(doc: PdfDocument): MediaItem[] {
  const out: MediaItem[] = [];
  pagesOf(doc).list().forEach((p, pageIndex) => {
    (doc.arrayOf(p.dict.get('Annots')) ?? []).forEach((a, index) => {
      const d = doc.dictOf(a);
      const found = d && clipOfAnnotation(doc, d);
      if (!d || !found) return;
      const r = (doc.arrayOf(d.get('Rect')) ?? []).map((v) => doc.numberOf(v, 0));
      out.push({ id: clipId(doc, d, pageIndex, index), pageIndex, rect: { x0: Math.min(r[0], r[2]), y0: Math.min(r[1], r[3]), x1: Math.max(r[0], r[2]), y1: Math.max(r[1], r[3]) }, ...found.item });
    });
  });
  return out;
}

function findClip(doc: PdfDocument, id: string): { annot: PdfDict; spec?: PdfDict } | null {
  const pages = pagesOf(doc).list();
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const annots = doc.arrayOf(pages[pageIndex].dict.get('Annots')) ?? [];
    for (let index = 0; index < annots.length; index++) {
      const d = doc.dictOf(annots[index]);
      if (!d || clipId(doc, d, pageIndex, index) !== id) continue;
      const found = clipOfAnnotation(doc, d);
      if (found) return { annot: d, spec: found.spec };
    }
  }
  return null;
}

/** Reads a clip back out of its annotation. A clip that plays from an address has nothing here to read. */
export function readMedia(doc: PdfDocument, id: string): Uint8Array | null {
  const found = findClip(doc, id);
  const ef = doc.dictOf(found?.spec?.get('EF'));
  const stream = doc.resolve(ef?.get('F') ?? ef?.get('UF'));
  return stream instanceof PdfStream ? doc.streamData(stream) : null;
}

/** Changes how a clip plays. Only clips placed as renditions hold all of these settings. */
export function setMediaPlay(doc: PdfDocument, id: string, change: Partial<MediaPlay>): boolean {
  const found = findClip(doc, id);
  if (!found) return false;
  const r = mediaRendition(doc, renditionOf(doc, found.annot));
  if (!r) throw new Error('This clip keeps its settings in a form Folio does not change. It still plays.');
  const merged = { ...readPlay(doc, r, found.annot), ...change };
  const { clip, start, end } = readClip(doc, doc.dictOf(r.get('C')));
  if (start !== undefined && change.start === undefined) merged.start = start;
  if (end !== undefined && change.end === undefined) merged.end = end;
  r.set('P', playParameters(merged));
  if (clip) r.set('C', clipWithSection(clip, merged));
  const triggers = doc.dictOf(found.annot.get('AA'));
  if (merged.autoplay) {
    const action = doc.dictOf(found.annot.get('A'));
    if (!action) throw new Error('This clip has nothing to start when its page opens.');
    const opening = new PdfDict({ Type: N('Action'), S: N('Rendition'), OP: 0, R: r });
    const an = action.get('AN');
    if (an !== undefined) opening.set('AN', an);
    if (triggers) triggers.set('PO', opening);
    else found.annot.set('AA', new PdfDict({ PO: opening }));
  } else if (triggers) {
    triggers.delete('PO');
    triggers.delete('PV');
  }
  return true;
}

// ------------------------------------------------------------------ 3D

export interface Model3D {
  /** Where to find it again, as page and position among that page's annotations. */
  id: string;
  pageIndex: number;
  rect: Rect;
  format: string;
  fileName?: string;
  /** What the annotation calls it, where it says. */
  title?: string;
  size: number;
  /** The views the PDF gives it, by name, and the one it opens with. */
  views: string[];
  defaultView?: string;
  /** Whether it has a still picture, which is what a reader without 3D sees. */
  hasPoster: boolean;
}

function model3dStream(doc: PdfDocument, d: PdfDict): { stream: PdfStream; format: string; fileName?: string; views: View3d[]; defaultView: number } | null {
  if (doc.nameOf(d.get('Subtype')) === '3D') {
    const dd = doc.resolve(d.get('3DD'));
    // It can be the stream itself, or a reference dictionary naming one.
    const stream = dd instanceof PdfStream ? dd : doc.resolve(doc.dictOf(dd)?.get('3DD'));
    if (!(stream instanceof PdfStream)) return null;
    return { stream, format: doc.nameOf(stream.dict.get('Subtype')) ?? 'unknown', ...views3dOf(doc, d, stream) };
  }
  if (doc.nameOf(d.get('Subtype')) !== 'RichMedia') return null;
  const names = doc.arrayOf(doc.dictOf(doc.dictOf(d.get('RichMediaContent'))?.get('Assets'))?.get('Names')) ?? [];
  for (let i = 0; i + 1 < names.length; i += 2) {
    const name = doc.textOf(names[i]) ?? '';
    const ext = /\.(u3d|prc)$/i.exec(name)?.[1];
    if (!ext) continue;
    const ef = doc.dictOf(doc.dictOf(names[i + 1])?.get('EF'));
    const stream = doc.resolve(ef?.get('F'));
    if (stream instanceof PdfStream) return { stream, format: ext.toUpperCase(), fileName: name, views: [], defaultView: -1 };
  }
  return null;
}

/** The 3D models in a document. Folio shows their still picture, and can save the model for a 3D viewer. */
export function list3D(doc: PdfDocument): Model3D[] {
  const out: Model3D[] = [];
  pagesOf(doc).list().forEach((p, pageIndex) => {
    (doc.arrayOf(p.dict.get('Annots')) ?? []).forEach((a, i) => {
      const d = doc.dictOf(a);
      const model = d && model3dStream(doc, d);
      if (!d || !model) return;
      const r = (doc.arrayOf(d.get('Rect')) ?? []).map((v) => doc.numberOf(v, 0));
      const title = doc.textOf(d.get('Contents')) ?? doc.textOf(d.get('T'));
      const item: Model3D = { id: `${pageIndex + 1}-${i}`, pageIndex, rect: { x0: r[0], y0: r[1], x1: r[2], y1: r[3] }, format: model.format, fileName: model.fileName, title: title || undefined, size: doc.streamData(model.stream).length, views: model.views.map((v) => v.name), hasPoster: !!doc.dictOf(d.get('AP'))?.has('N') };
      if (model.defaultView >= 0) item.defaultView = model.views[model.defaultView].name;
      out.push(item);
    });
  });
  return out;
}

/** A model's bytes, and the views the PDF gives it with the one it opens with (-1 for none). */
export function read3D(doc: PdfDocument, id: string): { bytes: Uint8Array; format: string; fileName?: string; views: View3d[]; defaultView: number } | null {
  const [page, index] = id.split('-').map(Number);
  const p = pagesOf(doc).list()[page - 1];
  const d = p && doc.dictOf((doc.arrayOf(p.dict.get('Annots')) ?? [])[index]);
  const model = d && model3dStream(doc, d);
  return model ? { bytes: doc.streamData(model.stream), format: model.format, fileName: model.fileName, views: model.views, defaultView: model.defaultView } : null;
}
