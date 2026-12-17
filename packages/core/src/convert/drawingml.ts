/**
 * Office's drawing language, which slides, sheets and diagrams all speak: themes and their colors, fills,
 * lines, shapes, pictures and blocks of text. What differs between PowerPoint and Excel is only where a
 * shape gets what it does not say for itself, and callers supply that.
 */
import { strFromU8 } from 'fflate';
import * as jpegJs from 'jpeg-js';
import { PdfDocument } from '../document';
import { N, PdfDict, PdfRef, formatNumber as fmt } from '../objects';
import { pagesOf } from '../pages';
import { XmlNode, localName, parseXml, xmlChild, xmlChildren, xmlDescend, xmlText } from '../xml';
import { FontHandle, fontsOf, getStandardFontProvider } from '../fonts/embed';
import { contoursToOutline } from '../fonts/loaded';
import { StandardFontName } from '../fonts/standard14';
import { TrueTypeFont } from '../fonts/truetype';
import { addFontResource, addXObjectResource } from '../edit/stamping';
import { hexString } from '../annots/appearance';
import { imageXObjectFromRaster } from '../images/xobject';
import { Raster, decodeImageFile, sniffImage } from '../images/codecs';
import { newStream } from '../filters';
import { PathCommand, ShapeOutline, presetOutline } from './shapes';
import { metafileToForm, sniffMetafile } from './metafile';
import { MathPicture, layoutMath } from './math';
import { Mask, bevelMasks, blurred, coverage, fadeState, maskedState, placeMask, tinted } from './effects';

export type Rgb = [number, number, number];

export const EMU = 12700;
export const pt = (v: string | number | undefined, fallback = 0): number => {
  const n = Number(v);
  return v !== undefined && Number.isFinite(n) ? n / EMU : fallback;
};
const clamp = (v: number): number => Math.min(1, Math.max(0, v));

export interface Relationship {
  target: string;
  type: string;
  external: boolean;
}

export interface Part {
  path: string;
  root: XmlNode;
  rels: Map<string, Relationship>;
}

/** The files of a document and how they refer to each other. */
export class OfficePackage {
  private readonly parts = new Map<string, Part | null>();

  constructor(readonly zip: Record<string, Uint8Array>) {}

  private resolve(from: string, target: string): string {
    if (target.startsWith('/')) return target.slice(1);
    const parts = from.split('/').slice(0, -1);
    for (const piece of target.split('/')) {
      if (piece === '..') parts.pop();
      else if (piece !== '.') parts.push(piece);
    }
    return parts.join('/');
  }

  part(path: string): Part | null {
    if (this.parts.has(path)) return this.parts.get(path)!;
    const data = this.zip[path];
    let part: Part | null = null;
    if (data) {
      const relsPath = `${path.replace(/[^/]+$/, '')}_rels/${path.split('/').pop()}.rels`;
      const rels = new Map<string, Relationship>();
      if (this.zip[relsPath]) {
        for (const r of xmlChildren(parseXml(strFromU8(this.zip[relsPath])), 'Relationship')) {
          if (!r.attrs.Id) continue;
          const external = r.attrs.TargetMode === 'External';
          rels.set(r.attrs.Id, { target: external ? (r.attrs.Target ?? '') : this.resolve(path, r.attrs.Target ?? ''), type: (r.attrs.Type ?? '').split('/').pop() ?? '', external });
        }
      }
      part = { path, root: parseXml(strFromU8(data)), rels };
    }
    this.parts.set(path, part);
    return part;
  }

  related(p: Part, type: string): Part | null {
    for (const r of p.rels.values()) if (r.type === type && !r.external) return this.part(r.target);
    return null;
  }

  byId(p: Part, id: string | undefined): Part | null {
    const r = id ? p.rels.get(id) : undefined;
    return r && !r.external ? this.part(r.target) : null;
  }
}

// ------------------------------------------------------------------ colors

const hexRgb = (hex: string | undefined): Rgb | null => {
  if (!hex || !/^[0-9a-fA-F]{6}$/.test(hex)) return null;
  const v = parseInt(hex, 16);
  return [(v >> 16) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
};

export function toHsl([r, g, b]: Rgb): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, s, l];
}

export function fromHsl(h: number, s: number, l: number): Rgb {
  if (s === 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t0: number): number => {
    const t = t0 < 0 ? t0 + 1 : t0 > 1 ? t0 - 1 : t0;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [f(h + 1 / 3), f(h), f(h - 1 / 3)];
}

// Tint and shade mix in light, not in the numbers that encode it, which is why a 75% tint of black is as pale as it is.
const toLight = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const fromLight = (c: number): number => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);

/** Toward black or toward white, by how much of the color is kept, as Office's shade and tint do. */
export const mixInLight = (rgb: Rgb, keep: number, toWhite: boolean): Rgb => rgb.map((c) => fromLight(toLight(c) * keep + (toWhite ? 1 - keep : 0))) as Rgb;

const NAMED: Record<string, string> = { black: '000000', white: 'FFFFFF', red: 'FF0000', green: '008000', lime: '00FF00', blue: '0000FF', yellow: 'FFFF00', cyan: '00FFFF', magenta: 'FF00FF', gray: '808080', grey: '808080', silver: 'C0C0C0', maroon: '800000', navy: '000080', olive: '808000', purple: '800080', teal: '008080', orange: 'FFA500', pink: 'FFC0CB', brown: 'A52A2A', gold: 'FFD700', dkGray: 'A9A9A9', ltGray: 'D3D3D3', dkBlue: '00008B', ltBlue: 'ADD8E6', dkRed: '8B0000', dkGreen: '006400', ltGreen: '90EE90' };

export interface Theme {
  /** The theme's effect styles, which a shape's style reference picks from. */
  effects?: XmlNode[];
  colors: Map<string, Rgb>;
  /** The master's say in which of the theme's colors plays which part. */
  map: Record<string, string>;
  majorFont: string;
  minorFont: string;
  fills: XmlNode[];
  lines: XmlNode[];
  backgrounds: XmlNode[];
  part?: Part;
}

const OFFICE_COLORS: Record<string, string> = { dk1: '000000', lt1: 'FFFFFF', dk2: '44546A', lt2: 'E7E6E6', accent1: '4472C4', accent2: 'ED7D31', accent3: 'A5A5A5', accent4: 'FFC000', accent5: '5B9BD5', accent6: '70AD47', hlink: '0563C1', folHlink: '954F72' };

export function readTheme(themePart: Part | null, map: Record<string, string> = {}): Theme {
  const colors = new Map<string, Rgb>();
  for (const [k, v] of Object.entries(OFFICE_COLORS)) colors.set(k, hexRgb(v)!);
  const theme: Theme = { colors, map: { bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2', ...map }, majorFont: 'Helvetica', minorFont: 'Helvetica', fills: [], lines: [], backgrounds: [], part: themePart ?? undefined };
  if (!themePart) return theme;
  const scheme = xmlDescend(themePart.root, 'clrScheme')[0];
  for (const c of scheme ? xmlChildren(scheme) : []) {
    const value = xmlChildren(c)[0];
    const rgb = value && (localName(value.name) === 'srgbClr' ? hexRgb(value.attrs.val) : hexRgb(value.attrs.lastClr));
    if (rgb) colors.set(localName(c.name), rgb);
  }
  const fonts = xmlDescend(themePart.root, 'fontScheme')[0];
  if (fonts) {
    theme.majorFont = xmlChild(xmlChild(fonts, 'majorFont') ?? fonts, 'latin')?.attrs.typeface || theme.majorFont;
    theme.minorFont = xmlChild(xmlChild(fonts, 'minorFont') ?? fonts, 'latin')?.attrs.typeface || theme.minorFont;
  }
  const format = xmlDescend(themePart.root, 'fmtScheme')[0];
  if (format) {
    theme.fills = xmlChildren(xmlChild(format, 'fillStyleLst') ?? format);
    theme.lines = xmlChildren(xmlChild(format, 'lnStyleLst') ?? format);
    theme.backgrounds = xmlChildren(xmlChild(format, 'bgFillStyleLst') ?? format);
    const effects = xmlChild(format, 'effectStyleLst');
    theme.effects = effects ? xmlChildren(effects) : [];
  }
  return theme;
}

export interface Paint {
  rgb: Rgb;
  alpha: number;
}

/** The color an element names, with its changes applied. phClr is what a theme's style stands a color in for. */
export function colorOf(node: XmlNode | undefined, theme: Theme, ph?: Rgb): Paint | null {
  if (!node) return null;
  let rgb: Rgb | null = null;
  switch (localName(node.name)) {
    case 'srgbClr':
      rgb = hexRgb(node.attrs.val);
      break;
    case 'sysClr':
      rgb = hexRgb(node.attrs.lastClr) ?? (node.attrs.val === 'window' ? [1, 1, 1] : [0, 0, 0]);
      break;
    case 'prstClr':
      rgb = hexRgb(NAMED[node.attrs.val]);
      break;
    case 'schemeClr':
      rgb = node.attrs.val === 'phClr' ? (ph ?? null) : (theme.colors.get(theme.map[node.attrs.val] ?? node.attrs.val) ?? null);
      break;
    case 'scrgbClr':
      rgb = [fromLight(clamp(Number(node.attrs.r) / 100000)), fromLight(clamp(Number(node.attrs.g) / 100000)), fromLight(clamp(Number(node.attrs.b) / 100000))];
      break;
    case 'hslClr':
      rgb = fromHsl(Number(node.attrs.hue) / 21600000, Number(node.attrs.sat) / 100000, Number(node.attrs.lum) / 100000);
      break;
    default:
      return null;
  }
  if (!rgb) return null;
  let alpha = 1;
  for (const m of xmlChildren(node)) {
    const v = Number(m.attrs.val) / 100000;
    const hsl = (change: (c: [number, number, number]) => void): void => {
      const c = toHsl(rgb!);
      change(c);
      rgb = fromHsl(((c[0] % 1) + 1) % 1, clamp(c[1]), clamp(c[2]));
    };
    switch (localName(m.name)) {
      case 'lumMod':
        hsl((c) => (c[2] *= v));
        break;
      case 'lumOff':
        hsl((c) => (c[2] += v));
        break;
      case 'satMod':
        hsl((c) => (c[1] *= v));
        break;
      case 'satOff':
        hsl((c) => (c[1] += v));
        break;
      case 'hueMod':
        hsl((c) => (c[0] *= v));
        break;
      case 'hueOff':
        hsl((c) => (c[0] += Number(m.attrs.val) / 21600000));
        break;
      case 'comp':
        hsl((c) => (c[0] += 0.5));
        break;
      case 'shade':
        rgb = rgb.map((c) => fromLight(toLight(c) * v)) as Rgb;
        break;
      case 'tint':
        rgb = rgb.map((c) => fromLight(toLight(c) * v + (1 - v))) as Rgb;
        break;
      case 'inv':
        rgb = rgb.map((c) => 1 - c) as Rgb;
        break;
      case 'gray': {
        const g: number = rgb[0] * 0.3 + rgb[1] * 0.59 + rgb[2] * 0.11;
        rgb = [g, g, g];
        break;
      }
      case 'alpha':
        alpha = v;
        break;
      case 'alphaMod':
        alpha *= v;
        break;
      case 'alphaOff':
        alpha += v;
        break;
      default:
        break;
    }
  }
  return { rgb: rgb.map(clamp) as Rgb, alpha: clamp(alpha) };
}

/** The first color under an element, as fills and references hold them. */
export function colorIn(node: XmlNode | undefined, theme: Theme, ph?: Rgb): Paint | null {
  for (const c of node ? xmlChildren(node) : []) {
    const found = colorOf(c, theme, ph);
    if (found) return found;
  }
  return null;
}

// ------------------------------------------------------------------ paths

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Page operators for a path given with y running down from the top of a box. */
export function pathOps(path: PathCommand[], box: Box): string {
  const X = (v: number): string => fmt(box.x + v);
  const Y = (v: number): string => fmt(box.y + box.h - v);
  let out = '';
  for (const c of path) {
    if (c[0] === 'M') out += `${X(c[1])} ${Y(c[2])} m `;
    else if (c[0] === 'L') out += `${X(c[1])} ${Y(c[2])} l `;
    else if (c[0] === 'C') out += `${X(c[1])} ${Y(c[2])} ${X(c[3])} ${Y(c[4])} ${X(c[5])} ${Y(c[6])} c `;
    else out += 'h ';
  }
  return out.trim();
}

/** A freeform's outline, from its own coordinates to the size it is drawn. */
function customPath(geom: XmlNode, w: number, h: number): PathCommand[] {
  const out: PathCommand[] = [];
  const list = xmlChild(geom, 'pathLst');
  for (const path of list ? xmlChildren(list, 'path') : []) {
    const pw = Number(path.attrs.w) || w * EMU;
    const ph = Number(path.attrs.h) || h * EMU;
    const X = (v: string): number => (Number(v) / pw) * w;
    const Y = (v: string): number => (Number(v) / ph) * h;
    let last: [number, number] = [0, 0];
    for (const c of xmlChildren(path)) {
      const pts = xmlChildren(c, 'pt');
      switch (localName(c.name)) {
        case 'moveTo':
          if (!pts[0]) break;
          last = [X(pts[0].attrs.x), Y(pts[0].attrs.y)];
          out.push(['M', last[0], last[1]]);
          break;
        case 'lnTo':
          if (!pts[0]) break;
          last = [X(pts[0].attrs.x), Y(pts[0].attrs.y)];
          out.push(['L', last[0], last[1]]);
          break;
        case 'cubicBezTo':
          if (pts.length === 3) {
            out.push(['C', X(pts[0].attrs.x), Y(pts[0].attrs.y), X(pts[1].attrs.x), Y(pts[1].attrs.y), X(pts[2].attrs.x), Y(pts[2].attrs.y)]);
            last = [X(pts[2].attrs.x), Y(pts[2].attrs.y)];
          }
          break;
        case 'quadBezTo':
          if (pts.length === 2) {
            const q = [X(pts[0].attrs.x), Y(pts[0].attrs.y)];
            const e: [number, number] = [X(pts[1].attrs.x), Y(pts[1].attrs.y)];
            out.push(['C', last[0] + (2 / 3) * (q[0] - last[0]), last[1] + (2 / 3) * (q[1] - last[1]), e[0] + (2 / 3) * (q[0] - e[0]), e[1] + (2 / 3) * (q[1] - e[1]), e[0], e[1]]);
            last = e;
          }
          break;
        case 'arcTo': {
          const [rx, ry] = [X(c.attrs.wR), Y(c.attrs.hR)];
          const [st, sw] = [Number(c.attrs.stAng) / 60000, Number(c.attrs.swAng) / 60000];
          const a = (st * Math.PI) / 180;
          const cx = last[0] - rx * Math.cos(a);
          const cy = last[1] - ry * Math.sin(a);
          const steps = Math.max(1, Math.ceil(Math.abs(sw) / 90));
          const step = ((sw / steps) * Math.PI) / 180;
          let angle = a;
          const k = (4 / 3) * Math.tan(step / 4);
          for (let i = 0; i < steps; i++) {
            const b = angle + step;
            out.push(['C', cx + rx * (Math.cos(angle) - k * Math.sin(angle)), cy + ry * (Math.sin(angle) + k * Math.cos(angle)), cx + rx * (Math.cos(b) + k * Math.sin(b)), cy + ry * (Math.sin(b) - k * Math.cos(b)), cx + rx * Math.cos(b), cy + ry * Math.sin(b)]);
            angle = b;
          }
          last = [cx + rx * Math.cos(angle), cy + ry * Math.sin(angle)];
          break;
        }
        case 'close':
          out.push(['Z']);
          break;
        default:
          break;
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ where a shape stands

export interface Xform {
  /** Scale and offset, from a group's own coordinates to those of the page it is on. */
  sx: number;
  sy: number;
  dx: number;
  dy: number;
  /** Mirroring the group passes on, which its text does not follow. */
  flipH?: boolean;
  flipV?: boolean;
}

export const IDENTITY: Xform = { sx: 1, sy: 1, dx: 0, dy: 0 };

export interface DrawContext {
  /** Whose relationships images and charts are named through. */
  part: Part;
  theme: Theme;
  page: PdfDict;
  /** Height of the space shapes are placed in. Their y runs down from its top, and the page's up from its bottom. */
  H: number;
  group: Xform;
  /** Size of text that names none, in points. */
  defaultSize: number;
  groupFill?: XmlNode;
  slideNumber?: number;
  /** Where a link goes on the page, in page coordinates. */
  link?: (box: Box, uri: string) => void;
}

/** What a shape takes from elsewhere for anything it does not say itself, nearest first. */
export interface Inherited {
  spPr: XmlNode[];
  /** Text properties from the shape's own relatives. */
  lists: XmlNode[];
  /** bodyPr from the shape's own relatives. */
  bodies: XmlNode[];
  /** Text properties from the master, which a shape's style reference comes before. */
  styles: XmlNode[];
  family: 'title' | 'body' | 'other';
  /** The style reference, where the shape has none of its own. */
  style?: XmlNode;
}

const NOTHING_INHERITED: Inherited = { spPr: [], lists: [], bodies: [], styles: [], family: 'other' };

export interface Geometry {
  x: number;
  y: number;
  w: number;
  h: number;
  rot: number;
  flipH: boolean;
  flipV: boolean;
}

export function geometryOf(xfrm: XmlNode | undefined, group: Xform): Geometry | null {
  const off = xfrm ? xmlChild(xfrm, 'off') : undefined;
  const ext = xfrm ? xmlChild(xfrm, 'ext') : undefined;
  if (!off || !ext) return null;
  return {
    x: group.dx + pt(off.attrs.x) * group.sx,
    y: group.dy + pt(off.attrs.y) * group.sy,
    w: pt(ext.attrs.cx) * group.sx,
    h: pt(ext.attrs.cy) * group.sy,
    rot: Number(xfrm!.attrs.rot ?? 0) / 60000,
    flipH: xfrm!.attrs.flipH === '1',
    flipV: xfrm!.attrs.flipV === '1',
  };
}

/** The operator that turns and mirrors a shape about its own center. */
function turnOp(g: Geometry, H: number, flips: { h: boolean; v: boolean }, rot: number): string {
  if (!rot && !flips.h && !flips.v) return '';
  const cx = g.x + g.w / 2;
  const cy = H - g.y - g.h / 2;
  const a = (-rot * Math.PI) / 180;
  const [sx, sy] = [flips.h ? -1 : 1, flips.v ? -1 : 1];
  const m = [Math.cos(a) * sx, Math.sin(a) * sx, -Math.sin(a) * sy, Math.cos(a) * sy];
  return `${fmt(m[0])} ${fmt(m[1])} ${fmt(m[2])} ${fmt(m[3])} ${fmt(cx - m[0] * cx - m[2] * cy)} ${fmt(cy - m[1] * cx - m[3] * cy)} cm\n`;
}

// ------------------------------------------------------------------ text

export interface Run {
  text: string;
  size: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  color: Rgb;
  alpha: number;
  family: string;
  baseline: number;
  spacing: number;
  kern: boolean;
  caps: string;
  href?: string;
  highlight?: Rgb;
  newline?: boolean;
  /** An equation in place of text. */
  math?: XmlNode;
  /** A hard shadow on the letters. */
  shadow?: { dx: number; dy: number; rgb: Rgb; alpha: number };
}

export interface Para {
  runs: Run[];
  align: string;
  marL: number;
  marR: number;
  indent: number;
  bullet?: { text: string; color?: Rgb; scale: number; family: string; size?: number; symbol?: { family: string; char: string } };
  lineFactor: number;
  lineExact?: number;
  before: number;
  after: number;
  size: number;
  tab: number;
  /** For the font of an empty paragraph. */
  blank: Run;
}

interface Piece {
  text: string;
  run: Run;
  font: FontHandle;
  size: number;
  width: number;
  math?: MathPicture;
}

interface Line {
  pieces: Piece[];
  width: number;
  ascent: number;
  descent: number;
  gap: number;
  para: Para;
  first: boolean;
  indent: number;
  last: boolean;
}

export interface TextBlock {
  lines: Line[];
  height: number;
}

/** How tall a font sets a line, as a share of its size. Standard fonts stand in for ones with Arial's proportions. */
function fontLine(font: FontHandle): { ascent: number; descent: number; gap: number } {
  const m = font.lineMetrics;
  return m ? { ascent: m.ascent / 1000, descent: m.descent / 1000, gap: m.gap / 1000 } : { ascent: 0.905, descent: 0.212, gap: 0.033 };
}

/** A symbol font's letters as the marks they stand for, which any font can show. */
const SYMBOL_BULLETS: Record<string, string> = { '§': '▪', q: '❑', v: '❖', Ø: '➢', ü: '✓', n: '■', l: '●', o: '□', p: '■', u: '◆', w: '⬥', à: '→', '·': '•', 'è': '➔', '': '•' };

export function symbolBullet(raw: string): string {
  const code = raw.codePointAt(0) ?? 0;
  const plain = code >= 0xf000 && code <= 0xf0ff ? String.fromCharCode(code - 0xf000) : raw;
  return SYMBOL_BULLETS[plain] ?? '•';
}

/** The families a theme's references stand for. */
function resolveFamily(name: string | undefined, theme: Theme, fallback: string): string {
  if (!name) return fallback;
  if (name.startsWith('+mj')) return theme.majorFont;
  if (name.startsWith('+mn')) return theme.minorFont;
  return name;
}

export interface TextOrigin {
  /** The shape's own list and those of its relatives. */
  own: XmlNode[];
  /** Further off, after a style reference. */
  rest: XmlNode[];
  styleColor?: Rgb;
  styleFamily?: string;
  fallbackFamily: string;
  fallbackColor?: Rgb;
}

interface EffectShadow {
  blur: number;
  dx: number;
  dy: number;
  rgb: Rgb;
  alpha: number;
  sx: number;
  sy: number;
  kx: number;
  ky: number;
  align: string;
  turns: boolean;
}

interface ShapeEffects {
  outer?: EffectShadow;
  inner?: EffectShadow;
  glow?: { radius: number; rgb: Rgb; alpha: number };
  soft?: number;
  reflection?: { startAlpha: number; startAt: number; endAlpha: number; endAt: number; distance: number; sy: number; align: string };
  bevel?: number;
  /** Depth in 3-D seen from an angle: where the back face lies from the front, in points, and the color of the sides. */
  extrude?: { dx: number; dy: number; rgb?: Rgb };
}

/**
 * Which way a shape's depth shows for a camera preset, as a direction on the page (x right, y down), or null for those
 * that look straight at it. Oblique cameras show the depth toward the corner they are named for; the others look from
 * one side, so the back shows toward the other.
 */
export function cameraDepthDirection(prst: string | undefined, rot?: { lat: number; lon: number }): [number, number] | null {
  if (rot && (rot.lat || rot.lon)) {
    const lon = (rot.lon * Math.PI) / 180;
    const lat = (rot.lat * Math.PI) / 180;
    const dx = -Math.sin(lon);
    const dy = Math.sin(lat);
    return Math.hypot(dx, dy) > 0.02 ? [dx, dy] : null;
  }
  if (!prst || /Front$/.test(prst) && !/oblique/.test(prst)) return null;
  const p = prst.toLowerCase();
  let x = 0;
  let y = 0;
  if (p.startsWith('oblique')) {
    // Oblique views shorten the depth to about half, as PowerPoint draws them.
    if (p.includes('left')) x = -0.36;
    if (p.includes('right')) x = 0.36;
    if (p.includes('top')) y = -0.36;
    if (p.includes('bottom')) y = 0.36;
    return x || y ? [x, y] : null;
  }
  if (p.includes('left')) x = 0.55;
  if (p.includes('right')) x = -0.55;
  if (p.includes('top') || p.includes('above')) y = 0.45;
  if (p.includes('bottom') || p.includes('below')) y = -0.45;
  return x || y ? [x, y] : null;
}

function anchorOf(align: string, w: number, h: number): [number, number] {
  const x = /l$/.test(align) && align !== 'ctr' ? 0 : /r$/.test(align) && align !== 'ctr' ? w : w / 2;
  const y = /^t/.test(align) ? 0 : /^b/.test(align) ? h : h / 2;
  return [x, y];
}

export class DrawingReader {
  private readonly shapeMasks = new Map<string, Mask>();

  readonly notes = new Set<string>();
  private images = new Map<string, { ref: PdfRef; width: number; height: number } | null>();

  constructor(
    readonly doc: PdfDocument,
    readonly pkg: OfficePackage,
  ) {}

  // ---------------------------------------------------------------- page resources

  private addShading(page: PdfDict, ref: PdfRef): string {
    const res = pagesOf(this.doc).resources(page);
    let d = this.doc.dictOf(res.get('Shading'));
    if (!d) {
      d = new PdfDict();
      res.set('Shading', d);
    }
    const name = `FolioSh${d.size}`;
    d.set(name, ref);
    return name;
  }

  private addState(page: PdfDict, state: PdfDict, name?: string): string {
    const res = pagesOf(this.doc).resources(page);
    let d = this.doc.dictOf(res.get('ExtGState'));
    if (!d) {
      d = new PdfDict();
      res.set('ExtGState', d);
    }
    const key = name ?? `FolioS${d.size}`;
    if (!d.has(key)) d.set(key, state);
    return key;
  }

  alphaOp(alpha: number, page: PdfDict, stroke = false): string {
    if (alpha >= 0.999) return '';
    const name = `FolioA${Math.round(alpha * 1000)}${stroke ? 's' : 'f'}`;
    return `/${this.addState(page, new PdfDict(stroke ? { CA: alpha } : { ca: alpha }), name)} gs `;
  }

  // ---------------------------------------------------------------- gradients

  private shadingFunction(stops: Array<{ at: number; c: number[] }>): PdfDict {
    const pieces: PdfDict[] = [];
    const bounds: number[] = [];
    const encode: number[] = [];
    for (let i = 0; i + 1 < stops.length; i++) {
      pieces.push(new PdfDict({ FunctionType: 2, Domain: [0, 1], N: 1, C0: stops[i].c, C1: stops[i + 1].c }));
      encode.push(0, 1);
      if (i + 2 < stops.length) bounds.push(stops[i + 1].at);
    }
    return pieces.length === 1 ? pieces[0] : new PdfDict({ FunctionType: 3, Domain: [0, 1], Functions: pieces, Bounds: bounds, Encode: encode });
  }

  private paintGradient(fill: XmlNode, ctx: DrawContext, path: string, box: Box, ph?: Rgb): string {
    const list = xmlChild(fill, 'gsLst');
    const raw = (list ? xmlChildren(list, 'gs') : []).map((g) => ({ at: clamp(Number(g.attrs.pos) / 100000), paint: colorIn(g, ctx.theme, ph) })).filter((s) => s.paint);
    const stops = raw.map((s) => ({ at: s.at, rgb: s.paint!.rgb, alpha: s.paint!.alpha })).sort((a, b) => a.at - b.at);
    if (!stops.length) return '';
    if (stops.length === 1) return `q ${this.alphaOp(stops[0].alpha, ctx.page)}${stops[0].rgb.map(fmt).join(' ')} rg ${path} f Q\n`;
    if (stops[0].at > 0) stops.unshift({ ...stops[0], at: 0 });
    if (stops[stops.length - 1].at < 1) stops.push({ ...stops[stops.length - 1], at: 1 });
    // Stops at the same place are a hard edge, which needs a sliver between them.
    for (let i = 1; i < stops.length; i++) if (stops[i].at <= stops[i - 1].at) stops[i].at = Math.min(1, stops[i - 1].at + 0.0001);
    const lin = xmlChild(fill, 'lin');
    const pathed = xmlChild(fill, 'path');
    const cx = box.x + box.w / 2;
    const cy = box.y + box.h / 2;
    let coords: number[];
    let radial = false;
    if (pathed && !lin) {
      radial = true;
      const rect = xmlChild(pathed, 'fillToRect');
      const [l, t, r, b] = ['l', 't', 'r', 'b'].map((k) => Number(rect?.attrs[k] ?? 50000) / 100000);
      const fx = box.x + box.w * ((l + (1 - r)) / 2);
      const fy = box.y + box.h * (1 - (t + (1 - b)) / 2);
      const R = Math.hypot(Math.max(fx - box.x, box.x + box.w - fx), Math.max(fy - box.y, box.y + box.h - fy));
      coords = [fx, fy, 0, fx, fy, R];
    } else {
      let angle = (Number(lin?.attrs.ang ?? 5400000) / 60000) * (Math.PI / 180);
      if (lin?.attrs.scaled === '1' && box.w > 0 && box.h > 0) angle = Math.atan2(Math.sin(angle) * box.h, Math.cos(angle) * box.w);
      const reach = (Math.abs(Math.cos(angle)) * box.w + Math.abs(Math.sin(angle)) * box.h) / 2;
      // Angles run clockwise from pointing right, with y down, and the page's y runs up.
      const [dx, dy] = [Math.cos(angle) * reach, Math.sin(angle) * reach];
      coords = [cx - dx, cy + dy, cx + dx, cy - dy];
    }
    const shading = (colors: Array<{ at: number; c: number[] }>, space: string): PdfRef => this.doc.alloc(new PdfDict({ ShadingType: radial ? 3 : 2, ColorSpace: N(space), Coords: coords, Function: this.shadingFunction(colors), Extend: [true, true] }));
    const name = this.addShading(ctx.page, shading(stops.map((s) => ({ at: s.at, c: s.rgb })), 'DeviceRGB'));
    let state = '';
    if (stops.some((s) => s.alpha < 0.999)) {
      // See-through stops become a soft mask, painted with the same gradient in gray.
      const gray = shading(stops.map((s) => ({ at: s.at, c: [s.alpha] })), 'DeviceGray');
      const form = this.doc.alloc(newStream(new TextEncoder().encode('/G sh'), new PdfDict({ Type: N('XObject'), Subtype: N('Form'), BBox: [box.x - 1, box.y - 1, box.x + box.w + 1, box.y + box.h + 1], Group: new PdfDict({ S: N('Transparency'), CS: N('DeviceGray') }), Resources: new PdfDict({ Shading: new PdfDict({ G: gray }) }) })));
      state = `/${this.addState(ctx.page, new PdfDict({ SMask: new PdfDict({ Type: N('Mask'), S: N('Luminosity'), G: form }) }))} gs `;
    }
    return `q ${state}${path} W n /${name} sh Q\n`;
  }

  // ---------------------------------------------------------------- effects

  /** The effects a shape has, from its own properties or from the theme by way of its style. */
  private effectsOf(chain: XmlNode[], style: XmlNode | undefined, ctx: DrawContext): ShapeEffects | null {
    let list: XmlNode | undefined;
    let placeholder: Rgb | undefined;
    for (const n of chain) {
      list = xmlChild(n, 'effectLst');
      if (list) break;
    }
    let holder3d: XmlNode | undefined = chain.find((n) => xmlChild(n, 'sp3d'));
    if (!list && style) {
      const ref = xmlChild(style, 'effectRef');
      const idx = Number(ref?.attrs.idx ?? 0);
      const themed = idx > 0 ? ctx.theme.effects?.[idx - 1] : undefined;
      if (themed) {
        list = xmlChild(themed, 'effectLst');
        placeholder = colorIn(ref, ctx.theme)?.rgb;
        if (!holder3d && xmlChild(themed, 'sp3d')) holder3d = themed;
      }
    }
    const color = (node: XmlNode): { rgb: Rgb; alpha: number } => {
      const paint = colorIn(node, ctx.theme, placeholder);
      return { rgb: paint?.rgb ?? [0, 0, 0], alpha: paint?.alpha ?? 1 };
    };
    const out: ShapeEffects = {};
    for (const e of list ? xmlChildren(list) : []) {
      const a = e.attrs;
      const pct = (v: string | undefined, d: number): number => (v === undefined ? d : Number(v) / 100000);
      const deg = (v: string | undefined): number => (Number(v ?? 0) / 60000) * (Math.PI / 180);
      switch (localName(e.name)) {
        case 'outerShdw':
        case 'innerShdw':
        case 'prstShdw': {
          const dist = pt(a.dist);
          const dir = deg(a.dir);
          const shadow: EffectShadow = {
            blur: pt(a.blurRad),
            dx: dist * Math.cos(dir),
            dy: dist * Math.sin(dir),
            ...color(e),
            sx: pct(a.sx, 1),
            sy: pct(a.sy, 1),
            kx: Math.tan(deg(a.kx)),
            ky: Math.tan(deg(a.ky)),
            align: a.algn ?? 'b',
            turns: a.rotWithShape !== '0',
          };
          if (localName(e.name) === 'innerShdw') out.inner = shadow;
          else out.outer = shadow;
          break;
        }
        case 'glow':
          out.glow = { radius: pt(a.rad), ...color(e) };
          break;
        case 'softEdge':
          out.soft = pt(a.rad);
          break;
        case 'reflection':
          out.reflection = {
            startAlpha: pct(a.stA, 1),
            startAt: pct(a.stPos, 0),
            endAlpha: pct(a.endA, 0),
            endAt: pct(a.endPos, 1),
            distance: pt(a.dist),
            sy: pct(a.sy, 1),
            align: a.algn ?? 'b',
          };
          break;
        default:
          break;
      }
    }
    const sp3d = holder3d ? xmlChild(holder3d, 'sp3d') : undefined;
    const bevel = sp3d ? xmlChild(sp3d, 'bevelT') : undefined;
    if (bevel && bevel.attrs.prst !== 'none') out.bevel = pt(bevel.attrs.w, 6);
    const depth = sp3d ? pt(sp3d.attrs.extrusionH, 0) : 0;
    if (sp3d && depth > 0) {
      // The camera says from where the shape is seen; looking straight at it, its depth does not show at all.
      const scene = (chain.map((n) => xmlChild(n, 'scene3d')).find(Boolean) ?? (holder3d ? xmlChild(holder3d, 'scene3d') : undefined)) as XmlNode | undefined;
      const camera = scene ? xmlChild(scene, 'camera') : undefined;
      const rotNode = camera ? xmlChild(camera, 'rot') : undefined;
      const rot = rotNode ? { lat: Number(rotNode.attrs.lat ?? 0) / 60000, lon: Number(rotNode.attrs.lon ?? 0) / 60000 } : undefined;
      const dir = cameraDepthDirection(camera?.attrs.prst, rot);
      if (dir) {
        const clr = xmlChild(sp3d, 'extrusionClr');
        const rgb = clr ? colorIn(clr, ctx.theme, placeholder)?.rgb : undefined;
        out.extrude = { dx: dir[0] * depth, dy: dir[1] * depth, rgb };
        this.notes.add('Shapes with depth in 3-D are drawn with their depth seen at an angle, without perspective or lighting.');
      }
    }
    return Object.keys(out).length ? out : null;
  }

  /** The shape's drawing with its effects around it. Soft parts become pictures, kept for shapes that come up again. */
  private applyEffects(e: ShapeEffects, path: PathCommand[], box: Box, o: { fill: boolean; line: number; shape: string; text: string; ctx: DrawContext; g: Geometry }): { shape: string; keepText: boolean } {
    const { doc } = this;
    const page = o.ctx.page;
    const key = `${box.w.toFixed(1)}x${box.h.toFixed(1)}|${o.fill ? 'f' : ''}${o.line.toFixed(2)}|${JSON.stringify(path).slice(0, 4000)}`;
    const silhouette = (margin: number, fine = 2): Mask => {
      const k = `${key}|${margin.toFixed(1)}|${fine}`;
      let m = this.shapeMasks.get(k);
      if (!m) {
        m = coverage(path, { width: box.w, height: box.h, margin, fine, fill: o.fill, stroke: o.line });
        this.shapeMasks.set(k, m);
      }
      return m;
    };
    let behind = '';
    let shape = o.shape;
    let keepText = true;
    if (e.extrude && o.fill && shape) {
      // The depth is the outline swept back toward where the back face lies, in the shape's color darkened.
      const fillRgb = /([\d.]+) ([\d.]+) ([\d.]+) rg/.exec(o.shape);
      const base: Rgb = e.extrude.rgb ?? (fillRgb ? [Number(fillRgb[1]), Number(fillRgb[2]), Number(fillRgb[3])] : [0.5, 0.5, 0.5]);
      const side = base.map((c) => fmt(Math.max(0, c * 0.68))).join(' ');
      const ops = pathOps(path, box);
      const length = Math.hypot(e.extrude.dx, e.extrude.dy);
      const steps = Math.max(2, Math.min(60, Math.ceil(length / 0.5)));
      for (let k = steps; k >= 1; k--) {
        // On the page y runs up, where Office's runs down.
        const tx = (e.extrude.dx * k) / steps;
        const ty = (-e.extrude.dy * k) / steps;
        behind += `q 1 0 0 1 ${fmt(tx)} ${fmt(ty)} cm ${side} rg ${ops} f Q\n`;
      }
    }
    if (e.glow && e.glow.radius > 0) {
      const margin = e.glow.radius * 2 + 2;
      const soft = blurred(silhouette(margin), e.glow.radius / 2.2);
      // Spread out from the edge, and so solid well past it, fading to nothing at its radius.
      const raster = tinted(soft, e.glow.rgb, (v) => Math.min(1, v * 3));
      behind += placeMask(doc, page, imageXObjectFromRaster(doc, raster), soft, box, undefined, e.glow.alpha);
    }
    if (e.outer) {
      const s = e.outer;
      const margin = s.blur + 2;
      const mask = s.blur > 0 ? blurred(silhouette(margin), s.blur / 4) : silhouette(margin);
      const [ax, ay] = anchorOf(s.align, box.w, box.h);
      let [dx, dy] = [s.dx, s.dy];
      if (!s.turns && o.g.rot) {
        const a = (-o.g.rot * Math.PI) / 180;
        [dx, dy] = [dx * Math.cos(a) - dy * Math.sin(a), dx * Math.sin(a) + dy * Math.cos(a)];
      }
      const raster = tinted(mask, s.rgb);
      behind += placeMask(doc, page, imageXObjectFromRaster(doc, raster), mask, box, { sx: s.sx, sy: s.sy, kx: s.kx, ky: s.ky, ax, ay, dx, dy }, s.alpha);
    }
    if (e.bevel && o.fill && shape) {
      const mask = silhouette(1);
      const { light, dark } = bevelMasks(mask, e.bevel);
      const clip = pathOps(path, box);
      shape += `q ${clip} W n\n${placeMask(doc, page, imageXObjectFromRaster(doc, dark), mask, box)}${placeMask(doc, page, imageXObjectFromRaster(doc, light), mask, box)}Q\n`;
    }
    if (e.inner && o.fill && shape) {
      const s = e.inner;
      const margin = s.blur * 2 + Math.hypot(s.dx, s.dy) + 2;
      const base = silhouette(margin);
      const soft = s.blur > 0 ? blurred(base, s.blur / 4) : base;
      const raster = tinted(soft, s.rgb, (v) => 1 - v);
      const clip = pathOps(path, box);
      // The dark falls on the side it points to, as if the shape's hole had moved the other way.
      shape += `q ${clip} W n\n${placeMask(doc, page, imageXObjectFromRaster(doc, raster), soft, box, { sx: 1, sy: 1, kx: 0, ky: 0, ax: 0, ay: 0, dx: -s.dx, dy: -s.dy }, s.alpha)}Q\n`;
    }
    if (e.soft && e.soft > 0 && shape) {
      const margin = 2;
      const base = silhouette(margin, 3);
      // Nothing shows for a little over half the radius in from the outline, and it is solid at a quarter past it.
      const soft = blurred(base, e.soft * 0.45);
      const faded: Mask = { ...soft, data: soft.data.map((v) => Math.max(0, Math.min(1, (v - 0.889) / 0.108))) };
      shape = `q ${maskedState(doc, faded, box, page)}${shape}Q\n`;
    }
    if (e.reflection && (shape || o.text)) {
      const r = e.reflection;
      // A copy turned over about the bottom edge, fading as it goes down.
      const bottom = box.y - r.distance;
      const height = box.h * Math.abs(r.sy);
      const fade = fadeState(
        doc,
        page,
        [box.x, bottom],
        [box.x, bottom - height],
        [[r.startAt, r.startAlpha], [r.endAt, r.endAlpha], [Math.min(1, r.endAt + 0.0001), r.endAlpha]],
        [box.x - box.w, bottom - height - 1, box.x + box.w * 2, bottom + 1],
      );
      const copy = `q ${fade}1 0 0 ${fmt(-Math.abs(r.sy))} 0 ${fmt(bottom + box.y * Math.abs(r.sy))} cm\n${shape}${o.g.rot ? '' : o.text}Q\n`;
      behind = copy + behind;
    }
    return { shape: behind + shape, keepText };
  }

  // ---------------------------------------------------------------- pictures

  private rasterOf(bytes: Uint8Array): Raster | null {
    try {
      if (sniffImage(bytes) === 'jpeg') {
        const j = jpegJs.decode(bytes, { useTArray: true, formatAsRGBA: false, tolerantDecoding: true, maxMemoryUsageInMB: 1024 });
        const components = Math.round(j.data.length / (j.width * j.height));
        return components === 1 || components === 3 ? { width: j.width, height: j.height, components, bpc: 8, data: j.data as unknown as Uint8Array } : null;
      }
      const r = decodeImageFile(bytes);
      return r.passthrough || r.bpc !== 8 || r.components === 4 ? null : r;
    } catch {
      return null;
    }
  }

  /** A picture as the page will draw it, with what the file asks be done to its colors. */
  imageFor(blip: XmlNode | undefined, ctx: DrawContext, ph?: Rgb): { ref: PdfRef; width: number; height: number } | null {
    const id = blip?.attrs['r:embed'] ?? blip?.attrs.embed;
    const rel = id ? ctx.part.rels.get(id) : undefined;
    if (!blip || !rel) return null;
    if (rel.external) {
      this.notes.add('Pictures kept outside the file were left out.');
      return null;
    }
    const duotone = xmlChild(blip, 'duotone');
    const gray = xmlChild(blip, 'grayscl');
    const lum = xmlChild(blip, 'lum');
    const change = xmlChild(blip, 'clrChange');
    const pair = duotone ? xmlChildren(duotone).map((c) => colorOf(c, ctx.theme, ph)?.rgb).filter((c): c is Rgb => !!c) : [];
    const key = `${rel.target}|${pair.join(';')}|${gray ? 'g' : ''}|${lum?.attrs.bright ?? ''},${lum?.attrs.contrast ?? ''}|${change ? 'c' : ''}`;
    if (this.images.has(key)) return this.images.get(key)!;
    const data = this.pkg.zip[rel.target];
    let image: { ref: PdfRef; width: number; height: number } | null = null;
    if (data && sniffMetafile(data)) {
      // Drawn as lines and text. A picture's own size in these is at 1/96 inch to the unit, like a pixel.
      const m = metafileToForm(this.doc, data);
      if (m) {
        image = { ref: m.ref, width: (m.width * 96) / 72, height: (m.height * 96) / 72 };
        for (const note of m.notes) this.notes.add(note);
      }
      if (!image) this.notes.add('A metafile picture could not be read and was left out.');
      this.images.set(key, image);
      return image;
    }
    if (data && sniffImage(data) !== 'unknown') {
      try {
        const changes = pair.length === 2 || gray || lum || change;
        const raster = changes ? this.rasterOf(data) : null;
        const r = raster ? this.recolor(raster, pair, !!gray, lum, change ? colorIn(xmlChild(change, 'clrFrom'), ctx.theme)?.rgb : undefined) : decodeImageFile(data);
        image = { ref: imageXObjectFromRaster(this.doc, r), width: r.width, height: r.height };
      } catch {
        image = null;
      }
    }
    if (!image) this.notes.add('Some pictures are in a format this does not read and were left out.');
    this.images.set(key, image);
    return image;
  }

  private recolor(r: Raster, pair: Rgb[], gray: boolean, lum: XmlNode | undefined, transparent?: Rgb): Raster {
    const n = r.width * r.height;
    const out = new Uint8Array(n * 3);
    const alpha = r.alpha ? new Uint8Array(r.alpha) : transparent ? new Uint8Array(n).fill(255) : undefined;
    const bright = Number(lum?.attrs.bright ?? 0) / 100000;
    const contrast = Number(lum?.attrs.contrast ?? 0) / 100000;
    const adjust = (v: number): number => {
      if (!lum) return v;
      const c = contrast >= 0 ? (v - 0.5) / Math.max(0.001, 1 - contrast) + 0.5 : (v - 0.5) * (1 + contrast) + 0.5;
      return clamp(c + bright);
    };
    for (let i = 0; i < n; i++) {
      const [a, b, c] = r.components === 1 ? [r.data[i] / 255, r.data[i] / 255, r.data[i] / 255] : [r.data[i * 3] / 255, r.data[i * 3 + 1] / 255, r.data[i * 3 + 2] / 255];
      if (transparent && Math.abs(a - transparent[0]) < 0.01 && Math.abs(b - transparent[1]) < 0.01 && Math.abs(c - transparent[2]) < 0.01) alpha![i] = 0;
      let rgb: number[] = [adjust(a), adjust(b), adjust(c)];
      if (pair.length === 2 || gray) {
        const l = rgb[0] * 0.3 + rgb[1] * 0.59 + rgb[2] * 0.11;
        rgb = pair.length === 2 ? [0, 1, 2].map((k) => pair[0][k] * (1 - l) + pair[1][k] * l) : [l, l, l];
      }
      out[i * 3] = Math.round(rgb[0] * 255);
      out[i * 3 + 1] = Math.round(rgb[1] * 255);
      out[i * 3 + 2] = Math.round(rgb[2] * 255);
    }
    return { width: r.width, height: r.height, components: 3, bpc: 8, data: out, alpha };
  }

  private paintBlip(fill: XmlNode, ctx: DrawContext, path: string, box: Box, ph?: Rgb): string {
    const blip = xmlChild(fill, 'blip');
    const img = this.imageFor(blip, ctx, ph);
    if (!img) return '';
    const res = addXObjectResource(this.doc, ctx.page, img.ref, 'I');
    const opacity = blip ? xmlChild(blip, 'alphaModFix') : undefined;
    const alpha = opacity ? this.alphaOp(Number(opacity.attrs.amt ?? 100000) / 100000, ctx.page) : '';
    const tile = xmlChild(fill, 'tile');
    if (tile) {
      // At the picture's own size, one pixel to 1/96 inch, repeated across the shape.
      const tw = Math.max(1, ((img.width * 72) / 96) * (Number(tile.attrs.sx ?? 100000) / 100000));
      const th = Math.max(1, ((img.height * 72) / 96) * (Number(tile.attrs.sy ?? 100000) / 100000));
      let out = `q ${alpha}${path} W n\n`;
      const across = Math.min(200, Math.ceil(box.w / tw));
      const down = Math.min(200, Math.ceil(box.h / th));
      for (let j = 0; j < down; j++) for (let i = 0; i < across; i++) out += `q ${fmt(tw)} 0 0 ${fmt(th)} ${fmt(box.x + i * tw)} ${fmt(box.y + box.h - (j + 1) * th)} cm /${res} Do Q\n`;
      return `${out}Q\n`;
    }
    const stretch = xmlChild(xmlChild(fill, 'stretch') ?? fill, 'fillRect');
    const [fl, ft, fr, fb] = ['l', 't', 'r', 'b'].map((k) => Number(stretch?.attrs[k] ?? 0) / 100000);
    const dest: Box = { x: box.x + box.w * fl, y: box.y + box.h * fb, w: box.w * (1 - fl - fr), h: box.h * (1 - ft - fb) };
    const crop = xmlChild(fill, 'srcRect');
    const [l, t, r, b] = ['l', 't', 'r', 'b'].map((k) => Number(crop?.attrs[k] ?? 0) / 100000);
    const fullW = dest.w / Math.max(0.01, 1 - l - r);
    const fullH = dest.h / Math.max(0.01, 1 - t - b);
    return `q ${alpha}${path} W n ${fmt(fullW)} 0 0 ${fmt(fullH)} ${fmt(dest.x - l * fullW)} ${fmt(dest.y - b * fullH)} cm /${res} Do Q\n`;
  }

  /** A part related to another. */
  pkgOf(part: Part, type: string): Part | null {
    return this.pkg.related(part, type);
  }

  // ---------------------------------------------------------------- fills and lines

  /** Operators that fill a path, given in page coordinates, with a box for what scales to it. */
  paintFill(fill: XmlNode | undefined, ctx: DrawContext, path: string, box: Box, ph?: Rgb): string {
    if (!fill) return '';
    switch (localName(fill.name)) {
      case 'solidFill': {
        const c = colorIn(fill, ctx.theme, ph);
        return c ? `q ${this.alphaOp(c.alpha, ctx.page)}${c.rgb.map(fmt).join(' ')} rg ${path} f Q\n` : '';
      }
      case 'gradFill':
        return this.paintGradient(fill, ctx, path, box, ph);
      case 'blipFill':
        return this.paintBlip(fill, ctx, path, box, ph);
      case 'pattFill': {
        // A pattern is a texture on a color, and at this size mostly reads as the mix of the two.
        const fg = colorIn(xmlChild(fill, 'fgClr'), ctx.theme, ph)?.rgb;
        const bg = colorIn(xmlChild(fill, 'bgClr'), ctx.theme, ph)?.rgb;
        const pct = /pct(\d+)/.exec(fill.attrs.prst ?? '')?.[1];
        const share = pct ? Number(pct) / 100 : 0.4;
        const mix = fg && bg ? (fg.map((c, i) => c * share + bg[i] * (1 - share)) as Rgb) : (fg ?? bg);
        return mix ? `q ${mix.map(fmt).join(' ')} rg ${path} f Q\n` : '';
      }
      case 'grpFill':
        return ctx.groupFill ? this.paintFill(ctx.groupFill, ctx, path, box, ph) : '';
      default:
        return '';
    }
  }

  private dashOf(name: string | undefined, width: number): string {
    const table: Record<string, number[]> = { dash: [4, 3], sysDash: [3, 1], dot: [1, 3], sysDot: [1, 1], lgDash: [8, 3], dashDot: [4, 3, 1, 3], lgDashDot: [8, 3, 1, 3], lgDashDotDot: [8, 3, 1, 3, 1, 3], sysDashDot: [3, 1, 1, 1], sysDashDotDot: [3, 1, 1, 1, 1, 1] };
    const d = name ? table[name] : undefined;
    return d ? `[${d.map((v) => fmt(v * Math.max(width, 0.5))).join(' ')}] 0 d ` : '';
  }

  /** A shape's line, from what it says and from its theme's style. Null when it has none. */
  lineOf(own: XmlNode | undefined, style: XmlNode | undefined, ctx: DrawContext): { ops: string; rgb: Rgb; width: number } | null {
    if (own && xmlChild(own, 'noFill')) return null;
    const ref = style ? xmlChild(style, 'lnRef') : undefined;
    const idx = Number(ref?.attrs.idx ?? 0);
    const phPaint = colorIn(ref, ctx.theme);
    const base = idx > 0 ? ctx.theme.lines[idx - 1] : undefined;
    if (!own && !base) return null;
    if (!own && base && xmlChild(base, 'noFill')) return null;
    const paintFrom = (ln: XmlNode | undefined): Paint | null => {
      if (!ln) return null;
      const solid = xmlChild(ln, 'solidFill');
      if (solid) return colorIn(solid, ctx.theme, phPaint?.rgb);
      const grad = xmlChild(ln, 'gradFill');
      const stop = grad ? xmlDescend(grad, 'gs')[0] : undefined;
      return stop ? colorIn(stop, ctx.theme, phPaint?.rgb) : null;
    };
    const paint = paintFrom(own) ?? paintFrom(base) ?? phPaint;
    if (!paint) return null;
    const width = own?.attrs.w !== undefined ? pt(own.attrs.w) : base?.attrs.w !== undefined ? pt(base.attrs.w) : 0.75;
    if (width <= 0) return null;
    const dash = (own && xmlChild(own, 'prstDash')?.attrs.val) ?? (base && xmlChild(base, 'prstDash')?.attrs.val);
    const capName = own?.attrs.cap ?? base?.attrs.cap;
    const cap = capName === 'rnd' ? 1 : capName === 'sq' ? 2 : 0;
    const joinFrom = own ?? base;
    const join = joinFrom && xmlChild(joinFrom, 'round') ? 1 : joinFrom && xmlChild(joinFrom, 'bevel') ? 2 : 0;
    const ops = `${this.alphaOp(paint.alpha, ctx.page, true)}${paint.rgb.map(fmt).join(' ')} RG ${fmt(width)} w ${cap ? `${cap} J ` : ''}${join ? `${join} j ` : ''}${this.dashOf(dash, width)}`;
    return { ops, rgb: paint.rgb, width };
  }

  /** The head of an arrow on a line's end, pointing along the way it arrives. */
  private arrowHead(end: XmlNode, x: number, y: number, fromX: number, fromY: number, line: { rgb: Rgb; width: number }, box: Box): string {
    const type = end.attrs.type;
    if (!type || type === 'none') return '';
    const scale = (name: string | undefined): number => (name === 'sm' ? 2 : name === 'lg' ? 5 : 3);
    const lw = Math.max(line.width, 1);
    const len = scale(end.attrs.len) * lw;
    const half = (scale(end.attrs.w) * lw) / 2;
    const d = Math.hypot(x - fromX, y - fromY) || 1;
    const [ux, uy] = [(x - fromX) / d, (y - fromY) / d];
    const [nx, ny] = [-uy, ux];
    const P = (a: number, b: number): PathCommand => ['L', x + ux * a + nx * b, y + uy * a + ny * b];
    const shape = (cmds: PathCommand[]): PathCommand[] => cmds.map((c, i) => (i === 0 && c[0] === 'L' ? ['M', c[1], c[2]] : c));
    const color = line.rgb.map(fmt).join(' ');
    if (type === 'arrow') return `q ${color} RG ${fmt(line.width)} w 1 J 1 j ${pathOps(shape([P(-len, half), P(0, 0), P(-len, -half)]), box)} S Q\n`;
    let cmds: PathCommand[];
    if (type === 'diamond') cmds = [P(0, 0), P(-len / 2, half), P(-len, 0), P(-len / 2, -half), ['Z']];
    else if (type === 'oval') {
      const pieces = 12;
      cmds = [];
      for (let i = 0; i < pieces; i++) cmds.push(P(Math.cos((i * 2 * Math.PI) / pieces) * (len / 2), Math.sin((i * 2 * Math.PI) / pieces) * half));
      cmds.push(['Z']);
    } else if (type === 'stealth') cmds = [P(0, 0), P(-len, half), P(-len * 0.7, 0), P(-len, -half), ['Z']];
    else cmds = [P(0, 0), P(-len, half), P(-len, -half), ['Z']];
    return `q ${color} rg ${pathOps(shape(cmds), box)} f Q\n`;
  }

  // ---------------------------------------------------------------- reading text

  /** Reads paragraphs, walking from what each says for itself out to where styles come from. */
  private mathTheme!: Theme;

  readParagraphs(body: XmlNode, origin: TextOrigin, ctx: DrawContext, scale = 1, spacingCut = 0): Para[] {
    this.mathTheme = ctx.theme;
    const out: Para[] = [];
    const counters = new Map<number, { type: string; next: number }>();
    const levelKey = (n: number): string => (n === 0 ? 'lvl1pPr' : `lvl${n + 1}pPr`);
    for (const p of xmlChildren(body, 'p')) {
      const pPr = xmlChild(p, 'pPr');
      const level = Math.min(8, Number(pPr?.attrs.lvl ?? 0) || 0);
      const pick = (lists: XmlNode[]): XmlNode[] => lists.flatMap((list) => {
        const direct = xmlChild(list, levelKey(level));
        return direct ? [direct] : [];
      });
      const ownLevels = pick(origin.own);
      const restLevels = pick(origin.rest);
      const nodes = [...(pPr ? [pPr] : []), ...ownLevels, ...restLevels];
      const attr = (name: string): string | undefined => {
        for (const n of nodes) if (n.attrs[name] !== undefined) return n.attrs[name];
        return undefined;
      };
      const child = (name: string): XmlNode | undefined => {
        for (const n of nodes) {
          const c = xmlChild(n, name);
          if (c) return c;
        }
        return undefined;
      };
      const ownRun = ownLevels.map((n) => xmlChild(n, 'defRPr')).filter((x): x is XmlNode => !!x);
      const restRun = restLevels.map((n) => xmlChild(n, 'defRPr')).filter((x): x is XmlNode => !!x);
      const runProps = (rPr: XmlNode | undefined): Omit<Run, 'text'> => {
        const near = [...(rPr ? [rPr] : []), ...ownRun];
        const all = [...near, ...restRun];
        const a = (name: string): string | undefined => {
          for (const n of all) if (n.attrs[name] !== undefined) return n.attrs[name];
          return undefined;
        };
        const paint = (list: XmlNode[]): Paint | null => {
          for (const n of list) {
            const solid = xmlChild(n, 'solidFill');
            if (solid) return colorIn(solid, ctx.theme);
            const grad = xmlChild(n, 'gradFill');
            const stop = grad ? xmlDescend(grad, 'gs')[0] : undefined;
            if (stop) return colorIn(stop, ctx.theme);
          }
          return null;
        };
        const family = (list: XmlNode[]): string | undefined => {
          for (const n of list) {
            const f = xmlChild(n, 'latin')?.attrs.typeface;
            if (f) return f;
          }
          return undefined;
        };
        // A shape's style reference comes between what is near it and what its master says.
        const color = paint(near) ?? (origin.styleColor ? { rgb: origin.styleColor, alpha: 1 } : null) ?? paint(restRun);
        const named = family(near) ?? origin.styleFamily ?? family(restRun);
        const link = rPr ? xmlChild(rPr, 'hlinkClick') : undefined;
        const rel = link?.attrs['r:id'] ? ctx.part.rels.get(link.attrs['r:id']) : undefined;
        const href = rel?.external ? rel.target : undefined;
        const fallback = color?.rgb ?? origin.fallbackColor ?? ctx.theme.colors.get(ctx.theme.map.tx1 ?? 'dk1') ?? [0, 0, 0];
        const size = (Number(a('sz')) || ctx.defaultSize * 100) / 100;
        const highlight = rPr ? colorIn(xmlChild(rPr, 'highlight'), ctx.theme)?.rgb : undefined;
        const shadowNode = rPr ? xmlChild(xmlChild(rPr, 'effectLst') ?? rPr, 'outerShdw') : undefined;
        const shadowPaint = shadowNode ? colorIn(shadowNode, ctx.theme) : null;
        const shadowAngle = ((Number(shadowNode?.attrs.dir ?? 0) / 60000) * Math.PI) / 180;
        const shadow = shadowNode ? { dx: pt(shadowNode.attrs.dist) * Math.cos(shadowAngle), dy: -pt(shadowNode.attrs.dist) * Math.sin(shadowAngle), rgb: shadowPaint?.rgb ?? ([0, 0, 0] as Rgb), alpha: shadowPaint?.alpha ?? 1 } : undefined;
        return {
          shadow,
          size: Math.max(1, size * scale),
          bold: a('b') === '1' || a('b') === 'true',
          italic: a('i') === '1' || a('i') === 'true',
          underline: (!!a('u') && a('u') !== 'none') || !!href,
          strike: !!a('strike') && a('strike') !== 'noStrike',
          color: href ? (ctx.theme.colors.get('hlink') ?? fallback) : fallback,
          alpha: color?.alpha ?? 1,
          family: resolveFamily(named, ctx.theme, origin.fallbackFamily),
          baseline: Number(a('baseline') ?? 0) / 100000,
          spacing: (Number(a('spc') ?? 0) / 100) * scale,
          kern: a('kern') !== undefined && size * scale >= Number(a('kern')) / 100,
          caps: a('cap') ?? 'none',
          href,
          highlight,
        };
      };
      const runs: Run[] = [];
      for (const c of xmlChildren(p)) {
        const name = localName(c.name);
        if (name === 'r') {
          const text = xmlText(xmlChild(c, 't'));
          if (text) runs.push({ text, ...runProps(xmlChild(c, 'rPr')) });
        } else if (name === 'fld') {
          let text = xmlText(xmlChild(c, 't'));
          if (c.attrs.type === 'slidenum' && ctx.slideNumber !== undefined) text = String(ctx.slideNumber);
          else if (c.attrs.type === 'datetime1') {
            const d = new Date();
            text = `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
          }
          if (text) runs.push({ text, ...runProps(xmlChild(c, 'rPr')) });
        } else if (name === 'br') runs.push({ text: '', newline: true, ...runProps(xmlChild(c, 'rPr')) });
        else if (name === 'm' || name === 'AlternateContent') {
          // An equation stands for itself. Some come wrapped in a choice with a plain fallback.
          const holder = name === 'm' ? c : xmlDescend(c, 'm')[0];
          const equation = holder ? xmlChildren(holder).find((k) => /^oMath(Para)?$/.test(localName(k.name))) : undefined;
          if (equation) {
            const inner = xmlDescend(equation, 'r').map((k) => xmlChildren(k).find((q) => q.name === 'a:rPr')).find(Boolean);
            runs.push({ text: '', math: equation, ...runProps(inner) });
          }
        }
      }
      const blank: Run = { text: '', ...runProps(xmlChild(p, 'endParaRPr')) };
      const size = runs.length ? Math.max(...runs.map((r) => r.size)) : blank.size;
      const spacing = (node: XmlNode | undefined): { pct?: number; pts?: number } => {
        const pct = node ? xmlChild(node, 'spcPct') : undefined;
        const pts = node ? xmlChild(node, 'spcPts') : undefined;
        return { pct: pct ? Number(pct.attrs.val) / 100000 : undefined, pts: pts ? Number(pts.attrs.val) / 100 : undefined };
      };
      const line = spacing(child('lnSpc'));
      const before = spacing(child('spcBef'));
      const after = spacing(child('spcAft'));
      // Only the nearest word on bullets counts, and it may be that there are none.
      const bulletNode = nodes.find((n) => xmlChild(n, 'buNone') || xmlChild(n, 'buChar') || xmlChild(n, 'buAutoNum') || xmlChild(n, 'buBlip'));
      let bullet: Para['bullet'];
      const hasText = runs.some((r) => r.text || r.math);
      const counter = counters.get(level);
      if (bulletNode && hasText && !xmlChild(bulletNode, 'buNone')) {
        const face = child('buFont')?.attrs.typeface;
        const useTextFont = !face || xmlChild(nodes.find((n) => xmlChild(n, 'buFont') || xmlChild(n, 'buFontTx')) ?? bulletNode, 'buFontTx');
        const first = runs.find((r) => r.text);
        const auto = xmlChild(bulletNode, 'buAutoNum');
        const pct = child('buSzPct');
        const pts = child('buSzPts');
        const colorNode = nodes.find((n) => xmlChild(n, 'buClr') || xmlChild(n, 'buClrTx'));
        const color = colorNode && xmlChild(colorNode, 'buClr') ? colorIn(xmlChild(colorNode, 'buClr'), ctx.theme)?.rgb : undefined;
        const common = { color, scale: pct ? Number(pct.attrs.val) / 100000 : 1, size: pts ? Number(pts.attrs.val) / 100 : undefined, family: resolveFamily(useTextFont ? undefined : face, ctx.theme, first?.family ?? origin.fallbackFamily) };
        if (auto) {
          const type = auto.attrs.type ?? 'arabicPeriod';
          const start = Number(auto.attrs.startAt ?? 1);
          const n = counter && counter.type === type ? counter.next : start;
          counters.set(level, { type, next: n + 1 });
          for (const k of counters.keys()) if (k > level) counters.delete(k);
          bullet = { text: autoNumber(type, n), ...common };
        } else {
          const ch = xmlChild(bulletNode, 'buChar');
          const raw = ch?.attrs.char ?? '•';
          const symbolic = /wingdings|symbol|webdings/i.test(face ?? '');
          const point = raw.codePointAt(0) ?? 0x2022;
          // Symbol fonts keep their marks in a private range of their own.
          const symbol = symbolic && face ? { family: face, char: String.fromCharCode(point >= 0xf000 ? point : 0xf000 + point) } : undefined;
          bullet = { text: symbolic ? symbolBullet(raw) : raw, ...common, family: symbolic ? 'Arial' : common.family, symbol };
          counters.delete(level);
        }
      } else if (hasText) {
        counters.delete(level);
        for (const k of counters.keys()) if (k > level) counters.delete(k);
      }
      out.push({
        runs,
        align: attr('algn') ?? 'l',
        marL: pt(attr('marL')),
        marR: pt(attr('marR')),
        indent: pt(attr('indent')),
        bullet,
        lineFactor: Math.max(0.1, (line.pct ?? 1) - spacingCut),
        lineExact: line.pts,
        before: (before.pts ?? (before.pct ?? 0) * size * 1.2) * (spacingCut ? 1 - spacingCut : 1),
        after: (after.pts ?? (after.pct ?? 0) * size * 1.2) * (spacingCut ? 1 - spacingCut : 1),
        size,
        tab: pt(attr('defTabSz'), 72),
        blank,
      });
    }
    return out;
  }

  // ---------------------------------------------------------------- laying out text

  /** Breaks paragraphs into lines for a column of a given width. */
  layoutText(paras: Para[], width: number, wrap: boolean): TextBlock {
    const fontFor = (r: Run, text: string): FontHandle => fontsOf(this.doc).forFamily(r.family, text || ' ', { bold: r.bold, italic: r.italic });
    const lines: Line[] = [];
    for (const p of paras) {
      // A bullet hangs in the indent, so text beside it starts at the margin.
      const room = (first: boolean): number => Math.max(4, width - p.marL - p.marR - (first && !(p.bullet && p.indent < 0) ? p.indent : 0));
      const start = (first: boolean): Line => ({ pieces: [], width: 0, ascent: 0, descent: 0, gap: 0, para: p, first, indent: p.marL + (first ? p.indent : 0), last: false });
      let current = start(true);
      const finish = (last: boolean): void => {
        // Spaces at the end of a line take no room.
        while (current.pieces.length && !current.pieces[current.pieces.length - 1].text.trim() && !current.pieces[current.pieces.length - 1].math) current.width -= current.pieces.pop()!.width;
        const faces = current.pieces.length ? current.pieces : [{ font: fontFor(p.blank, ' '), size: p.size } as Piece];
        // PowerPoint sets a single line at 1.2 times its size whatever the font, and the font says where the baseline falls in it.
        let natural = 0;
        for (const q of faces) {
          if (q.math) {
            natural = Math.max(natural, q.math.asc + q.math.desc);
            current.descent = Math.max(current.descent, q.math.desc);
            continue;
          }
          const m = fontLine(q.font);
          const full = q.run?.baseline ? q.size / 0.66 : q.size;
          natural = Math.max(natural, 1.2 * full);
          current.descent = Math.max(current.descent, (m.descent / (m.ascent + m.descent + m.gap)) * 1.2 * full);
        }
        current.ascent = natural - current.descent;
        current.last = last;
        lines.push(current);
        current = start(false);
      };
      const place = (text: string, r: Run, fullSize: number): void => {
        const font = fontFor(r, text);
        const size = r.baseline ? fullSize * 0.66 : fullSize;
        const measure = (t: string): number => font.widthOf(t, size) + r.spacing * t.length + (r.kern && font.kerningOf ? (font.kerningOf(t).reduce((a, b) => a + b, 0) * size) / 1000 : 0);
        let w = measure(text);
        const blank = !text.trim();
        if (text === '\t') {
          const stop = p.tab > 0 ? p.tab : 72;
          w = Math.max(1, (Math.floor((current.width + current.indent) / stop) + 1) * stop - current.width - current.indent);
        }
        if (wrap && !blank && current.pieces.length && current.width + w > room(current.first) + 0.01) finish(false);
        if (blank && !current.pieces.length && !current.first) return;
        if (wrap && !blank && !current.pieces.length && w > room(current.first) + 0.01 && text.length > 1) {
          // A word wider than the whole line breaks where it must.
          let piece = '';
          for (const ch of text) {
            const test = piece + ch;
            if (measure(test) > room(current.first) && piece) {
              current.pieces.push({ text: piece, run: r, font, size, width: measure(piece) });
              current.width += current.pieces[current.pieces.length - 1].width;
              finish(false);
              piece = ch;
            } else piece = test;
          }
          text = piece;
          w = measure(text);
        }
        current.pieces.push({ text, run: r, font, size, width: w });
        current.width += w;
      };
      for (const r of p.runs) {
        if (r.newline) {
          finish(false);
          continue;
        }
        if (r.math) {
          const display = localName(r.math.name) === 'oMathPara';
          const picture = layoutMath(r.math, {
            doc: this.doc,
            size: r.size,
            color: r.color,
            notes: this.notes,
            runLook: (rPr) => {
              const size = Number(rPr?.attrs.sz);
              const fill = rPr ? colorIn(xmlChild(rPr, 'solidFill'), this.mathTheme) : null;
              return { size: size > 0 ? size / 100 : undefined, color: fill?.rgb };
            },
          }, { display, width: display && wrap ? room(current.first) : undefined });
          if (wrap && current.pieces.length && current.width + picture.w > room(current.first) + 0.01) finish(false);
          current.pieces.push({ text: '', run: r, font: fontFor(r, ' '), size: r.size, width: picture.w, math: picture });
          current.width += picture.w;
          continue;
        }
        const tokens = r.text.match(/\t|[^\S\t]+|[⺀-鿿가-힯豈-﫿＀-￯]|[^\s⺀-鿿가-힯豈-﫿＀-￯]+/g) ?? [];
        for (const token of tokens) {
          if (r.caps === 'all') place(token.toUpperCase(), r, r.size);
          else if (r.caps === 'small') {
            // Small capitals are capitals set smaller, where the letters were lowercase.
            for (const part of token.match(/\p{Ll}+|\P{Ll}+/gu) ?? []) place(part.toUpperCase(), r, /\p{Ll}/u.test(part) ? r.size * 0.8 : r.size);
          } else place(token, r, r.size);
        }
      }
      finish(true);
    }
    let height = 0;
    lines.forEach((l, i) => {
      height += this.lineHeight(l);
      if (l.first && i > 0) height += l.para.before + lines[i - 1].para.after;
    });
    return { lines, height };
  }

  private lineHeight(l: Line): number {
    return l.para.lineExact ?? (l.ascent + l.descent + l.gap) * l.para.lineFactor;
  }

  /** Operators for laid-out text, in a space where the box is at (x, y) with y up. */
  drawLines(block: TextBlock, ctx: DrawContext, x: number, top: number, width: number): string {
    let out = '';
    let pen = top;
    const doc = this.doc;
    block.lines.forEach((l, i) => {
      if (l.first && i > 0) pen -= l.para.before + block.lines[i - 1].para.after;
      const height = this.lineHeight(l);
      // Spacing takes from, or adds to, what is above the text.
      const baseline = pen - height + l.descent;
      pen -= height;
      const left = x + l.indent;
      const room = width - l.indent - l.para.marR;
      const align = l.para.align;
      const hanging = l.first && l.para.bullet && l.para.indent < 0 ? -l.para.indent : 0;
      const startX = align === 'ctr' ? left + hanging + (room - hanging - l.width) / 2 : align === 'r' ? left + room - l.width : left + hanging;
      const spaces = l.pieces.filter((q) => !q.text.trim() && q.text !== '\t' && !q.math).length;
      const stretch = (align === 'just' || align === 'dist' || align === 'justLow' || align === 'thaiDist') && !l.last && spaces > 0 ? Math.max(0, room - l.width) / spaces : 0;
      if (l.first && l.para.bullet) {
        const b = l.para.bullet;
        const lead = l.pieces[0];
        const size = b.size ?? (lead?.size ?? l.para.size) * b.scale;
        let mark = b.text;
        let font = fontsOf(doc).forFamily(b.family, mark, {});
        if (b.symbol) {
          const real = fontsOf(doc).forFamily(b.symbol.family, b.symbol.char, {});
          if (real.embedded && real.canDisplay(b.symbol.char)) {
            mark = b.symbol.char;
            font = real;
          }
        }
        if (!font.canDisplay(mark)) {
          mark = '•';
          font = fontsOf(doc).forFamily('Arial', mark, {});
        }
        const res = addFontResource(doc, ctx.page, font);
        const color = b.color ?? lead?.run.color ?? [0, 0, 0];
        out += `BT ${color.map(fmt).join(' ')} rg /${res} ${fmt(size)} Tf ${fmt(x + l.para.marL + l.para.indent)} ${fmt(baseline)} Td ${hexString(font.encodeString(mark))} Tj ET\n`;
      }
      let cursor = startX;
      // Neighbors alike go together, so that what reads as one word is one string.
      const merged: Piece[] = [];
      for (const q of l.pieces) {
        const last = merged[merged.length - 1];
        if (last && last.run === q.run && last.font === q.font && last.size === q.size && !stretch && q.text !== '\t' && last.text !== '\t' && !q.math && !last.math) {
          last.text += q.text;
          last.width += q.width;
        } else merged.push({ ...q });
      }
      for (const q of merged) {
        const r = q.run;
        if (q.math) {
          out += q.math.paint(cursor, baseline, ctx.page);
          cursor += q.width;
          continue;
        }
        const res = addFontResource(doc, ctx.page, q.font);
        const size = q.size;
        const rise = r.baseline ? (r.baseline * q.size) / 0.66 : 0;
        const width = q.width + (stretch && !q.text.trim() ? stretch : 0);
        const color = r.color.map(fmt).join(' ');
        if (r.highlight && q.text.trim()) out += `q ${r.highlight.map(fmt).join(' ')} rg ${fmt(cursor)} ${fmt(baseline - l.descent)} ${fmt(width)} ${fmt(l.ascent + l.descent)} re f Q\n`;
        const shadowShapes = r.shadow && q.text.trim() ? lettersAsShapes(q.font, q.text, size, r.spacing, r.kern, cursor + r.shadow.dx, baseline + rise + r.shadow.dy) : null;
        if (r.shadow && shadowShapes) out += `q ${this.alphaOp(r.shadow.alpha, ctx.page)}${r.shadow.rgb.map(fmt).join(' ')} rg ${shadowShapes}Q\n`;
        else if (r.shadow && q.text.trim()) {
          out += `q BT ${this.alphaOp(r.shadow.alpha, ctx.page)}${r.shadow.rgb.map(fmt).join(' ')} rg /${res} ${fmt(size)} Tf ${r.spacing ? `${fmt(r.spacing)} Tc ` : ''}${fmt(cursor + r.shadow.dx)} ${fmt(baseline + rise + r.shadow.dy)} Td ${showOp(q.font, q.text, r.kern)} ET Q\n`;
        }
        if (q.text !== '\t' && q.text.length) {
          out += `BT ${this.alphaOp(r.alpha, ctx.page)}${color} rg /${res} ${fmt(size)} Tf ${r.spacing ? `${fmt(r.spacing)} Tc ` : ''}${fmt(cursor)} ${fmt(baseline + rise)} Td ${showOp(q.font, q.text, r.kern)} ${r.spacing ? '0 Tc ' : ''}ET\n`;
        }
        if ((r.underline || r.strike) && width > 0 && q.text.trim()) {
          const ly = baseline + (r.underline ? -size * 0.12 : size * 0.3);
          out += `q ${color} RG ${fmt(Math.max(0.5, size * 0.05))} w ${fmt(cursor)} ${fmt(ly)} m ${fmt(cursor + width)} ${fmt(ly)} l S Q\n`;
        }
        if (r.href && ctx.link && q.text.trim()) ctx.link({ x: cursor, y: baseline - size * 0.2, w: width, h: size * 1.1 }, r.href);
        cursor += width;
      }
    });
    return out;
  }

  /** Text in a box, in page coordinates, as a shape's body properties say. */
  drawBody(paras: Para[], ctx: DrawContext, box: Box, o: { insets: { l: number; t: number; r: number; b: number }; anchor: string; center: boolean; wrap: boolean; vert: string; columns: number; columnGap: number }): string {
    const vertical = o.vert === 'vert' || o.vert === 'eaVert' || o.vert === 'mongolianVert' || o.vert === 'wordArtVertRtl';
    const up = o.vert === 'vert270';
    const turned = vertical || up;
    const w = turned ? box.h : box.w;
    const h = turned ? box.w : box.h;
    const ins = vertical ? { l: o.insets.t, r: o.insets.b, t: o.insets.r, b: o.insets.l } : up ? { l: o.insets.b, r: o.insets.t, t: o.insets.l, b: o.insets.r } : o.insets;
    const inner = Math.max(4, w - ins.l - ins.r);
    const columns = Math.max(1, Math.min(16, o.columns));
    const columnWidth = columns > 1 ? (inner - o.columnGap * (columns - 1)) / columns : inner;
    const block = this.layoutText(paras, columnWidth, o.wrap);
    let body = '';
    const room = h - ins.t - ins.b;
    if (columns > 1) {
      // Lines fill one column and move on to the next.
      let start = 0;
      for (let c = 0; c < columns && start < block.lines.length; c++) {
        let used = 0;
        let end = start;
        while (end < block.lines.length && (used + this.lineHeight(block.lines[end]) <= room + 0.5 || end === start)) used += this.lineHeight(block.lines[end++]);
        const part: TextBlock = { lines: block.lines.slice(start, end), height: used };
        body += this.drawLines(part, ctx, ins.l + c * (columnWidth + o.columnGap), h - ins.t, columnWidth);
        start = end;
      }
    } else {
      const top = h - ins.t;
      const bottom = ins.b;
      const pen = o.anchor === 'ctr' ? (top + bottom + block.height) / 2 : o.anchor === 'b' ? bottom + block.height : top;
      let shift = 0;
      if (o.center && block.lines.length) {
        const widest = Math.max(...block.lines.map((l) => l.width + l.indent));
        shift = (inner - widest) / 2;
      }
      body = this.drawLines(block, ctx, ins.l + shift, pen, inner);
    }
    if (!body) return '';
    const matrix = vertical ? `0 -1 1 0 ${fmt(box.x)} ${fmt(box.y + box.h)}` : up ? `0 1 -1 0 ${fmt(box.x + box.w)} ${fmt(box.y)}` : `1 0 0 1 ${fmt(box.x)} ${fmt(box.y)}`;
    return `q ${matrix} cm\n${body}Q\n`;
  }

  // ---------------------------------------------------------------- shapes

  /** The outline a shape's properties ask for. */
  outlineOf(holder: XmlNode | undefined, w: number, h: number): ShapeOutline {
    const prst = holder ? xmlChild(holder, 'prstGeom') : undefined;
    const cust = holder ? xmlChild(holder, 'custGeom') : undefined;
    if (cust) {
      const path = customPath(cust, w, h);
      if (path.length) return { path };
    }
    const kind = prst?.attrs.prst ?? 'rect';
    const adj = new Map<string, number>();
    for (const gd of prst ? xmlDescend(prst, 'gd') : []) {
      const m = /^val\s+(-?\d+)/.exec(gd.attrs.fmla ?? '');
      if (m) adj.set(gd.attrs.name, Number(m[1]));
    }
    const known = presetOutline(kind, w, h, adj);
    if (known) return known;
    this.notes.add(`Some drawn shapes have outlines this does not know, such as ${kind}, and show as rectangles.`);
    return presetOutline('rect', w, h, adj)!;
  }

  /** Draws a shape. */
  drawShape(sp: XmlNode, ctx: DrawContext, inherited: Inherited = NOTHING_INHERITED): string {
    const nv = xmlChildren(sp).find((c) => /^nv\w+Pr$/.test(localName(c.name)));
    if (nv && xmlChild(nv, 'cNvPr')?.attrs.hidden === '1') return '';
    const spPr = xmlChild(sp, 'spPr');
    const chain = [...(spPr ? [spPr] : []), ...inherited.spPr];
    const xfrm = chain.map((n) => xmlChild(n, 'xfrm')).find((n) => n);
    const g = geometryOf(xfrm, ctx.group);
    if (!g) return '';
    const flips = { h: g.flipH !== !!ctx.group.flipH, v: g.flipV !== !!ctx.group.flipV };
    const y = ctx.H - g.y - g.h;
    const box: Box = { x: g.x, y, w: g.w, h: g.h };
    const holder = chain.find((n) => xmlChild(n, 'prstGeom') || xmlChild(n, 'custGeom'));
    const outline = this.outlineOf(holder, g.w, g.h);
    const path = pathOps(outline.path, box);
    const style = xmlChild(sp, 'style') ?? inherited.style;
    let fill: XmlNode | undefined;
    for (const n of chain) {
      fill = xmlChildren(n).find((c) => /^(solidFill|gradFill|blipFill|pattFill|noFill|grpFill)$/.test(localName(c.name)));
      if (fill) break;
    }
    let draw = '';
    if (fill && localName(fill.name) === 'noFill') fill = undefined;
    else if (!fill && style) {
      const ref = xmlChild(style, 'fillRef');
      const idx = Number(ref?.attrs.idx ?? 0);
      const paint = colorIn(ref, ctx.theme);
      if (paint && idx > 0) {
        const themed = idx >= 1001 ? ctx.theme.backgrounds[idx - 1001] : ctx.theme.fills[idx - 1];
        const here = ctx.theme.part ? { ...ctx, part: ctx.theme.part } : ctx;
        if (!outline.open) draw += themed ? this.paintFill(themed, here, path, box, paint.rgb) : `q ${paint.rgb.map(fmt).join(' ')} rg ${path} f Q\n`;
      }
    }
    if (fill && !outline.open) draw += this.paintFill(fill, ctx, path, box);
    const ownLine = chain.map((n) => xmlChild(n, 'ln')).find((n) => n);
    const line = this.lineOf(ownLine, style, ctx);
    if (line) {
      draw += `q ${line.ops}${path} S Q\n`;
      if (outline.detail) draw += `q ${line.ops}${pathOps(outline.detail, box)} S Q\n`;
      if (ownLine && outline.open) draw += this.lineEnds(outline.path, ownLine, line, box);
    }
    const body = xmlChild(sp, 'txBody');
    const text = body && xmlDescend(body, 't').some((t) => xmlText(t)) ? this.shapeText(sp, body, ctx, inherited, g, outline, style, flips) : '';
    const effects = this.effectsOf(chain, style, ctx);
    if (effects) {
      const hasFill = !!fill || (!!style && Number(xmlChild(style, 'fillRef')?.attrs.idx ?? 0) > 0 && !(chain.some((n) => xmlChild(n, 'noFill'))));
      const parts = this.applyEffects(effects, outline.path, box, { fill: hasFill && !outline.open, line: line?.width ?? 0, shape: draw, text, ctx, g });
      draw = parts.shape;
      const turned = draw ? `q ${turnOp(g, ctx.H, flips, g.rot)}${draw}Q\n` : '';
      return turned + (parts.keepText ? text : '');
    }
    let out = draw ? `q ${turnOp(g, ctx.H, flips, g.rot)}${draw}Q\n` : '';
    out += text;
    return out;
  }

  private lineEnds(path: PathCommand[], ln: XmlNode, line: { rgb: Rgb; width: number }, box: Box): string {
    const head = xmlChild(ln, 'headEnd');
    const tail = xmlChild(ln, 'tailEnd');
    const points: Array<[number, number]> = [];
    for (const c of path) {
      if (c[0] === 'M' || c[0] === 'L') points.push([c[1], c[2]]);
      else if (c[0] === 'C') points.push([c[3], c[4]], [c[5], c[6]]);
    }
    if (points.length < 2) return '';
    let out = '';
    if (head) out += this.arrowHead(head, points[0][0], points[0][1], points[1][0], points[1][1], line, box);
    if (tail) out += this.arrowHead(tail, points[points.length - 1][0], points[points.length - 1][1], points[points.length - 2][0], points[points.length - 2][1], line, box);
    return out;
  }

  private shapeText(sp: XmlNode, body: XmlNode, ctx: DrawContext, inherited: Inherited, g: Geometry, outline: ShapeOutline, style: XmlNode | undefined, flips: { h: boolean; v: boolean }): string {
    const own = xmlChild(body, 'lstStyle');
    const fontRef = style ? xmlChild(style, 'fontRef') : undefined;
    const styleFamily = fontRef?.attrs.idx === 'major' ? '+mj-lt' : fontRef?.attrs.idx === 'minor' ? '+mn-lt' : undefined;
    const origin: TextOrigin = {
      own: [...(own ? [own] : []), ...inherited.lists],
      rest: inherited.styles,
      styleColor: colorIn(fontRef, ctx.theme)?.rgb,
      styleFamily,
      fallbackFamily: inherited.family === 'title' ? ctx.theme.majorFont : ctx.theme.minorFont,
    };
    const props = [xmlChild(body, 'bodyPr'), ...inherited.bodies].filter((n): n is XmlNode => !!n);
    const prop = (name: string): string | undefined => {
      for (const n of props) if (n.attrs[name] !== undefined) return n.attrs[name];
      return undefined;
    };
    const fit = props.map((n) => xmlChild(n, 'normAutofit')).find((n) => n);
    const scale = fit?.attrs.fontScale ? Number(fit.attrs.fontScale) / 100000 : 1;
    const cut = fit?.attrs.lnSpcReduction ? Number(fit.attrs.lnSpcReduction) / 100000 : 0;
    const paras = this.readParagraphs(body, origin, ctx, scale, cut);
    const insets = { l: pt(prop('lIns'), 7.2), r: pt(prop('rIns'), 7.2), t: pt(prop('tIns'), 3.6), b: pt(prop('bIns'), 3.6) };
    // A diagram's text can have a box of its own, and a shape's outline can keep it to part of itself.
    const own2 = xmlChild(sp, 'txXfrm');
    const tg = own2 ? geometryOf(own2, ctx.group) : null;
    let area: Box;
    if (tg) area = { x: tg.x, y: ctx.H - tg.y - tg.h, w: tg.w, h: tg.h };
    else if (outline.text) {
      const [l, t, r, b] = outline.text;
      area = { x: g.x + l, y: ctx.H - g.y - b, w: Math.max(0, r - l), h: Math.max(0, b - t) };
    } else area = { x: g.x, y: ctx.H - g.y - g.h, w: g.w, h: g.h };
    const text = this.drawBody(paras, ctx, area, {
      insets,
      anchor: prop('anchor') ?? 't',
      center: prop('anchorCtr') === '1',
      wrap: prop('wrap') !== 'none',
      vert: prop('vert') ?? 'horz',
      columns: Number(prop('numCol') ?? 1),
      columnGap: pt(prop('spcCol')),
    });
    if (!text) return '';
    // Text turns with its shape, but never reads mirrored: a shape flipped top to bottom has it upside down instead.
    const turn = g.rot + (tg ? tg.rot : 0) + (flips.v ? 180 : 0);
    const pivot = tg ?? g;
    return `q ${turnOp(pivot, ctx.H, { h: false, v: false }, turn)}${text}Q\n`;
  }

  /** Draws a picture. */
  drawPicture(pic: XmlNode, ctx: DrawContext, inherited: Inherited = NOTHING_INHERITED): string {
    const nv = xmlChildren(pic).find((c) => /^nv\w+Pr$/.test(localName(c.name)));
    if (nv && xmlChild(nv, 'cNvPr')?.attrs.hidden === '1') return '';
    const spPr = xmlChild(pic, 'spPr');
    const chain = [...(spPr ? [spPr] : []), ...inherited.spPr];
    const g = geometryOf(chain.map((n) => xmlChild(n, 'xfrm')).find((n) => n), ctx.group);
    if (!g) return '';
    const flips = { h: g.flipH !== !!ctx.group.flipH, v: g.flipV !== !!ctx.group.flipV };
    const box: Box = { x: g.x, y: ctx.H - g.y - g.h, w: g.w, h: g.h };
    const holder = chain.find((n) => xmlChild(n, 'prstGeom') || xmlChild(n, 'custGeom'));
    const outline = this.outlineOf(holder, g.w, g.h);
    const path = pathOps(outline.path, box);
    const fill = xmlChild(pic, 'blipFill');
    let draw = fill ? this.paintBlip(fill, ctx, path, box) : '';
    if (!draw) return '';
    const line = this.lineOf(chain.map((n) => xmlChild(n, 'ln')).find((n) => n), xmlChild(pic, 'style'), ctx);
    if (line) draw += `q ${line.ops}${path} S Q\n`;
    const effects = this.effectsOf(chain, xmlChild(pic, 'style'), ctx);
    if (effects) draw = this.applyEffects(effects, outline.path, box, { fill: true, line: line?.width ?? 0, shape: draw, text: '', ctx, g }).shape;
    return `q ${turnOp(g, ctx.H, flips, g.rot)}${draw}Q\n`;
  }
}

/** A shape with its place replaced, for when something other than its own properties says where it goes. */
/** Which branch of a choice to read. Equations are read for what they say. Otherwise the fallback is the one all readers can show. */
export function alternateBranch(c: XmlNode): XmlNode | undefined {
  const choices = xmlChildren(c, 'Choice');
  const readable = choices.find((k) => xmlDescend(k, 'oMath').length > 0 || xmlDescend(k, 'oMathPara').length > 0 || xmlDescend(k, 'graphicData').some((d) => /chartex/.test(d.attrs.uri ?? '')));
  return readable ?? xmlChild(c, 'Fallback') ?? choices[0];
}

export function withBox(node: XmlNode, holderName: string, box: { x: number; y: number; w: number; h: number }): XmlNode {
  const emu = (v: number): string => String(Math.round(v * EMU));
  const clone: XmlNode = { ...node, children: node.children.map((c) => c) };
  const index = clone.children.findIndex((c) => typeof c !== 'string' && localName(c.name) === holderName);
  const holder = index >= 0 ? (clone.children[index] as XmlNode) : ({ name: `xdr:${holderName}`, attrs: {}, children: [] } as XmlNode);
  const had = xmlChild(holder, 'xfrm');
  const off = { name: 'a:off', attrs: { x: emu(box.x), y: emu(box.y) }, children: [] };
  const ext = { name: 'a:ext', attrs: { cx: emu(box.w), cy: emu(box.h) }, children: [] };
  const rest = had ? had.children.filter((c) => typeof c === 'string' || !/^(off|ext)$/.test(localName(c.name))) : [];
  const xfrm: XmlNode = { name: 'a:xfrm', attrs: had?.attrs ?? {}, children: [off, ext, ...rest] };
  const replaced: XmlNode = { ...holder, children: [xfrm, ...holder.children.filter((c) => typeof c === 'string' || localName(c.name) !== 'xfrm')] };
  if (index >= 0) clone.children[index] = replaced;
  else clone.children.push(replaced);
  return clone;
}

const standIns = new Map<string, TrueTypeFont | null>();

/** The outlines for a font every reader has, from what the host would stand in for it. */
function standInFor(name: string): TrueTypeFont | null {
  if (!standIns.has(name)) {
    let program: TrueTypeFont | null = null;
    try {
      const bytes = getStandardFontProvider()?.(name as StandardFontName);
      if (bytes) program = new TrueTypeFont(bytes);
    } catch {
      // Not one that has outlines to offer here.
    }
    standIns.set(name, program);
  }
  return standIns.get(name) ?? null;
}

/** Letters as shapes, for a shadow, which should look like them without reading as them a second time. */
function lettersAsShapes(font: FontHandle, text: string, size: number, spacing: number, kern: boolean, x: number, y: number): string | null {
  const program = font.program ?? standInFor(font.name);
  if (!program) return null;
  const gaps = kern && font.kerningOf ? font.kerningOf(text) : [];
  const k = size / 1000;
  let out = '';
  let at = x;
  [...text].forEach((ch, i) => {
    for (const o of contoursToOutline(program, program.glyphForCodePoint(ch.codePointAt(0)!))) {
      if (o[0] === 'h') out += 'h ';
      else if (o[0] === 'c') out += `${fmt(at + o[1] * k)} ${fmt(y + o[2] * k)} ${fmt(at + o[3] * k)} ${fmt(y + o[4] * k)} ${fmt(at + o[5] * k)} ${fmt(y + o[6] * k)} c `;
      else out += `${fmt(at + o[1] * k)} ${fmt(y + o[2] * k)} ${o[0]} `;
    }
    at += font.widthOf(ch, size) + spacing + ((gaps[i] ?? 0) * size) / 1000;
  });
  return out ? `${out}f\n` : null;
}

/** The operator that shows text, with its letters kerned where it asks and the font knows how. */
export function showOp(font: FontHandle, text: string, kern: boolean): string {
  const gaps = kern && font.kerningOf ? font.kerningOf(text) : [];
  if (!gaps.some((g) => g !== 0)) return `${hexString(font.encodeString(text))} Tj`;
  const chars = [...text];
  let out = '[';
  let run = '';
  chars.forEach((ch, i) => {
    run += ch;
    const gap = gaps[i] ?? 0;
    // Spaces are measured apart from the words on either side, so kerning stops at them.
    if (gap !== 0 && ch.trim() && chars[i + 1]?.trim()) {
      out += `${hexString(font.encodeString(run))} ${fmt(-gap)} `;
      run = '';
    }
  });
  if (run) out += hexString(font.encodeString(run));
  return `${out}] TJ`;
}

function autoNumber(type: string, n: number): string {
  const roman = (v: number): string => {
    const table: Array<[number, string]> = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
    let out = '';
    let left = v;
    for (const [value, text] of table) {
      while (left >= value) {
        out += text;
        left -= value;
      }
    }
    return out;
  };
  const letter = (v: number): string => {
    let out = '';
    for (let left = v; left > 0; left = Math.floor((left - 1) / 26)) out = String.fromCharCode(97 + ((left - 1) % 26)) + out;
    return out;
  };
  const body = /^arabic/.test(type) ? String(n) : /^romanLc/.test(type) ? roman(n) : /^romanUc/.test(type) ? roman(n).toUpperCase() : /^alphaLc/.test(type) ? letter(n) : /^alphaUc/.test(type) ? letter(n).toUpperCase() : String(n);
  if (/ParenBoth$/.test(type)) return `(${body})`;
  if (/ParenR$/.test(type)) return `${body})`;
  if (/Plain$/.test(type)) return body;
  return `${body}.`;
}

