// The object inspector: what is painted at a point of a page, from the top down, with its colors, inks and overprinting.
import type { PdfDocument } from '../document';
import { ImageItem, PaintColor, PathItem, ShadingItem, TextRun, analyzePage } from '../content/interpreter';
import { parseColorSpace } from '../content/color';
import { Matrix, Rect, apply as applyPoint } from '../geometry';
import { pagesOf } from '../pages';
import { PROCESS_INKS, inkAmount } from './plates';

export interface InspectedColor {
  space: string;
  components: number[];
  /** Inks it puts down, 0 to 100. */
  inks: Record<string, number>;
  rgb: [number, number, number];
}

export interface InspectedObject {
  kind: 'text' | 'image' | 'path' | 'shading';
  rect: Rect;
  fill?: InspectedColor;
  stroke?: InspectedColor;
  overprintFill: boolean;
  overprintStroke: boolean;
  opacity: number;
  blendMode: string;
  softMask: boolean;
  renderingIntent: string;
  lineWidth?: number;
  layer?: string;
  text?: { value: string; font: string; embedded: boolean; size: number; renderMode: number };
  image?: { pixelWidth: number; pixelHeight: number; ppi: number; colorSpace: string; bitsPerComponent: number; filter: string; softMask: boolean };
  /** Tags it is marked with. */
  tags: string[];
}

function colorOf(c: PaintColor): InspectedColor {
  const inks: Record<string, number> = {};
  const names = c.space.family === 'Separation' || c.space.family === 'DeviceN' ? (c.space.colorants ?? []).filter((n) => n !== 'None') : PROCESS_INKS;
  for (const name of names) {
    const v = inkAmount(c.space, c.comps, name);
    if (v > 0) inks[name] = Math.round(v * 1000) / 10;
  }
  return { space: c.pattern ? `Pattern ${c.pattern}` : c.space.family, components: c.comps.map((v) => Math.round(v * 1000) / 1000), inks, rgb: c.rgb };
}

/** Whether a point lies on a path, by the rule it was filled with, or within its stroke. */
function onPath(p: PathItem, x: number, y: number): boolean {
  const loops: Array<Array<[number, number]>> = [];
  let current: Array<[number, number]> = [];
  const ctm = p.state.ctm;
  for (const s of p.segments) {
    if (s.type === 'm') {
      if (current.length) loops.push(current);
      current = [apply(ctm, s.pts[0], s.pts[1])];
    } else if (s.type === 'l') current.push(apply(ctm, s.pts[0], s.pts[1]));
    else if (s.type === 're') {
      if (current.length) loops.push(current);
      const [a, b, w, h] = s.pts;
      loops.push([apply(ctm, a, b), apply(ctm, a + w, b), apply(ctm, a + w, b + h), apply(ctm, a, b + h)]);
      current = [];
    } else if (s.type === 'c') {
      const from = current[current.length - 1];
      if (!from) continue;
      const q = [0, 2, 4].map((k) => apply(ctm, s.pts[k], s.pts[k + 1]));
      for (let k = 1; k <= 10; k++) {
        const t = k / 10;
        const u = 1 - t;
        current.push([
          u * u * u * from[0] + 3 * u * u * t * q[0][0] + 3 * u * t * t * q[1][0] + t * t * t * q[2][0],
          u * u * u * from[1] + 3 * u * u * t * q[0][1] + 3 * u * t * t * q[1][1] + t * t * t * q[2][1],
        ]);
      }
    }
  }
  if (current.length) loops.push(current);
  if (p.fill) {
    let winding = 0;
    let crossings = 0;
    for (const loop of loops) {
      for (let i = 0; i < loop.length; i++) {
        const [ax, ay] = loop[i];
        const [bx, by] = loop[(i + 1) % loop.length];
        if ((ay <= y) !== (by <= y)) {
          if (ax + ((y - ay) / (by - ay)) * (bx - ax) > x) {
            crossings++;
            winding += by > ay ? 1 : -1;
          }
        }
      }
    }
    if (p.evenOdd ? crossings % 2 === 1 : winding !== 0) return true;
  }
  if (p.stroke) {
    const reach = Math.max(p.pageLineWidth / 2, 1);
    for (const loop of loops) {
      for (let i = 0; i + 1 < loop.length; i++) {
        const [ax, ay] = loop[i];
        const [bx, by] = loop[i + 1];
        const dx = bx - ax;
        const dy = by - ay;
        const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
        if (Math.hypot(ax + t * dx - x, ay + t * dy - y) <= reach) return true;
      }
    }
  }
  return false;
}

const apply = (m: Matrix, x: number, y: number): [number, number] => {
  const p = applyPoint(m, x, y);
  return [p.x, p.y];
};

const within = (r: Rect, x: number, y: number): boolean => x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1;

/** What paints at a point of a page, the topmost first. */
export function inspectPoint(doc: PdfDocument, pageIndex: number, x: number, y: number): InspectedObject[] {
  const page = pagesOf(doc).page(pageIndex).dict;
  const content = analyzePage(doc, page);
  const out: InspectedObject[] = [];
  for (const item of content.items) {
    const s = item.state;
    if (s.clip && !within(s.clip, x, y)) continue;
    const common = {
      overprintFill: s.overprintFill,
      overprintStroke: s.overprintStroke,
      opacity: s.fillAlpha,
      blendMode: s.blendMode,
      softMask: s.softMask,
      renderingIntent: s.renderingIntent,
      layer: item.oc,
      tags: 'tags' in item ? (item as PathItem).tags : [],
    };
    if (item.kind === 'text') {
      const t = item as TextRun;
      const glyph = t.glyphs.find((g) => within(g.rect, x, y));
      if (!glyph || t.renderMode % 4 === 3) continue;
      out.push({
        ...common,
        kind: 'text',
        rect: t.bbox,
        fill: t.renderMode % 4 !== 1 ? colorOf(t.fill) : undefined,
        stroke: t.renderMode % 4 !== 0 ? colorOf(t.stroke) : undefined,
        text: { value: t.text, font: t.font.displayName, embedded: t.font.embedded, size: Math.round(t.renderedSize * 100) / 100, renderMode: t.renderMode },
      });
    } else if (item.kind === 'image') {
      const im = item as ImageItem;
      if (!within(im.bbox, x, y)) continue;
      const dict = im.stream?.dict ?? im.inline?.dict;
      const v = dict?.get('ColorSpace');
      const filter = dict ? doc.resolve(dict.get('Filter')) : undefined;
      const lastFilter = Array.isArray(filter) ? doc.resolve(filter[filter.length - 1]) : filter;
      out.push({
        ...common,
        kind: 'image',
        rect: im.bbox,
        fill: im.isMask ? colorOf(s.fill) : undefined,
        image: {
          pixelWidth: im.pixelWidth,
          pixelHeight: im.pixelHeight,
          ppi: Math.round(im.effectivePpi),
          colorSpace: im.isMask ? 'Stencil mask' : v !== undefined ? parseColorSpace(doc, v, im.scope.resources).family : 'None',
          bitsPerComponent: dict ? doc.numberOf(dict.get('BitsPerComponent'), im.isMask ? 1 : 8) : 8,
          filter: (lastFilter as { name?: string } | undefined)?.name ?? 'None',
          softMask: !!im.stream?.dict.has('SMask'),
        },
      });
    } else if (item.kind === 'path') {
      const p = item as PathItem;
      if (!within({ x0: p.bbox.x0 - p.pageLineWidth, y0: p.bbox.y0 - p.pageLineWidth, x1: p.bbox.x1 + p.pageLineWidth, y1: p.bbox.y1 + p.pageLineWidth }, x, y)) continue;
      if (!onPath(p, x, y)) continue;
      out.push({ ...common, kind: 'path', rect: p.bbox, fill: p.fill ? colorOf(p.fillColor) : undefined, stroke: p.stroke ? colorOf(p.strokeColor) : undefined, lineWidth: p.stroke ? Math.round(p.pageLineWidth * 1000) / 1000 : undefined });
    } else {
      const sh = item as ShadingItem;
      if (sh.bbox && !within(sh.bbox, x, y)) continue;
      out.push({ ...common, kind: 'shading', rect: sh.bbox ?? pagesOf(doc).cropBox(page) });
    }
  }
  return out.reverse();
}
