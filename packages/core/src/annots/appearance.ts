import type { PdfDocument } from '../document';
import { newStream } from '../filters';
import { FontHandle, fontsOf } from '../fonts/embed';
import { N, PdfDict, PdfRef, PdfString, formatNumber as fmt } from '../objects';
import { Rect } from '../geometry';

export type RGBColor = [number, number, number];

export const ops = (...parts: Array<string | number>): string => parts.map((p) => (typeof p === 'number' ? fmt(p) : p)).join(' ');

export function colorOp(c: number[] | undefined, stroke: boolean): string {
  if (!c || !c.length) return '';
  if (c.length === 1) return `${fmt(c[0])} ${stroke ? 'G' : 'g'}\n`;
  if (c.length === 4) return `${c.map(fmt).join(' ')} ${stroke ? 'K' : 'k'}\n`;
  return `${c.map(fmt).join(' ')} ${stroke ? 'RG' : 'rg'}\n`;
}

export interface AppearanceOptions {
  bbox: Rect;
  content: string | Uint8Array;
  fonts?: Record<string, PdfRef>;
  xobjects?: Record<string, PdfRef>;
  /** Stroke and fill opacity via ExtGState GS0. */
  opacity?: number;
  blendMode?: string;
  /** Transparency group needed for correct multiply and opacity behaviour. */
  group?: boolean;
  matrix?: number[];
}

/** Builds a form XObject suitable for use as an appearance stream. */
export function buildAppearance(doc: PdfDocument, o: AppearanceOptions): PdfRef {
  const res = new PdfDict();
  if (o.fonts && Object.keys(o.fonts).length) res.set('Font', new PdfDict(o.fonts));
  if (o.xobjects && Object.keys(o.xobjects).length) res.set('XObject', new PdfDict(o.xobjects));
  if (o.opacity !== undefined && o.opacity < 1 || o.blendMode) {
    const gs = new PdfDict({ Type: N('ExtGState') });
    if (o.opacity !== undefined) {
      gs.set('CA', o.opacity);
      gs.set('ca', o.opacity);
    }
    if (o.blendMode) gs.set('BM', N(o.blendMode));
    res.set('ExtGState', new PdfDict({ GS0: gs }));
  }
  const d = new PdfDict({
    Type: N('XObject'),
    Subtype: N('Form'),
    FormType: 1,
    BBox: [o.bbox.x0, o.bbox.y0, o.bbox.x1, o.bbox.y1],
    Resources: res,
  });
  if (o.matrix) d.set('Matrix', o.matrix);
  if (o.group) d.set('Group', new PdfDict({ S: N('Transparency') }));
  const bytes = typeof o.content === 'string' ? new TextEncoder().encode(o.content) : o.content;
  return doc.alloc(newStream(bytes, d));
}

export function dashOp(dash: number[] | undefined): string {
  if (!dash || !dash.length) return '';
  return `[${dash.map(fmt).join(' ')}] 0 d\n`;
}

// ------------------------------------------------------------------ path helpers

const KAPPA = 0.5522847498;

export function ellipsePath(x0: number, y0: number, x1: number, y1: number): string {
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const rx = (x1 - x0) / 2;
  const ry = (y1 - y0) / 2;
  const kx = rx * KAPPA;
  const ky = ry * KAPPA;
  return (
    ops(x0, cy, 'm\n') +
    ops(x0, cy + ky, cx - kx, y1, cx, y1, 'c\n') +
    ops(cx + kx, y1, x1, cy + ky, x1, cy, 'c\n') +
    ops(x1, cy - ky, cx + kx, y0, cx, y0, 'c\n') +
    ops(cx - kx, y0, x0, cy - ky, x0, cy, 'c\nh\n')
  );
}

export function polyPath(points: number[], close: boolean): string {
  let s = '';
  for (let i = 0; i + 1 < points.length; i += 2) s += ops(points[i], points[i + 1], i === 0 ? 'm\n' : 'l\n');
  if (close) s += 'h\n';
  return s;
}

/** Cloud border: scallops along a closed polygon, the "Cloud" border effect of ISO 32000 §12.5.4. */
export function cloudPath(points: number[], intensity = 1): string {
  const size = 9 * Math.max(0.5, intensity);
  const n = points.length / 2;
  let area = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    area += points[i * 2] * points[j * 2 + 1] - points[j * 2] * points[i * 2 + 1];
  }
  const outward = area > 0 ? 1 : -1;
  let s = '';
  let started = false;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ax = points[i * 2];
    const ay = points[i * 2 + 1];
    const bx = points[j * 2];
    const by = points[j * 2 + 1];
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    if (len < 0.01) continue;
    const count = Math.max(1, Math.round(len / size));
    const ux = dx / count;
    const uy = dy / count;
    const nx = (dy / len) * outward;
    const ny = (-dx / len) * outward;
    const bulge = (Math.hypot(ux, uy) / 2) * 1.2;
    for (let k = 0; k < count; k++) {
      const px = ax + ux * k;
      const py = ay + uy * k;
      if (!started) {
        s += ops(px, py, 'm\n');
        started = true;
      }
      const qx = px + ux;
      const qy = py + uy;
      s += ops(px + nx * bulge, py + ny * bulge, qx + nx * bulge, qy + ny * bulge, qx, qy, 'c\n');
    }
  }
  return s + 'h\n';
}

export type LineEnding = 'None' | 'Square' | 'Circle' | 'Diamond' | 'OpenArrow' | 'ClosedArrow' | 'Butt' | 'ROpenArrow' | 'RClosedArrow' | 'Slash';

/** Line ending geometry at (x, y), pointing away from (fromX, fromY). */
export function lineEndingPath(kind: LineEnding, x: number, y: number, fromX: number, fromY: number, width: number): { path: string; closed: boolean } {
  const size = Math.max(4, width * 4);
  const a = Math.atan2(y - fromY, x - fromX);
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const pt = (u: number, v: number): [number, number] => [x + u * cos - v * sin, y + u * sin + v * cos];
  const line = (...pts: Array<[number, number]>): string => pts.map((p, i) => ops(p[0], p[1], i === 0 ? 'm\n' : 'l\n')).join('');
  switch (kind) {
    case 'OpenArrow':
      return { path: line(pt(-size, size / 2), pt(0, 0), pt(-size, -size / 2)), closed: false };
    case 'ClosedArrow':
      return { path: line(pt(-size, size / 2), pt(0, 0), pt(-size, -size / 2)) + 'h\n', closed: true };
    case 'ROpenArrow':
      return { path: line(pt(size, size / 2), pt(0, 0), pt(size, -size / 2)), closed: false };
    case 'RClosedArrow':
      return { path: line(pt(size, size / 2), pt(0, 0), pt(size, -size / 2)) + 'h\n', closed: true };
    case 'Butt':
      return { path: line(pt(0, size / 2), pt(0, -size / 2)), closed: false };
    case 'Slash':
      return { path: line(pt(-size / 3, -size / 2), pt(size / 3, size / 2)), closed: false };
    case 'Diamond':
      return { path: line(pt(size / 2, 0), pt(0, size / 2), pt(-size / 2, 0), pt(0, -size / 2)) + 'h\n', closed: true };
    case 'Square':
      return { path: line(pt(size / 2, size / 2), pt(-size / 2, size / 2), pt(-size / 2, -size / 2), pt(size / 2, -size / 2)) + 'h\n', closed: true };
    case 'Circle':
      return { path: ellipsePath(x - size / 2, y - size / 2, x + size / 2, y + size / 2), closed: true };
    default:
      return { path: '', closed: false };
  }
}

// ------------------------------------------------------------------ text layout

export interface LaidOutLine {
  text: string;
  width: number;
}

export function wrapText(text: string, font: FontHandle, size: number, maxWidth: number): LaidOutLine[] {
  const out: LaidOutLine[] = [];
  for (const para of text.split(/\r\n|\r|\n/)) {
    if (!para) {
      out.push({ text: '', width: 0 });
      continue;
    }
    const tokens = para.split(/(\s+)/);
    let cur = '';
    for (const t of tokens) {
      if (!t) continue;
      const candidate = cur + t;
      if (font.widthOf(candidate, size) <= maxWidth || !cur) {
        // A single token wider than the box must break mid-word.
        if (!cur && font.widthOf(t, size) > maxWidth) {
          let piece = '';
          for (const ch of t) {
            if (font.widthOf(piece + ch, size) > maxWidth && piece) {
              out.push({ text: piece, width: font.widthOf(piece, size) });
              piece = ch;
            } else piece += ch;
          }
          cur = piece;
        } else cur = candidate;
      } else {
        const trimmed = cur.replace(/\s+$/, '');
        out.push({ text: trimmed, width: font.widthOf(trimmed, size) });
        cur = t.trim() ? t : '';
      }
    }
    const trimmed = cur.replace(/\s+$/, '');
    out.push({ text: trimmed, width: font.widthOf(trimmed, size) });
  }
  return out;
}

export function hexString(s: PdfString): string {
  let h = '<';
  for (const b of s.bytes) h += b.toString(16).padStart(2, '0');
  return h + '>';
}

export interface TextBlockOptions {
  rect: Rect;
  text: string;
  font: FontHandle;
  fontResName: string;
  size: number;
  color?: number[];
  align?: 0 | 1 | 2;
  lineHeight?: number;
  /** Vertical anchor: 'top' keeps the first line inside the rect. */
  valign?: 'top' | 'middle';
  padding?: number;
}

/** Emits operators showing wrapped text inside a rectangle, clipped to it. */
export function textBlockOps(o: TextBlockOptions): string {
  const pad = o.padding ?? 2;
  const width = o.rect.x1 - o.rect.x0 - pad * 2;
  const lines = wrapText(o.text, o.font, o.size, Math.max(1, width));
  const lh = o.lineHeight ?? o.size * 1.2;
  const asc = (o.font.ascent * o.size) / 1000;
  const height = lines.length * lh;
  let y = o.rect.y1 - pad - asc;
  if (o.valign === 'middle') {
    const boxH = o.rect.y1 - o.rect.y0;
    y = o.rect.y1 - (boxH - height) / 2 - asc - (lh - o.size) / 2;
  }
  let s = `q\n${ops(o.rect.x0, o.rect.y0, o.rect.x1 - o.rect.x0, o.rect.y1 - o.rect.y0, 're W n\n')}BT\n`;
  s += colorOp(o.color ?? [0], false);
  s += `/${o.fontResName} ${fmt(o.size)} Tf\n`;
  for (const l of lines) {
    if (l.text) {
      let x = o.rect.x0 + pad;
      if (o.align === 1) x += (width - l.width) / 2;
      else if (o.align === 2) x += width - l.width;
      s += `1 0 0 1 ${fmt(x)} ${fmt(y)} Tm\n${hexString(o.font.encodeString(l.text))} Tj\n`;
    }
    y -= lh;
  }
  return s + 'ET\nQ\n';
}

export function defaultFont(doc: PdfDocument, name: string, text: string, opts: { bold?: boolean; italic?: boolean } = {}): FontHandle {
  return fontsOf(doc).forText(name || 'Helvetica', text, opts);
}
