import { PdfDocument } from '../document';
import { createAnnotation, listAnnotations, AnnotationView, AnnotationSpec, quadsFromRects } from '../annots/annotations';
import { EOF, Keyword, Lexer } from '../lexer';
import { N, PdfArray, PdfDict, PdfObject, PdfString, Str, isArr, isDict, isName, latin1Bytes } from '../objects';
import { serializeObject } from '../writer';
import { XmlNode, el, parseXml, serializeXml, xmlChild, xmlChildren, xmlDescend, xmlText } from '../xml';
import { listFields, setFieldValue } from './fields';
import { rectFromArray } from '../geometry';
import { RGBColor } from '../annots/appearance';

export type FormData = Record<string, string | string[]>;

export function exportFieldValues(doc: PdfDocument, opts: { includeEmpty?: boolean } = {}): FormData {
  const out: FormData = {};
  for (const f of listFields(doc)) {
    if (f.type === 'signature' || f.type === 'pushbutton') continue;
    if (f.flags & (1 << 2)) continue; // NoExport
    const empty = f.value === '' || (Array.isArray(f.value) && !f.value.length);
    if (empty && !opts.includeEmpty) continue;
    out[f.name] = f.value;
  }
  return out;
}

export function importFieldValues(doc: PdfDocument, data: FormData): { applied: string[]; missing: string[] } {
  const known = new Set(listFields(doc).map((f) => f.name));
  const applied: string[] = [];
  const missing: string[] = [];
  for (const [k, v] of Object.entries(data)) {
    if (!known.has(k)) {
      missing.push(k);
      continue;
    }
    if (setFieldValue(doc, k, v)) applied.push(k);
  }
  return { applied, missing };
}

// ------------------------------------------------------------------ FDF

function fieldTree(data: FormData): PdfArray {
  type Node = { kids: Map<string, Node>; value?: string | string[] };
  const root: Node = { kids: new Map() };
  for (const [name, value] of Object.entries(data)) {
    let cur = root;
    for (const part of name.split('.')) {
      let n = cur.kids.get(part);
      if (!n) {
        n = { kids: new Map() };
        cur.kids.set(part, n);
      }
      cur = n;
    }
    cur.value = value;
  }
  const build = (n: Node): PdfArray =>
    [...n.kids.entries()].map(([k, c]) => {
      const d = new PdfDict({ T: Str(k) });
      if (c.value !== undefined) d.set('V', Array.isArray(c.value) ? c.value.map((v) => Str(v)) : Str(c.value));
      if (c.kids.size) d.set('Kids', build(c));
      return d;
    });
  return build(root);
}

export function exportFdf(doc: PdfDocument, opts: { fileName?: string; annotations?: boolean; fields?: boolean } = {}): Uint8Array {
  const fdf = new PdfDict();
  if (opts.fields !== false) fdf.set('Fields', fieldTree(exportFieldValues(doc)));
  if (opts.fileName) fdf.set('F', Str(opts.fileName));
  const body: string[] = [];
  let next = 2;
  if (opts.annotations) {
    const annots: PdfArray = [];
    for (const a of listAnnotations(doc)) {
      if (a.type === 'Link' || a.type === 'Widget' || a.type === 'Popup') continue;
      const d = fdfAnnotDict(doc, a);
      annots.push(d);
    }
    if (annots.length) fdf.set('Annots', annots);
  }
  const root = new PdfDict({ FDF: fdf });
  let s = '%FDF-1.2\n%\xE2\xE3\xCF\xD3\n1 0 obj\n' + serializeObject(root) + '\nendobj\n';
  for (const b of body) s += `${next++} 0 obj\n${b}\nendobj\n`;
  s += 'trailer\n<</Root 1 0 R>>\n%%EOF\n';
  return latin1Bytes(s);
}

function fdfAnnotDict(doc: PdfDocument, a: AnnotationView): PdfDict {
  const d = new PdfDict({ Type: N('Annot'), Subtype: N(a.type), Page: a.pageIndex, Rect: [a.rect.x0, a.rect.y0, a.rect.x1, a.rect.y1] });
  if (a.author) d.set('T', Str(a.author));
  if (a.contents) d.set('Contents', Str(a.contents));
  if (a.subject) d.set('Subj', Str(a.subject));
  if (a.color) d.set('C', a.color);
  if (a.opacity !== undefined) d.set('CA', a.opacity);
  if (a.modified) d.set('M', PdfString.fromLatin1(a.modified));
  if (a.id) d.set('NM', Str(a.id));
  if (a.quads) d.set('QuadPoints', a.quads);
  void doc;
  return d;
}

export interface FdfData {
  fields: FormData;
  annotations: Array<Partial<AnnotationView> & { pageIndex: number }>;
  sourceFile?: string;
}

export function parseFdf(bytes: Uint8Array): FdfData {
  const lex = new Lexer(bytes);
  const out: FdfData = { fields: {}, annotations: [] };
  let root: PdfDict | null = null;
  const objects = new Map<number, PdfObject>();
  for (;;) {
    const t = lex.nextToken();
    if (t === EOF) break;
    if (typeof t === 'number') {
      const gen = lex.nextToken();
      const kw = lex.nextToken();
      if (typeof gen === 'number' && kw instanceof Keyword && kw.value === 'obj') {
        const v = lex.parseObject();
        if (v !== EOF && !(v instanceof Keyword)) {
          objects.set(t, v as PdfObject);
          if (isDict(v) && isDict(v.get('FDF'))) root = v;
        }
      }
    } else if (t instanceof Keyword && t.value === 'trailer') {
      const tr = lex.parseObject();
      if (isDict(tr)) {
        const r = tr.get('Root');
        if (r && typeof r === 'object' && 'num' in r) {
          const o = objects.get((r as { num: number }).num);
          if (isDict(o)) root = o;
        }
      }
    }
  }
  const fdf = root?.get('FDF');
  if (!isDict(fdf)) throw new Error('Not an FDF file');
  const res = (o: PdfObject | undefined): PdfObject | undefined => (o && typeof o === 'object' && 'num' in (o as object) ? objects.get((o as { num: number }).num) : o);
  const textOf = (o: PdfObject | undefined): string | undefined => {
    const r = res(o);
    if (r instanceof PdfString) return r.toText();
    if (isName(r)) return r.name;
    return undefined;
  };
  const walk = (arr: PdfObject | undefined, prefix: string): void => {
    const a = res(arr);
    if (!isArr(a)) return;
    for (const item of a) {
      const d = res(item);
      if (!isDict(d)) continue;
      const t = textOf(d.get('T'));
      const name = t ? (prefix ? `${prefix}.${t}` : t) : prefix;
      const v = res(d.get('V'));
      if (isArr(v)) out.fields[name] = v.map((x) => textOf(x) ?? '');
      else if (v !== undefined) out.fields[name] = textOf(v) ?? '';
      walk(d.get('Kids'), name);
    }
  };
  walk(fdf.get('Fields'), '');
  out.sourceFile = textOf(fdf.get('F'));
  const annots = res(fdf.get('Annots'));
  if (isArr(annots)) {
    for (const a0 of annots) {
      const a = res(a0);
      if (!isDict(a)) continue;
      const rect = rectFromArray((res(a.get('Rect')) as number[]) ?? []);
      out.annotations.push({
        type: textOf(a.get('Subtype')),
        pageIndex: (res(a.get('Page')) as number) ?? 0,
        rect: rect ?? undefined,
        author: textOf(a.get('T')),
        contents: textOf(a.get('Contents')),
        subject: textOf(a.get('Subj')),
        color: res(a.get('C')) as number[] | undefined,
        opacity: res(a.get('CA')) as number | undefined,
        id: textOf(a.get('NM')),
        quads: res(a.get('QuadPoints')) as number[] | undefined,
        modified: textOf(a.get('M')),
      });
    }
  }
  return out;
}

export function importFdf(doc: PdfDocument, bytes: Uint8Array): { fields: number; annotations: number } {
  const fdf = parseFdf(bytes);
  const r = importFieldValues(doc, fdf.fields);
  const n = importAnnotationViews(doc, fdf.annotations);
  return { fields: r.applied.length, annotations: n };
}

/** Recreates exchanged annotations, skipping any whose identifier is already present. */
function importAnnotationViews(doc: PdfDocument, list: Array<Partial<AnnotationView> & { pageIndex: number }>): number {
  const existing = new Set(listAnnotations(doc).map((a) => a.id));
  let n = 0;
  for (const a of list) {
    if (a.id && existing.has(a.id)) continue;
    const common = { pageIndex: a.pageIndex, author: a.author, contents: a.contents, subject: a.subject, color: (a.color as RGBColor | undefined) ?? null, opacity: a.opacity, name: a.id };
    const rect = a.rect ?? { x0: 0, y0: 0, x1: 20, y1: 20 };
    let spec: AnnotationSpec | null = null;
    switch (a.type) {
      case 'Highlight':
      case 'Underline':
      case 'Squiggly':
      case 'StrikeOut':
        spec = { ...common, type: a.type, quads: a.quads ?? quadsFromRects([rect]) };
        break;
      case 'FreeText':
        spec = { ...common, type: 'FreeText', rect, text: a.contents ?? '' };
        break;
      case 'Square':
      case 'Circle':
        spec = { ...common, type: a.type, rect };
        break;
      case 'Stamp':
        spec = { ...common, type: 'Stamp', rect };
        break;
      case 'Caret':
        spec = { ...common, type: 'Caret', rect };
        break;
      case 'Text':
      default:
        spec = { ...common, type: 'Text', rect };
    }
    createAnnotation(doc, spec);
    n++;
  }
  return n;
}

// ------------------------------------------------------------------ XFDF

const XFDF_NS = 'http://ns.adobe.com/xfdf/';
const colorHex = (c?: number[]): string | undefined => (c && c.length === 3 ? '#' + c.map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('') : undefined);
const hexColor = (s?: string): RGBColor | undefined => {
  const m = s ? /^#([0-9a-fA-F]{6})$/.exec(s) : null;
  if (!m) return undefined;
  const v = parseInt(m[1], 16);
  return [(v >> 16) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
};

function xfdfFieldsNode(data: FormData): XmlNode {
  type Tree = { kids: Map<string, Tree>; value?: string | string[] };
  const root: Tree = { kids: new Map() };
  for (const [name, v] of Object.entries(data)) {
    let cur = root;
    for (const part of name.split('.')) {
      let n = cur.kids.get(part);
      if (!n) {
        n = { kids: new Map() };
        cur.kids.set(part, n);
      }
      cur = n;
    }
    cur.value = v;
  }
  const build = (t: Tree): XmlNode[] =>
    [...t.kids.entries()].map(([k, c]) => {
      const kids: XmlNode[] = [];
      if (c.value !== undefined) {
        for (const v of Array.isArray(c.value) ? c.value : [c.value]) kids.push(el('value', {}, v));
      }
      kids.push(...build(c));
      return el('field', { name: k }, ...kids);
    });
  return el('fields', {}, ...build(root));
}

export function exportXfdf(doc: PdfDocument, opts: { fileName?: string; fields?: boolean; annotations?: boolean } = {}): string {
  const kids: XmlNode[] = [];
  if (opts.fields !== false) kids.push(xfdfFieldsNode(exportFieldValues(doc)));
  if (opts.annotations !== false) {
    const annots: XmlNode[] = [];
    for (const a of listAnnotations(doc)) {
      if (['Link', 'Widget', 'Popup', 'Screen', 'RichMedia', '3D', 'Movie'].includes(a.type)) continue;
      const attrs: Record<string, string | number | undefined> = {
        page: a.pageIndex,
        rect: [a.rect.x0, a.rect.y0, a.rect.x1, a.rect.y1].join(','),
        name: a.id,
        title: a.author,
        subject: a.subject,
        date: a.modified,
        creationdate: a.created,
        color: colorHex(a.color),
        opacity: a.opacity,
        flags: a.flags ? String(a.flags) : undefined,
        coords: a.quads?.join(','),
      };
      const children: XmlNode[] = [];
      if (a.contents) children.push(el('contents', {}, a.contents));
      annots.push(el(a.type.toLowerCase(), attrs, ...children));
    }
    kids.push(el('annots', {}, ...annots));
  }
  if (opts.fileName) kids.push(el('f', { href: opts.fileName }));
  const root = el('xfdf', { xmlns: XFDF_NS, 'xml:space': 'preserve' }, ...kids);
  return `<?xml version="1.0" encoding="UTF-8"?>\n${serializeXml(root)}\n`;
}

export function parseXfdf(xml: string): FdfData {
  const root = parseXml(xml);
  const out: FdfData = { fields: {}, annotations: [] };
  const walk = (n: XmlNode, prefix: string): void => {
    for (const f of xmlChildren(n, 'field')) {
      const name = prefix ? `${prefix}.${f.attrs.name}` : f.attrs.name;
      const vals = xmlChildren(f, 'value').map(xmlText);
      if (vals.length === 1) out.fields[name] = vals[0];
      else if (vals.length > 1) out.fields[name] = vals;
      walk(f, name);
    }
  };
  const fields = xmlChild(root, 'fields');
  if (fields) walk(fields, '');
  const annots = xmlChild(root, 'annots');
  const TYPE_MAP: Record<string, string> = { text: 'Text', highlight: 'Highlight', underline: 'Underline', squiggly: 'Squiggly', strikeout: 'StrikeOut', freetext: 'FreeText', square: 'Square', circle: 'Circle', stamp: 'Stamp', caret: 'Caret', line: 'Line', polygon: 'Polygon', polyline: 'PolyLine', ink: 'Ink', fileattachment: 'FileAttachment', sound: 'Sound', redact: 'Redact' };
  if (annots) {
    for (const a of xmlChildren(annots)) {
      const type = TYPE_MAP[a.name.toLowerCase()] ?? 'Text';
      const r = (a.attrs.rect ?? '').split(',').map(Number);
      const rect = r.length === 4 ? rectFromArray(r) ?? undefined : undefined;
      const contents = xmlDescend(a, 'contents')[0];
      out.annotations.push({
        type,
        pageIndex: Number(a.attrs.page ?? 0),
        rect,
        id: a.attrs.name,
        author: a.attrs.title,
        subject: a.attrs.subject,
        contents: contents ? xmlText(contents) : undefined,
        modified: a.attrs.date,
        color: hexColor(a.attrs.color),
        opacity: a.attrs.opacity ? Number(a.attrs.opacity) : undefined,
        quads: a.attrs.coords ? a.attrs.coords.split(',').map(Number) : undefined,
      });
    }
  }
  const f = xmlChild(root, 'f');
  if (f) out.sourceFile = f.attrs.href;
  return out;
}

export function importXfdf(doc: PdfDocument, xml: string): { fields: number; annotations: number } {
  const x = parseXfdf(xml);
  const r = importFieldValues(doc, x.fields);
  return { fields: r.applied.length, annotations: importAnnotationViews(doc, x.annotations) };
}

// ------------------------------------------------------------------ XML, CSV/TXT form data

export function exportXmlData(doc: PdfDocument, rootName = 'fields'): string {
  const data = exportFieldValues(doc, { includeEmpty: true });
  const sanitize = (s: string): string => s.replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^([^A-Za-z_])/, '_$1');
  const kids = Object.entries(data).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => el(sanitize(k), { 'xfdf:original': k === sanitize(k) ? undefined : k }, x)));
  const root = el(rootName, { 'xmlns:xfdf': XFDF_NS }, ...kids);
  return `<?xml version="1.0" encoding="UTF-8"?>\n${serializeXml(root)}\n`;
}

export function parseXmlData(xml: string): FormData {
  const root = parseXml(xml);
  const out: FormData = {};
  const walk = (n: XmlNode, prefix: string): void => {
    for (const c of xmlChildren(n)) {
      const name = c.attrs['xfdf:original'] ?? (prefix ? `${prefix}.${c.name}` : c.name);
      const kids = xmlChildren(c);
      if (kids.length) walk(c, name);
      else {
        const v = xmlText(c);
        const prev = out[name];
        if (prev === undefined) out[name] = v;
        else out[name] = Array.isArray(prev) ? [...prev, v] : [prev, v];
      }
    }
  };
  walk(root, '');
  return out;
}

const csvCell = (s: string, delim: string): string => (s.includes(delim) || s.includes('"') || s.includes('\n') || s.includes('\r') ? `"${s.replace(/"/g, '""')}"` : s);

/** "Export Data": tab-separated with a header row, the classic text form-data format. */
export function exportDelimited(doc: PdfDocument, delim = '\t'): string {
  const data = exportFieldValues(doc, { includeEmpty: true });
  const keys = Object.keys(data);
  const vals = keys.map((k) => {
    const v = data[k];
    return Array.isArray(v) ? v.join(';') : v;
  });
  return keys.map((k) => csvCell(k, delim)).join(delim) + '\n' + vals.map((v) => csvCell(v, delim)).join(delim) + '\n';
}

export function parseDelimited(text: string, delim?: string): Array<Record<string, string>> {
  const d = delim ?? (text.split('\n', 1)[0].includes('\t') ? '\t' : ',');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === d) {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      cell = '';
      if (row.some((x) => x !== '')) rows.push(row);
      row = [];
    } else cell += c;
  }
  if (cell || row.length) {
    row.push(cell);
    if (row.some((x) => x !== '')) rows.push(row);
  }
  if (rows.length < 2) return [];
  const head = rows[0];
  return rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}

/** "Merge Data Files into Spreadsheet": one row per filled form, columns unioned across forms. */
export function compileFormsToCsv(forms: Array<{ name: string; bytes: Uint8Array; password?: string }>): string {
  const rows: Array<Record<string, string>> = [];
  const cols = new Set<string>();
  for (const f of forms) {
    const doc = PdfDocument.load(f.bytes, { password: f.password });
    const data = exportFieldValues(doc, { includeEmpty: true });
    const row: Record<string, string> = { _source: f.name };
    for (const [k, v] of Object.entries(data)) {
      row[k] = Array.isArray(v) ? v.join(';') : v;
      cols.add(k);
    }
    rows.push(row);
  }
  const header = ['_source', ...cols];
  return [header.map((h) => csvCell(h, ',')).join(','), ...rows.map((r) => header.map((h) => csvCell(r[h] ?? '', ',')).join(','))].join('\n') + '\n';
}

