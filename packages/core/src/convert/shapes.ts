/**
 * The outlines of Office's preset shapes, worked out from each shape's size and adjustments, with y running
 * down. Where a preset has a text area smaller than its outline, that comes with it.
 */

export type PathCommand = ['M' | 'L', number, number] | ['C', number, number, number, number, number, number] | ['Z'];

export interface ShapeOutline {
  path: PathCommand[];
  /** Lines drawn on top, without fill: a cylinder's rim, the fold of a page. */
  detail?: PathCommand[];
  /** Text area, left, top, right, bottom. The whole shape where this is absent. */
  text?: [number, number, number, number];
  /** Only a line, with nothing to fill. */
  open?: boolean;
}

const KAPPA = 0.5522847;

/** Bezier curves along an ellipse, from one angle to another, clockwise on the page, in degrees. */
export function arcTo(cx: number, cy: number, rx: number, ry: number, start: number, sweep: number): PathCommand[] {
  const out: PathCommand[] = [];
  const steps = Math.max(1, Math.ceil(Math.abs(sweep) / 90));
  const step = ((sweep / steps) * Math.PI) / 180;
  let a = (start * Math.PI) / 180;
  const k = (4 / 3) * Math.tan(step / 4);
  for (let i = 0; i < steps; i++) {
    const b = a + step;
    out.push(['C', cx + rx * (Math.cos(a) - k * Math.sin(a)), cy + ry * (Math.sin(a) + k * Math.cos(a)), cx + rx * (Math.cos(b) + k * Math.sin(b)), cy + ry * (Math.sin(b) - k * Math.cos(b)), cx + rx * Math.cos(b), cy + ry * Math.sin(b)]);
    a = b;
  }
  return out;
}

const pointOn = (cx: number, cy: number, rx: number, ry: number, deg: number): [number, number] => [cx + rx * Math.cos((deg * Math.PI) / 180), cy + ry * Math.sin((deg * Math.PI) / 180)];

export function ellipsePath(cx: number, cy: number, rx: number, ry: number, reverse = false): PathCommand[] {
  const k = KAPPA;
  if (reverse) {
    return [
      ['M', cx + rx, cy],
      ['C', cx + rx, cy - k * ry, cx + k * rx, cy - ry, cx, cy - ry],
      ['C', cx - k * rx, cy - ry, cx - rx, cy - k * ry, cx - rx, cy],
      ['C', cx - rx, cy + k * ry, cx - k * rx, cy + ry, cx, cy + ry],
      ['C', cx + k * rx, cy + ry, cx + rx, cy + k * ry, cx + rx, cy],
      ['Z'],
    ];
  }
  return [
    ['M', cx + rx, cy],
    ['C', cx + rx, cy + k * ry, cx + k * rx, cy + ry, cx, cy + ry],
    ['C', cx - k * rx, cy + ry, cx - rx, cy + k * ry, cx - rx, cy],
    ['C', cx - rx, cy - k * ry, cx - k * rx, cy - ry, cx, cy - ry],
    ['C', cx + k * rx, cy - ry, cx + rx, cy - k * ry, cx + rx, cy],
    ['Z'],
  ];
}

const poly = (...pts: Array<[number, number]>): PathCommand[] => [...pts.map(([x, y], i): PathCommand => [i ? 'L' : 'M', x, y]), ['Z']];
const open = (...pts: Array<[number, number]>): PathCommand[] => pts.map(([x, y], i): PathCommand => [i ? 'L' : 'M', x, y]);

/** A rectangle with each corner either square, rounded or cut off, by its own amount. */
function corners(w: number, h: number, tl: number, tr: number, br: number, bl: number, kind: 'round' | 'snip'): PathCommand[] {
  const out: PathCommand[] = [['M', tl, 0], ['L', w - tr, 0]];
  const corner = (r: number, cx: number, cy: number, start: number, ex: number, ey: number): void => {
    if (r <= 0) return;
    if (kind === 'round') out.push(...arcTo(cx, cy, r, r, start, 90));
    else out.push(['L', ex, ey]);
  };
  corner(tr, w - tr, tr, 270, w, tr);
  out.push(['L', w, h - br]);
  corner(br, w - br, h - br, 0, w - br, h);
  out.push(['L', bl, h]);
  corner(bl, bl, h - bl, 90, 0, h - bl);
  out.push(['L', 0, tl]);
  corner(tl, tl, tl, 180, tl, 0);
  out.push(['Z']);
  return out;
}

function regular(n: number, w: number, h: number, start: number): PathCommand[] {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) pts.push(pointOn(w / 2, h / 2, w / 2, h / 2, start + (i * 360) / n));
  return poly(...pts);
}

function star(points: number, w: number, h: number, inner: number): PathCommand[] {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < points * 2; i++) {
    const ratio = i % 2 ? inner : 1;
    pts.push(pointOn(w / 2, h / 2, (w / 2) * ratio, (h / 2) * ratio, -90 + (i * 180) / points));
  }
  return poly(...pts);
}

function gear(teeth: number, w: number, h: number): PathCommand[] {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < teeth; i++) {
    const a = -90 + (i * 360) / teeth;
    const spread = 360 / teeth;
    pts.push(pointOn(w / 2, h / 2, w * 0.38, h * 0.38, a - spread * 0.3), pointOn(w / 2, h / 2, w / 2, h / 2, a - spread * 0.16), pointOn(w / 2, h / 2, w / 2, h / 2, a + spread * 0.16), pointOn(w / 2, h / 2, w * 0.38, h * 0.38, a + spread * 0.3));
  }
  return poly(...pts);
}

function cloud(w: number, h: number): PathCommand[] {
  // Bumps around an ellipse, which is how a cloud reads at any size.
  const bumps = 10;
  const out: PathCommand[] = [];
  let from = pointOn(w / 2, h / 2, w * 0.42, h * 0.38, -90);
  out.push(['M', from[0], from[1]]);
  for (let i = 0; i < bumps; i++) {
    const to = pointOn(w / 2, h / 2, w * 0.42, h * 0.38, -90 + ((i + 1) * 360) / bumps);
    const mid = -90 + ((i + 0.5) * 360) / bumps;
    const outer = pointOn(w / 2, h / 2, w * 0.56, h * 0.56, mid);
    out.push(['C', from[0] + (outer[0] - from[0]) * 0.8, from[1] + (outer[1] - from[1]) * 0.8, to[0] + (outer[0] - to[0]) * 0.8, to[1] + (outer[1] - to[1]) * 0.8, to[0], to[1]]);
    from = to;
  }
  out.push(['Z']);
  return out;
}

/** A rectangle, rounded or not, with a pointer running out to a spot. */
function callout(w: number, h: number, tipX: number, tipY: number, r: number): PathCommand[] {
  const dx = (tipX - w / 2) / w;
  const dy = (tipY - h / 2) / h;
  const side = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'r' : 'l') : dy > 0 ? 'b' : 't';
  const out: PathCommand[] = [['M', r, 0]];
  const along = (low: boolean, len: number): [number, number] => (low ? [(len * 2) / 12, (len * 5) / 12] : [(len * 7) / 12, (len * 10) / 12]);
  if (side === 't') {
    const [a, b] = along(dx < 0, w);
    out.push(['L', a, 0], ['L', tipX, tipY], ['L', b, 0]);
  }
  out.push(['L', w - r, 0]);
  if (r) out.push(...arcTo(w - r, r, r, r, 270, 90));
  if (side === 'r') {
    const [a, b] = along(dy < 0, h);
    out.push(['L', w, a], ['L', tipX, tipY], ['L', w, b]);
  }
  out.push(['L', w, h - r]);
  if (r) out.push(...arcTo(w - r, h - r, r, r, 0, 90));
  if (side === 'b') {
    const [a, b] = along(dx < 0, w);
    out.push(['L', b, h], ['L', tipX, tipY], ['L', a, h]);
  }
  out.push(['L', r, h]);
  if (r) out.push(...arcTo(r, h - r, r, r, 90, 90));
  if (side === 'l') {
    const [a, b] = along(dy < 0, h);
    out.push(['L', 0, b], ['L', tipX, tipY], ['L', 0, a]);
  }
  out.push(['L', 0, r]);
  if (r) out.push(...arcTo(r, r, r, r, 180, 90));
  out.push(['Z']);
  return out;
}

const ROTATED: Record<string, string> = { curvedRightArrow: 'rightArrow', curvedLeftArrow: 'leftArrow', curvedUpArrow: 'upArrow', curvedDownArrow: 'downArrow', circularArrow: 'rightArrow', leftCircularArrow: 'leftArrow', swooshArrow: 'rightArrow', leftRightCircularArrow: 'leftRightArrow', leftRightUpArrow: 'quadArrow', upDownArrowCallout: 'upDownArrow', leftRightArrowCallout: 'leftRightArrow', quadArrowCallout: 'quadArrow', cloudCallout: 'cloud', irregularSeal1: 'star12', irregularSeal2: 'star12', flowChartConnector: 'ellipse', flowChartExtract: 'triangle', flowChartAlternateProcess: 'roundRect', callout1: 'borderCallout1', callout2: 'borderCallout1', callout3: 'borderCallout1', accentCallout1: 'borderCallout1', accentCallout2: 'borderCallout1', accentCallout3: 'borderCallout1', accentBorderCallout1: 'borderCallout1', accentBorderCallout2: 'borderCallout1', accentBorderCallout3: 'borderCallout1', borderCallout2: 'borderCallout1', borderCallout3: 'borderCallout1', ellipseRibbon: 'ribbon', ellipseRibbon2: 'ribbon2', funnel: 'flowChartMerge' };

/** The outline of a preset, or null when this does not know it. */
export function presetOutline(name: string, w: number, h: number, given: Map<string, number>): ShapeOutline | null {
  const kind = ROTATED[name] ?? name;
  const ss = Math.min(w, h) || 1;
  const a = (key: string, fallback: number): number => given.get(key) ?? (key === 'adj1' ? given.get('adj') : undefined) ?? fallback;
  const scaled = (key: string, fallback: number, most = Infinity): number => (ss * Math.min(most, a(key, fallback))) / 100000;
  switch (kind) {
    case 'rect':
    case 'flowChartProcess':
    case 'actionButtonBlank':
    case 'actionButtonHome':
    case 'actionButtonHelp':
    case 'actionButtonInformation':
    case 'actionButtonBackPrevious':
    case 'actionButtonForwardNext':
    case 'actionButtonBeginning':
    case 'actionButtonEnd':
    case 'actionButtonReturn':
    case 'actionButtonDocument':
    case 'actionButtonSound':
    case 'actionButtonMovie':
    case 'chartPlus':
    case 'chartStar':
    case 'chartX':
      return { path: poly([0, 0], [w, 0], [w, h], [0, h]) };
    case 'roundRect': {
      const r = name === 'flowChartAlternateProcess' ? ss / 6 : scaled('adj', 16667, 50000);
      const i = r * 0.29289;
      return { path: corners(w, h, r, r, r, r, 'round'), text: [i, i, w - i, h - i] };
    }
    case 'round1Rect': {
      const r = scaled('adj', 16667, 50000);
      return { path: corners(w, h, 0, r, 0, 0, 'round'), text: [0, 0, w - r * 0.29289, h] };
    }
    case 'round2SameRect': {
      const [r1, r2] = [scaled('adj1', 16667, 50000), scaled('adj2', 0, 50000)];
      const i = Math.max(r1, r2) * 0.29289;
      return { path: corners(w, h, r1, r1, r2, r2, 'round'), text: [i, r1 * 0.29289, w - i, h - r2 * 0.29289] };
    }
    case 'round2DiagRect': {
      const [r1, r2] = [scaled('adj1', 16667, 50000), scaled('adj2', 0, 50000)];
      const i = Math.max(r1, r2) * 0.29289;
      return { path: corners(w, h, r1, r2, r1, r2, 'round'), text: [i, i, w - i, h - i] };
    }
    case 'snip1Rect': {
      const r = scaled('adj', 16667, 50000);
      return { path: corners(w, h, 0, r, 0, 0, 'snip'), text: [0, r / 2, w - r / 2, h] };
    }
    case 'snip2SameRect': {
      const [r1, r2] = [scaled('adj1', 16667, 50000), scaled('adj2', 0, 50000)];
      return { path: corners(w, h, r1, r1, r2, r2, 'snip'), text: [Math.max(r1, r2) / 2, r1 / 2, w - Math.max(r1, r2) / 2, h - r2 / 2] };
    }
    case 'snip2DiagRect': {
      const [r1, r2] = [scaled('adj1', 0, 50000), scaled('adj2', 16667, 50000)];
      const i = Math.max(r1, r2) / 2;
      return { path: corners(w, h, r1, r2, r1, r2, 'snip'), text: [i, i, w - i, h - i] };
    }
    case 'snipRoundRect': {
      const [r1, r2] = [scaled('adj1', 16667, 50000), scaled('adj2', 16667, 50000)];
      const path: PathCommand[] = [['M', r1, 0], ['L', w - r2, 0], ['L', w, r2], ['L', w, h], ['L', 0, h], ['L', 0, r1], ...arcTo(r1, r1, r1, r1, 180, 90), ['Z']];
      return { path, text: [r1 * 0.29289, Math.max(r1 * 0.29289, r2 / 2), w - r2 / 2, h] };
    }
    case 'plaque': {
      const r = scaled('adj', 16667, 50000);
      const path: PathCommand[] = [['M', r, 0], ['L', w - r, 0], ...arcTo(w, 0, r, r, 180, -90), ['L', w, h - r], ...arcTo(w, h, r, r, 270, -90), ['L', r, h], ...arcTo(0, h, r, r, 0, -90), ['L', 0, r], ...arcTo(0, 0, r, r, 90, -90), ['Z']];
      return { path, text: [r * 0.7, r * 0.7, w - r * 0.7, h - r * 0.7] };
    }
    case 'ellipse':
      return { path: ellipsePath(w / 2, h / 2, w / 2, h / 2), text: [w * 0.14645, h * 0.14645, w * 0.85355, h * 0.85355] };
    case 'triangle': {
      const x = (w * Math.min(100000, a('adj', 50000))) / 100000;
      return { path: poly([0, h], [x, 0], [w, h]), text: [x / 2, h / 2, x / 2 + w / 2, h] };
    }
    case 'flowChartMerge':
      return { path: poly([0, 0], [w, 0], [w / 2, h]), text: [w / 4, 0, (w * 3) / 4, h / 2] };
    case 'rtTriangle':
      return { path: poly([0, h], [0, 0], [w, h]), text: [0, (h * 7) / 12, (w * 7) / 12, h] };
    case 'diamond':
    case 'flowChartDecision':
      return { path: poly([w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2]), text: [w / 4, h / 4, (w * 3) / 4, (h * 3) / 4] };
    case 'parallelogram': {
      const x = Math.min(w, scaled('adj', 25000));
      return { path: poly([0, h], [x, 0], [w, 0], [w - x, h]), text: [x * 0.67, h * 0.1, w - x * 0.67, h * 0.9] };
    }
    case 'flowChartInputOutput':
      return { path: poly([0, h], [w / 5, 0], [w, 0], [(w * 4) / 5, h]), text: [w / 5, 0, (w * 4) / 5, h] };
    case 'trapezoid': {
      const x = Math.min(w / 2, scaled('adj', 25000));
      return { path: poly([0, h], [x, 0], [w - x, 0], [w, h]), text: [x * 0.67, h * 0.2, w - x * 0.67, h] };
    }
    case 'nonIsoscelesTrapezoid': {
      const [x1, x2] = [scaled('adj1', 25000), scaled('adj2', 25000)];
      return { path: poly([0, h], [x1, 0], [w - x2, 0], [w, h]), text: [x1 * 0.67, h * 0.2, w - x2 * 0.67, h] };
    }
    case 'flowChartManualOperation':
      return { path: poly([0, 0], [w, 0], [(w * 4) / 5, h], [w / 5, h]), text: [w / 5, 0, (w * 4) / 5, h] };
    case 'flowChartManualInput':
      return { path: poly([0, h / 5], [w, 0], [w, h], [0, h]), text: [0, h / 5, w, h] };
    case 'flowChartOffpageConnector':
      return { path: poly([0, 0], [w, 0], [w, (h * 4) / 5], [w / 2, h], [0, (h * 4) / 5]), text: [0, 0, w, (h * 4) / 5] };
    case 'flowChartPunchedCard':
      return { path: poly([0, h / 5], [w / 5, 0], [w, 0], [w, h], [0, h]), text: [0, h / 5, w, h] };
    case 'pentagon':
      return { path: poly([w / 2, 0], [w, h * 0.382], [w * 0.809, h], [w * 0.191, h], [0, h * 0.382]), text: [w * 0.2, h * 0.27, w * 0.8, h] };
    case 'hexagon':
    case 'flowChartPreparation': {
      const x = kind === 'hexagon' ? Math.min(w / 2, scaled('adj', 25000)) : w / 5;
      return { path: poly([0, h / 2], [x, 0], [w - x, 0], [w, h / 2], [w - x, h], [x, h]), text: [x * 0.67, h * 0.17, w - x * 0.67, h * 0.83] };
    }
    case 'heptagon':
      return { path: poly([w / 2, 0], [w * 0.9, h * 0.2], [w, h * 0.64], [w * 0.72, h], [w * 0.28, h], [0, h * 0.64], [w * 0.1, h * 0.2]), text: [w * 0.15, h * 0.2, w * 0.85, h * 0.85] };
    case 'octagon': {
      const x = scaled('adj', 29289, 50000);
      const i = x / 2;
      return { path: poly([x, 0], [w - x, 0], [w, x], [w, h - x], [w - x, h], [x, h], [0, h - x], [0, x]), text: [i, i, w - i, h - i] };
    }
    case 'decagon':
      return { path: regular(10, w, h, 0), text: [w * 0.13, h * 0.13, w * 0.87, h * 0.87] };
    case 'dodecagon':
      return { path: regular(12, w, h, 15), text: [w * 0.13, h * 0.13, w * 0.87, h * 0.87] };
    case 'plus': {
      const x = scaled('adj', 25000, 50000);
      return { path: poly([x, 0], [w - x, 0], [w - x, x], [w, x], [w, h - x], [w - x, h - x], [w - x, h], [x, h], [x, h - x], [0, h - x], [0, x], [x, x]), text: [x, x, w - x, h - x] };
    }
    case 'frame': {
      const x = scaled('adj1', 12500, 50000);
      return { path: [...poly([0, 0], [w, 0], [w, h], [0, h]), ...poly([x, x], [x, h - x], [w - x, h - x], [w - x, x])], text: [x, x, w - x, h - x] };
    }
    case 'halfFrame': {
      const [y1, x1] = [scaled('adj1', 33333), scaled('adj2', 33333)];
      return { path: poly([0, 0], [w, 0], [w - (y1 * w) / h, y1], [x1, y1], [x1, h - (x1 * h) / w], [0, h]) };
    }
    case 'corner': {
      const [dy, x1] = [scaled('adj1', 50000), scaled('adj2', 50000)];
      return { path: poly([0, 0], [x1, 0], [x1, h - dy], [w, h - dy], [w, h], [0, h]), text: [0, h - dy, w, h] };
    }
    case 'diagStripe': {
      const t = a('adj', 50000) / 100000;
      return { path: poly([0, h * t], [w * t, 0], [w, 0], [0, h]) };
    }
    case 'donut': {
      const d = scaled('adj', 25000, 50000);
      return { path: [...ellipsePath(w / 2, h / 2, w / 2, h / 2), ...ellipsePath(w / 2, h / 2, w / 2 - d, h / 2 - d, true)], text: [w * 0.14645, h * 0.14645, w * 0.85355, h * 0.85355] };
    }
    case 'noSmoking': {
      const d = scaled('adj', 18750, 50000);
      const band = poly(pointOn(w / 2, h / 2, w / 2 - d / 2, h / 2 - d / 2, 215), pointOn(w / 2, h / 2, w / 2 - d / 2, h / 2 - d / 2, 235), pointOn(w / 2, h / 2, w / 2 - d / 2, h / 2 - d / 2, 55), pointOn(w / 2, h / 2, w / 2 - d / 2, h / 2 - d / 2, 35));
      return { path: [...ellipsePath(w / 2, h / 2, w / 2, h / 2), ...ellipsePath(w / 2, h / 2, w / 2 - d, h / 2 - d, true), ...band] };
    }
    case 'blockArc': {
      const [st, en] = [a('adj1', 10800000) / 60000, a('adj2', 0) / 60000];
      const d = scaled('adj3', 25000, 50000);
      const sweep = ((en - st + 360) % 360) || 360;
      const s = pointOn(w / 2, h / 2, w / 2, h / 2, st);
      const e = pointOn(w / 2, h / 2, w / 2 - d, h / 2 - d, en);
      return { path: [['M', s[0], s[1]], ...arcTo(w / 2, h / 2, w / 2, h / 2, st, sweep), ['L', e[0], e[1]], ...arcTo(w / 2, h / 2, w / 2 - d, h / 2 - d, en, -sweep), ['Z']] };
    }
    case 'pie': {
      const [st, en] = [a('adj1', 0) / 60000, a('adj2', 16200000) / 60000];
      const sweep = ((en - st + 360) % 360) || 360;
      const s = pointOn(w / 2, h / 2, w / 2, h / 2, st);
      return { path: [['M', w / 2, h / 2], ['L', s[0], s[1]], ...arcTo(w / 2, h / 2, w / 2, h / 2, st, sweep), ['Z']], text: [w * 0.14645, h * 0.14645, w * 0.85355, h * 0.85355] };
    }
    case 'chord': {
      const [st, en] = [a('adj1', 2700000) / 60000, a('adj2', 16200000) / 60000];
      const sweep = ((en - st + 360) % 360) || 360;
      const s = pointOn(w / 2, h / 2, w / 2, h / 2, st);
      return { path: [['M', s[0], s[1]], ...arcTo(w / 2, h / 2, w / 2, h / 2, st, sweep), ['Z']], text: [w * 0.14645, h * 0.14645, w * 0.85355, h * 0.85355] };
    }
    case 'arc': {
      const [st, en] = [a('adj1', 16200000) / 60000, a('adj2', 0) / 60000];
      const sweep = ((en - st + 360) % 360) || 360;
      const s = pointOn(w / 2, h / 2, w / 2, h / 2, st);
      return { path: [['M', s[0], s[1]], ...arcTo(w / 2, h / 2, w / 2, h / 2, st, sweep)], open: true };
    }
    case 'teardrop': {
      const t = Math.min(200000, a('adj', 100000)) / 100000;
      const tip: [number, number] = [w / 2 + (w / 2) * t, h / 2 - (h / 2) * t];
      return { path: [['M', 0, h / 2], ...arcTo(w / 2, h / 2, w / 2, h / 2, 180, 90), ['L', tip[0], tip[1]], ['L', w, h / 2], ...arcTo(w / 2, h / 2, w / 2, h / 2, 0, 180), ['Z']], text: [w * 0.14645, h * 0.14645, w * 0.85355, h * 0.85355] };
    }
    case 'can':
    case 'flowChartMagneticDisk': {
      const y = kind === 'can' ? (ss * Math.min(50000, a('adj', 25000))) / 200000 : h / 6;
      return { path: [['M', 0, y], ...arcTo(w / 2, y, w / 2, y, 180, 180), ['L', w, h - y], ...arcTo(w / 2, h - y, w / 2, y, 0, 180), ['Z']], detail: [['M', w, y], ...arcTo(w / 2, y, w / 2, y, 0, 180)], text: [0, y * 2, w, h - y] };
    }
    case 'flowChartMagneticDrum': {
      const x = w / 6;
      return { path: [['M', x, 0], ['L', w - x, 0], ...arcTo(w - x, h / 2, x, h / 2, 270, 180), ['L', x, h], ...arcTo(x, h / 2, x, h / 2, 90, 180), ['Z']], detail: [['M', w - x, h], ...arcTo(w - x, h / 2, x, h / 2, 90, 180)], text: [x, 0, w - 2 * x, h] };
    }
    case 'cube': {
      const y = scaled('adj', 25000, 100000);
      return { path: poly([0, y], [y, 0], [w, 0], [w, h - y], [w - y, h], [0, h]), detail: [...open([0, y], [w - y, y], [w - y, h]), ...open([w - y, y], [w, 0])], text: [0, y, w - y, h] };
    }
    case 'bevel': {
      const x = scaled('adj', 12500, 50000);
      return { path: poly([0, 0], [w, 0], [w, h], [0, h]), detail: [...poly([x, x], [w - x, x], [w - x, h - x], [x, h - x]), ...open([0, 0], [x, x]), ...open([w, 0], [w - x, x]), ...open([w, h], [w - x, h - x]), ...open([0, h], [x, h - x])], text: [x, x, w - x, h - x] };
    }
    case 'foldedCorner': {
      const d = scaled('adj', 16667, 50000);
      return { path: poly([0, 0], [w, 0], [w, h - d], [w - d, h], [0, h]), detail: open([w - d, h], [w - d * 0.8, h - d * 0.8], [w, h - d]), text: [0, 0, w, h - d * 0.8] };
    }
    case 'heart': {
      const [dx1, dx2, y1] = [(w * 49) / 48, (w * 10) / 48, -h / 3];
      return { path: [['M', w / 2, h / 4], ['C', w / 2 + dx2, y1, w / 2 + dx1, h / 4, w / 2, h], ['C', w / 2 - dx1, h / 4, w / 2 - dx2, y1, w / 2, h / 4], ['Z']], text: [w * 0.15, h * 0.15, w * 0.85, h * 0.7] };
    }
    case 'lightningBolt': {
      const u = (x: number, y: number): [number, number] => [(x * w) / 21600, (y * h) / 21600];
      return { path: poly(u(8472, 0), u(12860, 6080), u(11050, 6797), u(16577, 12007), u(14767, 12877), u(21600, 21600), u(10012, 14915), u(12222, 13987), u(5022, 9705), u(7602, 8382), u(0, 3890)) };
    }
    case 'sun': {
      const r = 0.5 - scaled('adj', 25000, 50000) / ss / 2;
      const path: PathCommand[] = ellipsePath(w / 2, h / 2, w * r * 0.85, h * r * 0.85);
      for (let i = 0; i < 8; i++) {
        const d = i * 45;
        path.push(...poly(pointOn(w / 2, h / 2, w / 2, h / 2, d), pointOn(w / 2, h / 2, w * r, h * r, d - 10), pointOn(w / 2, h / 2, w * r, h * r, d + 10)));
      }
      return { path, text: [w * 0.3, h * 0.3, w * 0.7, h * 0.7] };
    }
    case 'moon': {
      const inner = Math.max(0, w - scaled('adj', 50000, 87500));
      return { path: [['M', w, 0], ...arcTo(w, h / 2, w, h / 2, 270, -180), ...arcTo(w, h / 2, inner, h / 2, 90, 180), ['Z']], text: [w * 0.15, h * 0.2, w * 0.6, h * 0.8] };
    }
    case 'cloud':
      return { path: cloud(w, h), text: [w * 0.15, h * 0.2, w * 0.85, h * 0.8] };
    case 'smileyFace': {
      const t = a('adj', 4653) / 100000;
      const my = h * 0.6;
      const lift = h * t * 4;
      return { path: ellipsePath(w / 2, h / 2, w / 2, h / 2), detail: [...ellipsePath(w * 0.34, h * 0.38, w * 0.05, h * 0.05), ...ellipsePath(w * 0.66, h * 0.38, w * 0.05, h * 0.05), ['M', w * 0.25, my + h * 0.08 - lift / 2], ['C', w * 0.4, my + h * 0.16 + lift, w * 0.6, my + h * 0.16 + lift, w * 0.75, my + h * 0.08 - lift / 2]], text: [w * 0.14645, h * 0.14645, w * 0.85355, h * 0.85355] };
    }
    case 'rightArrow':
    case 'notchedRightArrow':
    case 'stripedRightArrow': {
      const half = (h * Math.min(100000, a('adj1', 50000))) / 200000;
      const dx = Math.min(w, scaled('adj2', 50000));
      const [y1, y2, x1] = [h / 2 - half, h / 2 + half, w - dx];
      const notch = kind === 'notchedRightArrow' ? (dx * y1) / (h / 2) : 0;
      const start = kind === 'stripedRightArrow' ? ss / 8 : 0;
      const path: PathCommand[] = poly([start, y1], [x1, y1], [x1, 0], [w, h / 2], [x1, h], [x1, y2], [start, y2], ...(notch ? [[notch, h / 2] as [number, number]] : []));
      if (kind === 'stripedRightArrow') path.push(...poly([0, y1], [ss / 32, y1], [ss / 32, y2], [0, y2]), ...poly([ss / 16, y1], [ss / 10, y1], [ss / 10, y2], [ss / 16, y2]));
      return { path, text: [notch, y1, x1 + (dx * half * 2) / h, y2] };
    }
    case 'leftArrow': {
      const half = (h * Math.min(100000, a('adj1', 50000))) / 200000;
      const dx = Math.min(w, scaled('adj2', 50000));
      const [y1, y2] = [h / 2 - half, h / 2 + half];
      return { path: poly([w, y1], [dx, y1], [dx, 0], [0, h / 2], [dx, h], [dx, y2], [w, y2]), text: [dx - (dx * half * 2) / h, y1, w, y2] };
    }
    case 'upArrow': {
      const half = (w * Math.min(100000, a('adj1', 50000))) / 200000;
      const dy = Math.min(h, scaled('adj2', 50000));
      const [x1, x2] = [w / 2 - half, w / 2 + half];
      return { path: poly([x1, h], [x1, dy], [0, dy], [w / 2, 0], [w, dy], [x2, dy], [x2, h]), text: [x1, dy - (dy * half * 2) / w, x2, h] };
    }
    case 'downArrow': {
      const half = (w * Math.min(100000, a('adj1', 50000))) / 200000;
      const dy = Math.min(h, scaled('adj2', 50000));
      const [x1, x2, y1] = [w / 2 - half, w / 2 + half, h - dy];
      return { path: poly([x1, 0], [x1, y1], [0, y1], [w / 2, h], [w, y1], [x2, y1], [x2, 0]), text: [x1, 0, x2, y1 + (dy * half * 2) / w] };
    }
    case 'leftRightArrow': {
      const half = (h * Math.min(100000, a('adj1', 50000))) / 200000;
      const dx = Math.min(w / 2, scaled('adj2', 50000));
      const [y1, y2] = [h / 2 - half, h / 2 + half];
      const reach = (dx * half * 2) / h;
      return { path: poly([0, h / 2], [dx, 0], [dx, y1], [w - dx, y1], [w - dx, 0], [w, h / 2], [w - dx, h], [w - dx, y2], [dx, y2], [dx, h]), text: [dx - reach, y1, w - dx + reach, y2] };
    }
    case 'upDownArrow': {
      const half = (w * Math.min(100000, a('adj1', 50000))) / 200000;
      const dy = Math.min(h / 2, scaled('adj2', 50000));
      const [x1, x2] = [w / 2 - half, w / 2 + half];
      const reach = (dy * half * 2) / w;
      return { path: poly([w / 2, 0], [w, dy], [x2, dy], [x2, h - dy], [w, h - dy], [w / 2, h], [0, h - dy], [x1, h - dy], [x1, dy], [0, dy]), text: [x1, dy - reach, x2, h - dy + reach] };
    }
    case 'quadArrow': {
      const t = scaled('adj1', 22500) / 2;
      const head = scaled('adj2', 22500);
      const dx = scaled('adj3', 22500);
      const [cx, cy] = [w / 2, h / 2];
      return { path: poly([cx, 0], [cx + head, dx], [cx + t, dx], [cx + t, cy - t], [w - dx, cy - t], [w - dx, cy - head], [w, cy], [w - dx, cy + head], [w - dx, cy + t], [cx + t, cy + t], [cx + t, h - dx], [cx + head, h - dx], [cx, h], [cx - head, h - dx], [cx - t, h - dx], [cx - t, cy + t], [dx, cy + t], [dx, cy + head], [0, cy], [dx, cy - head], [dx, cy - t], [cx - t, cy - t], [cx - t, dx], [cx - head, dx]) };
    }
    case 'homePlate': {
      const dx = Math.min(w, scaled('adj', 50000));
      return { path: poly([0, 0], [w - dx, 0], [w, h / 2], [w - dx, h], [0, h]), text: [0, 0, w - dx / 2, h] };
    }
    case 'chevron': {
      const dx = Math.min(w, scaled('adj', 50000));
      const wide = w - dx > dx;
      return { path: poly([0, 0], [w - dx, 0], [w, h / 2], [w - dx, h], [0, h], [dx, h / 2]), text: [wide ? dx : 0, 0, wide ? w - dx : w, h] };
    }
    case 'bentArrow': {
      const th = scaled('adj1', 25000);
      const aw = scaled('adj2', 25000);
      const ah = scaled('adj3', 25000);
      const bd = scaled('adj4', 43750);
      const gap = aw - th / 2;
      const inner = Math.max(0, bd - th);
      return { path: [['M', 0, h], ['L', 0, gap + bd], ...arcTo(bd, gap + bd, bd, bd, 180, 90), ['L', w - ah, gap], ['L', w - ah, 0], ['L', w, aw], ['L', w - ah, aw * 2], ['L', w - ah, gap + th], ['L', th + inner, gap + th], ...arcTo(th + inner, gap + th + inner, inner, inner, 270, -90), ['L', th, h], ['Z']] };
    }
    case 'bentUpArrow': {
      const th = scaled('adj1', 25000);
      const aw = scaled('adj2', 25000);
      const ah = scaled('adj3', 25000);
      return { path: poly([0, h - th], [w - aw - th / 2, h - th], [w - aw - th / 2, ah], [w - aw * 2, ah], [w - aw, 0], [w, ah], [w - aw + th / 2, ah], [w - aw + th / 2, h], [0, h]) };
    }
    case 'leftUpArrow': {
      const th = scaled('adj1', 25000);
      const aw = scaled('adj2', 25000);
      const ah = scaled('adj3', 25000);
      const x = w - aw;
      const y = h - aw;
      return { path: poly([0, y], [ah, y - aw], [ah, y - th / 2], [x - th / 2, y - th / 2], [x - th / 2, ah], [x - aw, ah], [x, 0], [x + aw, ah], [x + th / 2, ah], [x + th / 2, y + th / 2], [ah, y + th / 2], [ah, y + aw]) };
    }
    case 'uturnArrow': {
      const th = scaled('adj1', 25000);
      const aw = scaled('adj2', 25000);
      const ah = scaled('adj3', 25000);
      const bd = scaled('adj4', 43750);
      const tail = (h * a('adj5', 75000)) / 100000;
      const x = w - aw;
      const inner = Math.max(0, bd - th);
      return { path: [['M', 0, h], ['L', 0, bd], ...arcTo(bd, bd, bd, bd, 180, 90), ['L', x + th / 2 - bd, 0], ...arcTo(x + th / 2 - bd, bd, bd, bd, 270, 90), ['L', x + th / 2, tail - ah], ['L', w, tail - ah], ['L', x, tail], ['L', x - aw, tail - ah], ['L', x - th / 2, tail - ah], ['L', x - th / 2, bd], ...arcTo(x - th / 2 - inner, bd, inner, inner, 0, -90), ['L', th + inner, th], ...arcTo(th + inner, bd, inner, inner, 270, -90), ['L', th, h], ['Z']] };
    }
    case 'rightArrowCallout': {
      const t = scaled('adj1', 25000) / 2;
      const head = scaled('adj2', 25000);
      const dx = scaled('adj3', 25000);
      const box = (w * a('adj4', 64977)) / 100000;
      return { path: poly([0, 0], [box, 0], [box, h / 2 - t], [w - dx, h / 2 - t], [w - dx, h / 2 - head], [w, h / 2], [w - dx, h / 2 + head], [w - dx, h / 2 + t], [box, h / 2 + t], [box, h], [0, h]), text: [0, 0, box, h] };
    }
    case 'leftArrowCallout': {
      const t = scaled('adj1', 25000) / 2;
      const head = scaled('adj2', 25000);
      const dx = scaled('adj3', 25000);
      const box = w - (w * a('adj4', 64977)) / 100000;
      return { path: poly([w, 0], [box, 0], [box, h / 2 - t], [dx, h / 2 - t], [dx, h / 2 - head], [0, h / 2], [dx, h / 2 + head], [dx, h / 2 + t], [box, h / 2 + t], [box, h], [w, h]), text: [box, 0, w, h] };
    }
    case 'upArrowCallout': {
      const t = scaled('adj1', 25000) / 2;
      const head = scaled('adj2', 25000);
      const dy = scaled('adj3', 25000);
      const box = h - (h * a('adj4', 64977)) / 100000;
      return { path: poly([0, h], [0, box], [w / 2 - t, box], [w / 2 - t, dy], [w / 2 - head, dy], [w / 2, 0], [w / 2 + head, dy], [w / 2 + t, dy], [w / 2 + t, box], [w, box], [w, h]), text: [0, box, w, h] };
    }
    case 'downArrowCallout': {
      const t = scaled('adj1', 25000) / 2;
      const head = scaled('adj2', 25000);
      const dy = scaled('adj3', 25000);
      const box = (h * a('adj4', 64977)) / 100000;
      return { path: poly([0, 0], [w, 0], [w, box], [w / 2 + t, box], [w / 2 + t, h - dy], [w / 2 + head, h - dy], [w / 2, h], [w / 2 - head, h - dy], [w / 2 - t, h - dy], [w / 2 - t, box], [0, box]), text: [0, 0, w, box] };
    }
    case 'star4':
      return { path: star(4, w, h, a('adj', 12500) / 50000), text: [w * 0.3, h * 0.3, w * 0.7, h * 0.7] };
    case 'star5':
      return { path: star(5, w, h, a('adj', 19098) / 50000), text: [w * 0.3, h * 0.35, w * 0.7, h * 0.75] };
    case 'star6':
      return { path: star(6, w, h, a('adj', 28868) / 50000), text: [w * 0.25, h * 0.25, w * 0.75, h * 0.75] };
    case 'star7':
      return { path: star(7, w, h, a('adj', 34601) / 50000), text: [w * 0.22, h * 0.22, w * 0.78, h * 0.78] };
    case 'star8':
      return { path: star(8, w, h, a('adj', 37500) / 50000), text: [w * 0.2, h * 0.2, w * 0.8, h * 0.8] };
    case 'star10':
      return { path: star(10, w, h, a('adj', 42533) / 50000), text: [w * 0.2, h * 0.2, w * 0.8, h * 0.8] };
    case 'star12':
      return { path: star(12, w, h, a('adj', 37500) / 50000), text: [w * 0.2, h * 0.2, w * 0.8, h * 0.8] };
    case 'star16':
      return { path: star(16, w, h, a('adj', 37500) / 50000), text: [w * 0.18, h * 0.18, w * 0.82, h * 0.82] };
    case 'star24':
      return { path: star(24, w, h, a('adj', 37500) / 50000), text: [w * 0.16, h * 0.16, w * 0.84, h * 0.84] };
    case 'star32':
      return { path: star(32, w, h, a('adj', 37500) / 50000), text: [w * 0.15, h * 0.15, w * 0.85, h * 0.85] };
    case 'wedgeRectCallout':
    case 'wedgeRoundRectCallout': {
      const tipX = w / 2 + (w * a('adj1', -20833)) / 100000;
      const tipY = h / 2 + (h * a('adj2', 62500)) / 100000;
      const r = kind === 'wedgeRoundRectCallout' ? (ss * a('adj3', 16667)) / 100000 : 0;
      return { path: callout(w, h, tipX, tipY, r), text: [r * 0.29289, r * 0.29289, w - r * 0.29289, h - r * 0.29289] };
    }
    case 'wedgeEllipseCallout': {
      const tipX = w / 2 + (w * a('adj1', -20833)) / 100000;
      const tipY = h / 2 + (h * a('adj2', 62500)) / 100000;
      const angle = (Math.atan2((tipY - h / 2) / h, (tipX - w / 2) / w) * 180) / Math.PI;
      const from = pointOn(w / 2, h / 2, w / 2, h / 2, angle + 11);
      return { path: [['M', from[0], from[1]], ...arcTo(w / 2, h / 2, w / 2, h / 2, angle + 11, 338), ['L', tipX, tipY], ['Z']], text: [w * 0.14645, h * 0.14645, w * 0.85355, h * 0.85355] };
    }
    case 'borderCallout1': {
      const point = (y: string, x: string, dy: number, dx: number): [number, number] => [(w * a(x, dx)) / 100000, (h * a(y, dy)) / 100000];
      return { path: poly([0, 0], [w, 0], [w, h], [0, h]), detail: open(point('adj1', 'adj2', 18750, -8333), point('adj3', 'adj4', 112500, -38333)) };
    }
    case 'leftBracket': {
      const r = scaled('adj', 8333, 50000);
      return { path: [['M', w, 0], ...arcTo(w, r, w, r, 270, -90), ['L', 0, h - r], ...arcTo(w, h - r, w, r, 180, -90)], open: true };
    }
    case 'rightBracket': {
      const r = scaled('adj', 8333, 50000);
      return { path: [['M', 0, 0], ...arcTo(0, r, w, r, 270, 90), ['L', w, h - r], ...arcTo(0, h - r, w, r, 0, 90)], open: true };
    }
    case 'leftBrace': {
      const r = scaled('adj1', 8333, 50000);
      const y = (h * a('adj2', 50000)) / 100000;
      return { path: [['M', w, 0], ...arcTo(w, r, w / 2, r, 270, -90), ['L', w / 2, y - r], ...arcTo(0, y - r, w / 2, r, 0, 90), ...arcTo(0, y + r, w / 2, r, 270, 90), ['L', w / 2, h - r], ...arcTo(w, h - r, w / 2, r, 180, -90)], open: true };
    }
    case 'rightBrace': {
      const r = scaled('adj1', 8333, 50000);
      const y = (h * a('adj2', 50000)) / 100000;
      return { path: [['M', 0, 0], ...arcTo(0, r, w / 2, r, 270, 90), ['L', w / 2, y - r], ...arcTo(w, y - r, w / 2, r, 180, -90), ...arcTo(w, y + r, w / 2, r, 270, -90), ['L', w / 2, h - r], ...arcTo(0, h - r, w / 2, r, 0, 90)], open: true };
    }
    case 'bracketPair': {
      const r = scaled('adj', 16667, 50000);
      return { path: [['M', r, h], ...arcTo(r, h - r, r, r, 90, 90), ['L', 0, r], ...arcTo(r, r, r, r, 180, 90), ['M', w - r, 0], ...arcTo(w - r, r, r, r, 270, 90), ['L', w, h - r], ...arcTo(w - r, h - r, r, r, 0, 90)], open: true, text: [r * 0.29, r * 0.29, w - r * 0.29, h - r * 0.29] };
    }
    case 'bracePair': {
      const r = scaled('adj', 8333, 25000);
      return { path: [['M', r * 2, h], ...arcTo(r * 2, h - r, r, r, 90, 90), ['L', r, h / 2 + r], ...arcTo(0, h / 2 + r, r, r, 0, -90), ...arcTo(0, h / 2 - r, r, r, 90, -90), ['L', r, r], ...arcTo(r * 2, r, r, r, 180, 90), ['M', w - r * 2, 0], ...arcTo(w - r * 2, r, r, r, 270, 90), ['L', w - r, h / 2 - r], ...arcTo(w, h / 2 - r, r, r, 180, -90), ...arcTo(w, h / 2 + r, r, r, 270, -90), ['L', w - r, h - r], ...arcTo(w - r * 2, h - r, r, r, 0, 90)], open: true, text: [r, r, w - r, h - r] };
    }
    case 'line':
    case 'lineInv':
    case 'straightConnector1':
      return { path: kind === 'lineInv' ? open([0, h], [w, 0]) : open([0, 0], [w, h]), open: true };
    case 'bentConnector2':
      return { path: open([0, 0], [w, 0], [w, h]), open: true };
    case 'bentConnector3': {
      const x = (w * a('adj1', 50000)) / 100000;
      return { path: open([0, 0], [x, 0], [x, h], [w, h]), open: true };
    }
    case 'bentConnector4': {
      const x = (w * a('adj1', 50000)) / 100000;
      const y = (h * a('adj2', 50000)) / 100000;
      return { path: open([0, 0], [x, 0], [x, y], [w, y], [w, h]), open: true };
    }
    case 'bentConnector5': {
      const x1 = (w * a('adj1', 50000)) / 100000;
      const y = (h * a('adj2', 50000)) / 100000;
      const x3 = (w * a('adj3', 50000)) / 100000;
      return { path: open([0, 0], [x1, 0], [x1, y], [x3, y], [x3, h], [w, h]), open: true };
    }
    case 'curvedConnector2':
      return { path: [['M', 0, 0], ['C', w / 2, 0, w, h / 2, w, h]], open: true };
    case 'curvedConnector3':
    case 'curvedConnector4':
    case 'curvedConnector5': {
      const x = (w * a('adj1', 50000)) / 100000;
      return { path: [['M', 0, 0], ['C', x / 2, 0, x, h / 4, x, h / 2], ['C', x, (h * 3) / 4, (w + x) / 2, h, w, h]], open: true };
    }
    case 'flowChartPredefinedProcess':
      return { path: poly([0, 0], [w, 0], [w, h], [0, h]), detail: [...open([w / 8, 0], [w / 8, h]), ...open([(w * 7) / 8, 0], [(w * 7) / 8, h])], text: [w / 8, 0, (w * 7) / 8, h] };
    case 'flowChartInternalStorage':
      return { path: poly([0, 0], [w, 0], [w, h], [0, h]), detail: [...open([w / 8, 0], [w / 8, h]), ...open([0, h / 8], [w, h / 8])], text: [w / 8, h / 8, w, h] };
    case 'flowChartDocument':
    case 'flowChartMultidocument': {
      const u = (x: number, y: number): [number, number] => [(x * w) / 21600, (y * h) / 21600];
      const [c1, c2, c3] = [u(10800, 17322), u(10800, 23922), u(0, 20172)];
      const edge = u(21600, 17322);
      return { path: [['M', 0, 0], ['L', w, 0], ['L', edge[0], edge[1]], ['C', c1[0], c1[1], c2[0], c2[1], c3[0], c3[1]], ['Z']], text: [0, 0, w, (h * 17322) / 21600] };
    }
    case 'flowChartTerminator': {
      const rx = (w * 3475) / 21600;
      return { path: [['M', rx, 0], ['L', w - rx, 0], ...arcTo(w - rx, h / 2, rx, h / 2, 270, 180), ['L', rx, h], ...arcTo(rx, h / 2, rx, h / 2, 90, 180), ['Z']], text: [rx * 0.3, h * 0.15, w - rx * 0.3, h * 0.85] };
    }
    case 'flowChartPunchedTape':
    case 'wave':
    case 'doubleWave': {
      const dy = kind === 'flowChartPunchedTape' ? h / 10 : (h * a('adj1', kind === 'wave' ? 12500 : 6250)) / 100000;
      return { path: [['M', 0, dy], ['C', w / 3, dy - 2 * dy, (w * 2) / 3, dy + 2 * dy, w, dy], ['L', w, h - dy], ['C', (w * 2) / 3, h - dy + 2 * dy, w / 3, h - dy - 2 * dy, 0, h - dy], ['Z']], text: [0, dy * 2, w, h - dy * 2] };
    }
    case 'flowChartSummingJunction':
      return { path: ellipsePath(w / 2, h / 2, w / 2, h / 2), detail: [...open(pointOn(w / 2, h / 2, w / 2, h / 2, 225), pointOn(w / 2, h / 2, w / 2, h / 2, 45)), ...open(pointOn(w / 2, h / 2, w / 2, h / 2, 315), pointOn(w / 2, h / 2, w / 2, h / 2, 135))], text: [w * 0.14645, h * 0.14645, w * 0.85355, h * 0.85355] };
    case 'flowChartOr':
      return { path: ellipsePath(w / 2, h / 2, w / 2, h / 2), detail: [...open([w / 2, 0], [w / 2, h]), ...open([0, h / 2], [w, h / 2])], text: [w * 0.14645, h * 0.14645, w * 0.85355, h * 0.85355] };
    case 'flowChartCollate':
      return { path: [['M', 0, 0], ['L', w, 0], ['L', 0, h], ['L', w, h], ['Z']], text: [w / 4, h / 4, (w * 3) / 4, (h * 3) / 4] };
    case 'flowChartSort':
      return { path: poly([w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2]), detail: open([0, h / 2], [w, h / 2]), text: [w / 4, h / 4, (w * 3) / 4, (h * 3) / 4] };
    case 'flowChartOnlineStorage': {
      const x = w / 6;
      return { path: [['M', x, 0], ['L', w, 0], ...arcTo(w, h / 2, x, h / 2, 270, -180), ['L', x, h], ...arcTo(x, h / 2, x, h / 2, 90, 180), ['Z']], text: [x, 0, w - x, h] };
    }
    case 'flowChartDelay':
      return { path: [['M', 0, 0], ['L', w / 2, 0], ...arcTo(w / 2, h / 2, w / 2, h / 2, 270, 180), ['L', 0, h], ['Z']], text: [0, h * 0.15, w * 0.85, h * 0.85] };
    case 'flowChartMagneticTape':
      return { path: [...ellipsePath(w / 2, h / 2, w / 2, h / 2), ...poly([w / 2, h - h * 0.01], [w, h - h * 0.15], [w, h], [w / 2, h])], text: [w * 0.14645, h * 0.14645, w * 0.85355, h * 0.85355] };
    case 'flowChartDisplay': {
      const x = w / 6;
      return { path: [['M', 0, h / 2], ['L', x, 0], ['L', w - x, 0], ...arcTo(w - x, h / 2, x, h / 2, 270, 180), ['L', x, h], ['Z']], text: [x, 0, w - x, h] };
    }
    case 'ribbon':
    case 'ribbon2': {
      const y = (h * a('adj1', 16667)) / 100000;
      const inner = (w * a('adj2', 50000)) / 200000;
      const [l, r] = [w / 2 - inner, w / 2 + inner];
      const tail = w / 8;
      if (kind === 'ribbon') {
        return { path: poly([0, y], [l, y], [l, 0], [r, 0], [r, y], [w, y], [w - tail, (h + y) / 2], [w, h], [r, h], [r, h - y], [l, h - y], [l, h], [0, h], [tail, (h + y) / 2]), detail: [...open([l, 0], [l, h - y]), ...open([r, 0], [r, h - y])], text: [l, 0, r, h - y] };
      }
      return { path: poly([0, h - y], [l, h - y], [l, h], [r, h], [r, h - y], [w, h - y], [w - tail, (h - y) / 2], [w, 0], [r, 0], [r, y], [l, y], [l, 0], [0, 0], [tail, (h - y) / 2]), detail: [...open([l, y], [l, h]), ...open([r, y], [r, h])], text: [l, y, r, h] };
    }
    case 'horizontalScroll': {
      const y = scaled('adj', 12500, 25000);
      return { path: poly([0, y], [w - y, y], [w - y, 0], [w, 0], [w, h - y], [y, h - y], [y, h], [0, h]), text: [y, y, w - y, h - y] };
    }
    case 'verticalScroll': {
      const x = scaled('adj', 12500, 25000);
      return { path: poly([x, 0], [w, 0], [w, x], [w - x, x], [w - x, h], [0, h], [0, h - x], [x, h - x]), text: [x, x, w - x, h - x] };
    }
    case 'mathPlus': {
      const t = scaled('adj1', 23520) / 2;
      const [cx, cy] = [w / 2, h / 2];
      const [mx, my] = [w * 0.1, h * 0.1];
      return { path: poly([cx - t, my], [cx + t, my], [cx + t, cy - t], [w - mx, cy - t], [w - mx, cy + t], [cx + t, cy + t], [cx + t, h - my], [cx - t, h - my], [cx - t, cy + t], [mx, cy + t], [mx, cy - t], [cx - t, cy - t]) };
    }
    case 'mathMinus': {
      const t = (h * a('adj1', 23520)) / 200000;
      return { path: poly([w * 0.1, h / 2 - t], [w * 0.9, h / 2 - t], [w * 0.9, h / 2 + t], [w * 0.1, h / 2 + t]) };
    }
    case 'mathMultiply': {
      const t = scaled('adj1', 23520) * 0.5;
      const [cx, cy] = [w / 2, h / 2];
      const r = Math.min(w, h) * 0.38;
      const d = 0.7071;
      return { path: poly([cx - r * d - t * d, cy - r * d + t * d], [cx - r * d + t * d, cy - r * d - t * d], [cx, cy - t * 1.414], [cx + r * d - t * d, cy - r * d - t * d], [cx + r * d + t * d, cy - r * d + t * d], [cx + t * 1.414, cy], [cx + r * d + t * d, cy + r * d - t * d], [cx + r * d - t * d, cy + r * d + t * d], [cx, cy + t * 1.414], [cx - r * d + t * d, cy + r * d + t * d], [cx - r * d - t * d, cy + r * d - t * d], [cx - t * 1.414, cy]) };
    }
    case 'mathDivide': {
      const t = (h * a('adj1', 23520)) / 200000;
      const r = h * 0.09;
      return { path: [...poly([w * 0.1, h / 2 - t], [w * 0.9, h / 2 - t], [w * 0.9, h / 2 + t], [w * 0.1, h / 2 + t]), ...ellipsePath(w / 2, h * 0.2, r, r), ...ellipsePath(w / 2, h * 0.8, r, r)] };
    }
    case 'mathEqual':
    case 'mathNotEqual': {
      const t = (h * a('adj1', 23520)) / 100000;
      const gap = (h * a('adj2', 11760)) / 200000;
      const bars = [...poly([w * 0.1, h / 2 - gap - t], [w * 0.9, h / 2 - gap - t], [w * 0.9, h / 2 - gap], [w * 0.1, h / 2 - gap]), ...poly([w * 0.1, h / 2 + gap], [w * 0.9, h / 2 + gap], [w * 0.9, h / 2 + gap + t], [w * 0.1, h / 2 + gap + t])];
      if (kind === 'mathEqual') return { path: bars };
      return { path: [...bars, ...poly([w * 0.58, h * 0.1], [w * 0.68, h * 0.1], [w * 0.42, h * 0.9], [w * 0.32, h * 0.9])] };
    }
    case 'gear6':
      return { path: gear(6, w, h), text: [w * 0.25, h * 0.25, w * 0.75, h * 0.75] };
    case 'gear9':
      return { path: gear(9, w, h), text: [w * 0.25, h * 0.25, w * 0.75, h * 0.75] };
    default:
      return null;
  }
}
