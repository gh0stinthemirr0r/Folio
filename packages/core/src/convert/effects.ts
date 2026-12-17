/**
 * Office's shape effects: shadows, glow, soft edges, reflections and bevels. They have no form in PDF's drawing
 * model, so what is soft about them becomes a picture with transparency. Office's own PDFs do the same.
 * A picture here is worked out from the shape's outline, at the fineness its softness calls for.
 */
import { PdfDocument } from '../document';
import { N, PdfDict, PdfRef, formatNumber as fmt } from '../objects';
import { newStream } from '../filters';
import { Raster } from '../images/codecs';
import { imageXObjectFromRaster } from '../images/xobject';
import { addExtGState, addXObjectResource } from '../edit/stamping';
import { PathCommand } from './shapes';

export type EffectRgb = [number, number, number];

/** A coverage map in a shape's own coordinates, y running down. */
export interface Mask {
  width: number;
  height: number;
  data: Float32Array;
  /** Where its top left corner falls. */
  x0: number;
  y0: number;
  /** Pixels to a point. */
  scale: number;
}

export function flattenPath(path: PathCommand[]): Array<Array<[number, number]>> {
  const out: Array<Array<[number, number]>> = [];
  let current: Array<[number, number]> = [];
  let [cx, cy] = [0, 0];
  for (const c of path) {
    if (c[0] === 'M') {
      if (current.length) out.push(current);
      current = [[c[1], c[2]]];
      [cx, cy] = [c[1], c[2]];
    } else if (c[0] === 'L') {
      current.push([c[1], c[2]]);
      [cx, cy] = [c[1], c[2]];
    } else if (c[0] === 'C') {
      for (let k = 1; k <= 16; k++) {
        const t = k / 16;
        const u = 1 - t;
        current.push([u * u * u * cx + 3 * u * u * t * c[1] + 3 * u * t * t * c[3] + t * t * t * c[5], u * u * u * cy + 3 * u * u * t * c[2] + 3 * u * t * t * c[4] + t * t * t * c[6]]);
      }
      [cx, cy] = [c[5], c[6]];
    } else if (current.length) {
      out.push(current);
      current = [];
    }
  }
  if (current.length) out.push(current);
  return out;
}

const signedArea = (p: Array<[number, number]>): number => {
  let a = 0;
  for (let i = 0; i < p.length; i++) {
    const [x0, y0] = p[i];
    const [x1, y1] = p[(i + 1) % p.length];
    a += x0 * y1 - x1 * y0;
  }
  return a / 2;
};

/** What a shape covers, with room around it. A stroke adds the band along its outline. */
export function coverage(path: PathCommand[], o: { width: number; height: number; margin: number; maxSide?: number; fine?: number; fill: boolean; stroke?: number }): Mask {
  const polygons = flattenPath(path);
  const xs = polygons.flat().map((p) => p[0]);
  const ys = polygons.flat().map((p) => p[1]);
  const [minX, maxX, minY, maxY] = [Math.min(0, ...xs), Math.max(o.width, ...xs), Math.min(0, ...ys), Math.max(o.height, ...ys)];
  const [x0, y0] = [minX - o.margin, minY - o.margin];
  const [fw, fh] = [maxX - minX + o.margin * 2, maxY - minY + o.margin * 2];
  const scale = Math.min(o.fine ?? 2, (o.maxSide ?? 640) / Math.max(fw, fh, 1));
  const width = Math.max(2, Math.ceil(fw * scale));
  const height = Math.max(2, Math.ceil(fh * scale));
  const data = new Float32Array(width * height);
  // Edges, each with the way it winds.
  const edges: Array<{ x0: number; y0: number; x1: number; y1: number; dir: number }> = [];
  const addRing = (ring: Array<[number, number]>, flip: boolean): void => {
    for (let i = 0; i < ring.length; i++) {
      let [ax, ay] = ring[i];
      let [bx, by] = ring[(i + 1) % ring.length];
      ax = (ax - x0) * scale;
      ay = (ay - y0) * scale;
      bx = (bx - x0) * scale;
      by = (by - y0) * scale;
      if (ay === by) continue;
      const down = ay < by;
      edges.push({ x0: down ? ax : bx, y0: down ? ay : by, x1: down ? bx : ax, y1: down ? by : ay, dir: (down ? 1 : -1) * (flip ? -1 : 1) });
    }
  };
  if (o.fill) for (const ring of polygons) addRing(ring, false);
  if (o.stroke && o.stroke > 0) {
    const half = o.stroke / 2;
    const orient = polygons.reduce((a, r) => a + signedArea(r), 0) >= 0;
    for (const ring of polygons) {
      for (let i = 0; i < ring.length; i++) {
        const [ax, ay] = ring[i];
        const [bx, by] = ring[(i + 1) % ring.length];
        const len = Math.hypot(bx - ax, by - ay);
        if (!len) continue;
        const [nx, ny] = [((by - ay) / len) * half, (-(bx - ax) / len) * half];
        const quad: Array<[number, number]> = [[ax + nx, ay + ny], [bx + nx, by + ny], [bx - nx, by - ny], [ax - nx, ay - ny]];
        addRing(signedArea(quad) >= 0 === orient ? quad : quad.reverse(), false);
      }
    }
  }
  const SUB = 4;
  const crossings: Array<[number, number]> = [];
  for (let row = 0; row < height; row++) {
    for (let s = 0; s < SUB; s++) {
      const y = row + (s + 0.5) / SUB;
      crossings.length = 0;
      for (const e of edges) {
        if (y >= e.y0 && y < e.y1) crossings.push([e.x0 + ((y - e.y0) / (e.y1 - e.y0)) * (e.x1 - e.x0), e.dir]);
      }
      if (!crossings.length) continue;
      crossings.sort((a, b) => a[0] - b[0]);
      let winding = 0;
      for (let k = 0; k + 1 < crossings.length; k++) {
        winding += crossings[k][1];
        if (!winding) continue;
        const [from, to] = [Math.max(0, crossings[k][0]), Math.min(width, crossings[k + 1][0])];
        if (to <= from) continue;
        const [a, b] = [Math.floor(from), Math.floor(to)];
        const at = row * width;
        if (a === b) data[at + a] += (to - from) / SUB;
        else {
          data[at + a] += (a + 1 - from) / SUB;
          for (let x = a + 1; x < b; x++) data[at + x] += 1 / SUB;
          if (b < width) data[at + b] += (to - b) / SUB;
        }
      }
    }
  }
  for (let i = 0; i < data.length; i++) data[i] = Math.min(1, data[i]);
  return { width, height, data, x0, y0, scale };
}

/** A soft version of a mask, by three box blurs, which comes very near a true Gaussian. */
export function blurred(m: Mask, sigmaPoints: number): Mask {
  const sigma = sigmaPoints * m.scale;
  if (sigma < 0.3) return m;
  const ideal = Math.sqrt(12 * sigma * sigma / 3 + 1);
  const r = Math.max(1, Math.round((ideal - 1) / 2));
  let source: Float32Array = m.data;
  let target: Float32Array = new Float32Array(source.length);
  const [w, h] = [m.width, m.height];
  const pass = (from: Float32Array, to: Float32Array, horizontal: boolean): void => {
    const [outer, inner] = horizontal ? [h, w] : [w, h];
    const step = horizontal ? 1 : w;
    const line = horizontal ? w : 1;
    const div = 2 * r + 1;
    for (let o = 0; o < outer; o++) {
      let sum = 0;
      const base = o * line;
      for (let i = -r; i <= r; i++) sum += from[base + Math.min(inner - 1, Math.max(0, i)) * step];
      for (let i = 0; i < inner; i++) {
        to[base + i * step] = sum / div;
        sum += from[base + Math.min(inner - 1, i + r + 1) * step] - from[base + Math.max(0, i - r) * step];
      }
    }
  };
  for (let k = 0; k < 3; k++) {
    pass(source, target, true);
    [source, target] = [target, source];
    pass(source, target, false);
    [source, target] = [target, source];
  }
  return { ...m, data: source };
}

/** A mask's values turned into a picture of one color with that transparency. */
export function tinted(m: Mask, color: EffectRgb, shape: (v: number, i: number) => number = (v) => v): Raster {
  const data = new Uint8Array(m.width * m.height * 3);
  const alpha = new Uint8Array(m.width * m.height);
  const [r, g, b] = color.map((c) => Math.round(c * 255));
  for (let i = 0; i < alpha.length; i++) {
    data[i * 3] = r;
    data[i * 3 + 1] = g;
    data[i * 3 + 2] = b;
    alpha[i] = Math.round(Math.min(1, Math.max(0, shape(m.data[i], i))) * 255);
  }
  return { width: m.width, height: m.height, components: 3, bpc: 8, data, alpha };
}

export interface Placement {
  /** The shape's box on the page. */
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Operators that draw a mask's picture where it belongs on a shape, with a transform in the shape's own coordinates. */
export function placeMask(doc: PdfDocument, page: PdfDict, image: PdfRef, m: Mask, box: Placement, transform?: { sx: number; sy: number; kx: number; ky: number; ax: number; ay: number; dx: number; dy: number }, opacity = 1): string {
  const name = addXObjectResource(doc, page, image, 'I');
  const [W, H] = [m.width / m.scale, m.height / m.scale];
  const local = (x: number, y: number): [number, number] => {
    if (!transform) return [x, y];
    const { sx, sy, kx, ky, ax, ay, dx, dy } = transform;
    const [ux, uy] = [x - ax, y - ay];
    return [ax + sx * ux + kx * uy + dx, ay + ky * ux + sy * uy + dy];
  };
  const toPage = ([x, y]: [number, number]): [number, number] => [box.x + x, box.y + box.h - y];
  const tl = toPage(local(m.x0, m.y0));
  const tr = toPage(local(m.x0 + W, m.y0));
  const bl = toPage(local(m.x0, m.y0 + H));
  const gs = opacity < 1 ? `/${addExtGState(doc, page, { ca: opacity, CA: opacity })} gs ` : '';
  return `q ${gs}${fmt(tr[0] - tl[0])} ${fmt(tr[1] - tl[1])} ${fmt(tl[0] - bl[0])} ${fmt(tl[1] - bl[1])} ${fmt(bl[0])} ${fmt(bl[1])} cm /${name} Do Q\n`;
}

/** A state that fades what is drawn under it along a straight line, in page coordinates. */
export function fadeState(doc: PdfDocument, page: PdfDict, from: [number, number], to: [number, number], stops: Array<[number, number]>, area: [number, number, number, number]): string {
  const sorted = [...stops].sort((a, b) => a[0] - b[0]);
  if (sorted[0][0] > 0) sorted.unshift([0, sorted[0][1]]);
  if (sorted[sorted.length - 1][0] < 1) sorted.push([1, sorted[sorted.length - 1][1]]);
  const pieces = sorted.slice(1).map((s, i) => new PdfDict({ FunctionType: 2, Domain: [0, 1], N: 1, C0: [sorted[i][1]], C1: [s[1]] }));
  const fn = pieces.length === 1 ? pieces[0] : new PdfDict({ FunctionType: 3, Domain: [0, 1], Functions: pieces, Bounds: sorted.slice(1, -1).map((s) => s[0]), Encode: pieces.flatMap(() => [0, 1]) });
  const shading = new PdfDict({ ShadingType: 2, ColorSpace: N('DeviceGray'), Coords: [from[0], from[1], to[0], to[1]], Function: fn, Extend: [true, true] });
  const form = new PdfDict({
    Type: N('XObject'),
    Subtype: N('Form'),
    BBox: area,
    Group: new PdfDict({ S: N('Transparency'), CS: N('DeviceGray') }),
    Resources: new PdfDict({ Shading: new PdfDict({ S0: shading }) }),
  });
  const ref = doc.alloc(newStream(new TextEncoder().encode('/S0 sh'), form));
  return `/${stateWithMask(doc, page, ref)} gs `;
}

/** A state that takes its transparency from a gray picture placed in page coordinates. */
export function maskedState(doc: PdfDocument, gray: Mask, box: Placement, page: PdfDict): string {
  const data = new Uint8Array(gray.width * gray.height);
  for (let i = 0; i < data.length; i++) data[i] = Math.round(Math.min(1, Math.max(0, gray.data[i])) * 255);
  const image = imageXObjectFromRaster(doc, { width: gray.width, height: gray.height, components: 1, bpc: 8, data });
  const [W, H] = [gray.width / gray.scale, gray.height / gray.scale];
  const px = box.x + gray.x0;
  const py = box.y + box.h - gray.y0 - H;
  const form = new PdfDict({
    Type: N('XObject'),
    Subtype: N('Form'),
    BBox: [px, py, px + W, py + H],
    Group: new PdfDict({ S: N('Transparency'), CS: N('DeviceGray') }),
    Resources: new PdfDict({ XObject: new PdfDict({ I0: image }) }),
  });
  const ref = doc.alloc(newStream(new TextEncoder().encode(`q ${fmt(W)} 0 0 ${fmt(H)} ${fmt(px)} ${fmt(py)} cm /I0 Do Q`), form));
  return `/${stateWithMask(doc, page, ref)} gs `;
}

function stateWithMask(doc: PdfDocument, page: PdfDict, form: PdfRef): string {
  const name = addExtGState(doc, page, {});
  const res = doc.dictOf(doc.dictOf(page.get('Resources'))?.get('ExtGState'));
  const state = res ? doc.dictOf(res.get(name)) : undefined;
  state?.set('SMask', new PdfDict({ Type: N('Mask'), S: N('Luminosity'), G: form }));
  return name;
}

/**
 * A raised edge, as light falling on a soft-edged height map shows it: pictures of white and of black to lay over the fill.
 * The light comes from the top left, as Office's default three-point rig places it.
 */
export function bevelMasks(shape: Mask, widthPoints: number): { light: Raster; dark: Raster } {
  const soft = blurred(shape, Math.max(0.5, widthPoints / 2));
  const { width: w, height: h } = soft;
  const data = soft.data;
  const up = new Float32Array(w * h);
  const down = new Float32Array(w * h);
  const gain = (widthPoints * soft.scale) * 0.9;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (shape.data[i] <= 0) continue;
      const dx = data[i + 1] - data[i - 1];
      const dy = data[i + w] - data[i - w];
      // The slope faces the light where the surface rises to the right and downward.
      const lit = (dx * 0.35 + dy * 0.95) * gain * shape.data[i];
      if (lit > 0) up[i] = lit;
      else down[i] = -lit;
    }
  }
  const asMask = (d: Float32Array): Mask => ({ ...soft, data: d });
  // The light also brightens the whole face a little.
  return { light: tinted(asMask(up), [1, 1, 1], (v, i) => Math.max(shape.data[i] * 0.07, v * 0.75)), dark: tinted(asMask(down), [0, 0, 0], (v) => v * 0.4) };
}
