// Values entered in a form's fields, written into its XFA data too, for forms that are also XFA: Acrobat shows the XFA
// data, not the fields, so a value only in a field would not show there. XFA binds a field to the data by its name,
// through the subforms that hold it; pages and subforms that are not in the data are passed through, and a field bound
// globally shares one value wherever it appears, so it is set everywhere its name is.
import { PdfDocument } from '../document';
import { el, localName, parseXml, serializeXml, XmlNode } from '../xml';
import { readXfaPacket, writeXfaDatasets } from './xfa';
import { acroForm } from './fields';

const elements = (n: XmlNode): XmlNode[] => n.children.filter((c): c is XmlNode => typeof c !== 'string');
const named = (n: XmlNode, name: string): XmlNode[] => elements(n).filter((c) => localName(c.name) === name);
const all = (n: XmlNode, name: string, out: XmlNode[] = []): XmlNode[] => {
  for (const c of elements(n)) {
    if (localName(c.name) === name) out.push(c);
    all(c, name, out);
  }
  return out;
};

/** Writes field values into the form's XFA data. Says how many went into data already there, and how many were added. */
export function writeValuesToXfaData(doc: PdfDocument, values: Record<string, string>): { written: number; added: number } {
  const datasets = readXfaPacket(doc, 'datasets');
  if (!datasets || !Object.keys(values).length) return { written: 0, added: 0 };
  const root = parseXml(datasets);
  const data = named(root, 'data')[0] ?? all(root, 'data')[0];
  const record = data && elements(data)[0];
  if (!record) return { written: 0, added: 0 };
  // Fields the template binds globally, by name.
  const template = readXfaPacket(doc, 'template') ?? '';
  const globals = new Set<string>();
  for (const m of template.matchAll(/<field\b[^>]*\bname="([^"]+)"[^>]*>([\s\S]*?)<\/field>/g)) if (/<bind\b[^>]*match="global"/.test(m[2])) globals.add(m[1]);
  let written = 0;
  let added = 0;
  const set = (n: XmlNode, value: string): void => {
    n.children = [value];
    written++;
  };
  for (const [field, value] of Object.entries(values)) {
    const segs = field.split('.').map((s) => {
      const m = /^(.*?)(?:\[(\d+)\])?$/.exec(s)!;
      return { name: m[1], index: Number(m[2] ?? 0) };
    });
    const leaf = segs[segs.length - 1];
    if (globals.has(leaf.name)) {
      const found = all(record, leaf.name);
      if (found.length) found.forEach((n) => set(n, value));
      else {
        record.children.push(el(leaf.name, {}, value));
        added++;
      }
      continue;
    }
    let node = record;
    for (let i = localName(record.name) === segs[0].name ? 1 : 0; i < segs.length - 1; i++) {
      const kids = named(node, segs[i].name);
      if (kids.length > segs[i].index) node = kids[segs[i].index];
    }
    const kids = named(node, leaf.name);
    if (kids.length > leaf.index) set(kids[leaf.index], value);
    else if (!kids.length && leaf.index === 0) {
      node.children.push(el(leaf.name, {}, value));
      added++;
    }
  }
  writeXfaDatasets(doc, serializeXml(root));
  return { written, added };
}

/**
 * After a form's fields are filled: if it is also XFA, either its XFA copy goes, where its owner allows changes and the
 * fields stand on their own, or the values go into its XFA data, where the owner allows filling only.
 */
export function xfaAfterFill(doc: PdfDocument, values: Record<string, unknown>): { xfa: 'none' | 'removed' | 'data'; written?: number; added?: number; note?: string } {
  const form = acroForm(doc);
  if (!form?.has('XFA') || !Object.keys(values).length) return { xfa: 'none' };
  const sec = doc.security;
  const mayChange = !sec || sec.authenticatedAs === 'owner' || sec.permissions.modify;
  if (mayChange && (doc.arrayOf(form.get('Fields')) ?? []).length) {
    form.delete('XFA');
    doc.catalog.delete('NeedsRendering');
    return { xfa: 'removed', note: "The form's XFA copy of itself was taken out, since Acrobat reads that copy in place of the fields and would not show what was entered. The form keeps all its fields." };
  }
  const strings = Object.fromEntries(Object.entries(values).filter((e): e is [string, string] => typeof e[1] === 'string'));
  const r = writeValuesToXfaData(doc, strings);
  return { xfa: 'data', ...r, note: "The values were written into the form's XFA data as well, which Acrobat shows: its owner allows filling it, not changing it, so its XFA copy stays." };
}
