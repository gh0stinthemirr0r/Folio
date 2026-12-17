/**
 * Draws SVG as PDF vector graphics. Only drawing elements and their looks are read, so that what comes in cannot
 * do anything but draw: scripts, links, pictures from elsewhere and embedded documents have no meaning here and
 * are passed over. Pictures held in the file itself do draw.
 */
import { PdfDocument } from '../document';
import { N, PdfDict, PdfObject, PdfRef, Str, formatNumber as fmt } from '../objects';
import { newStream } from '../filters';
import { imageXObjectFromFile, imageXObjectFromRaster } from '../images/xobject';
import { blurred, coverage, tinted } from './effects';
import { PathCommand } from './shapes';
import { pagesOf } from '../pages';
import { XmlNode, localName, parseXml, xmlChildren, xmlText } from '../xml';
import { fontsOf } from '../fonts/embed';
import { addFontResource } from '../edit/stamping';
import { hexString } from '../annots/appearance';

type Rgb = [number, number, number];
type Matrix = [number, number, number, number, number, number];

const NAMED: Record<string, string> = {
  black: '000000', white: 'ffffff', red: 'ff0000', green: '008000', blue: '0000ff', yellow: 'ffff00', orange: 'ffa500', purple: '800080', pink: 'ffc0cb', brown: 'a52a2a', gray: '808080', grey: '808080', silver: 'c0c0c0', navy: '000080', teal: '008080', olive: '808000', maroon: '800000', lime: '00ff00', aqua: '00ffff', cyan: '00ffff', fuchsia: 'ff00ff', magenta: 'ff00ff', gold: 'ffd700', coral: 'ff7f50', salmon: 'fa8072', tomato: 'ff6347', crimson: 'dc143c', indigo: '4b0082', violet: 'ee82ee', beige: 'f5f5dc', ivory: 'fffff0', khaki: 'f0e68c', lavender: 'e6e6fa', plum: 'dda0dd', orchid: 'da70d6', tan: 'd2b48c', turquoise: '40e0d0', skyblue: '87ceeb', steelblue: '4682b4', royalblue: '4169e1', dodgerblue: '1e90ff', slategray: '708090', darkgray: 'a9a9a9', lightgray: 'd3d3d3', dimgray: '696969', darkblue: '00008b', lightblue: 'add8e6', darkgreen: '006400', lightgreen: '90ee90', forestgreen: '228b22', seagreen: '2e8b57', darkred: '8b0000', firebrick: 'b22222', chocolate: 'd2691e', sienna: 'a0522d', peru: 'cd853f', wheat: 'f5deb3',
};

function parseColor(value: string | undefined): Rgb | null | undefined {
  if (value === undefined) return undefined;
  const v = value.trim().toLowerCase();
  if (v === 'none' || v === 'transparent') return null;
  if (v === 'currentcolor') return [0, 0, 0];
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(v);
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].replace(/./g, (c) => c + c) : hex[1];
    const n = parseInt(h, 16);
    return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }
  const rgb = /^rgba?\(\s*([\d.]+)(%?)[\s,]+([\d.]+)(%?)[\s,]+([\d.]+)(%?)/.exec(v);
  if (rgb) return [Number(rgb[1]) / (rgb[2] ? 100 : 255), Number(rgb[3]) / (rgb[4] ? 100 : 255), Number(rgb[5]) / (rgb[6] ? 100 : 255)];
  const named = NAMED[v];
  return named ? parseColor(`#${named}`) : undefined;
}

const num = (v: string | undefined, fallback = 0): number => {
  const m = v ? /^-?[\d.]+(?:e[-+]?\d+)?/i.exec(v.trim()) : null;
  return m ? Number(m[0]) : fallback;
};

const multiply = (a: Matrix, b: Matrix): Matrix => [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];

function parseTransform(value: string | undefined): Matrix {
  let m: Matrix = [1, 0, 0, 1, 0, 0];
  if (!value) return m;
  for (const t of value.matchAll(/(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g)) {
    const a = t[2].split(/[\s,]+/).filter(Boolean).map(Number);
    let next: Matrix = [1, 0, 0, 1, 0, 0];
    switch (t[1]) {
      case 'matrix':
        if (a.length === 6) next = a as Matrix;
        break;
      case 'translate':
        next = [1, 0, 0, 1, a[0] ?? 0, a[1] ?? 0];
        break;
      case 'scale':
        next = [a[0] ?? 1, 0, 0, a[1] ?? a[0] ?? 1, 0, 0];
        break;
      case 'rotate': {
        const r = ((a[0] ?? 0) * Math.PI) / 180;
        next = [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0];
        if (a.length === 3) next = multiply(multiply([1, 0, 0, 1, a[1], a[2]], next), [1, 0, 0, 1, -a[1], -a[2]]);
        break;
      }
      case 'skewX':
        next = [1, 0, Math.tan(((a[0] ?? 0) * Math.PI) / 180), 1, 0, 0];
        break;
      default:
        next = [1, Math.tan(((a[0] ?? 0) * Math.PI) / 180), 0, 1, 0, 0];
    }
    m = multiply(m, next);
  }
  return m;
}

/** Path data into PDF operators, with arcs and the shorthand curves spelled out. */
function pathOps(d: string): string {
  const tokens = d.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? [];
  let i = 0;
  let cmd = '';
  let x = 0;
  let y = 0;
  let sx = 0;
  let sy = 0;
  let cx = 0;
  let cy = 0;
  let lastCurve = '';
  let out = '';
  const n = (): number => Number(tokens[i++]);
  const more = (): boolean => i < tokens.length && !/^[a-zA-Z]$/.test(tokens[i]);
  const curve = (x1: number, y1: number, x2: number, y2: number, ex: number, ey: number): void => {
    out += `${fmt(x1)} ${fmt(y1)} ${fmt(x2)} ${fmt(y2)} ${fmt(ex)} ${fmt(ey)} c `;
    cx = x2;
    cy = y2;
    x = ex;
    y = ey;
  };
  const arc = (rx0: number, ry0: number, angle: number, large: number, sweep: number, ex: number, ey: number): void => {
    if (rx0 === 0 || ry0 === 0) {
      out += `${fmt(ex)} ${fmt(ey)} l `;
      x = ex;
      y = ey;
      return;
    }
    let rx = Math.abs(rx0);
    let ry = Math.abs(ry0);
    const phi = (angle * Math.PI) / 180;
    const [cos, sin] = [Math.cos(phi), Math.sin(phi)];
    const dx = (x - ex) / 2;
    const dy = (y - ey) / 2;
    const px = cos * dx + sin * dy;
    const py = -sin * dx + cos * dy;
    const scale = px ** 2 / rx ** 2 + py ** 2 / ry ** 2;
    if (scale > 1) {
      rx *= Math.sqrt(scale);
      ry *= Math.sqrt(scale);
    }
    const factor = Math.sqrt(Math.max(0, (rx ** 2 * ry ** 2 - rx ** 2 * py ** 2 - ry ** 2 * px ** 2) / (rx ** 2 * py ** 2 + ry ** 2 * px ** 2 || 1))) * (large === sweep ? -1 : 1);
    const qx = (factor * (rx * py)) / ry;
    const qy = (factor * -(ry * px)) / rx;
    const centerX = cos * qx - sin * qy + (x + ex) / 2;
    const centerY = sin * qx + cos * qy + (y + ey) / 2;
    const a0 = Math.atan2((py - qy) / ry, (px - qx) / rx);
    let delta = Math.atan2((-py - qy) / ry, (-px - qx) / rx) - a0;
    if (sweep && delta < 0) delta += 2 * Math.PI;
    if (!sweep && delta > 0) delta -= 2 * Math.PI;
    const steps = Math.max(1, Math.ceil(Math.abs(delta) / (Math.PI / 2)));
    const step = delta / steps;
    const k = (4 / 3) * Math.tan(step / 4);
    let a = a0;
    const point = (u: number, v: number): [number, number] => [cos * rx * u - sin * ry * v + centerX, sin * rx * u + cos * ry * v + centerY];
    for (let s = 0; s < steps; s++) {
      const b = a + step;
      const [x1, y1] = point(Math.cos(a) - k * Math.sin(a), Math.sin(a) + k * Math.cos(a));
      const [x2, y2] = point(Math.cos(b) + k * Math.sin(b), Math.sin(b) - k * Math.cos(b));
      const [x3, y3] = s === steps - 1 ? [ex, ey] : point(Math.cos(b), Math.sin(b));
      curve(x1, y1, x2, y2, x3, y3);
      a = b;
    }
  };
  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i])) cmd = tokens[i++];
    else if (!cmd) break;
    const rel = cmd === cmd.toLowerCase();
    const X = (v: number): number => (rel ? x + v : v);
    const Y = (v: number): number => (rel ? y + v : v);
    switch (cmd.toLowerCase()) {
      case 'm':
        x = X(n());
        y = Y(n());
        sx = x;
        sy = y;
        out += `${fmt(x)} ${fmt(y)} m `;
        cmd = rel ? 'l' : 'L';
        lastCurve = '';
        break;
      case 'l':
        x = X(n());
        y = Y(n());
        out += `${fmt(x)} ${fmt(y)} l `;
        lastCurve = '';
        break;
      case 'h':
        x = X(n());
        out += `${fmt(x)} ${fmt(y)} l `;
        lastCurve = '';
        break;
      case 'v':
        y = Y(n());
        out += `${fmt(x)} ${fmt(y)} l `;
        lastCurve = '';
        break;
      case 'c': {
        const [a, b, c, d2, e, f] = [X(n()), Y(n()), X(n()), Y(n()), X(n()), Y(n())];
        curve(a, b, c, d2, e, f);
        lastCurve = 'c';
        break;
      }
      case 's': {
        const [c, d2, e, f] = [X(n()), Y(n()), X(n()), Y(n())];
        const [a, b] = lastCurve === 'c' ? [2 * x - cx, 2 * y - cy] : [x, y];
        curve(a, b, c, d2, e, f);
        lastCurve = 'c';
        break;
      }
      case 'q': {
        const [qx, qy, e, f] = [X(n()), Y(n()), X(n()), Y(n())];
        const [x0, y0] = [x, y];
        curve(x0 + (2 / 3) * (qx - x0), y0 + (2 / 3) * (qy - y0), e + (2 / 3) * (qx - e), f + (2 / 3) * (qy - f), e, f);
        cx = qx;
        cy = qy;
        lastCurve = 'q';
        break;
      }
      case 't': {
        const [e, f] = [X(n()), Y(n())];
        const [qx, qy] = lastCurve === 'q' ? [2 * x - cx, 2 * y - cy] : [x, y];
        const [x0, y0] = [x, y];
        curve(x0 + (2 / 3) * (qx - x0), y0 + (2 / 3) * (qy - y0), e + (2 / 3) * (qx - e), f + (2 / 3) * (qy - f), e, f);
        cx = qx;
        cy = qy;
        lastCurve = 'q';
        break;
      }
      case 'a': {
        const [rx, ry, angle, large, sweep] = [n(), n(), n(), n(), n()];
        arc(rx, ry, angle, large, sweep, X(n()), Y(n()));
        lastCurve = '';
        break;
      }
      case 'z':
        out += 'h ';
        x = sx;
        y = sy;
        lastCurve = '';
        // Z takes no numbers, so anything after it starts a command of its own.
        if (more()) cmd = '';
        break;
      default:
        // A command this does not know takes its numbers with it.
        while (more()) i++;
    }
    if (Number.isNaN(x) || Number.isNaN(y)) return '';
  }
  return out.trim();
}

interface Look {
  fill: Rgb | null | string;
  stroke: Rgb | null | string;
  width: number;
  fillAlpha: number;
  strokeAlpha: number;
  size: number;
  family: string;
  bold: boolean;
  italic: boolean;
  anchor: string;
  cap: string;
  join: string;
  dash: string;
  evenOdd: boolean;
  markerStart: string;
  markerMid: string;
  markerEnd: string;
  /** A filter from a group, which its shapes take on one by one. */
  filter: string;
}

const BASE: Look = { fill: [0, 0, 0], stroke: null, width: 1, fillAlpha: 1, strokeAlpha: 1, size: 16, family: 'Helvetica', bold: false, italic: false, anchor: 'start', cap: 'butt', join: 'miter', dash: '', evenOdd: false, markerStart: '', markerMid: '', markerEnd: '', filter: '' };

type Box = { x: number; y: number; w: number; h: number };

interface CssRule {
  /** Each compound of a selector list: tag, id and classes. */
  selector: { tag?: string; id?: string; classes: string[] };
  specificity: number;
  order: number;
  values: Map<string, string>;
}

const urlOf = (v: string | undefined): string | null => (v ? /url\(\s*['"]?#([^)'"\s]+)['"]?\s*\)/.exec(v)?.[1] ?? null : null);

function parseStyleSheet(text: string, start: number): CssRule[] {
  const rules: CssRule[] = [];
  let order = start;
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of clean.matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
    const values = new Map<string, string>();
    for (const part of m[2].split(';')) {
      const at = part.indexOf(':');
      if (at > 0) values.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).replace(/!important/i, '').trim());
    }
    for (const raw of m[1].split(',')) {
      // Of a chain of selectors, the last says what it applies to, which is near enough for what drawings use.
      const last = raw.trim().split(/[\s>+~]+/).pop() ?? '';
      if (!last || /[:[]/.test(last)) continue;
      const tag = /^[a-zA-Z][\w-]*/.exec(last)?.[0];
      const id = /#([\w-]+)/.exec(last)?.[1];
      const classes = [...last.matchAll(/\.([\w-]+)/g)].map((c) => c[1]);
      if (!tag && !id && !classes.length && last !== '*') continue;
      rules.push({ selector: { tag: tag?.toLowerCase(), id, classes }, specificity: (id ? 100 : 0) + classes.length * 10 + (tag ? 1 : 0), order: order++, values });
    }
  }
  return rules;
}

/** The points of a path's operators, with what they join: for markers, and for moving a path by a matrix. */
function readOps(path: string): Array<{ op: string; pts: number[] }> {
  const out: Array<{ op: string; pts: number[] }> = [];
  let pending: number[] = [];
  for (const token of path.split(/\s+/).filter(Boolean)) {
    if (/^[a-zA-Z*]+$/.test(token)) {
      out.push({ op: token, pts: pending });
      pending = [];
    } else pending.push(Number(token));
  }
  return out;
}

function movedOps(path: string, m: Matrix): string {
  let out = '';
  const at = (x: number, y: number): string => `${fmt(m[0] * x + m[2] * y + m[4])} ${fmt(m[1] * x + m[3] * y + m[5])}`;
  for (const { op, pts } of readOps(path)) {
    if (op === 're') {
      const [x, y, w, h] = pts;
      out += `${at(x, y)} m ${at(x + w, y)} l ${at(x + w, y + h)} l ${at(x, y + h)} l h `;
    } else {
      for (let i = 0; i + 1 < pts.length; i += 2) out += `${at(pts[i], pts[i + 1])} `;
      out += `${op} `;
    }
  }
  return out.trim();
}

function pathCommands(path: string, box: Box): PathCommand[] {
  const out: PathCommand[] = [];
  for (const { op, pts } of readOps(path)) {
    const p = (i: number): number => pts[i] - (i % 2 ? box.y : box.x);
    if (op === 'm') out.push(['M', p(0), p(1)]);
    else if (op === 'l') out.push(['L', p(0), p(1)]);
    else if (op === 'c') out.push(['C', p(0), p(1), p(2), p(3), p(4), p(5)]);
    else if (op === 'h') out.push(['Z']);
    else if (op === 're') {
      const [x, y, w, h] = [pts[0] - box.x, pts[1] - box.y, pts[2], pts[3]];
      out.push(['M', x, y], ['L', x + w, y], ['L', x + w, y + h], ['L', x, y + h], ['Z']);
    }
  }
  return out;
}

/** Where a path's markers go: each point it stops at, and which way it is heading in and out of there. */
function vertices(path: string): Array<{ x: number; y: number; into: number | null; outOf: number | null }> {
  const out: Array<{ x: number; y: number; into: number | null; outOf: number | null }> = [];
  let [cx, cy] = [0, 0];
  let [sx, sy] = [0, 0];
  const heading = (ax: number, ay: number, bx: number, by: number): number | null => (ax === bx && ay === by ? null : Math.atan2(by - ay, bx - ax));
  const reach = (x: number, y: number, leaving: number | null, arriving: number | null): void => {
    const last = out[out.length - 1];
    if (last) last.outOf = leaving;
    out.push({ x, y, into: arriving, outOf: null });
    cx = x;
    cy = y;
  };
  for (const { op, pts } of readOps(path)) {
    if (op === 'm') {
      out.push({ x: pts[0], y: pts[1], into: null, outOf: null });
      [cx, cy] = [pts[0], pts[1]];
      [sx, sy] = [cx, cy];
    } else if (op === 'l') {
      const d = heading(cx, cy, pts[0], pts[1]);
      reach(pts[0], pts[1], d, d);
    } else if (op === 'c') {
      const first = heading(cx, cy, pts[0], pts[1]) ?? heading(cx, cy, pts[2], pts[3]) ?? heading(cx, cy, pts[4], pts[5]);
      const end = heading(pts[2], pts[3], pts[4], pts[5]) ?? heading(pts[0], pts[1], pts[4], pts[5]) ?? heading(cx, cy, pts[4], pts[5]);
      reach(pts[4], pts[5], first, end);
    } else if (op === 'h') {
      const d = heading(cx, cy, sx, sy);
      reach(sx, sy, d, d);
    }
  }
  return out;
}

class SvgDrawing {
  private gradients = new Map<string, XmlNode>();
  private ids = new Map<string, XmlNode>();
  private rules: CssRule[] = [];
  /** From the coordinates in force to those of the page, which patterns have to be given. */
  private ctm: Matrix = [1, 0, 0, 1, 0, 0];
  /** What is being drawn inside itself would never end. */
  private active = new Set<string>();

  constructor(
    private readonly doc: PdfDocument,
    private readonly page: PdfDict,
  ) {}

  private attr(n: XmlNode, name: string): string | undefined {
    const inline = n.attrs.style ? new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`).exec(n.attrs.style)?.[1]?.trim() : undefined;
    if (inline !== undefined) return inline;
    if (this.rules.length) {
      const tag = localName(n.name).toLowerCase();
      const classes = (n.attrs.class ?? '').split(/\s+/);
      let best: CssRule | null = null;
      for (const r of this.rules) {
        const v = r.values.get(name);
        if (v === undefined) continue;
        const s = r.selector;
        if ((s.tag && s.tag !== tag) || (s.id && s.id !== n.attrs.id) || s.classes.some((c) => !classes.includes(c))) continue;
        if (!best || r.specificity > best.specificity || (r.specificity === best.specificity && r.order > best.order)) best = r;
      }
      if (best) return best.values.get(name);
    }
    return n.attrs[name];
  }

  private look(n: XmlNode, parent: Look): Look {
    const out = { ...parent };
    const paint = (name: 'fill' | 'stroke'): void => {
      const v = this.attr(n, name);
      if (v === undefined) return;
      const url = urlOf(v);
      if (url) {
        out[name] = url;
        return;
      }
      const c = parseColor(v);
      if (c !== undefined) out[name] = c;
    };
    paint('fill');
    paint('stroke');
    const opacity = this.attr(n, 'opacity');
    if (opacity !== undefined) {
      out.fillAlpha *= num(opacity, 1);
      out.strokeAlpha *= num(opacity, 1);
    }
    const fo = this.attr(n, 'fill-opacity');
    if (fo !== undefined) out.fillAlpha = parent.fillAlpha * num(fo, 1);
    const so = this.attr(n, 'stroke-opacity');
    if (so !== undefined) out.strokeAlpha = parent.strokeAlpha * num(so, 1);
    const sw = this.attr(n, 'stroke-width');
    if (sw !== undefined) out.width = num(sw, 1);
    const fs = this.attr(n, 'font-size');
    if (fs !== undefined) out.size = num(fs, out.size);
    const family = this.attr(n, 'font-family');
    if (family !== undefined) out.family = family.split(',')[0].replace(/['"]/g, '').trim() || out.family;
    const weight = this.attr(n, 'font-weight');
    if (weight !== undefined) out.bold = weight === 'bold' || Number(weight) >= 600;
    const style = this.attr(n, 'font-style');
    if (style !== undefined) out.italic = style === 'italic' || style === 'oblique';
    const anchor = this.attr(n, 'text-anchor');
    if (anchor !== undefined) out.anchor = anchor;
    const cap = this.attr(n, 'stroke-linecap');
    if (cap !== undefined) out.cap = cap;
    const join = this.attr(n, 'stroke-linejoin');
    if (join !== undefined) out.join = join;
    const dash = this.attr(n, 'stroke-dasharray');
    if (dash !== undefined) out.dash = dash === 'none' ? '' : `[${dash.split(/[\s,]+/).filter(Boolean).map((v) => fmt(num(v))).join(' ')}] 0 d `;
    const rule = this.attr(n, 'fill-rule');
    if (rule !== undefined) out.evenOdd = rule === 'evenodd';
    const marker = this.attr(n, 'marker');
    if (marker !== undefined) out.markerStart = out.markerMid = out.markerEnd = urlOf(marker) ?? '';
    const ms = this.attr(n, 'marker-start');
    if (ms !== undefined) out.markerStart = urlOf(ms) ?? '';
    const mm = this.attr(n, 'marker-mid');
    if (mm !== undefined) out.markerMid = urlOf(mm) ?? '';
    const me = this.attr(n, 'marker-end');
    if (me !== undefined) out.markerEnd = urlOf(me) ?? '';
    return out;
  }

  private addResource(kind: string, value: PdfDict | PdfRef | PdfObject, key?: string): string {
    const res = pagesOf(this.doc).resources(this.page);
    let d = this.doc.dictOf(res.get(kind));
    if (!d) {
      d = new PdfDict();
      res.set(kind, d);
    }
    let name = key ?? `FolioSvg${d.size}`;
    if (!key) for (let i = d.size; d.has(name); i++) name = `FolioSvg${i}`;
    if (!d.has(name)) d.set(name, value);
    return name;
  }

  private alpha(value: number, stroke: boolean): string {
    if (value >= 0.999) return '';
    return `/${this.addResource('ExtGState', new PdfDict(stroke ? { CA: value } : { ca: value }), `FolioSvgA${Math.round(value * 1000)}${stroke ? 's' : 'f'}`)} gs `;
  }

  /** A gradient's attribute, from itself or from the gradient it points to. */
  private gradientAttr(node: XmlNode, name: string, depth = 0): string | undefined {
    if (node.attrs[name] !== undefined || depth > 8) return node.attrs[name];
    const link = (node.attrs.href ?? node.attrs['xlink:href'])?.replace(/^#/, '');
    const next = link ? this.gradients.get(link) : undefined;
    return next ? this.gradientAttr(next, name, depth + 1) : undefined;
  }

  private gradientStops(node: XmlNode, depth = 0): XmlNode[] {
    const own = xmlChildren(node, 'stop');
    if (own.length || depth > 8) return own;
    const link = (node.attrs.href ?? node.attrs['xlink:href'])?.replace(/^#/, '');
    const next = link ? this.gradients.get(link) : undefined;
    return next ? this.gradientStops(next, depth + 1) : [];
  }

  /** Functions for a gradient's colors, and for its opacity when that varies. */
  private gradientOf(id: string): { color: PdfRef; opacity: PdfRef | null; flat: number } | null {
    const g = this.gradients.get(id);
    if (!g) return null;
    const stops = this.gradientStops(g).map((s) => {
      const fromOffset = /%/.test(s.attrs.offset ?? '') ? num(s.attrs.offset) / 100 : num(s.attrs.offset);
      return { at: Math.min(1, Math.max(0, fromOffset)), c: parseColor(this.attr(s, 'stop-color')) ?? [0, 0, 0], a: num(this.attr(s, 'stop-opacity'), 1) };
    });
    if (stops.length < 1) return null;
    if (stops.length === 1) stops.push({ ...stops[0] });
    if (stops[0].at > 0) stops.unshift({ ...stops[0], at: 0 });
    if (stops[stops.length - 1].at < 1) stops.push({ ...stops[stops.length - 1], at: 1 });
    const build = (value: (s: (typeof stops)[number]) => number[]): PdfRef => {
      const pieces: PdfDict[] = [];
      const bounds: number[] = [];
      const encode: number[] = [];
      for (let i = 0; i + 1 < stops.length; i++) {
        pieces.push(new PdfDict({ FunctionType: 2, Domain: [0, 1], N: 1, C0: value(stops[i]), C1: value(stops[i + 1]) }));
        encode.push(0, 1);
        if (i + 2 < stops.length) bounds.push(Math.max(stops[i + 1].at, 0.0001));
      }
      return this.doc.alloc(pieces.length === 1 ? pieces[0] : new PdfDict({ FunctionType: 3, Domain: [0, 1], Functions: pieces, Bounds: bounds, Encode: encode }));
    };
    const varies = stops.some((s) => s.a !== stops[0].a);
    return { color: build((s) => s.c as number[]), opacity: varies ? build((s) => [s.a]) : null, flat: stops[0].a };
  }

  /** Where a gradient lies, in the coordinates in force. */
  private gradientPlace(node: XmlNode, box: Box | null): { kind: 2 | 3; coords: number[]; transform: Matrix } {
    const userSpace = this.gradientAttr(node, 'gradientUnits') === 'userSpaceOnUse';
    const pct = (v: string | undefined, d: number): number => (v === undefined ? d : /%/.test(v) ? num(v) / 100 : num(v));
    const b = box ?? { x: 0, y: 0, w: 1, h: 1 };
    const X = (v: number): number => (userSpace ? v : b.x + v * b.w);
    const Y = (v: number): number => (userSpace ? v : b.y + v * b.h);
    const radial = localName(node.name) === 'radialGradient';
    const a = (name: string, d: number): number => pct(this.gradientAttr(node, name), d);
    const transform = parseTransform(this.gradientAttr(node, 'gradientTransform'));
    if (radial) {
      const [cx, cy] = [a('cx', 0.5), a('cy', 0.5)];
      const r = a('r', 0.5) * (userSpace ? 1 : Math.max(b.w, b.h));
      return { kind: 3, coords: [X(a('fx', cx)), Y(a('fy', cy)), 0, X(cx), Y(cy), r], transform };
    }
    return { kind: 2, coords: [X(a('x1', 0)), Y(a('y1', 0)), X(a('x2', 1)), Y(a('y2', 0))], transform };
  }

  /** What a pattern element makes, placed for the shape that uses it. */
  private patternOf(id: string, box: Box | null): string | null {
    const node = this.ids.get(id);
    if (!node || this.active.has(id)) return null;
    const units = node.attrs.patternUnits !== 'userSpaceOnUse';
    const content = node.attrs.patternContentUnits === 'objectBoundingBox';
    const b = box ?? { x: 0, y: 0, w: 1, h: 1 };
    const part = (v: string | undefined, whole: number, from: number): number => {
      const value = v === undefined ? 0 : /%/.test(v) ? num(v) / 100 : num(v);
      return units ? from + value * whole : value;
    };
    const size = (v: string | undefined, whole: number): number => {
      const value = v === undefined ? 0 : /%/.test(v) ? num(v) / 100 : num(v);
      return units ? value * whole : value;
    };
    const x = part(node.attrs.x, b.w, b.x);
    const y = part(node.attrs.y, b.h, b.y);
    const w = size(node.attrs.width, b.w);
    const h = size(node.attrs.height, b.h);
    if (w <= 0 || h <= 0) return null;
    const placed = multiply(multiply(this.ctm, parseTransform(node.attrs.patternTransform)), [1, 0, 0, 1, x, y]);
    const savedCtm = this.ctm;
    this.active.add(id);
    let head = '';
    let inner = placed;
    const view = (node.attrs.viewBox ?? '').split(/[\s,]+/).filter(Boolean).map(Number);
    if (view.length === 4 && view[2] > 0 && view[3] > 0) {
      const k = Math.min(w / view[2], h / view[3]);
      const m: Matrix = [k, 0, 0, k, (w - view[2] * k) / 2 - view[0] * k, (h - view[3] * k) / 2 - view[1] * k];
      head = `${m.map(fmt).join(' ')} cm\n`;
      inner = multiply(placed, m);
    } else if (content) {
      head = `${fmt(b.w)} 0 0 ${fmt(b.h)} 0 0 cm\n`;
      inner = multiply(placed, [b.w, 0, 0, b.h, 0, 0]);
    }
    this.ctm = inner;
    let body = '';
    for (const c of xmlChildren(node)) body += this.element(c, BASE, 8);
    this.ctm = savedCtm;
    this.active.delete(id);
    const resources = pagesOf(this.doc).resources(this.page);
    const dict = new PdfDict({ Type: N('Pattern'), PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, w, h], XStep: w, YStep: h, Matrix: placed as number[], Resources: resources });
    return this.addResource('Pattern', this.doc.alloc(newStream(new TextEncoder().encode(head + body), dict)));
  }

  /** Paint for a path, with gradients drawn through a clip so that they scale with it. */
  private paintPath(path: string, look: Look, box: Box | null): string {
    if (!path) return '';
    let out = '';
    const close = look.evenOdd ? 'f*' : 'f';
    if (typeof look.fill === 'string') {
      const node = this.gradients.get(look.fill);
      const fn = node ? this.gradientOf(look.fill) : null;
      if (fn && node) {
        const place = this.gradientPlace(node, box);
        const shading = this.doc.alloc(new PdfDict({ ShadingType: place.kind, ColorSpace: N('DeviceRGB'), Coords: place.coords, Function: fn.color, Extend: [true, true] }));
        let state = this.alpha(look.fillAlpha * fn.flat, false);
        if (fn.opacity) state += this.gradientMask(place, fn.opacity);
        const moved = place.transform.some((v, i) => v !== [1, 0, 0, 1, 0, 0][i]) ? `${place.transform.map(fmt).join(' ')} cm ` : '';
        out += `q ${state}${path} W${look.evenOdd ? '*' : ''} n ${moved}/${this.addResource('Shading', shading)} sh Q\n`;
      } else {
        const pattern = this.patternOf(look.fill, box);
        if (pattern) out += `q ${this.alpha(look.fillAlpha, false)}/Pattern cs /${pattern} scn ${path} ${close} Q\n`;
      }
    } else if (look.fill) out += `q ${this.alpha(look.fillAlpha, false)}${look.fill.map(fmt).join(' ')} rg ${path} ${close} Q\n`;
    if (look.stroke && look.width > 0) {
      const cap = look.cap === 'round' ? 1 : look.cap === 'square' ? 2 : 0;
      const join = look.join === 'round' ? 1 : look.join === 'bevel' ? 2 : 0;
      let color = '';
      if (typeof look.stroke === 'string') {
        const node = this.gradients.get(look.stroke);
        const fn = node ? this.gradientOf(look.stroke) : null;
        if (fn && node) {
          const place = this.gradientPlace(node, box);
          const shading = new PdfDict({ ShadingType: place.kind, ColorSpace: N('DeviceRGB'), Coords: place.coords, Function: fn.color, Extend: [true, true] });
          const pattern = this.addResource('Pattern', this.doc.alloc(new PdfDict({ Type: N('Pattern'), PatternType: 2, Shading: shading, Matrix: multiply(this.ctm, place.transform) as number[] })));
          color = `/Pattern CS /${pattern} SCN`;
        } else {
          const pattern = this.patternOf(look.stroke, box);
          if (pattern) color = `/Pattern CS /${pattern} SCN`;
        }
      } else color = `${look.stroke.map(fmt).join(' ')} RG`;
      if (color) out += `q ${this.alpha(look.strokeAlpha, true)}${color} ${fmt(look.width)} w ${cap} J ${join} j ${look.dash}${path} S Q\n`;
    }
    return out;
  }

  /** A state that fades by a gradient's opacity. */
  private gradientMask(place: { kind: 2 | 3; coords: number[]; transform: Matrix }, opacity: PdfRef): string {
    const shading = new PdfDict({ ShadingType: place.kind, ColorSpace: N('DeviceGray'), Coords: place.coords, Function: opacity, Extend: [true, true] });
    const form = new PdfDict({ Type: N('XObject'), Subtype: N('Form'), BBox: [-32000, -32000, 32000, 32000], Group: new PdfDict({ S: N('Transparency'), CS: N('DeviceGray') }), Resources: new PdfDict({ Shading: new PdfDict({ S0: shading }) }) });
    const ref = this.doc.alloc(newStream(new TextEncoder().encode(`${place.transform.map(fmt).join(' ')} cm /S0 sh`), form));
    return `/${this.addResource('ExtGState', new PdfDict({ SMask: new PdfDict({ Type: N('Mask'), S: N('Luminosity'), G: ref }) }))} gs `;
  }

  private collect(n: XmlNode): void {
    for (const c of xmlChildren(n)) {
      const name = localName(c.name);
      if (c.attrs.id) this.ids.set(c.attrs.id, c);
      if ((name === 'linearGradient' || name === 'radialGradient') && c.attrs.id) this.gradients.set(c.attrs.id, c);
      if (name === 'style') this.rules.push(...parseStyleSheet(xmlText(c), this.rules.length));
      this.collect(c);
    }
  }

  /** A shape's outline and extent. */
  private geometry(n: XmlNode): { path: string; box: Box | null } | null {
    const name = localName(n.name);
    const k = (v: string | undefined): number => num(v);
    switch (name) {
      case 'rect': {
        const [x, y, w, h] = [k(n.attrs.x), k(n.attrs.y), k(n.attrs.width), k(n.attrs.height)];
        if (w <= 0 || h <= 0) return null;
        const rx = Math.min(w / 2, n.attrs.rx !== undefined ? k(n.attrs.rx) : k(n.attrs.ry));
        const ry = Math.min(h / 2, n.attrs.ry !== undefined ? k(n.attrs.ry) : rx);
        const path = rx > 0 || ry > 0 ? pathOps(`M${x + rx} ${y}H${x + w - rx}A${rx} ${ry} 0 0 1 ${x + w} ${y + ry}V${y + h - ry}A${rx} ${ry} 0 0 1 ${x + w - rx} ${y + h}H${x + rx}A${rx} ${ry} 0 0 1 ${x} ${y + h - ry}V${y + ry}A${rx} ${ry} 0 0 1 ${x + rx} ${y}Z`) : `${fmt(x)} ${fmt(y)} ${fmt(w)} ${fmt(h)} re`;
        return { path, box: { x, y, w, h } };
      }
      case 'circle':
      case 'ellipse': {
        const rx = name === 'circle' ? k(n.attrs.r) : k(n.attrs.rx);
        const ry = name === 'circle' ? k(n.attrs.r) : k(n.attrs.ry);
        const [cx, cy] = [k(n.attrs.cx), k(n.attrs.cy)];
        if (rx <= 0 || ry <= 0) return null;
        return { path: pathOps(`M${cx + rx} ${cy}A${rx} ${ry} 0 1 1 ${cx - rx} ${cy}A${rx} ${ry} 0 1 1 ${cx + rx} ${cy}Z`), box: { x: cx - rx, y: cy - ry, w: rx * 2, h: ry * 2 } };
      }
      case 'line':
        return { path: `${fmt(k(n.attrs.x1))} ${fmt(k(n.attrs.y1))} m ${fmt(k(n.attrs.x2))} ${fmt(k(n.attrs.y2))} l`, box: null };
      case 'polyline':
      case 'polygon': {
        const pts = (n.attrs.points ?? '').split(/[\s,]+/).filter(Boolean).map(Number);
        if (pts.length < 4) return null;
        let path = '';
        let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
        for (let i = 0; i + 1 < pts.length; i += 2) {
          path += `${fmt(pts[i])} ${fmt(pts[i + 1])} ${i ? 'l' : 'm'} `;
          x0 = Math.min(x0, pts[i]);
          x1 = Math.max(x1, pts[i]);
          y0 = Math.min(y0, pts[i + 1]);
          y1 = Math.max(y1, pts[i + 1]);
        }
        if (name === 'polygon') path += 'h';
        return { path: path.trim(), box: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } };
      }
      case 'path': {
        const path = pathOps(n.attrs.d ?? '');
        if (!path) return null;
        // The extent goes by every point of the path, control points too, which is what a box for a gradient needs here.
        let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
        for (const { pts } of readOps(path)) {
          for (let i = 0; i + 1 < pts.length; i += 2) {
            x0 = Math.min(x0, pts[i]);
            x1 = Math.max(x1, pts[i]);
            y0 = Math.min(y0, pts[i + 1]);
            y1 = Math.max(y1, pts[i + 1]);
          }
        }
        return { path, box: x0 === Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } };
      }
      default:
        return null;
    }
  }

  /** The clip a clipPath element makes, ready to draw through. */
  private clipOf(id: string, box: Box | null): string {
    const node = this.ids.get(id);
    if (!node || localName(node.name) !== 'clipPath') return '';
    let paths = '';
    let evenOdd = false;
    const units = node.attrs.clipPathUnits === 'objectBoundingBox' && box ? ([box.w, 0, 0, box.h, box.x, box.y] as Matrix) : null;
    const add = (c: XmlNode, outer: Matrix): void => {
      const name = localName(c.name);
      if (name === 'use') {
        const target = this.ids.get((c.attrs.href ?? c.attrs['xlink:href'] ?? '').replace(/^#/, ''));
        if (target) add(target, multiply(multiply(outer, parseTransform(c.attrs.transform)), [1, 0, 0, 1, num(c.attrs.x), num(c.attrs.y)]));
        return;
      }
      const g = this.geometry(c);
      if (!g) return;
      if (this.attr(c, 'clip-rule') === 'evenodd') evenOdd = true;
      paths += `${movedOps(g.path, multiply(outer, parseTransform(c.attrs.transform)))} `;
    };
    const start: Matrix = multiply(units ?? [1, 0, 0, 1, 0, 0], parseTransform(node.attrs.transform));
    for (const c of xmlChildren(node)) add(c, start);
    // A clip with nothing in it hides everything, by the standard.
    return `${paths || '0 0 0 0 re '}W${evenOdd ? '*' : ''} n\n`;
  }

  /** A state that shows only what a mask element's light parts allow. */
  private maskOf(id: string, box: Box | null): string {
    const node = this.ids.get(id);
    if (!node || localName(node.name) !== 'mask' || this.active.has(id)) return '';
    this.active.add(id);
    let body = '';
    const saved = this.ctm;
    if (node.attrs.maskContentUnits === 'objectBoundingBox' && box) body += `${fmt(box.w)} 0 0 ${fmt(box.h)} ${fmt(box.x)} ${fmt(box.y)} cm\n`;
    for (const c of xmlChildren(node)) body += this.element(c, BASE, 8);
    this.ctm = saved;
    this.active.delete(id);
    const form = new PdfDict({ Type: N('XObject'), Subtype: N('Form'), BBox: [-32000, -32000, 32000, 32000], Group: new PdfDict({ S: N('Transparency'), CS: N('DeviceRGB') }), Resources: pagesOf(this.doc).resources(this.page) });
    const ref = this.doc.alloc(newStream(new TextEncoder().encode(body), form));
    return `/${this.addResource('ExtGState', new PdfDict({ SMask: new PdfDict({ Type: N('Mask'), S: N('Luminosity'), G: ref }) }))} gs\n`;
  }

  /** Draws a marker at the points of a path it is set for. */
  private markers(path: string, look: Look, depth: number): string {
    if (!look.markerStart && !look.markerMid && !look.markerEnd) return '';
    const points = vertices(path);
    if (!points.length) return '';
    let out = '';
    points.forEach((p, i) => {
      const id = i === 0 ? look.markerStart : i === points.length - 1 ? look.markerEnd : look.markerMid;
      const node = id ? this.ids.get(id) : undefined;
      if (!node || localName(node.name) !== 'marker' || this.active.has(id)) return;
      const into = p.into ?? p.outOf ?? 0;
      const outOf = p.outOf ?? p.into ?? 0;
      let angle = 0;
      const orient = node.attrs.orient ?? '0';
      if (orient === 'auto' || orient === 'auto-start-reverse') {
        // Where a line turns, a marker takes the direction halfway between its two parts.
        angle = i === 0 || i === points.length - 1 ? (i === 0 ? outOf : into) : Math.atan2(Math.sin(into) + Math.sin(outOf), Math.cos(into) + Math.cos(outOf));
        if (orient === 'auto-start-reverse' && i === 0) angle += Math.PI;
      } else angle = (num(orient) * Math.PI) / 180;
      const unit = node.attrs.markerUnits === 'userSpaceOnUse' ? 1 : look.width;
      const w = num(node.attrs.markerWidth, 3);
      const h = num(node.attrs.markerHeight, 3);
      const view = (node.attrs.viewBox ?? '').split(/[\s,]+/).filter(Boolean).map(Number);
      const sx = view.length === 4 && view[2] > 0 ? w / view[2] : 1;
      const sy = view.length === 4 && view[3] > 0 ? h / view[3] : 1;
      const k = Math.min(sx, sy);
      const [c, s] = [Math.cos(angle), Math.sin(angle)];
      let m: Matrix = [c * unit, s * unit, -s * unit, c * unit, p.x, p.y];
      m = multiply(m, [k, 0, 0, k, -num(node.attrs.refX) * k, -num(node.attrs.refY) * k]);
      const saved = this.ctm;
      this.ctm = multiply(saved, m);
      this.active.add(id);
      let body = '';
      for (const child of xmlChildren(node)) body += this.element(child, BASE, depth + 1);
      this.active.delete(id);
      this.ctm = saved;
      if (body) out += `q ${m.map(fmt).join(' ')} cm\n${body}Q\n`;
    });
    return out;
  }

  /** An image in the file itself. A picture from elsewhere is not fetched. */
  private image(n: XmlNode): string {
    const href = n.attrs.href ?? n.attrs['xlink:href'] ?? '';
    const m = /^data:image\/(png|jpeg|jpg)[^,]*;base64,([\s\S]+)$/i.exec(href.trim());
    if (!m) return '';
    let bytes: Uint8Array;
    try {
      bytes = Uint8Array.from(atob(m[2].replace(/\s+/g, '')), (c) => c.charCodeAt(0));
    } catch {
      return '';
    }
    const made = imageXObjectFromFile(this.doc, bytes);
    const [x, y] = [num(n.attrs.x), num(n.attrs.y)];
    const w = n.attrs.width !== undefined ? num(n.attrs.width) : made.width;
    const h = n.attrs.height !== undefined ? num(n.attrs.height) : made.height;
    if (w <= 0 || h <= 0) return '';
    const name = this.addResource('XObject', made.ref);
    const ratio = n.attrs.preserveAspectRatio ?? 'xMidYMid meet';
    let [dx, dy, dw, dh] = [x, y, w, h];
    if (!/none/.test(ratio)) {
      const k = /slice/.test(ratio) ? Math.max(w / made.width, h / made.height) : Math.min(w / made.width, h / made.height);
      dw = made.width * k;
      dh = made.height * k;
      dx = x + (/xMin/.test(ratio) ? 0 : /xMax/.test(ratio) ? w - dw : (w - dw) / 2);
      dy = y + (/YMin/.test(ratio) ? 0 : /YMax/.test(ratio) ? h - dh : (h - dh) / 2);
    }
    // The page's coordinates are flipped here, and pictures should not be.
    return `q ${fmt(x)} ${fmt(y)} ${fmt(w)} ${fmt(h)} re W n ${fmt(dw)} 0 0 ${fmt(-dh)} ${fmt(dx)} ${fmt(dy + dh)} cm /${name} Do Q\n`;
  }

  /** What a filter does to a shape, as far as blurs and shadows go. */
  private filtered(path: string, box: Box | null, look: Look, id: string): { before: string; hide: boolean } {
    const node = this.ids.get(id);
    if (!node || !box || localName(node.name) !== 'filter') return { before: '', hide: false };
    const steps = xmlChildren(node);
    const by = (name: string): XmlNode | undefined => steps.find((s) => localName(s.name) === name);
    const stdDev = (s: XmlNode | undefined): number => num(s?.attrs.stdDeviation?.split(/[\s,]+/)[0]);
    const color = typeof look.fill === 'string' || !look.fill ? ([0, 0, 0] as Rgb) : look.fill;
    const place = (sigma: number, dx: number, dy: number, rgb: Rgb, alpha: number): string => {
      const margin = Math.ceil(sigma * 3 + 2);
      const stroke = look.stroke && look.width > 0 ? look.width : undefined;
      let mask = coverage(pathCommands(path, box), { width: box.w, height: box.h, margin, fill: !!look.fill, stroke });
      if (sigma > 0) mask = blurred(mask, sigma);
      const raster = tinted(mask, rgb, (v) => v * alpha);
      const name = this.addResource('XObject', imageXObjectFromRaster(this.doc, raster));
      const W = mask.width / mask.scale;
      const H = mask.height / mask.scale;
      return `q ${fmt(W)} 0 0 ${fmt(-H)} ${fmt(box.x + mask.x0 + dx)} ${fmt(box.y + mask.y0 + dy + H)} cm /${name} Do Q\n`;
    };
    const shadow = by('feDropShadow');
    if (shadow) {
      const rgb = parseColor(this.attr(shadow, 'flood-color')) ?? [0, 0, 0];
      return { before: place(stdDev(shadow), num(shadow.attrs.dx, 2), num(shadow.attrs.dy, 2), rgb, num(this.attr(shadow, 'flood-opacity'), 1)), hide: false };
    }
    const blur = by('feGaussianBlur');
    const offset = by('feOffset');
    const flood = by('feFlood');
    const merged = !!by('feMerge') || steps.some((s) => localName(s.name) === 'feBlend' && s.attrs.in === 'SourceGraphic') || steps.some((s) => localName(s.name) === 'feComposite');
    if (blur && (blur.attrs.in === 'SourceAlpha' || offset) && merged) {
      const rgb = flood ? parseColor(this.attr(flood, 'flood-color')) ?? [0, 0, 0] : [0, 0, 0] as Rgb;
      return { before: place(stdDev(blur), num(offset?.attrs.dx), num(offset?.attrs.dy), rgb, flood ? num(this.attr(flood, 'flood-opacity'), 1) : 1), hide: false };
    }
    if (blur) return { before: place(stdDev(blur), num(offset?.attrs.dx), num(offset?.attrs.dy), color, look.fillAlpha), hide: true };
    if (offset) return { before: place(0, num(offset.attrs.dx), num(offset.attrs.dy), color, look.fillAlpha), hide: true };
    return { before: '', hide: false };
  }

  private shape(n: XmlNode, look: Look, depth: number): { body: string; box: Box | null } {
    const g = this.geometry(n);
    if (!g) return { body: '', box: null };
    const usable = localName(n.name) === 'line' ? { ...look, fill: null } : look;
    const filter = urlOf(this.attr(n, 'filter')) ?? look.filter;
    const effect = filter ? this.filtered(g.path, g.box, usable, filter) : { before: '', hide: false };
    const painted = effect.hide ? '' : this.paintPath(g.path, usable, g.box);
    return { body: effect.before + painted + this.markers(g.path, look, depth), box: g.box };
  }

  private element(n: XmlNode, parent: Look, depth: number): string {
    if (depth > 64) return '';
    const name = localName(n.name);
    const look = this.look(n, parent);
    if (this.attr(n, 'display') === 'none' || this.attr(n, 'visibility') === 'hidden') return '';
    const matrix = parseTransform(n.attrs.transform);
    const hasMatrix = matrix.some((v, i) => v !== [1, 0, 0, 1, 0, 0][i]);
    const saved = this.ctm;
    this.ctm = multiply(saved, matrix);
    let body = '';
    let box: Box | null = null;
    const groupFilter = urlOf(this.attr(n, 'filter'));
    switch (name) {
      case 'svg':
      case 'g':
      case 'a':
      case 'switch': {
        const inner = groupFilter ? { ...look, filter: groupFilter } : look;
        let view = '';
        const saved2 = this.ctm;
        if (name === 'svg' && depth > 0) {
          const m = this.viewMatrix(n, num(n.attrs.width), num(n.attrs.height), num(n.attrs.x), num(n.attrs.y));
          view = `${m.map(fmt).join(' ')} cm\n`;
          this.ctm = multiply(this.ctm, m);
        }
        for (const c of xmlChildren(n)) body += this.element(c, inner, depth + 1);
        this.ctm = saved2;
        if (view && body) body = `q ${view}${body}Q\n`;
        break;
      }
      case 'use': {
        const id = (n.attrs.href ?? n.attrs['xlink:href'] ?? '').replace(/^#/, '');
        const target = this.ids.get(id);
        if (!target || this.active.has(id)) break;
        const [x, y] = [num(n.attrs.x), num(n.attrs.y)];
        let m: Matrix = [1, 0, 0, 1, x, y];
        const kind = localName(target.name);
        this.active.add(id);
        const saved2 = this.ctm;
        if (kind === 'symbol' || kind === 'svg') {
          const view = this.viewMatrix(target, num(n.attrs.width, num(target.attrs.width)), num(n.attrs.height, num(target.attrs.height)), 0, 0);
          m = multiply(m, view);
          this.ctm = multiply(this.ctm, m);
          for (const c of xmlChildren(target)) body += this.element(c, this.look(target, look), depth + 1);
        } else {
          this.ctm = multiply(this.ctm, m);
          body = this.element(target, look, depth + 1);
        }
        this.ctm = saved2;
        this.active.delete(id);
        if (body) body = `q ${m.map(fmt).join(' ')} cm\n${body}Q\n`;
        break;
      }
      case 'rect':
      case 'circle':
      case 'ellipse':
      case 'line':
      case 'polyline':
      case 'polygon':
      case 'path': {
        const made = this.shape(n, look, depth);
        body = made.body;
        box = made.box;
        break;
      }
      case 'image':
        body = this.image(n);
        box = { x: num(n.attrs.x), y: num(n.attrs.y), w: num(n.attrs.width), h: num(n.attrs.height) };
        if (look.fillAlpha < 0.999 && body) body = `q ${this.alpha(look.fillAlpha, false)}\n${body}Q\n`;
        break;
      case 'text': {
        body = this.textElement(n, look);
        break;
      }
      default:
        // Anything else, such as a script or a definition only used by others, draws nothing here.
        this.ctm = saved;
        return '';
    }
    if (body) {
      const clip = urlOf(this.attr(n, 'clip-path'));
      const mask = urlOf(this.attr(n, 'mask'));
      if (clip || mask) body = `q ${clip ? this.clipOf(clip, box) : ''}${mask ? this.maskOf(mask, box) : ''}${body}Q\n`;
    }
    this.ctm = saved;
    if (!body) return '';
    return hasMatrix ? `q ${matrix.map(fmt).join(' ')} cm\n${body}Q\n` : body;
  }

  /** From a viewBox to the space given for it. */
  private viewMatrix(n: XmlNode, width: number, height: number, x: number, y: number): Matrix {
    const view = (n.attrs.viewBox ?? '').split(/[\s,]+/).filter(Boolean).map(Number);
    if (view.length !== 4 || view[2] <= 0 || view[3] <= 0) return [1, 0, 0, 1, x, y];
    const w = width || view[2];
    const h = height || view[3];
    const ratio = n.attrs.preserveAspectRatio ?? 'xMidYMid meet';
    if (/none/.test(ratio)) return [w / view[2], 0, 0, h / view[3], x - view[0] * (w / view[2]), y - view[1] * (h / view[3])];
    const k = /slice/.test(ratio) ? Math.max(w / view[2], h / view[3]) : Math.min(w / view[2], h / view[3]);
    const dx = /xMin/.test(ratio) ? 0 : /xMax/.test(ratio) ? w - view[2] * k : (w - view[2] * k) / 2;
    const dy = /YMin/.test(ratio) ? 0 : /YMax/.test(ratio) ? h - view[3] * k : (h - view[3] * k) / 2;
    return [k, 0, 0, k, x + dx - view[0] * k, y + dy - view[1] * k];
  }

  /** Text falls into chunks, each starting where a position is given, and each anchored as a whole. */
  private textElement(n: XmlNode, look: Look): string {
    type Span = { text: string; look: Look; dy: number };
    const chunks: Array<{ x: number; y: number; spans: Span[] }> = [{ x: num(n.attrs.x), y: num(n.attrs.y), spans: [] }];
    let y = chunks[0].y;
    const add = (text: string, l: Look, dy: number): void => {
      chunks[chunks.length - 1].spans.push({ text: text.replace(/\s+/g, ' '), look: l, dy });
    };
    const visit = (parent: XmlNode, parentLook: Look): void => {
      for (const c of parent.children) {
        if (typeof c === 'string') {
          add(c, parentLook, 0);
          continue;
        }
        if (localName(c.name) !== 'tspan') continue;
        const inner = this.look(c, parentLook);
        if (c.attrs.x !== undefined || c.attrs.y !== undefined) {
          const last = chunks[chunks.length - 1];
          const start = { x: c.attrs.x !== undefined ? num(c.attrs.x) : last.x, y: c.attrs.y !== undefined ? num(c.attrs.y) : y, spans: [] as Span[] };
          y = start.y;
          chunks.push(start);
        }
        let dy = 0;
        if (c.attrs.dy !== undefined) {
          dy = num(c.attrs.dy);
          y += dy;
        }
        if (c.attrs.dx !== undefined) add('', inner, 0);
        add(xmlText(c), inner, dy);
      }
    };
    visit(n, look);
    let out = '';
    for (const chunk of chunks) {
      const spans = chunk.spans.filter((p) => p.text);
      if (!spans.length) continue;
      spans[0].text = spans[0].text.replace(/^ /, '');
      spans[spans.length - 1].text = spans[spans.length - 1].text.replace(/ $/, '');
      const measure = (p: Span): number => (p.text ? fontsOf(this.doc).forFamily(p.look.family, p.text, { bold: p.look.bold, italic: p.look.italic }).widthOf(p.text, p.look.size) : 0);
      const width = spans.reduce((total, p) => total + measure(p), 0);
      let x = chunk.x - (spans[0].look.anchor === 'middle' ? width / 2 : spans[0].look.anchor === 'end' ? width : 0);
      let line = chunk.y;
      for (const p of spans) {
        line += p.dy;
        if (p.text.trim()) {
          const font = fontsOf(this.doc).forFamily(p.look.family, p.text, { bold: p.look.bold, italic: p.look.italic });
          const res = addFontResource(this.doc, this.page, font);
          const fill = typeof p.look.fill === 'string' || !p.look.fill ? [0, 0, 0] : p.look.fill;
          // Glyphs go the right way up inside the page's flipped coordinates.
          out += `q ${this.alpha(p.look.fillAlpha, false)}1 0 0 -1 ${fmt(x)} ${fmt(line)} cm BT ${fill.map(fmt).join(' ')} rg /${res} ${fmt(p.look.size)} Tf 0 0 Td ${hexString(font.encodeString(p.text))} Tj ET Q\n`;
        }
        x += measure(p);
      }
    }
    return out;
  }

  draw(root: XmlNode, box: { x: number; y: number; w: number; h: number }): string {
    this.collect(root);
    const view = (root.attrs.viewBox ?? '').split(/[\s,]+/).filter(Boolean).map(Number);
    const [vx, vy, vw, vh] = view.length === 4 && view[2] > 0 && view[3] > 0 ? view : [0, 0, num(root.attrs.width, box.w) || box.w, num(root.attrs.height, box.h) || box.h];
    const scale = Math.min(box.w / vw, box.h / vh);
    const ox = box.x + (box.w - vw * scale) / 2;
    const oy = box.y + box.h - (box.h - vh * scale) / 2;
    // SVG runs y down, and PDF up.
    const placed = `${fmt(scale)} 0 0 ${fmt(-scale)} ${fmt(ox - vx * scale)} ${fmt(oy + vy * scale)} cm`;
    this.ctm = [scale, 0, 0, -scale, ox - vx * scale, oy + vy * scale];
    return `q ${fmt(box.x)} ${fmt(box.y)} ${fmt(box.w)} ${fmt(box.h)} re W n ${placed}\n${this.element(root, BASE, 0)}Q\n`;
  }
}

function parseSvg(text: string): XmlNode {
  const root = parseXml(text);
  if (localName(root.name) !== 'svg') throw new Error('This is not an SVG drawing');
  return root;
}

/** The size an SVG asks for, in points. */
function svgSize(root: XmlNode): [number, number] {
  const unit = (v: string | undefined): number => {
    const m = v ? /^([\d.]+)\s*(pt|in|cm|mm|px)?/.exec(v) : null;
    if (!m) return 0;
    const n = Number(m[1]);
    return m[2] === 'in' ? n * 72 : m[2] === 'cm' ? (n * 72) / 2.54 : m[2] === 'mm' ? (n * 72) / 25.4 : m[2] === 'pt' ? n : n * 0.75;
  };
  const view = (root.attrs.viewBox ?? '').split(/[\s,]+/).filter(Boolean).map(Number);
  const w = unit(root.attrs.width) || (view.length === 4 ? view[2] * 0.75 : 0) || 612;
  const h = unit(root.attrs.height) || (view.length === 4 ? view[3] * 0.75 : 0) || 792;
  return [Math.max(1, Math.min(14400, w)), Math.max(1, Math.min(14400, h))];
}

/** Draws SVG on a page, as vector graphics in the box given. */
export function drawSvgOnPage(doc: PdfDocument, pageIndex: number, svg: string, box: { x: number; y: number; w: number; h: number }, o: { alt?: string } = {}): void {
  const root = parseSvg(svg);
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const drawing = new SvgDrawing(doc, page).draw(root, box);
  // Alternate text goes with what it describes, for a screen reader to find.
  const content = o.alt ? `/Figure <</Alt ${hexString(Str(o.alt))}>> BDC\n${drawing}EMC\n` : drawing;
  tree.addContent(page, new TextEncoder().encode(content));
}

/** A one-page PDF of an SVG drawing, at the size it asks for. */
export function svgToPdf(svg: string): PdfDocument {
  const root = parseSvg(svg);
  const doc = PdfDocument.create();
  const tree = pagesOf(doc);
  const [w, h] = svgSize(root);
  const page = tree.addPage([w, h]);
  tree.setContentBytes(page.dict, new TextEncoder().encode(new SvgDrawing(doc, page.dict).draw(root, { x: 0, y: 0, w, h })));
  return doc;
}
