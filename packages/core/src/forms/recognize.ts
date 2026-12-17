import { PdfDocument } from '../document';
import { analyzePage } from '../content/interpreter';
import { Rect, rectsIntersect } from '../geometry';
import { pagesOf } from '../pages';
import { buildLines } from '../text/extract';
import { NewFieldSpec, listFields } from './fields';

export interface DetectedField {
  pageIndex: number;
  rect: Rect;
  type: 'text' | 'checkbox' | 'signature' | 'date';
  label: string;
  name: string;
  confidence: number;
}

function slugify(label: string): string {
  const s = label.replace(/[:_.\s]+$/g, '').replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');
  return s || 'field';
}

const SIGNATURE_RE = /\b(signature|signed|sign here|authorized by)\b/i;
const DATE_RE = /\b(date|dob|birth|expires?|expiration|issued)\b/i;

/**
 * Automatic field detection from page geometry: blank rules, boxes and label text.
 * It finds fill-in lines, checkboxes and table cells that a person would fill by hand.
 */
export function detectFormFields(doc: PdfDocument, pageIndices?: number[]): DetectedField[] {
  const tree = pagesOf(doc);
  const indices = pageIndices ?? tree.list().map((_, i) => i);
  const out: DetectedField[] = [];
  const used = new Set(listFields(doc).map((f) => f.name));
  const uniqueName = (base: string): string => {
    let n = base;
    let i = 2;
    while (used.has(n)) n = `${base}_${i++}`;
    used.add(n);
    return n;
  };
  for (const pageIndex of indices) {
    const page = tree.page(pageIndex).dict;
    const content = analyzePage(doc, page);
    const lines = buildLines(content.texts).filter((l) => l.text.trim());
    const existing = listFields(doc).flatMap((f) => f.widgets.filter((w) => w.pageIndex === pageIndex).map((w) => w.rect));
    const crop = tree.cropBox(page);
    const taken: Rect[] = [...existing];
    const collides = (r: Rect): boolean => taken.some((t) => rectsIntersect(t, r, 1));
    const labelNear = (r: Rect): { text: string; dist: number } => {
      let best = { text: '', dist: Infinity };
      for (const l of lines) {
        // Same row, to the left, or just above.
        const left = l.rect.x1 <= r.x0 + 4 && Math.abs((l.rect.y0 + l.rect.y1) / 2 - (r.y0 + r.y1) / 2) < Math.max(10, r.y1 - r.y0);
        const above = l.rect.y0 >= r.y1 - 3 && l.rect.y0 - r.y1 < 16 && l.rect.x0 < r.x1 && l.rect.x1 > r.x0;
        const below = l.rect.y1 <= r.y0 + 3 && r.y0 - l.rect.y1 < 12 && l.rect.x0 < r.x1 && l.rect.x1 > r.x0;
        if (!left && !above && !below) continue;
        const dist = left ? r.x0 - l.rect.x1 : above ? l.rect.y0 - r.y1 + 4 : r.y0 - l.rect.y1 + 8;
        if (dist < best.dist) best = { text: l.text, dist };
      }
      return best;
    };
    const emit = (rect: Rect, type: DetectedField['type'], confidence: number, knownLabel?: string): void => {
      if (collides(rect)) return;
      const label = knownLabel ?? labelNear(rect).text;
      let finalType = type;
      if (type === 'text') {
        if (SIGNATURE_RE.test(label)) finalType = 'signature';
        else if (DATE_RE.test(label)) finalType = 'date';
      }
      taken.push(rect);
      out.push({ pageIndex, rect, type: finalType, label, name: uniqueName(slugify(label || `${finalType}_${pageIndex + 1}`)), confidence });
    };

    // Underscore runs in text: "Name: __________".
    for (const l of lines) {
      for (const w of l.words) {
        const m = /_{3,}/.exec(w.text);
        if (m) {
          const glyphW = (w.rect.x1 - w.rect.x0) / Math.max(1, w.text.length);
          const x0 = w.rect.x0 + m.index * glyphW;
          const x1 = x0 + m[0].length * glyphW;
          // The label is whatever else the line says: "Name: ____" labels its own blank.
          const own = l.text.replace(/_{3,}/g, ' ').replace(/\s+/g, ' ').trim();
          emit({ x0, y0: w.rect.y0 + 1, x1, y1: w.rect.y0 + Math.max(16, l.fontSize * 1.4) }, 'text', 0.95, own || undefined);
        }
      }
    }

    for (const p of content.paths) {
      const b = p.bbox;
      const w = b.x1 - b.x0;
      const h = b.y1 - b.y0;
      const onlyRects = p.segments.every((s) => s.type === 're');
      const isStrokedLine = p.stroke && !p.fill && h < 1.5 && w > 36;
      const isThinFilled = p.fill && !p.stroke && h < 1.5 && w > 36;
      if (isStrokedLine || isThinFilled) {
        // A rule with text sitting on it is an underline, not a blank.
        const r: Rect = { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y0 + 18 };
        const hasText = lines.some((l) => rectsIntersect(l.rect, { ...r, y0: r.y0 + 1 }));
        if (!hasText) emit(r, 'text', 0.85);
        continue;
      }
      if (onlyRects || p.segments.length >= 4) {
        const looksSquare = Math.abs(w - h) < Math.max(1.5, w * 0.12);
        if (looksSquare && w >= 6 && w <= 24 && (p.stroke || p.fill)) {
          const covered = lines.some((l) => rectsIntersect(l.rect, b, -1));
          if (!covered) emit(b, 'checkbox', 0.9);
          continue;
        }
        if (w > 40 && h >= 10 && h <= 60 && p.stroke && !(w > (crop.x1 - crop.x0) * 0.95 && h > (crop.y1 - crop.y0) * 0.5)) {
          const hasText = lines.some((l) => rectsIntersect(l.rect, b, -1));
          if (!hasText) emit({ x0: b.x0 + 1, y0: b.y0 + 1, x1: b.x1 - 1, y1: b.y1 - 1 }, 'text', 0.7);
        }
      }
    }

    // Glyph checkboxes: fonts draw these with box characters.
    for (const r of content.texts) {
      for (const g of r.glyphs) {
        if (/[☐□◻▢❑❏]/.test(g.text)) emit(g.rect, 'checkbox', 0.8);
      }
    }
  }
  return out;
}

/** Converts detections into field specifications. */
export function detectedToFieldSpecs(fields: DetectedField[]): NewFieldSpec[] {
  return fields.map((f) => {
    const base = { name: f.name, pageIndex: f.pageIndex, rect: f.rect, tooltip: f.label || undefined };
    switch (f.type) {
      case 'checkbox':
        return { ...base, type: 'checkbox' as const };
      case 'signature':
        return { ...base, type: 'signature' as const, borderColor: null };
      case 'date':
        return { ...base, type: 'text' as const, borderColor: null, format: 'AFDate_FormatEx("mm/dd/yyyy");', keystroke: 'AFDate_KeystrokeEx("mm/dd/yyyy");' };
      default:
        return { ...base, type: 'text' as const, borderColor: null };
    }
  });
}
