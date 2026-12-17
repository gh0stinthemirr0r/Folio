// XFA forms keep their design and data as XML packets inside the PDF. The data packet is what a filled
// form is, so it can be read out and put back without understanding the rest of the design.
import { PdfDocument } from '../document';
import { newStream, setStreamData } from '../filters';
import { PdfArray, PdfDict, PdfObject, PdfStream, Str, isArr, isStream } from '../objects';

const acroForm = (doc: PdfDocument): PdfDict | undefined => doc.dictOf(doc.catalog.get('AcroForm'));

/** The names of the XML packets in the form, in order. */
export function listXfaPackets(doc: PdfDocument): string[] {
  const xfa = doc.resolve(acroForm(doc)?.get('XFA'));
  if (isStream(xfa)) return ['xdp'];
  if (!isArr(xfa)) return [];
  return (xfa as PdfArray).filter((_, i) => i % 2 === 0).map((n) => doc.textOf(n) ?? '');
}

export function readXfaPacket(doc: PdfDocument, name: string): string | null {
  const xfa = doc.resolve(acroForm(doc)?.get('XFA'));
  const decode = (s: PdfObject | undefined): string | null => {
    const stream = doc.resolve(s);
    return isStream(stream) ? new TextDecoder().decode(doc.streamData(stream as PdfStream)) : null;
  };
  if (isStream(xfa)) {
    // A single stream holds the whole package, with each packet as an element of its root.
    const all = decode(xfa) ?? '';
    const m = new RegExp(`<(?:\\w+:)?${name}[\\s>][\\s\\S]*?</(?:\\w+:)?${name}>`).exec(all);
    return m ? m[0] : null;
  }
  if (!isArr(xfa)) return null;
  const list = xfa as PdfArray;
  for (let i = 0; i + 1 < list.length; i += 2) if (doc.textOf(list[i]) === name) return decode(list[i + 1]);
  return null;
}

/** Replaces the form's data. A form with no data packet yet gets one, before any closing packet. */
export function writeXfaDatasets(doc: PdfDocument, xml: string): void {
  const form = acroForm(doc);
  const xfa = doc.resolve(form?.get('XFA'));
  if (!form || !xfa) throw new Error('This document is not an XFA form');
  const data = new TextEncoder().encode(xml);
  if (isStream(xfa)) {
    const all = new TextDecoder().decode(doc.streamData(xfa as PdfStream));
    const re = /<(?:\w+:)?datasets[\s>][\s\S]*?<\/(?:\w+:)?datasets>/;
    const next = re.test(all) ? all.replace(re, () => xml) : all.replace(/<\/(?:\w+:)?xdp>\s*$/, (end) => `${xml}${end}`);
    setStreamData(xfa as PdfStream, new TextEncoder().encode(next));
    return;
  }
  const list = xfa as PdfArray;
  for (let i = 0; i + 1 < list.length; i += 2) {
    if (doc.textOf(list[i]) !== 'datasets') continue;
    const stream = doc.resolve(list[i + 1]);
    if (isStream(stream)) {
      setStreamData(stream as PdfStream, data);
      return;
    }
  }
  const at = list.findIndex((n, i) => i % 2 === 0 && doc.textOf(n) === 'postamble');
  list.splice(at < 0 ? list.length : at, 0, Str('datasets'), doc.alloc(newStream(data)));
}

/** Replaces the form's design, as scripts have left it. */
export function writeXfaTemplate(doc: PdfDocument, xml: string): void {
  const form = acroForm(doc);
  const xfa = doc.resolve(form?.get('XFA'));
  if (!form || !xfa) throw new Error('This document is not an XFA form');
  if (isStream(xfa)) {
    const all = new TextDecoder().decode(doc.streamData(xfa as PdfStream));
    setStreamData(xfa as PdfStream, new TextEncoder().encode(all.replace(/<(?:\w+:)?template[\s>][\s\S]*?<\/(?:\w+:)?template>/, () => xml)));
    return;
  }
  const list = xfa as PdfArray;
  for (let i = 0; i + 1 < list.length; i += 2) {
    if (doc.textOf(list[i]) !== 'template') continue;
    const stream = doc.resolve(list[i + 1]);
    if (isStream(stream)) setStreamData(stream as PdfStream, new TextEncoder().encode(xml));
  }
}

/** The form's data as an XDP file, the way XFA forms exchange data without the whole document. */
export function exportXdp(doc: PdfDocument, fileName = 'form.pdf'): string {
  const data = readXfaPacket(doc, 'datasets');
  if (data === null && !listXfaPackets(doc).length) throw new Error('This document is not an XFA form');
  const href = fileName.replace(/[&<>"]/g, '_');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<?xfa generator="Folio"?>\n<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/">\n${(data ?? '').replace(/<\?xml[^>]*\?>\s*/, '')}\n<pdf xmlns="http://ns.adobe.com/xdp/pdf/"><document><chunk href="${href}"/></document></pdf>\n</xdp:xdp>\n`;
}

export function importXdp(doc: PdfDocument, xml: string): void {
  const m = /<(?:\w+:)?datasets[\s>][\s\S]*?<\/(?:\w+:)?datasets>/.exec(xml);
  if (!m) throw new Error('This file holds no form data');
  writeXfaDatasets(doc, m[0]);
}

