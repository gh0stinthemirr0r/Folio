// Page templates: pages kept in the document under a name, which can be shown, hidden and spawned
// as new pages (ISO 32000 12.7.6). Spawned form fields can stay linked or get their own names.
import type { PdfDocument } from './document';
import { PdfDict, PdfRef, Str, isDict, N } from './objects';
import { pagesOf } from './pages';
import { nameTreeEntries, writeNameTree } from './assemble';

export interface PageTemplate {
  name: string;
  hidden: boolean;
  /** Position in the page tree for visible templates; hidden ones have none. */
  pageIndex: number | null;
  ref: PdfRef;
}

function namesDict(doc: PdfDocument): PdfDict {
  const c = doc.catalog;
  let n = doc.dictOf(c.get('Names'));
  if (!n) {
    n = new PdfDict();
    c.set('Names', doc.alloc(n));
  }
  return n;
}

function entries(doc: PdfDocument, key: 'Pages' | 'Templates'): Array<[string, PdfRef]> {
  const node = doc.dictOf(doc.dictOf(doc.catalog.get('Names'))?.get(key));
  return node ? (nameTreeEntries(doc, node).filter(([, v]) => v instanceof PdfRef) as Array<[string, PdfRef]>) : [];
}

function write(doc: PdfDocument, key: 'Pages' | 'Templates', list: Array<[string, PdfRef]>): void {
  const names = namesDict(doc);
  if (list.length) names.set(key, doc.alloc(writeNameTree(doc, list)));
  else names.delete(key);
}

export function listPageTemplates(doc: PdfDocument): PageTemplate[] {
  const tree = pagesOf(doc);
  const pageIndexOf = (r: PdfRef): number | null => {
    const i = tree.list().findIndex((p) => p.ref.num === r.num);
    return i < 0 ? null : i;
  };
  return [
    ...entries(doc, 'Pages').map(([name, ref]): PageTemplate => ({ name, ref, hidden: false, pageIndex: pageIndexOf(ref) })),
    ...entries(doc, 'Templates').map(([name, ref]): PageTemplate => ({ name, ref, hidden: true, pageIndex: null })),
  ];
}

/** Names a page as a template. A hidden template leaves the page order but stays in the file. */
export function addPageTemplate(doc: PdfDocument, name: string, pageIndex: number, o: { hidden?: boolean } = {}): void {
  if (listPageTemplates(doc).some((t) => t.name === name)) throw new Error(`A page template named "${name}" already exists`);
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex);
  write(doc, 'Pages', [...entries(doc, 'Pages'), [name, page.ref]]);
  if (o.hidden) setPageTemplateHidden(doc, name, true);
}

export function setPageTemplateHidden(doc: PdfDocument, name: string, hidden: boolean, o: { at?: number } = {}): void {
  const t = listPageTemplates(doc).find((x) => x.name === name);
  if (!t) throw new Error(`No page template named "${name}"`);
  if (t.hidden === hidden) return;
  const tree = pagesOf(doc);
  const visible = entries(doc, 'Pages').filter(([n]) => n !== name);
  const concealed = entries(doc, 'Templates').filter(([n]) => n !== name);
  if (hidden) {
    if (tree.count < 2) throw new Error('A document must keep at least one page');
    // Inheritable attributes must travel with the page once it leaves the tree.
    const dict = doc.dictOf(t.ref)!;
    for (const key of ['Resources', 'MediaBox', 'CropBox', 'Rotate'] as const) {
      if (!dict.has(key)) {
        const v = tree.inherited(dict, key);
        if (v !== undefined) dict.set(key, v);
      }
    }
    tree.removePages([t.pageIndex!]);
    write(doc, 'Pages', visible);
    write(doc, 'Templates', [...concealed, [name, t.ref]]);
  } else {
    tree.insertExisting(t.ref, o.at ?? tree.count);
    write(doc, 'Templates', concealed);
    write(doc, 'Pages', [...visible, [name, t.ref]]);
  }
}

export function removePageTemplate(doc: PdfDocument, name: string): void {
  write(doc, 'Pages', entries(doc, 'Pages').filter(([n]) => n !== name));
  write(doc, 'Templates', entries(doc, 'Templates').filter(([n]) => n !== name));
}

/**
 * Adds a new page from a template. By default, form fields on the new page are renamed
 * P<page>.<template>.<field>, so each spawned page holds its own values, as Acrobat does.
 */
export function spawnPageFromTemplate(doc: PdfDocument, name: string, o: { at?: number; renameFields?: boolean } = {}): number {
  const t = listPageTemplates(doc).find((x) => x.name === name);
  if (!t) throw new Error(`No page template named "${name}"`);
  const tree = pagesOf(doc);
  const source = doc.dictOf(t.ref)!;
  const at = o.at ?? tree.count;
  const page = new PdfDict();
  for (const key of source.keys()) if (key !== 'Annots' && key !== 'Parent') page.set(key, source.get(key)!);
  for (const key of ['Resources', 'MediaBox', 'CropBox', 'Rotate'] as const) {
    if (!page.has(key)) {
      const v = tree.inherited(source, key);
      if (v !== undefined) page.set(key, v);
    }
  }
  page.set('Type', N('Page'));
  const ref = doc.alloc(page);
  const form = doc.dictOf(doc.catalog.get('AcroForm'));
  const annots: PdfRef[] = [];
  const prefix = `P${at}.${name}.`;
  for (const a of doc.arrayOf(source.get('Annots')) ?? []) {
    const annot = doc.dictOf(a);
    if (!isDict(annot) || doc.nameOf(annot.get('Subtype')) === 'Popup') continue;
    const copy = new PdfDict();
    for (const key of annot.keys()) copy.set(key, annot.get(key)!);
    copy.set('P', ref);
    const copyRef = doc.alloc(copy);
    annots.push(copyRef);
    if (doc.nameOf(annot.get('Subtype')) === 'Widget' && form) {
      if (o.renameFields !== false) {
        // A widget with a separate field parent takes a copy of that field, which is what gets the new name.
        const parent = doc.dictOf(annot.get('Parent'));
        if (parent) copy.delete('Parent');
        const fieldName = doc.textOf(annot.get('T')) ?? doc.textOf(parent?.get('T')) ?? 'Field';
        if (parent) for (const key of ['FT', 'Ff', 'DA', 'V', 'DV', 'Opt', 'MaxLen', 'Q', 'AA']) if (!copy.has(key) && parent.has(key)) copy.set(key, parent.get(key)!);
        copy.set('T', Str(prefix + fieldName));
        doc.arrayOf(form.get('Fields'))?.push(copyRef);
      } else {
        const parent = annot.has('T') ? annot : doc.dictOf(annot.get('Parent'));
        const shared = doc.arrayOf(parent?.get('Kids'));
        if (shared) {
          shared.push(copyRef);
          copy.set('Parent', annot.get('Parent')!);
        } else doc.arrayOf(form.get('Fields'))?.push(copyRef);
      }
    }
  }
  if (annots.length) page.set('Annots', annots);
  tree.insertExisting(ref, at);
  return at;
}
