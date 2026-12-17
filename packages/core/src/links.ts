// Web links in a document: listing them, making them from addresses written in the text, and removing them.
import { PdfDocument } from './document';
import { createAnnotation, deleteAnnotation, listAnnotations } from './annots/annotations';
import { Rect } from './geometry';
import { findText } from './redact';

export interface LinkView {
  id: string;
  pageIndex: number;
  rect: Rect;
  uri?: string;
  destPage?: number;
}

export function listLinks(doc: PdfDocument, pages?: number[]): LinkView[] {
  return listAnnotations(doc, pages).filter((a) => a.type === 'Link').map(({ id, pageIndex, rect, uri, destPage }) => ({ id, pageIndex, rect, uri, destPage }));
}

const overlaps = (a: Rect, b: Rect): boolean => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

/** Makes each web address, and optionally each email address, in the text into a link. Places that already have one are left alone. */
export function linksFromAddresses(doc: PdfDocument, o: { pages?: number[]; emails?: boolean } = {}): number {
  const existing = listLinks(doc, o.pages);
  let made = 0;
  const add = (re: RegExp, target: (text: string) => string): void => {
    for (const hit of findText(doc, { regex: re, pages: o.pages })) {
      const uri = target(hit.text);
      for (const rect of hit.rects) {
        if (existing.some((l) => l.pageIndex === hit.pageIndex && overlaps(l.rect, rect))) continue;
        createAnnotation(doc, { type: 'Link', pageIndex: hit.pageIndex, rect, uri, borderWidth: 0, highlight: 'I' });
        existing.push({ id: '', pageIndex: hit.pageIndex, rect, uri });
        made++;
      }
    }
  };
  add(/\b(?:https?:\/\/|www\.)[^\s<>"'()[\]]*[^\s<>"'()[\].,;:!?]/gi, (t) => (/^www\./i.test(t) ? `https://${t}` : t));
  if (o.emails) add(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, (t) => `mailto:${t}`);
  return made;
}

export function removeLinks(doc: PdfDocument, pages?: number[]): number {
  return listLinks(doc, pages).filter((l) => deleteAnnotation(doc, l.id)).length;
}
