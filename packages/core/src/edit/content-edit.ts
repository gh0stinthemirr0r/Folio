import { pageImage } from '../convert/export';
import { PdfDocument } from '../document';
import { ContentItem, ImageItem, PathItem, analyzePage } from '../content/interpreter';
import { ContentOp } from '../content/parser';
import { Matrix, Rect, apply, invert, mul, rectUnion, rotateDeg, rectsIntersect, scale, translate } from '../geometry';
import { imageXObjectFromFile } from '../images/xobject';
import { N, PdfDict, formatNumber as fmt } from '../objects';
import { pagesOf } from '../pages';
import { PageRewriter, itemId } from './rewrite';
import { addExtGState } from './stamping';
import { buildEditModel } from './text-flow';

export * from './text-flow';

// ------------------------------------------------------------------ objects: images, vector paths

function findItem(doc: PdfDocument, page: PdfDict, id: string): { item: ContentItem; rw: PageRewriter } | null {
  const content = analyzePage(doc, page);
  const item = content.items.find((i) => itemId(i) === id);
  return item ? { item, rw: new PageRewriter(doc, page) } : null;
}

const opRange = (item: ContentItem): [number, number] => (item.kind === 'path' ? [(item as PathItem).startOp, item.opIndex] : [item.opIndex, item.opIndex]);

/** Applies a page-space transform to one painted object, leaving its neighbours where they are. */
export function transformObject(doc: PdfDocument, pageIndex: number, id: string, t: Matrix): boolean {
  const page = pagesOf(doc).page(pageIndex).dict;
  const hit = findItem(doc, page, id);
  if (!hit) return false;
  const { item, rw } = hit;
  const ctm = (item.state as { ctm: Matrix }).ctm;
  const inv = invert(ctm);
  if (!inv) return false;
  const local = mul(mul(ctm, t), inv);
  const [from, to] = opRange(item);
  const ops = item.scope.ops;
  const first: ContentOp[] = [{ op: 'q', args: [] }, { op: 'cm', args: [...local] }, ops[from]];
  if (from === to) {
    rw.replaceOp(item.scope, from, [...first, { op: 'Q', args: [] }]);
  } else {
    rw.replaceOp(item.scope, from, first);
    rw.replaceOp(item.scope, to, [ops[to], { op: 'Q', args: [] }]);
  }
  rw.commit();
  return true;
}

export function moveObject(doc: PdfDocument, pageIndex: number, id: string, dx: number, dy: number): boolean {
  return transformObject(doc, pageIndex, id, translate(dx, dy));
}

function aboutCenter(r: Rect, m: Matrix): Matrix {
  const cx = (r.x0 + r.x1) / 2;
  const cy = (r.y0 + r.y1) / 2;
  return mul(mul(translate(-cx, -cy), m), translate(cx, cy));
}

export function rotateObject(doc: PdfDocument, pageIndex: number, id: string, degrees: number): boolean {
  const rect = buildEditModel(doc, pageIndex).objects.find((o) => o.id === id)?.rect;
  return rect ? transformObject(doc, pageIndex, id, aboutCenter(rect, rotateDeg(degrees))) : false;
}

export function flipObject(doc: PdfDocument, pageIndex: number, id: string, axis: 'horizontal' | 'vertical'): boolean {
  const rect = buildEditModel(doc, pageIndex).objects.find((o) => o.id === id)?.rect;
  return rect ? transformObject(doc, pageIndex, id, aboutCenter(rect, axis === 'horizontal' ? scale(-1, 1) : scale(1, -1))) : false;
}

export function resizeObject(doc: PdfDocument, pageIndex: number, id: string, target: Rect): boolean {
  const rect = buildEditModel(doc, pageIndex).objects.find((o) => o.id === id)?.rect;
  if (!rect) return false;
  const sx = (target.x1 - target.x0) / ((rect.x1 - rect.x0) || 1);
  const sy = (target.y1 - target.y0) / ((rect.y1 - rect.y0) || 1);
  return transformObject(doc, pageIndex, id, [sx, 0, 0, sy, target.x0 - rect.x0 * sx, target.y0 - rect.y0 * sy]);
}

export function deleteObject(doc: PdfDocument, pageIndex: number, id: string): boolean {
  const page = pagesOf(doc).page(pageIndex).dict;
  const hit = findItem(doc, page, id);
  if (!hit) return false;
  const [from, to] = opRange(hit.item);
  hit.rw.removeRange(hit.item.scope, from, to);
  hit.rw.commit();
  return true;
}

/** Crops an image by clipping: the original pixels stay, unlike a redaction. */
export function cropObject(doc: PdfDocument, pageIndex: number, id: string, clip: Rect): boolean {
  const page = pagesOf(doc).page(pageIndex).dict;
  const hit = findItem(doc, page, id);
  if (!hit || hit.item.kind !== 'image') return false;
  const img = hit.item as ImageItem;
  const inv = invert(img.ctm);
  if (!inv) return false;
  const a = apply(inv, clip.x0, clip.y0);
  const b = apply(inv, clip.x1, clip.y1);
  hit.rw.replaceOp(img.scope, img.opIndex, [
    { op: 'q', args: [] },
    { op: 're', args: [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y)] },
    { op: 'W', args: [] },
    { op: 'n', args: [] },
    img.scope.ops[img.opIndex],
    { op: 'Q', args: [] },
  ]);
  hit.rw.commit();
  return true;
}

/** An image on the page as a file, so that another program can edit it. */
export function readImageObject(doc: PdfDocument, pageIndex: number, id: string): { bytes: Uint8Array; extension: 'jpg' | 'png' } | null {
  const hit = findItem(doc, pagesOf(doc).page(pageIndex).dict, id);
  if (!hit || hit.item.kind !== 'image') return null;
  const image = pageImage(doc, hit.item);
  if (!image) return null;
  return image.jpeg ? { bytes: image.jpeg, extension: 'jpg' } : { bytes: image.png!, extension: 'png' };
}

export function replaceImage(doc: PdfDocument, pageIndex: number, id: string, file: Uint8Array): boolean {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const hit = findItem(doc, page, id);
  if (!hit || hit.item.kind !== 'image') return false;
  const res = hit.item.scope.kind === 'page' ? tree.resources(page) : hit.item.scope.resources;
  let xo = doc.dictOf(res.get('XObject'));
  if (!xo) {
    xo = new PdfDict();
    res.set('XObject', xo);
  }
  const img = imageXObjectFromFile(doc, file);
  let i = xo.size;
  while (xo.has(`Rep${i}`)) i++;
  xo.set(`Rep${i}`, img.ref);
  hit.rw.replaceOp(hit.item.scope, hit.item.opIndex, [{ op: 'Do', args: [N(`Rep${i}`)] }]);
  hit.rw.commit();
  return true;
}

export function addImage(doc: PdfDocument, pageIndex: number, file: Uint8Array, rect: Rect): void {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const img = imageXObjectFromFile(doc, file);
  const res = tree.resources(page);
  let xo = doc.dictOf(res.get('XObject'));
  if (!xo) {
    xo = new PdfDict();
    res.set('XObject', xo);
  }
  let i = xo.size;
  while (xo.has(`Add${i}`)) i++;
  xo.set(`Add${i}`, img.ref);
  tree.addContent(page, new TextEncoder().encode(`q ${fmt(rect.x1 - rect.x0)} 0 0 ${fmt(rect.y1 - rect.y0)} ${fmt(rect.x0)} ${fmt(rect.y0)} cm /Add${i} Do Q\n`));
}

export function setObjectOpacity(doc: PdfDocument, pageIndex: number, id: string, opacity: number): boolean {
  const page = pagesOf(doc).page(pageIndex).dict;
  const hit = findItem(doc, page, id);
  if (!hit) return false;
  const name = addExtGState(doc, page, { ca: opacity, CA: opacity });
  if (hit.item.scope.kind !== 'page') return false;
  const [from, to] = opRange(hit.item);
  const ops = hit.item.scope.ops;
  hit.rw.replaceOp(hit.item.scope, from, [{ op: 'q', args: [] }, { op: 'gs', args: [N(name)] }, ops[from], ...(from === to ? [{ op: 'Q', args: [] }] : [])]);
  if (from !== to) hit.rw.replaceOp(hit.item.scope, to, [ops[to], { op: 'Q', args: [] }]);
  hit.rw.commit();
  return true;
}

/** Selects objects inside a marquee, the multi-select the Edit tool offers. */
export function objectsInRect(doc: PdfDocument, pageIndex: number, r: Rect): string[] {
  const m = buildEditModel(doc, pageIndex);
  return [...m.blocks, ...m.objects].filter((o) => rectsIntersect(o.rect, r)).map((o) => o.id);
}

/** Align a selection to a common edge. */
export function alignObjects(doc: PdfDocument, pageIndex: number, ids: string[], edge: 'left' | 'right' | 'top' | 'bottom' | 'hcenter' | 'vcenter'): void {
  const m = buildEditModel(doc, pageIndex);
  const rects = ids.map((id) => m.objects.find((o) => o.id === id)?.rect).filter((r): r is Rect => !!r);
  if (rects.length < 2) return;
  const u = rects.reduce(rectUnion);
  // Apply from the last operator back so earlier identifiers stay valid.
  for (const id of [...ids].reverse()) {
    const fresh = buildEditModel(doc, pageIndex).objects.find((o) => o.id === id);
    if (!fresh) continue;
    const r = fresh.rect;
    let dx = 0;
    let dy = 0;
    if (edge === 'left') dx = u.x0 - r.x0;
    else if (edge === 'right') dx = u.x1 - r.x1;
    else if (edge === 'top') dy = u.y1 - r.y1;
    else if (edge === 'bottom') dy = u.y0 - r.y0;
    else if (edge === 'hcenter') dx = (u.x0 + u.x1) / 2 - (r.x0 + r.x1) / 2;
    else dy = (u.y0 + u.y1) / 2 - (r.y0 + r.y1) / 2;
    if (dx || dy) moveObject(doc, pageIndex, id, dx, dy);
  }
}
