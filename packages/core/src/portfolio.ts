import { PdfDocument } from './document';
import { nameTreeEntries, writeNameTree } from './assemble';
import { AddAttachmentOptions, makeFileSpec } from './nav';
import { N, PdfDict, PdfRef, PdfString, Str, isStream } from './objects';
import { pagesOf } from './pages';
import { stampText } from './edit/stamping';

export type PortfolioView = 'D' | 'T' | 'H' | 'C';
export type PortfolioFieldType = 'S' | 'D' | 'N' | 'F' | 'Desc' | 'ModDate' | 'CreationDate' | 'Size';

export interface PortfolioField {
  key: string;
  name: string;
  type: PortfolioFieldType;
  order?: number;
  visible?: boolean;
  editable?: boolean;
}

export interface PortfolioItem {
  name: string;
  fileName: string;
  description?: string;
  size: number;
  folder?: string;
  values: Record<string, string | number>;
  mimeType?: string;
}

/** The colors a portfolio asks to be shown in (ISO 32000-2 12.3.5), each as #rrggbb. */
export interface PortfolioColors {
  background?: string;
  cardBackground?: string;
  cardBorder?: string;
  primaryText?: string;
  secondaryText?: string;
}

export const PORTFOLIO_THEMES: Record<string, PortfolioColors> = {
  Plain: { background: '#ffffff', cardBackground: '#f5f6f8', cardBorder: '#dde0e5', primaryText: '#1c2026', secondaryText: '#5b6470' },
  Slate: { background: '#20262e', cardBackground: '#2c343e', cardBorder: '#3d4753', primaryText: '#f1f3f5', secondaryText: '#aab3bd' },
  Ocean: { background: '#e6f2f5', cardBackground: '#ffffff', cardBorder: '#a9d3dd', primaryText: '#0b3c49', secondaryText: '#3f6f7c' },
  Forest: { background: '#edf3ea', cardBackground: '#ffffff', cardBorder: '#b5cda9', primaryText: '#21381a', secondaryText: '#55704a' },
  Paper: { background: '#f7f2e7', cardBackground: '#fffdf8', cardBorder: '#ddd2b8', primaryText: '#3b3222', secondaryText: '#786b52' },
  Dusk: { background: '#2a2140', cardBackground: '#372c54', cardBorder: '#4f4274', primaryText: '#f2eefc', secondaryText: '#b6abd3' },
};

const COLOR_KEYS: Array<[keyof PortfolioColors, string]> = [['background', 'Background'], ['cardBackground', 'CardBackground'], ['cardBorder', 'CardBorder'], ['primaryText', 'PrimaryText'], ['secondaryText', 'SecondaryText']];

export interface PortfolioInfo {
  isPortfolio: boolean;
  view: PortfolioView;
  colors?: PortfolioColors;
  initialDocument?: string;
  fields: PortfolioField[];
  sortKey?: string;
  sortAscending?: boolean;
  folders: string[];
  items: PortfolioItem[];
}

function collectionOf(doc: PdfDocument): PdfDict | undefined {
  return doc.dictOf(doc.catalog.get('Collection'));
}

/** Turns a document into a PDF Portfolio: the visible pages become its cover sheet. */
export function createPortfolio(doc: PdfDocument, o: { view?: PortfolioView; fields?: PortfolioField[]; initialDocument?: string; coverText?: string } = {}): void {
  const fields = o.fields ?? [
    { key: 'FileName', name: 'Name', type: 'F', order: 0, visible: true },
    { key: 'Description', name: 'Description', type: 'Desc', order: 1, visible: true },
    { key: 'Size', name: 'Size', type: 'Size', order: 2, visible: true },
    { key: 'Modified', name: 'Modified', type: 'ModDate', order: 3, visible: true },
  ];
  const schema = new PdfDict({ Type: N('CollectionSchema') });
  for (const f of fields) {
    const d = new PdfDict({ Type: N('CollectionField'), N: Str(f.name), Subtype: N(f.type) });
    if (f.order !== undefined) d.set('O', f.order);
    if (f.visible === false) d.set('V', false);
    if (f.editable) d.set('E', true);
    schema.set(f.key, d);
  }
  const c = new PdfDict({ Type: N('Collection'), Schema: schema, View: N(o.view ?? 'D'), Sort: new PdfDict({ Type: N('CollectionSort'), S: N('FileName'), A: true }) });
  if (o.initialDocument) c.set('D', PdfString.fromLatin1(o.initialDocument));
  doc.catalog.set('Collection', doc.alloc(c));
  doc.catalog.set('PageMode', N('UseAttachments'));
  if (pagesOf(doc).count === 0) {
    pagesOf(doc).addPage([612, 792]);
    stampText(doc, 0, { text: o.coverText ?? 'This document is a PDF Portfolio. Open it in a viewer that supports portfolios to see its files.', fontSize: 14, anchor: 'center', align: 'center', color: [0.3, 0.3, 0.35] });
  }
}

export function addPortfolioItem(doc: PdfDocument, fileName: string, data: Uint8Array, o: AddAttachmentOptions & { folder?: string; values?: Record<string, string | number> } = {}): void {
  if (!collectionOf(doc)) createPortfolio(doc);
  const names = doc.catalogDict('Names');
  const key = o.folder ? `<${folderId(doc, o.folder)}>${fileName}` : fileName;
  const entries = nameTreeEntries(doc, doc.dictOf(names.get('EmbeddedFiles'))).filter(([k]) => k !== key);
  const ref = makeFileSpec(doc, fileName, data, o);
  if (o.values) {
    const ci = new PdfDict({ Type: N('CollectionItem') });
    for (const [k, v] of Object.entries(o.values)) ci.set(k, typeof v === 'number' ? v : Str(v));
    doc.dictOf(ref)!.set('CI', ci);
  }
  entries.push([key, ref]);
  names.set('EmbeddedFiles', doc.alloc(writeNameTree(doc, entries)));
}

function folderId(doc: PdfDocument, path: string): number {
  const c = collectionOf(doc)!;
  let root = doc.dictOf(c.get('Folders'));
  let nextId = 1;
  if (!root) {
    root = new PdfDict({ Type: N('Folder'), Name: Str('Root'), ID: 0, Free: [[1, 2147483647]] });
    c.set('Folders', doc.alloc(root));
  }
  const allIds: number[] = [];
  const walk = (d: PdfDict | undefined): void => {
    if (!d) return;
    allIds.push(doc.numberOf(d.get('ID'), 0));
    walk(doc.dictOf(d.get('Child')));
    walk(doc.dictOf(d.get('Next')));
  };
  walk(root);
  nextId = Math.max(0, ...allIds) + 1;
  let cur = root;
  for (const part of path.split('/').filter(Boolean)) {
    let child = doc.dictOf(cur.get('Child'));
    let found: PdfDict | undefined;
    let last: PdfDict | undefined;
    while (child) {
      if (doc.textOf(child.get('Name')) === part) {
        found = child;
        break;
      }
      last = child;
      child = doc.dictOf(child.get('Next'));
    }
    if (!found) {
      found = new PdfDict({ Type: N('Folder'), Name: Str(part), ID: nextId++ });
      const ref = doc.alloc(found);
      found.set('Parent', refOf(doc, cur));
      if (last) last.set('Next', ref);
      else cur.set('Child', ref);
    }
    cur = found;
  }
  return doc.numberOf(cur.get('ID'), 0);
}

function refOf(doc: PdfDocument, d: PdfDict): PdfRef {
  for (const n of doc.objectNumbers()) if (doc.getObject(n) === d) return new PdfRef(n, 0);
  return doc.alloc(d);
}

export function readPortfolio(doc: PdfDocument): PortfolioInfo {
  const c = collectionOf(doc);
  const names = doc.dictOf(doc.catalog.get('Names'));
  const entries = nameTreeEntries(doc, names ? doc.dictOf(names.get('EmbeddedFiles')) : undefined);
  const folders = new Map<number, string>();
  const walkFolders = (d: PdfDict | undefined, prefix: string): void => {
    let cur = d;
    while (cur) {
      const name = doc.textOf(cur.get('Name')) ?? '';
      const path = prefix ? `${prefix}/${name}` : name;
      folders.set(doc.numberOf(cur.get('ID'), 0), path);
      walkFolders(doc.dictOf(cur.get('Child')), path);
      cur = doc.dictOf(cur.get('Next'));
    }
  };
  const root = c ? doc.dictOf(c.get('Folders')) : undefined;
  if (root) walkFolders(doc.dictOf(root.get('Child')), '');
  const items: PortfolioItem[] = [];
  for (const [k, v] of entries) {
    const spec = doc.dictOf(v);
    if (!spec) continue;
    const ef = doc.dictOf(spec.get('EF'));
    const s = ef ? doc.resolve(ef.get('F') ?? ef.get('UF')) : undefined;
    const params = isStream(s) ? doc.dictOf(s.dict.get('Params')) : undefined;
    const m = /^<(\d+)>(.*)$/.exec(k);
    const values: Record<string, string | number> = {};
    const ci = doc.dictOf(spec.get('CI'));
    if (ci) for (const key of ci.keys()) {
      const val = doc.resolve(ci.get(key));
      if (typeof val === 'number') values[key] = val;
      else if (val instanceof PdfString) values[key] = val.toText();
    }
    items.push({
      name: k,
      fileName: doc.textOf(spec.get('UF')) ?? doc.textOf(spec.get('F')) ?? (m ? m[2] : k),
      description: doc.textOf(spec.get('Desc')),
      size: params ? doc.numberOf(params.get('Size'), 0) : 0,
      folder: m ? folders.get(Number(m[1])) : undefined,
      values,
      mimeType: isStream(s) ? doc.nameOf(s.dict.get('Subtype')) : undefined,
    });
  }
  const fields: PortfolioField[] = [];
  const schema = c ? doc.dictOf(c.get('Schema')) : undefined;
  if (schema) {
    for (const key of schema.keys()) {
      const d = doc.dictOf(schema.get(key));
      if (!d || key === 'Type') continue;
      fields.push({ key, name: doc.textOf(d.get('N')) ?? key, type: (doc.nameOf(d.get('Subtype')) ?? 'S') as PortfolioFieldType, order: doc.numberOf(d.get('O')), visible: doc.resolve(d.get('V')) !== false, editable: doc.resolve(d.get('E')) === true });
    }
  }
  const sort = c ? doc.dictOf(c.get('Sort')) : undefined;
  const written = c ? doc.dictOf(c.get('Colors')) : undefined;
  let colors: PortfolioColors | undefined;
  if (written) {
    colors = {};
    for (const [key, name] of COLOR_KEYS) {
      const rgb = (doc.arrayOf(written.get(name)) ?? []).map((v) => doc.numberOf(v, 0));
      if (rgb.length === 3) colors[key] = `#${rgb.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('')}`;
    }
  }
  return {
    isPortfolio: !!c,
    view: (c ? doc.nameOf(c.get('View')) : 'D') as PortfolioView,
    colors,
    initialDocument: c ? doc.textOf(c.get('D')) : undefined,
    fields: fields.sort((a, b) => (a.order ?? 0) - (b.order ?? 0)),
    sortKey: sort ? doc.nameOf(sort.get('S')) : undefined,
    sortAscending: sort ? doc.resolve(sort.get('A')) !== false : undefined,
    folders: [...folders.values()],
    items,
  };
}

export function setPortfolioView(doc: PdfDocument, view: PortfolioView): void {
  collectionOf(doc)?.set('View', N(view));
}

export function setPortfolioSort(doc: PdfDocument, key: string, ascending = true): void {
  collectionOf(doc)?.set('Sort', new PdfDict({ Type: N('CollectionSort'), S: N(key), A: ascending }));
}

export function setPortfolioColors(doc: PdfDocument, colors: PortfolioColors): void {
  const c = collectionOf(doc);
  if (!c) throw new Error('This document is not a portfolio');
  const written = doc.dictOf(c.get('Colors')) ?? new PdfDict({});
  for (const [key, name] of COLOR_KEYS) {
    const value = colors[key];
    if (value === undefined) continue;
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value);
    if (!m) throw new Error(`"${value}" is not a color. Write it as #rrggbb.`);
    written.set(name, [parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255].map((v) => Math.round(v * 1000) / 1000));
  }
  c.set('Colors', written);
}

export function setPortfolioInitial(doc: PdfDocument, name: string): void {
  collectionOf(doc)?.set('D', PdfString.fromLatin1(name));
}

export function removePortfolioItem(doc: PdfDocument, name: string): void {
  const names = doc.dictOf(doc.catalog.get('Names'));
  if (!names) return;
  const entries = nameTreeEntries(doc, doc.dictOf(names.get('EmbeddedFiles'))).filter(([k]) => k !== name);
  names.set('EmbeddedFiles', doc.alloc(writeNameTree(doc, entries)));
}

