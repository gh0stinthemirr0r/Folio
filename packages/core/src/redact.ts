import { PdfDocument } from './document';
import { ContentOp } from './content/parser';
import { ContentScope, ImageItem, PathItem, TextRun, analyzePage } from './content/interpreter';
import { Matrix, Rect, apply, invert, rectContains, rectFromArray, rectIntersection, rectsIntersect, normRect } from './geometry';
import { N, PdfArray, PdfDict, PdfStream, formatNumber as fmt, isDict, isRef } from './objects';
import { pagesOf } from './pages';
import { flattenLayers } from './layers';
import { PageRewriter, textOpWithoutGlyphs } from './edit/rewrite';
import { addFontResource } from './edit/stamping';
import { fontsOf } from './fonts/embed';
import { colorOp, hexString, wrapText } from './annots/appearance';
import { decodeImageStream, writeImagePixels } from './images/xobject';
import { decodeStreamData, deflate } from './filters';
import { createAnnotation, quadsFromRects } from './annots/annotations';
import { extractPageText } from './text/extract';

export interface RedactionMark {
  pageIndex: number;
  rects: Rect[];
  /** What to paint over the area. Black unless given. Null paints nothing. */
  fillColor?: number[] | null;
  overlayText?: string;
  overlayFontSize?: number;
  overlayColor?: number[];
  repeatOverlay?: boolean;
}

export interface RedactionReport {
  pages: number;
  glyphsRemoved: number;
  textRunsTouched: number;
  imagesEdited: number;
  imagesRemoved: number;
  pathsRemoved: number;
  pathsSplit: number;
  annotationsRemoved: number;
  warnings: string[];
}

const hitRect = (g: Rect, r: Rect): boolean => {
  // Require real overlap: a neighbour glyph whose box only grazes the mark must survive.
  const i = rectIntersection(g, r);
  if (!i) return false;
  const gw = g.x1 - g.x0;
  const gh = g.y1 - g.y0;
  if (gw <= 0 || gh <= 0) return true;
  return (i.x1 - i.x0) / gw > 0.15 && (i.y1 - i.y0) / gh > 0.15;
};

/** Collects marks from Redact annotations in the document. */
export function marksFromAnnotations(doc: PdfDocument): RedactionMark[] {
  const tree = pagesOf(doc);
  const out: RedactionMark[] = [];
  tree.list().forEach((p, i) => {
    const annots = doc.arrayOf(p.dict.get('Annots'));
    if (!annots) return;
    for (const a of annots) {
      const d = doc.dictOf(a);
      if (!d || doc.nameOf(d.get('Subtype')) !== 'Redact') continue;
      const quads = doc.arrayOf(d.get('QuadPoints'))?.map((x) => doc.numberOf(x, 0));
      const rects: Rect[] = [];
      if (quads && quads.length >= 8) {
        for (let q = 0; q + 7 < quads.length; q += 8) {
          const xs = [quads[q], quads[q + 2], quads[q + 4], quads[q + 6]];
          const ys = [quads[q + 1], quads[q + 3], quads[q + 5], quads[q + 7]];
          rects.push({ x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) });
        }
      } else {
        const r = rectFromArray(doc.arrayOf(d.get('Rect'))?.map((x) => doc.numberOf(x, 0)));
        if (r) rects.push(r);
      }
      const da = doc.textOf(d.get('DA'));
      const sizeMatch = da ? /([\d.]+)\s+Tf/.exec(da) : null;
      out.push({
        pageIndex: i,
        rects,
        fillColor: doc.arrayOf(d.get('IC'))?.map((x) => doc.numberOf(x, 0)),
        overlayText: doc.textOf(d.get('OverlayText')),
        overlayFontSize: sizeMatch ? parseFloat(sizeMatch[1]) : undefined,
        repeatOverlay: doc.resolve(d.get('Repeat')) === true,
      });
    }
  });
  return out;
}

/**
 * Permanently removes marked content: glyphs, image pixels, vector paths and annotations are deleted
 * from the file rather than hidden. The document must then be saved in full, which the save path enforces.
 */
export function applyRedactions(doc: PdfDocument, marks?: RedactionMark[]): RedactionReport {
  const list = marks ?? marksFromAnnotations(doc);
  const report: RedactionReport = { pages: 0, glyphsRemoved: 0, textRunsTouched: 0, imagesEdited: 0, imagesRemoved: 0, pathsRemoved: 0, pathsSplit: 0, annotationsRemoved: 0, warnings: [] };
  const byPage = new Map<number, RedactionMark[]>();
  for (const m of list) {
    const arr = byPage.get(m.pageIndex) ?? [];
    arr.push(m);
    byPage.set(m.pageIndex, arr);
  }
  const tree = pagesOf(doc);
  for (const [pageIndex, pageMarks] of byPage) {
    const page = tree.page(pageIndex).dict;
    const regions = pageMarks.flatMap((m) => m.rects.map(normRect));
    redactPage(doc, page, regions, report);
    paintOverlays(doc, pageIndex, pageMarks);
    report.pages++;
  }
  // Removing every Redact annotation, including ones on untouched pages, closes the workflow.
  tree.list().forEach((p) => {
    const annots = doc.arrayOf(p.dict.get('Annots'));
    if (annots) {
      const kept = annots.filter((a) => doc.nameOf(doc.dictOf(a)?.get('Subtype')) !== 'Redact');
      if (kept.length !== annots.length) {
        if (kept.length) p.dict.set('Annots', kept);
        else p.dict.delete('Annots');
      }
    }
  });
  doc.forceFullSave = true;
  return report;
}

function redactPage(doc: PdfDocument, page: PdfDict, regions: Rect[], report: RedactionReport): void {
  const content = analyzePage(doc, page);
  const rw = new PageRewriter(doc, page);
  const touchedText = new Map<ContentScope, Set<number>>();

  for (const run of content.texts) {
    const removeSet = new Set<number>();
    run.glyphs.forEach((g, i) => {
      if (regions.some((r) => hitRect(g.rect, r))) removeSet.add(i);
    });
    if (!removeSet.size) continue;
    report.textRunsTouched++;
    report.glyphsRemoved += removeSet.size;
    rw.replaceOp(run.scope, run.opIndex, textOpWithoutGlyphs(run, (i) => !removeSet.has(i)));
    const t = touchedText.get(run.scope) ?? new Set<number>();
    t.add(run.opIndex);
    touchedText.set(run.scope, t);
  }

  for (const img of content.images) {
    const hits = regions.filter((r) => rectsIntersect(img.bbox, r));
    if (!hits.length) continue;
    redactImage(doc, img, hits, rw, report);
  }

  for (const p of content.paths) {
    const hits = regions.filter((r) => rectsIntersect(p.bbox, r));
    if (!hits.length) continue;
    redactPath(p, hits, rw, report);
  }

  // Actual-text and alt properties inside marked sequences must not retain what was removed.
  for (const [scope, opSet] of touchedText) scrubMarkedProperties(doc, scope, opSet, rw);

  rw.commit();
  removeOverlappingAnnotations(doc, page, regions, report);
  // Cached page artifacts could show the old content.
  page.delete('Thumb');
  page.delete('PieceInfo');
}

function scrubMarkedProperties(doc: PdfDocument, scope: ContentScope, opSet: Set<number>, rw: PageRewriter): void {
  const stack: number[] = [];
  const dirty = new Set<number>();
  scope.ops.forEach((o, i) => {
    if (o.op === 'BDC' || o.op === 'BMC') stack.push(i);
    else if (o.op === 'EMC') stack.pop();
    else if (opSet.has(i)) for (const s of stack) dirty.add(s);
  });
  for (const i of dirty) {
    const o = scope.ops[i];
    if (o.op !== 'BDC') continue;
    const props = o.args[1];
    if (isDict(props)) {
      const copy = props.clone();
      for (const k of ['ActualText', 'Alt', 'E']) copy.delete(k);
      rw.replaceOp(scope, i, [{ op: 'BDC', args: [o.args[0], copy] }]);
    }
  }
  void doc;
}

function redactImage(doc: PdfDocument, img: ImageItem, hits: Rect[], rw: PageRewriter, report: RedactionReport): void {
  // An image wholly inside a region simply goes away.
  if (hits.some((r) => rectContains(r, img.bbox, 0.5))) {
    rw.removeOp(img.scope, img.opIndex);
    report.imagesRemoved++;
    return;
  }
  const inv = invert(img.ctm);
  const dict = img.stream?.dict ?? img.inline?.dict;
  const raw = img.stream?.raw ?? img.inline?.data;
  if (!inv || !dict || !raw) {
    rw.removeOp(img.scope, img.opIndex);
    report.imagesRemoved++;
    return;
  }
  const pixelRects = hits.map((r) => imageSpaceRect(inv, r, img.pixelWidth, img.pixelHeight));
  if (img.isMask) {
    const data = decodeStreamData(raw, dict, (o) => doc.resolve(o));
    if (data.imageFilter) {
      report.warnings.push(`Page content: a ${data.imageFilter.name} stencil intersected a redaction and was removed whole`);
      rw.removeOp(img.scope, img.opIndex);
      report.imagesRemoved++;
      return;
    }
    const invertDecode = doc.arrayOf(dict.get('Decode'))?.[0] === 1;
    const bits = data.data.slice();
    const rowBytes = (img.pixelWidth + 7) >> 3;
    for (const r of pixelRects) {
      for (let y = r.y0; y < r.y1; y++) {
        for (let x = r.x0; x < r.x1; x++) {
          const b = y * rowBytes + (x >> 3);
          const mask = 0x80 >> (x & 7);
          // Default decode paints 0 bits; make each pixel unpainted in either polarity.
          if (invertDecode) bits[b] &= ~mask;
          else bits[b] |= mask;
        }
      }
    }
    const replacement = new PdfStream(dict.clone(), new Uint8Array(0));
    replacement.dict.delete('DecodeParms');
    replacement.dict.set('Filter', N('FlateDecode'));
    replacement.setRaw(deflate(bits));
    swapImage(doc, img, replacement, rw);
    report.imagesEdited++;
    return;
  }
  const decoded = decodeImageStream(doc, dict, raw, img.scope.resources);
  if (!decoded) {
    report.warnings.push('An image in a codec that cannot be edited intersected a redaction and was removed whole');
    rw.removeOp(img.scope, img.opIndex);
    report.imagesRemoved++;
    return;
  }
  for (const r of pixelRects) {
    for (let y = r.y0; y < r.y1; y++) {
      for (let x = r.x0; x < r.x1; x++) {
        const q = (y * decoded.width + x) * 4;
        decoded.rgba[q] = 0;
        decoded.rgba[q + 1] = 0;
        decoded.rgba[q + 2] = 0;
        decoded.rgba[q + 3] = 255;
      }
    }
  }
  const replacement = new PdfStream(dict.clone(), new Uint8Array(0));
  writeImagePixels(doc, replacement, decoded.rgba, decoded.width, decoded.height);
  swapImage(doc, img, replacement, rw);
  report.imagesEdited++;
}

function imageSpaceRect(inv: Matrix, r: Rect, w: number, h: number): { x0: number; y0: number; x1: number; y1: number } {
  const pts = [apply(inv, r.x0, r.y0), apply(inv, r.x1, r.y0), apply(inv, r.x0, r.y1), apply(inv, r.x1, r.y1)];
  const xs = pts.map((p) => p.x * w);
  const ys = pts.map((p) => (1 - p.y) * h);
  // Round outward: a partially covered pixel still carries information.
  return {
    x0: Math.max(0, Math.floor(Math.min(...xs))),
    x1: Math.min(w, Math.ceil(Math.max(...xs))),
    y0: Math.max(0, Math.floor(Math.min(...ys))),
    y1: Math.min(h, Math.ceil(Math.max(...ys))),
  };
}

function swapImage(doc: PdfDocument, img: ImageItem, replacement: PdfStream, rw: PageRewriter): void {
  const ref = doc.alloc(replacement);
  const res = img.scope.kind === 'page' ? pagesOf(doc).resources(rw.page) : img.scope.resources;
  let xo = doc.dictOf(res.get('XObject'));
  if (!xo) {
    xo = new PdfDict();
    res.set('XObject', xo);
  } else if (isRef(res.get('XObject'))) {
    xo = xo.clone();
    res.set('XObject', xo);
  }
  let i = xo.size;
  let name = `RedactIm${i}`;
  while (xo.has(name)) name = `RedactIm${++i}`;
  xo.set(name, ref);
  rw.replaceOp(img.scope, img.opIndex, [{ op: 'Do', args: [N(name)] }]);
}

function redactPath(p: PathItem, hits: Rect[], rw: PageRewriter, report: RedactionReport): void {
  // Filled rectangles, the usual page background and table shading, are cut around the mark.
  const onlyRects = p.fill && !p.stroke && p.segments.length > 0 && p.segments.every((s) => s.type === 're');
  const inv = invert(p.state.ctm);
  const axisAligned = Math.abs(p.state.ctm[1]) < 1e-6 && Math.abs(p.state.ctm[2]) < 1e-6;
  if (onlyRects && inv && axisAligned) {
    const pieces: ContentOp[] = [];
    for (const seg of p.segments) {
      let parts: Rect[] = [userRectToPage(p.state.ctm, seg.pts)];
      for (const r of hits) parts = parts.flatMap((part) => subtractRect(part, r));
      for (const part of parts) {
        const a = apply(inv, part.x0, part.y0);
        const b = apply(inv, part.x1, part.y1);
        const box = normRect({ x0: a.x, y0: a.y, x1: b.x, y1: b.y });
        pieces.push({ op: 're', args: [box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0] });
      }
    }
    const paintOp = p.scope.ops[p.opIndex];
    for (let i = p.startOp; i < p.opIndex; i++) rw.removeOp(p.scope, i);
    rw.replaceOp(p.scope, p.opIndex, pieces.length ? [...pieces, { op: paintOp.op, args: [] }] : [{ op: 'n', args: [] }]);
    report.pathsSplit++;
    return;
  }
  // Clipping state must survive when a path both paints and clips.
  const paint = p.scope.ops[p.opIndex];
  const clips = p.scope.ops[p.opIndex - 1]?.op === 'W' || p.scope.ops[p.opIndex - 1]?.op === 'W*';
  if (clips) {
    rw.replaceOp(p.scope, p.opIndex, [{ op: 'n', args: [] }]);
  } else {
    for (let i = p.startOp; i <= p.opIndex; i++) rw.removeOp(p.scope, i);
  }
  void paint;
  report.pathsRemoved++;
}

function userRectToPage(ctm: Matrix, pts: number[]): Rect {
  const [x, y, w, h] = pts;
  const a = apply(ctm, x, y);
  const b = apply(ctm, x + w, y + h);
  return normRect({ x0: a.x, y0: a.y, x1: b.x, y1: b.y });
}

function subtractRect(a: Rect, b: Rect): Rect[] {
  const i = rectIntersection(a, b);
  if (!i) return [a];
  const out: Rect[] = [];
  if (a.y1 > i.y1) out.push({ x0: a.x0, y0: i.y1, x1: a.x1, y1: a.y1 });
  if (a.y0 < i.y0) out.push({ x0: a.x0, y0: a.y0, x1: a.x1, y1: i.y0 });
  if (a.x0 < i.x0) out.push({ x0: a.x0, y0: i.y0, x1: i.x0, y1: i.y1 });
  if (a.x1 > i.x1) out.push({ x0: i.x1, y0: i.y0, x1: a.x1, y1: i.y1 });
  return out;
}

function removeOverlappingAnnotations(doc: PdfDocument, page: PdfDict, regions: Rect[], report: RedactionReport): void {
  const annots = doc.arrayOf(page.get('Annots'));
  if (!annots) return;
  const keep: PdfArray = [];
  for (const a of annots) {
    const d = doc.dictOf(a);
    if (!d) continue;
    const r = rectFromArray(doc.arrayOf(d.get('Rect'))?.map((x) => doc.numberOf(x, 0)));
    const sub = doc.nameOf(d.get('Subtype'));
    if (sub !== 'Redact' && r && regions.some((g) => rectsIntersect(r, g))) {
      report.annotationsRemoved++;
      continue;
    }
    keep.push(a);
  }
  if (keep.length) page.set('Annots', keep);
  else page.delete('Annots');
}

function paintOverlays(doc: PdfDocument, pageIndex: number, marks: RedactionMark[]): void {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  let s = '';
  for (const m of marks) {
    const fill = m.fillColor === null ? null : (m.fillColor ?? [0, 0, 0]);
    for (const r0 of m.rects) {
      const r = normRect(r0);
      if (fill) s += `q ${colorOp(fill, false)}${fmt(r.x0)} ${fmt(r.y0)} ${fmt(r.x1 - r.x0)} ${fmt(r.y1 - r.y0)} re f Q\n`;
      if (m.overlayText) {
        const font = fontsOf(doc).forText('Helvetica', m.overlayText);
        const res = addFontResource(doc, page, font);
        const size = m.overlayFontSize ?? Math.min(10, (r.y1 - r.y0) * 0.75);
        const under = fill ?? [1, 1, 1];
        const dark = 0.299 * (under[0] ?? 0) + 0.587 * (under[1] ?? under[0] ?? 0) + 0.114 * (under[2] ?? under[0] ?? 0) < 0.5;
        const text = m.repeatOverlay ? repeatToFill(m.overlayText, font, size, r.x1 - r.x0) : wrapText(m.overlayText, font, size, r.x1 - r.x0)[0]?.text ?? '';
        const w = font.widthOf(text, size);
        const x = r.x0 + Math.max(0, (r.x1 - r.x0 - w) / 2);
        const y = r.y0 + (r.y1 - r.y0 - size * 0.7) / 2;
        s += `q ${fmt(r.x0)} ${fmt(r.y0)} ${fmt(r.x1 - r.x0)} ${fmt(r.y1 - r.y0)} re W n BT ${colorOp(m.overlayColor ?? (dark ? [1, 1, 1] : [0, 0, 0]), false)}/${res} ${fmt(size)} Tf 1 0 0 1 ${fmt(x)} ${fmt(y)} Tm ${hexString(font.encodeString(text))} Tj ET Q\n`;
      }
    }
  }
  if (s) tree.addContent(page, new TextEncoder().encode(s));
}

function repeatToFill(text: string, font: { widthOf(t: string, s: number): number }, size: number, width: number): string {
  let out = text;
  while (font.widthOf(out + ' ' + text, size) < width) out += ' ' + text;
  return out;
}

// ------------------------------------------------------------------ search and mark

export const REDACTION_PATTERNS: Record<string, { label: string; regex: RegExp }> = {
  ssn: { label: 'US Social Security numbers', regex: /\b\d{3}[- ]\d{2}[- ]\d{4}\b/g },
  phone: { label: 'Phone numbers', regex: /(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\b\d{3})[\s.-]?\d{3}[\s.-]?\d{4}\b/g },
  email: { label: 'Email addresses', regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  creditCard: { label: 'Credit card numbers', regex: /\b(?:\d[ -]?){13,19}\b/g },
  date: { label: 'Dates', regex: /\b(?:\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}-\d{2}-\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4})\b/g },
  ipAddress: { label: 'IP addresses', regex: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g },
  iban: { label: 'IBAN account numbers', regex: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g },
  url: { label: 'Web addresses', regex: /\bhttps?:\/\/[^\s)]+/g },
};

function luhn(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

export interface SearchHit {
  pageIndex: number;
  text: string;
  rects: Rect[];
  quads: number[];
  context?: string;
}

export interface FindOptions {
  query?: string;
  regex?: RegExp;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  pages?: number[];
  pattern?: keyof typeof REDACTION_PATTERNS;
  maxHits?: number;
}

/** Text search with geometry, for Find, Search & Redact and programmatic mark-up. */
export function findText(doc: PdfDocument, o: FindOptions): SearchHit[] {
  const tree = pagesOf(doc);
  const pages = o.pages ?? tree.list().map((_, i) => i);
  const hits: SearchHit[] = [];
  let re: RegExp;
  if (o.pattern) re = new RegExp(REDACTION_PATTERNS[o.pattern].regex.source, REDACTION_PATTERNS[o.pattern].regex.flags);
  else if (o.regex) re = new RegExp(o.regex.source, o.regex.flags.includes('g') ? o.regex.flags : o.regex.flags + 'g');
  else {
    const q = (o.query ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    if (!q) return [];
    re = new RegExp(o.wholeWord ? `\\b${q}\\b` : q, o.caseSensitive ? 'g' : 'gi');
  }
  for (const pageIndex of pages) {
    const pt = extractPageText(doc, tree.page(pageIndex).dict, pageIndex);
    // Build one searchable string per line, mapping offsets back to glyph boxes.
    for (const line of pt.lines) {
      const map: Array<Rect | null> = [];
      let s = '';
      const glyphs = line.runs.flatMap((r) => r.glyphs.filter((g) => {
        // Only glyphs belonging to this line's span.
        const cy = (g.rect.y0 + g.rect.y1) / 2;
        const cx = (g.rect.x0 + g.rect.x1) / 2;
        return cx >= line.rect.x0 - 1 && cx <= line.rect.x1 + 1 && cy >= line.rect.y0 - 1 && cy <= line.rect.y1 + 1;
      }));
      // Reading order and gaps run along the line's own direction, so rotated text searches correctly.
      const rad = (line.angle * Math.PI) / 180;
      const along = (g: { x: number; y: number }): number => Math.cos(rad) * g.x + Math.sin(rad) * g.y;
      glyphs.sort((a, b) => along(a) - along(b));
      let prevEnd = -Infinity;
      for (const g of glyphs) {
        if (prevEnd > -Infinity && along(g) - prevEnd > line.fontSize * 0.18 && !s.endsWith(' ') && !g.isSpace) {
          s += ' ';
          map.push(null);
        }
        const piece = g.text || (g.isSpace ? ' ' : '');
        for (let i = 0; i < piece.length; i++) {
          s += piece[i];
          map.push(g.rect);
        }
        prevEnd = along(g) + g.adv;
      }
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(s))) {
        if (m[0].length === 0) {
          re.lastIndex++;
          continue;
        }
        if (o.pattern === 'creditCard' && !luhn(m[0].replace(/\D/g, ''))) continue;
        if (o.pattern === 'ipAddress' && m[0].split('.').some((x) => Number(x) > 255)) continue;
        const rects = mergeRects(map.slice(m.index, m.index + m[0].length).filter((x): x is Rect => !!x));
        if (rects.length) {
          hits.push({ pageIndex, text: m[0], rects, quads: quadsFromRects(rects), context: s });
          if (o.maxHits && hits.length >= o.maxHits) return hits;
        }
      }
    }
  }
  return hits;
}

function mergeRects(rs: Rect[]): Rect[] {
  const out: Rect[] = [];
  for (const r of rs) {
    const last = out[out.length - 1];
    const sameRow = last && Math.abs(last.y0 - r.y0) < 2 && Math.abs(last.y1 - r.y1) < 2 && Math.abs(r.x0 - last.x1) < (r.y1 - r.y0) * 0.5;
    const sameColumn = last && Math.abs(last.x0 - r.x0) < 2 && Math.abs(last.x1 - r.x1) < 2 && Math.min(Math.abs(r.y0 - last.y1), Math.abs(last.y0 - r.y1)) < (r.x1 - r.x0) * 0.5;
    if (sameRow) {
      last.x0 = Math.min(last.x0, r.x0);
      last.x1 = Math.max(last.x1, r.x1);
    } else if (sameColumn) {
      last.y0 = Math.min(last.y0, r.y0);
      last.y1 = Math.max(last.y1, r.y1);
    } else out.push({ ...r });
  }
  return out;
}

/** Search & Redact: turns hits into Redact annotations for review. */
export function markSearchHits(doc: PdfDocument, hits: SearchHit[], opts: { overlayText?: string; fillColor?: number[] } = {}): number {
  for (const h of hits) {
    createAnnotation(doc, { type: 'Redact', pageIndex: h.pageIndex, quads: h.quads, overlayText: opts.overlayText, fillColor: opts.fillColor as [number, number, number] | undefined, contents: h.text });
  }
  return hits.length;
}

// ------------------------------------------------------------------ remove hidden information, sanitize

export interface SanitizeOptions {
  metadata?: boolean;
  attachments?: boolean;
  annotations?: boolean;
  forms?: boolean;
  hiddenText?: boolean;
  hiddenLayers?: boolean;
  bookmarks?: boolean;
  javascript?: boolean;
  actions?: boolean;
  searchIndex?: boolean;
  deletedContent?: boolean;
  overlappingObjects?: boolean;
  pageThumbnails?: boolean;
  links?: boolean;
  structureTree?: boolean;
  privateData?: boolean;
}

export const SANITIZE_ALL: Required<SanitizeOptions> = {
  metadata: true, attachments: true, annotations: true, forms: false, hiddenText: true, hiddenLayers: true, bookmarks: true, javascript: true, actions: true,
  searchIndex: true, deletedContent: true, overlappingObjects: false, pageThumbnails: true, links: true, structureTree: false, privateData: true,
};

export interface HiddenInfoReport {
  metadata: boolean;
  attachments: number;
  annotations: number;
  formFields: number;
  hiddenTextRuns: number;
  hiddenLayers: number;
  bookmarks: number;
  javascript: number;
  actions: number;
  searchIndex: boolean;
  deletedContentRevisions: number;
  pageThumbnails: number;
  links: number;
  privateData: number;
}

/** Examines a document for content that is not plainly visible, for the Remove Hidden Information panel. */
export function inspectHiddenInfo(doc: PdfDocument): HiddenInfoReport {
  const tree = pagesOf(doc);
  const c = doc.catalog;
  const names = doc.dictOf(c.get('Names'));
  const r: HiddenInfoReport = {
    metadata: c.has('Metadata') || doc.trailer.has('Info'),
    attachments: 0,
    annotations: 0,
    formFields: 0,
    hiddenTextRuns: 0,
    hiddenLayers: 0,
    bookmarks: 0,
    javascript: 0,
    actions: 0,
    searchIndex: !!doc.dictOf(c.get('PieceInfo')),
    deletedContentRevisions: Math.max(0, doc.report.revisions - 1),
    pageThumbnails: 0,
    links: 0,
    privateData: c.has('PieceInfo') ? 1 : 0,
  };
  const count = (d: PdfDict | undefined, key: string): number => {
    const a = d ? doc.arrayOf(d.get(key)) : undefined;
    return a ? Math.floor(a.length / 2) : 0;
  };
  r.attachments = count(names ? doc.dictOf(names.get('EmbeddedFiles')) : undefined, 'Names');
  r.javascript = count(names ? doc.dictOf(names.get('JavaScript')) : undefined, 'Names');
  if (c.has('OpenAction') || c.has('AA')) r.actions++;
  const oc = doc.dictOf(c.get('OCProperties'));
  r.hiddenLayers = oc ? (doc.arrayOf(doc.dictOf(oc.get('D'))?.get('OFF')) ?? []).length : 0;
  const outlines = doc.dictOf(c.get('Outlines'));
  r.bookmarks = outlines ? Math.abs(doc.numberOf(outlines.get('Count'), outlines.has('First') ? 1 : 0)) : 0;
  const form = doc.dictOf(c.get('AcroForm'));
  r.formFields = form ? (doc.arrayOf(form.get('Fields')) ?? []).length : 0;
  for (const p of tree.list()) {
    if (p.dict.has('Thumb')) r.pageThumbnails++;
    if (p.dict.has('PieceInfo')) r.privateData++;
    if (p.dict.has('AA')) r.actions++;
    for (const a of doc.arrayOf(p.dict.get('Annots')) ?? []) {
      const sub = doc.nameOf(doc.dictOf(a)?.get('Subtype'));
      if (sub === 'Link') r.links++;
      else if (sub !== 'Widget') r.annotations++;
    }
    try {
      const pc = analyzePage(doc, p.dict);
      const isBlankInk = (t: TextRun): boolean => t.renderMode === 3 || (t.renderMode === 0 && t.fill.rgb.every((v) => v > 0.995));
      r.hiddenTextRuns += pc.texts.filter(isBlankInk).length;
    } catch {
      /* unreadable page content has nothing to report */
    }
  }
  return r;
}

export function removeHiddenInfo(doc: PdfDocument, o: SanitizeOptions): string[] {
  const done: string[] = [];
  const c = doc.catalog;
  const tree = pagesOf(doc);
  const names = doc.dictOf(c.get('Names'));
  if (o.metadata) {
    c.delete('Metadata');
    doc.trailer.delete('Info');
    for (const p of tree.list()) p.dict.delete('Metadata');
    done.push('metadata');
  }
  if (o.attachments && names) {
    names.delete('EmbeddedFiles');
    c.delete('AF');
    c.delete('Collection');
    done.push('attachments');
  }
  if (o.javascript) {
    if (names) names.delete('JavaScript');
    done.push('javascript');
  }
  if (o.actions) {
    c.delete('OpenAction');
    c.delete('AA');
    for (const p of tree.list()) p.dict.delete('AA');
    done.push('actions');
  }
  if (o.bookmarks) {
    c.delete('Outlines');
    done.push('bookmarks');
  }
  if (o.searchIndex || o.privateData) {
    c.delete('PieceInfo');
    for (const p of tree.list()) p.dict.delete('PieceInfo');
    done.push('private application data');
  }
  if (o.pageThumbnails) {
    for (const p of tree.list()) p.dict.delete('Thumb');
    done.push('page thumbnails');
  }
  if (o.annotations || o.links) {
    for (const p of tree.list()) {
      const a = doc.arrayOf(p.dict.get('Annots'));
      if (!a) continue;
      const kept = a.filter((x) => {
        const sub = doc.nameOf(doc.dictOf(x)?.get('Subtype'));
        if (sub === 'Widget') return true;
        if (sub === 'Link') return !o.links;
        return !o.annotations;
      });
      if (kept.length) p.dict.set('Annots', kept);
      else p.dict.delete('Annots');
    }
    done.push('comments and links');
  }
  if (o.forms) {
    c.delete('AcroForm');
    for (const p of tree.list()) {
      const a = doc.arrayOf(p.dict.get('Annots'));
      if (!a) continue;
      const kept = a.filter((x) => doc.nameOf(doc.dictOf(x)?.get('Subtype')) !== 'Widget');
      if (kept.length) p.dict.set('Annots', kept);
      else p.dict.delete('Annots');
    }
    done.push('form fields');
  }
  if (o.hiddenText) {
    let removed = 0;
    for (const p of tree.list()) {
      const pc = analyzePage(doc, p.dict);
      const rw = new PageRewriter(doc, p.dict);
      for (const t of pc.texts) {
        if (t.renderMode === 3 || (t.renderMode === 0 && t.fill.rgb.every((v) => v > 0.995) && !hasPaintedBackground(pc.paths, t.bbox))) {
          rw.removeOp(t.scope, t.opIndex);
          removed++;
        }
      }
      rw.commit();
    }
    if (removed) done.push(`${removed} hidden text runs`);
  }
  if (o.hiddenLayers) {
    if (c.has('OCProperties')) {
      flattenLayers(doc);
      done.push('hidden layers');
    }
  }
  if (o.structureTree) {
    c.delete('StructTreeRoot');
    c.delete('MarkInfo');
    done.push('structure tree');
  }
  if (o.deletedContent) {
    // A full rewrite with garbage collection discards every earlier revision.
    doc.forceFullSave = true;
    done.push('deleted or hidden revisions');
  }
  return done;
}

function hasPaintedBackground(paths: PathItem[], box: Rect): boolean {
  return paths.some((p) => p.fill && rectsIntersect(p.bbox, box) && !p.fillColor.rgb.every((v) => v > 0.95));
}

