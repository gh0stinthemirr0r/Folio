// XPS to PDF. An XPS file is a ZIP of XML pages, whose drawing model maps closely onto PDF's.
// Fills of every brush, strokes, clips, transforms, opacity and its masks, and embedded fonts all carry over.
import { strFromU8, unzipSync } from 'fflate';
import { PdfDocument } from '../document';
import { N, PdfDict, PdfRef, formatNumber as fmt, latin1Bytes } from '../objects';
import { newStream } from '../filters';
import { cmykToRgb } from '../content/color';
import { pagesOf } from '../pages';
import { XmlNode, parseXml, xmlChild, xmlChildren, localName } from '../xml';
import { FontHandle, fontsOf } from '../fonts/embed';
import { imageXObjectFromFile } from '../images/xobject';
import { addExtGState, addFontResource, addXObjectResource } from '../edit/stamping';

export interface XpsResult {
  doc: PdfDocument;
  pages: number;
  warnings: string[];
}

/** From the linear light of scRGB to what the page's color space means. */
const encodeSrgb = (v: number): number => {
  const c = Math.max(0, Math.min(1, v));
  return c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
};

const hexColor = (s: string | undefined): { rgb: number[]; alpha: number } | null => {
  if (!s) return null;
  const sc = /^sc#([^]+)$/.exec(s.trim());
  if (sc) {
    const v = sc[1].split(/[\s,]+/).filter(Boolean).map(Number);
    return v.length === 4 ? { alpha: v[0], rgb: v.slice(1).map(encodeSrgb) } : { alpha: 1, rgb: v.slice(0, 3).map(encodeSrgb) };
  }
  // A color by way of a profile, whose first value is its opacity and the rest depend on how many inks it has.
  const context = /^ContextColor\s+\S+\s+([^]+)$/.exec(s.trim());
  if (context) {
    const v = context[1].split(/[\s,]+/).filter(Boolean).map(Number);
    const comps = v.slice(1);
    const rgb = comps.length === 4 ? cmykToRgb(comps[0], comps[1], comps[2], comps[3]) : comps.length === 3 ? comps : [comps[0] ?? 0, comps[0] ?? 0, comps[0] ?? 0];
    return { alpha: v[0] ?? 1, rgb: [...rgb] };
  }
  const m = /^#([0-9a-fA-F]{6,8})$/.exec(s.trim());
  if (!m) return null;
  const v = m[1];
  const alpha = v.length === 8 ? parseInt(v.slice(0, 2), 16) / 255 : 1;
  const rgb = v.slice(-6);
  return { alpha, rgb: [0, 2, 4].map((i) => parseInt(rgb.slice(i, i + 2), 16) / 255) };
};

function arcToCubics(x0: number, y0: number, rx: number, ry: number, rotation: number, large: boolean, sweep: boolean, x1: number, y1: number): number[][] {
  if (!rx || !ry) return [[x0, y0, x1, y1, x1, y1]];
  const phi = (rotation * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  const dx = (x0 - x1) / 2;
  const dy = (y0 - y1) / 2;
  const xp = cos * dx + sin * dy;
  const yp = -sin * dx + cos * dy;
  let a = Math.abs(rx);
  let b = Math.abs(ry);
  const lambda = (xp * xp) / (a * a) + (yp * yp) / (b * b);
  if (lambda > 1) {
    a *= Math.sqrt(lambda);
    b *= Math.sqrt(lambda);
  }
  const num = a * a * b * b - a * a * yp * yp - b * b * xp * xp;
  const den = a * a * yp * yp + b * b * xp * xp;
  const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num / (den || 1)));
  const cxp = (k * a * yp) / b;
  const cyp = (-k * b * xp) / a;
  const cx = cos * cxp - sin * cyp + (x0 + x1) / 2;
  const cy = sin * cxp + cos * cyp + (y0 + y1) / 2;
  const angle = (ux: number, uy: number): number => Math.atan2(uy, ux);
  const start = angle((xp - cxp) / a, (yp - cyp) / b);
  let delta = angle((-xp - cxp) / a, (-yp - cyp) / b) - start;
  if (sweep && delta < 0) delta += 2 * Math.PI;
  if (!sweep && delta > 0) delta -= 2 * Math.PI;
  const steps = Math.max(1, Math.ceil(Math.abs(delta) / (Math.PI / 2)));
  const out: number[][] = [];
  const t = (4 / 3) * Math.tan(delta / steps / 4);
  const point = (ang: number, dA: number, dB: number): [number, number] => {
    const px = a * Math.cos(ang) + dA;
    const py = b * Math.sin(ang) + dB;
    return [cos * px - sin * py + cx, sin * px + cos * py + cy];
  };
  for (let i = 0; i < steps; i++) {
    const a0 = start + (delta * i) / steps;
    const a1 = start + (delta * (i + 1)) / steps;
    const p1 = point(a0, -t * a * Math.sin(a0), t * b * Math.cos(a0));
    const p2 = point(a1, t * a * Math.sin(a1), -t * b * Math.cos(a1));
    const p3 = point(a1, 0, 0);
    out.push([...p1, ...p2, ...p3]);
  }
  return out;
}

/** Turns XPS path data ("M 10,10 L 20,20 Z") into PDF path operators, and says which fill rule it asks for. */
export function xpsPathToPdf(data: string): { ops: string; evenOdd: boolean } {
  const tokens = data.match(/[a-zA-Z]|-?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g) ?? [];
  let i = 0;
  let cmd = '';
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  let lastCtrl: [number, number] | null = null;
  let evenOdd = true;
  const out: string[] = [];
  const num = (): number => Number(tokens[i++]);
  const isNum = (): boolean => i < tokens.length && !/^[a-zA-Z]$/.test(tokens[i]);
  while (i < tokens.length) {
    if (!isNum()) cmd = tokens[i++];
    const rel = cmd === cmd.toLowerCase();
    const X = (v: number): number => (rel ? x + v : v);
    const Y = (v: number): number => (rel ? y + v : v);
    switch (cmd.toUpperCase()) {
      case 'F':
        evenOdd = num() === 0;
        cmd = '';
        break;
      case 'M':
        x = X(num());
        y = Y(num());
        startX = x;
        startY = y;
        out.push(`${fmt(x)} ${fmt(y)} m`);
        cmd = rel ? 'l' : 'L';
        lastCtrl = null;
        break;
      case 'L':
        x = X(num());
        y = Y(num());
        out.push(`${fmt(x)} ${fmt(y)} l`);
        lastCtrl = null;
        break;
      case 'H':
        x = X(num());
        out.push(`${fmt(x)} ${fmt(y)} l`);
        lastCtrl = null;
        break;
      case 'V':
        y = Y(num());
        out.push(`${fmt(x)} ${fmt(y)} l`);
        lastCtrl = null;
        break;
      case 'C': {
        const a = X(num());
        const b = Y(num());
        const c = X(num());
        const d = Y(num());
        const e = X(num());
        const f = Y(num());
        out.push(`${fmt(a)} ${fmt(b)} ${fmt(c)} ${fmt(d)} ${fmt(e)} ${fmt(f)} c`);
        lastCtrl = [c, d];
        x = e;
        y = f;
        break;
      }
      case 'S': {
        const a = lastCtrl ? 2 * x - lastCtrl[0] : x;
        const b = lastCtrl ? 2 * y - lastCtrl[1] : y;
        const c = X(num());
        const d = Y(num());
        const e = X(num());
        const f = Y(num());
        out.push(`${fmt(a)} ${fmt(b)} ${fmt(c)} ${fmt(d)} ${fmt(e)} ${fmt(f)} c`);
        lastCtrl = [c, d];
        x = e;
        y = f;
        break;
      }
      case 'Q': {
        const qx = X(num());
        const qy = Y(num());
        const e = X(num());
        const f = Y(num());
        out.push(`${fmt(x + (2 / 3) * (qx - x))} ${fmt(y + (2 / 3) * (qy - y))} ${fmt(e + (2 / 3) * (qx - e))} ${fmt(f + (2 / 3) * (qy - f))} ${fmt(e)} ${fmt(f)} c`);
        x = e;
        y = f;
        lastCtrl = null;
        break;
      }
      case 'A': {
        const rx = num();
        const ry = num();
        const rot = num();
        const large = num() !== 0;
        const sweep = num() !== 0;
        const e = X(num());
        const f = Y(num());
        for (const c of arcToCubics(x, y, rx, ry, rot, large, sweep, e, f)) out.push(`${c.map((v) => fmt(v)).join(' ')} c`);
        x = e;
        y = f;
        lastCtrl = null;
        break;
      }
      case 'Z':
        out.push('h');
        x = startX;
        y = startY;
        cmd = '';
        lastCtrl = null;
        break;
      default:
        // An unknown command cannot be recovered from, so the rest of this path is left out.
        return { ops: out.join('\n'), evenOdd };
    }
  }
  return { ops: out.join('\n'), evenOdd };
}

const attr = (n: XmlNode, name: string): string | undefined => n.attrs[name];

const STATIC = /^\{StaticResource\s+([^}\s]+)\s*\}$/;

function geometryOf(n: XmlNode, name: string, resources: Map<string, XmlNode>): string | undefined {
  const inline = attr(n, name);
  const known = inline ? STATIC.exec(inline) : null;
  if (inline && !known) return inline;
  const holder = xmlChild(n, `${localName(n.name)}.${name}`);
  const geo = known ? resources.get(known[1]) : holder && xmlChild(holder, 'PathGeometry');
  if (!geo) return undefined;
  const parts: string[] = [];
  const rule = attr(geo, 'FillRule') === 'NonZero' ? 'F 1 ' : '';
  if (attr(geo, 'Figures')) return rule + attr(geo, 'Figures');
  for (const fig of xmlChildren(geo, 'PathFigure')) {
    parts.push(`M ${attr(fig, 'StartPoint')}`);
    for (const seg of xmlChildren(fig)) {
      const pts = attr(seg, 'Points') ?? attr(seg, 'Point');
      switch (localName(seg.name)) {
        case 'PolyLineSegment':
          parts.push(`L ${pts}`);
          break;
        case 'PolyBezierSegment':
          parts.push(`C ${pts}`);
          break;
        case 'PolyQuadraticBezierSegment':
          parts.push(`Q ${pts}`);
          break;
        case 'ArcSegment': {
          const size = (attr(seg, 'Size') ?? '0,0').replace(/,/g, ' ');
          parts.push(`A ${size} ${attr(seg, 'RotationAngle') ?? 0} ${attr(seg, 'IsLargeArc') === 'true' ? 1 : 0} ${attr(seg, 'SweepDirection') === 'Clockwise' ? 1 : 0} ${pts}`);
          break;
        }
      }
    }
    if (attr(fig, 'IsClosed') === 'true') parts.push('Z');
  }
  return rule + parts.join(' ');
}

const matrixOf = (s: string | undefined): string | null => {
  if (!s) return null;
  const v = s.split(/[\s,]+/).map(Number);
  return v.length === 6 && v.every((x) => !Number.isNaN(x)) ? v.map((x) => fmt(x)).join(' ') : null;
};

const normalizePart = (base: string, ref: string): string => {
  const clean = ref.split('#')[0];
  const parts = clean.startsWith('/') ? clean.slice(1).split('/') : [...base.split('/').slice(0, -1), ...clean.split('/')];
  const out: string[] = [];
  for (const p of parts) {
    if (p === '..') out.pop();
    else if (p !== '.' && p) out.push(p);
  }
  return out.join('/');
};

/** ODTTF fonts have their first 32 bytes XORed with the GUID in their file name. */
function deobfuscateFont(name: string, data: Uint8Array): Uint8Array {
  const guid = /([0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12})/.exec(name)?.[1]?.replace(/-/g, '');
  if (!guid) return data;
  const key = Array.from({ length: 16 }, (_, i) => parseInt(guid.slice(i * 2, i * 2 + 2), 16));
  const out = new Uint8Array(data);
  for (let i = 0; i < 16; i++) {
    out[i] ^= key[15 - i];
    out[i + 16] ^= key[15 - i];
  }
  return out;
}

const hexOfBytes = (b: Uint8Array | ArrayLike<number>): string => {
  let out = '';
  for (let i = 0; i < b.length; i++) out += b[i].toString(16).padStart(2, '0');
  return out;
};

interface PlacedGlyph {
  gid: number | null;
  /** Hundredths of the size of the type, as XPS has them, and null where the font's own advance is meant. */
  advance: number | null;
  dx: number;
  dy: number;
  text: string;
}

/** The Indices attribute: for each glyph, its number, its advance and its offset, and how many characters go with it. */
function readIndices(indices: string | undefined, text: string): PlacedGlyph[] | null {
  if (!indices) return null;
  const out: PlacedGlyph[] = [];
  let at = 0;
  const entries = indices.split(';');
  for (let e = 0; e < entries.length || at < text.length; e++) {
    const entry = entries[e] ?? '';
    const cluster = /^\((\d+)(?::(\d+))?\)/.exec(entry);
    const rest = cluster ? entry.slice(cluster[0].length) : entry;
    const count = cluster ? Number(cluster[1]) : 1;
    const parts = rest.split(',');
    const chars = text.slice(at, at + count);
    at += count;
    if (e >= entries.length && !chars) break;
    out.push({
      gid: parts[0] ? Number(parts[0]) : null,
      advance: parts[1] ? Number(parts[1]) : null,
      dx: parts[2] ? Number(parts[2]) : 0,
      dy: parts[3] ? Number(parts[3]) : 0,
      text: chars,
    });
  }
  return out;
}

export function xpsToPdf(bytes: Uint8Array): XpsResult {
  const files = unzipSync(bytes);
  const names = Object.keys(files);
  const find = (name: string): Uint8Array | undefined => files[name] ?? files[names.find((n) => n.toLowerCase() === name.toLowerCase()) ?? ''];
  const warnings: string[] = [];
  const warn = (m: string): void => {
    if (!warnings.includes(m)) warnings.push(m);
  };
  const pageParts: string[] = [];
  for (const fdoc of names.filter((n) => /\.fdoc$/i.test(n)).sort()) {
    const xml = parseXml(strFromU8(files[fdoc]));
    for (const p of xmlChildren(xml, 'PageContent')) {
      const src = attr(p, 'Source');
      if (src) pageParts.push(normalizePart(fdoc, src));
    }
  }
  if (!pageParts.length) pageParts.push(...names.filter((n) => /\.fpage$/i.test(n)).sort());
  if (!pageParts.length) throw new Error('This file has no XPS pages');
  const doc = PdfDocument.create();
  const fontCache = new Map<string, FontHandle>();

  for (const partName of pageParts) {
    const data = find(partName);
    if (!data) {
      warn(`The page ${partName} is missing from the file`);
      continue;
    }
    const root = parseXml(strFromU8(data));
    const widthPt = Number(attr(root, 'Width') ?? 816) * 0.75;
    const heightPt = Number(attr(root, 'Height') ?? 1056) * 0.75;
    const tree = pagesOf(doc);
    const { dict: page } = tree.addPage([widthPt, heightPt]);
    const content: string[] = [`0.75 0 0 -0.75 0 ${fmt(heightPt)} cm`];

    const fontFor = (uri: string | undefined, text: string): FontHandle => {
      if (uri) {
        const part = normalizePart(partName, uri);
        const cached = fontCache.get(part);
        if (cached) return cached;
        const raw = find(part);
        if (raw) {
          try {
            const handle = fontsOf(doc).embed(/\.odttf$/i.test(part) ? deobfuscateFont(part, raw) : raw);
            fontCache.set(part, handle);
            return handle;
          } catch {
            warn(`The font ${part} could not be embedded, so a standard font stands in for it`);
          }
        }
      }
      return fontsOf(doc).forText('Helvetica', text);
    };

    const opacityOp = (value: number): string => (value < 1 ? `/${addExtGState(doc, page, { ca: value, CA: value })} gs\n` : '');

    // Things pages share, by key. Keys are looked up across the page, as nothing here redefines one in a nested canvas.
    const resources = new Map<string, XmlNode>();
    const loadResources = (holder: XmlNode | undefined): void => {
      for (const dictionary of holder ? xmlChildren(holder, 'ResourceDictionary') : []) {
        let list = xmlChildren(dictionary);
        const source = attr(dictionary, 'Source');
        if (source) {
          const remote = find(normalizePart(partName, source));
          if (remote) list = xmlChildren(parseXml(strFromU8(remote)));
        }
        for (const item of list) {
          const key = attr(item, 'x:Key') ?? attr(item, 'Key');
          if (key) resources.set(key, item);
        }
      }
    };
    loadResources(xmlChild(root, 'FixedPage.Resources'));

    const brushNode = (n: XmlNode, name: string): XmlNode | undefined => {
      const inline = attr(n, name);
      const known = inline ? STATIC.exec(inline) : null;
      if (known) return resources.get(known[1]);
      const holder = xmlChild(n, `${localName(n.name)}.${name}`);
      return holder && xmlChildren(holder)[0];
    };
    const transformOf = (n: XmlNode, owner: string): number[] => {
      const direct = attr(n, 'Transform') ?? attr(n, 'RenderTransform');
      const known = direct ? STATIC.exec(direct) : null;
      const node = known ? resources.get(known[1]) : xmlChild(xmlChild(n, `${owner}.Transform`) ?? n, 'MatrixTransform');
      const text = known ? attr(node ?? n, 'Matrix') : direct ?? attr(node ?? n, 'Matrix');
      const v = text?.split(/[\s,]+/).map(Number);
      return v && v.length === 6 && v.every((x) => !Number.isNaN(x)) ? v : [1, 0, 0, 1, 0, 0];
    };
    const product = (a: number[], b: number[]): number[] => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
    const pointsOf = (v: string | undefined, fallback: number[]): number[] => {
      const out = v?.split(/[\s,]+/).filter(Boolean).map(Number);
      return out && out.length === fallback.length && out.every((x) => !Number.isNaN(x)) ? out : fallback;
    };

    /** A function for a gradient's stops: of their colors, or of their opacity when that is what is asked for. */
    const stopFunction = (stops: Array<{ at: number; rgb: number[]; alpha: number }>, of: 'color' | 'alpha', cycles: number, reflect: boolean): PdfRef => {
      const value = (i: number): number[] => (of === 'color' ? stops[i].rgb : [stops[i].alpha]);
      const pieces: PdfDict[] = [];
      for (let i = 0; i + 1 < stops.length; i++) pieces.push(new PdfDict({ FunctionType: 2, Domain: [0, 1], N: 1, C0: value(i), C1: value(i + 1) }));
      const one = (flip: boolean): { fns: PdfDict[]; bounds: number[]; encode: number[] } => {
        const bounds: number[] = [];
        const encode: number[] = [];
        const list = flip ? [...pieces].reverse() : pieces;
        list.forEach((_, i) => {
          encode.push(flip ? 1 : 0, flip ? 0 : 1);
          const next = flip ? 1 - stops[stops.length - 2 - i].at : stops[i + 1].at;
          if (i + 1 < list.length) bounds.push(Math.max(next, 0.0001));
        });
        return { fns: list, bounds, encode };
      };
      const all: PdfDict[] = [];
      const bounds: number[] = [];
      const encode: number[] = [];
      for (let c = 0; c < cycles; c++) {
        const part = one(reflect && c % 2 === 1);
        part.fns.forEach((f, i) => {
          all.push(f);
          encode.push(part.encode[i * 2], part.encode[i * 2 + 1]);
          if (i < part.bounds.length) bounds.push((c + part.bounds[i]) / cycles);
        });
        if (c + 1 < cycles) bounds.push((c + 1) / cycles);
      }
      if (all.length === 1) return doc.alloc(all[0]);
      return doc.alloc(new PdfDict({ FunctionType: 3, Domain: [0, 1], Functions: all, Bounds: bounds, Encode: encode }));
    };

    /** A gradient brush as shadings, with how they lie and how they fade. */
    const gradientOf = (b: XmlNode): { color: PdfDict; fade: PdfDict | null; flat: number; transform: number[] } | null => {
      const kind = localName(b.name);
      const stopsHolder = xmlChild(b, `${kind}.GradientStops`);
      const stops = (stopsHolder ? xmlChildren(stopsHolder, 'GradientStop') : []).map((g) => ({ at: Number(attr(g, 'Offset') ?? 0), color: hexColor(attr(g, 'Color')) })).filter((g) => g.color).map((g) => ({ at: Math.max(0, Math.min(1, g.at)), rgb: g.color!.rgb, alpha: g.color!.alpha })).sort((p, q) => p.at - q.at);
      if (!stops.length) return null;
      if (stops.length === 1) stops.push({ ...stops[0], at: 1 });
      if (stops[0].at > 0) stops.unshift({ ...stops[0], at: 0 });
      if (stops[stops.length - 1].at < 1) stops.push({ ...stops[stops.length - 1], at: 1 });
      const spread = attr(b, 'SpreadMethod') ?? 'Pad';
      const repeating = spread === 'Repeat' || spread === 'Reflect';
      const cycles = repeating ? 40 : 1;
      let coords: number[];
      let type: 2 | 3;
      let extraTransform: number[] = [1, 0, 0, 1, 0, 0];
      if (kind === 'LinearGradientBrush') {
        const [x0, y0] = pointsOf(attr(b, 'StartPoint'), [0, 0]);
        const [x1, y1] = pointsOf(attr(b, 'EndPoint'), [1, 0]);
        type = 2;
        // A repeating gradient runs on both ways, so its line is made long enough for any page.
        coords = repeating ? [x0 - (x1 - x0) * 20, y0 - (y1 - y0) * 20, x0 + (x1 - x0) * 20, y0 + (y1 - y0) * 20] : [x0, y0, x1, y1];
      } else {
        const [cx, cy] = pointsOf(attr(b, 'Center'), [0, 0]);
        const [ox, oy] = pointsOf(attr(b, 'GradientOrigin'), [cx, cy]);
        const rx = Number(attr(b, 'RadiusX') ?? 1);
        const ry = Number(attr(b, 'RadiusY') ?? 1);
        type = 3;
        // A circle stretched to the two radii.
        extraTransform = [rx, 0, 0, ry || 1, cx, cy];
        coords = [(ox - cx) / (rx || 1), (oy - cy) / (ry || 1), 0, 0, 0, repeating ? 40 : 1];
      }
      const cyc = type === 3 && repeating ? 40 : cycles;
      const color = new PdfDict({ ShadingType: type, ColorSpace: N('DeviceRGB'), Coords: coords, Function: stopFunction(stops, 'color', cyc, spread === 'Reflect'), Extend: [true, true] });
      const varies = stops.some((g) => g.alpha !== stops[0].alpha);
      const fade = varies ? new PdfDict({ ShadingType: type, ColorSpace: N('DeviceGray'), Coords: coords, Function: stopFunction(stops, 'alpha', cyc, spread === 'Reflect'), Extend: [true, true] }) : null;
      return { color, fade, flat: varies ? 1 : stops[0].alpha, transform: product(extraTransform, transformOf(b, kind)) };
    };

    /** A state that fades by a shading, placed in the coordinates in force when the state is set. */
    const fadeState = (fade: PdfDict, transform: number[]): string => {
      const form = new PdfDict({ Type: N('XObject'), Subtype: N('Form'), BBox: [-32000, -32000, 32000, 32000], Group: new PdfDict({ S: N('Transparency'), CS: N('DeviceGray') }), Resources: new PdfDict({ Shading: new PdfDict({ S0: fade }) }) });
      const ref = doc.alloc(newStream(new TextEncoder().encode(`${transform.map((v) => fmt(v)).join(' ')} cm /S0 sh`), form));
      const name = addExtGState(doc, page, {});
      const state = doc.dictOf(doc.dictOf(tree.resources(page).get('ExtGState'))?.get(name));
      state?.set('SMask', new PdfDict({ Type: N('Mask'), S: N('Luminosity'), G: ref }));
      return `/${name} gs\n`;
    };

    /** An image or a drawing that fills, once or as tiles. */
    const tiled = (b: XmlNode, opacity: number, ctm: number[], cell: (sink: string[], cellCtm: number[]) => void, box: number[]): { pattern: string } | { once: (sink: string[]) => void } => {
      const kind = localName(b.name);
      const viewport = pointsOf(attr(b, 'Viewport'), [0, 0, 1, 1]);
      const viewbox = box;
      const mode = attr(b, 'TileMode') ?? 'None';
      const moved = transformOf(b, kind);
      const [vx, vy, vw, vh] = viewport;
      const sx = vw / (viewbox[2] || 1);
      const sy = vh / (viewbox[3] || 1);
      const place = [sx, 0, 0, sy, -viewbox[0] * sx, -viewbox[1] * sy];
      if (mode === 'None') {
        return {
          once: (sink) => {
            const m = product(product(place, [1, 0, 0, 1, vx, vy]), moved);
            sink.push(`q ${opacityOp(opacity)}${m.map((v) => fmt(v)).join(' ')} cm ${fmt(viewbox[0])} ${fmt(viewbox[1])} ${fmt(viewbox[2])} ${fmt(viewbox[3])} re W n`);
            cell(sink, product(m, ctm));
            sink.push('Q');
          },
        };
      }
      const flipX = mode === 'FlipX' || mode === 'FlipXY';
      const flipY = mode === 'FlipY' || mode === 'FlipXY';
      const body: string[] = [];
      const copies: number[][] = [[1, 0, 0, 1, 0, 0]];
      if (flipX) copies.push([-1, 0, 0, 1, vw * 2, 0]);
      if (flipY) copies.push([1, 0, 0, -1, 0, vh * 2]);
      if (flipX && flipY) copies.push([-1, 0, 0, -1, vw * 2, vh * 2]);
      const matrix = product(product([1, 0, 0, 1, vx, vy], moved), ctm);
      // Mirrored copies overlap a hair, so that no line of paper shows where they meet.
      const bleed = copies.length > 1 ? 1.01 : 1;
      for (const c of copies) {
        const grown = product([bleed, 0, 0, bleed, (1 - bleed) * (vw / 2), (1 - bleed) * (vh / 2)], c);
        const m = product(place, grown);
        body.push(`q ${m.map((v) => fmt(v)).join(' ')} cm ${fmt(viewbox[0])} ${fmt(viewbox[1])} ${fmt(viewbox[2])} ${fmt(viewbox[3])} re W n`);
        cell(body, product(m, matrix));
        body.push('Q');
      }
      const W = vw * (flipX ? 2 : 1);
      const H = vh * (flipY ? 2 : 1);
      const dict = new PdfDict({ Type: N('Pattern'), PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, W, H], XStep: W, YStep: H, Matrix: matrix, Resources: tree.resources(page) });
      const ref = doc.alloc(newStream(new TextEncoder().encode(body.join('\n')), dict));
      const res = tree.resources(page);
      let patterns = doc.dictOf(res.get('Pattern'));
      if (!patterns) {
        patterns = new PdfDict();
        res.set('Pattern', patterns);
      }
      const name = `FolioXps${patterns.size}`;
      patterns.set(name, ref);
      return { pattern: name };
    };

    /** Paints a path with a brush, or strokes it, in what is being written to. */
    const paint = (n: XmlNode, name: 'Fill' | 'Stroke', ops: string, closing: string, opacity: number, ctm: number[], sink: string[], setup: string): void => {
      const direct = hexColor(attr(n, name));
      const flatColor = (c: { rgb: number[]; alpha: number }, extra = 1): void => {
        sink.push(`q ${opacityOp(c.alpha * extra * opacity)}${setup}${c.rgb.map((v) => fmt(v)).join(' ')} ${name === 'Fill' ? 'rg' : 'RG'}\n${ops}\n${closing} Q`);
      };
      if (direct) {
        flatColor(direct);
        return;
      }
      const b = brushNode(n, name);
      if (!b) return;
      const kind = localName(b.name);
      const brushOpacity = Number(attr(b, 'Opacity') ?? 1);
      if (kind === 'SolidColorBrush') {
        const c = hexColor(attr(b, 'Color'));
        if (c) flatColor(c, brushOpacity);
        return;
      }
      const usePattern = (pattern: string): void => {
        sink.push(`q ${opacityOp(brushOpacity * opacity)}${setup}/Pattern ${name === 'Fill' ? 'cs' : 'CS'} /${pattern} ${name === 'Fill' ? 'scn' : 'SCN'}\n${ops}\n${closing} Q`);
      };
      if (kind === 'LinearGradientBrush' || kind === 'RadialGradientBrush') {
        const g = gradientOf(b);
        if (!g) return;
        if (name === 'Fill') {
          const res = tree.resources(page);
          let shadings = doc.dictOf(res.get('Shading'));
          if (!shadings) {
            shadings = new PdfDict();
            res.set('Shading', shadings);
          }
          const key = `FolioXps${shadings.size}`;
          shadings.set(key, doc.alloc(g.color));
          const state = opacityOp(g.flat * brushOpacity * opacity) + (g.fade ? fadeState(g.fade, g.transform) : '');
          const clip = closing === 'f*' ? 'W*' : 'W';
          sink.push(`q ${state}${ops}\n${clip} n ${g.transform.map((v) => fmt(v)).join(' ')} cm /${key} sh Q`);
        } else {
          const res = tree.resources(page);
          let patterns = doc.dictOf(res.get('Pattern'));
          if (!patterns) {
            patterns = new PdfDict();
            res.set('Pattern', patterns);
          }
          const key = `FolioXps${patterns.size}`;
          patterns.set(key, doc.alloc(new PdfDict({ Type: N('Pattern'), PatternType: 2, Shading: g.color, Matrix: product(g.transform, ctm) })));
          usePattern(key);
        }
        return;
      }
      if (kind === 'ImageBrush') {
        const source = attr(b, 'ImageSource') ?? '';
        const raw = find(normalizePart(partName, source.split(',')[0].replace(/^\{ColorConvertedBitmap\s+/, '')));
        if (!raw) {
          warn(`The image ${source} is missing from the file`);
          return;
        }
        const image = imageXObjectFromFile(doc, raw);
        const name2 = addXObjectResource(doc, page, image.ref);
        // Sizes in a brush go by ninety-sixths of an inch, whatever the picture's own resolution.
        const unitsW = image.width * (96 / (image.dpiX || 96));
        const unitsH = image.height * (96 / (image.dpiY || 96));
        const viewbox = pointsOf(attr(b, 'Viewbox'), [0, 0, unitsW, unitsH]);
        const draw = (sink2: string[]): void => {
          sink2.push(`q ${fmt(unitsW)} 0 0 ${fmt(-unitsH)} 0 ${fmt(unitsH)} cm /${name2} Do Q`);
        };
        const made = tiled(b, brushOpacity * opacity, ctm, (s2) => draw(s2), viewbox);
        if ('pattern' in made) usePattern(made.pattern);
        else {
          const inner: string[] = [];
          made.once(inner);
          sink.push(`q ${setup}${ops}\n${closing === 'f*' ? 'W*' : 'W'} n`, ...inner, 'Q');
        }
        return;
      }
      if (kind === 'VisualBrush') {
        const visual = (() => {
          const direct2 = attr(b, 'Visual');
          const known = direct2 ? STATIC.exec(direct2) : null;
          if (known) return resources.get(known[1]);
          const holder = xmlChild(b, 'VisualBrush.Visual');
          return holder && xmlChildren(holder)[0];
        })();
        if (!visual) return;
        const viewbox = pointsOf(attr(b, 'Viewbox'), [0, 0, 1, 1]);
        const made = tiled(b, brushOpacity * opacity, ctm, (s2, cellCtm) => element(visual, 1, s2, cellCtm), viewbox);
        if ('pattern' in made) usePattern(made.pattern);
        else {
          const inner: string[] = [];
          made.once(inner);
          sink.push(`q ${setup}${ops}\n${closing === 'f*' ? 'W*' : 'W'} n`, ...inner, 'Q');
        }
        return;
      }
      warn(`The ${kind} brush is not supported`);
    };

    /** What a mask brush does, as a state to set before what it masks. */
    const maskFor = (n: XmlNode, kind: string): string => {
      const holder = xmlChild(n, `${kind}.OpacityMask`);
      const inline = attr(n, 'OpacityMask');
      const known = inline ? STATIC.exec(inline) : null;
      const b = known ? resources.get(known[1]) : holder && xmlChildren(holder)[0];
      if (!b) return '';
      const brushKind = localName(b.name);
      if (brushKind === 'SolidColorBrush') {
        const c = hexColor(attr(b, 'Color'));
        return c ? opacityOp(c.alpha) : '';
      }
      if (brushKind === 'LinearGradientBrush' || brushKind === 'RadialGradientBrush') {
        const g = gradientOf(b);
        if (!g) return '';
        return g.fade ? fadeState(g.fade, g.transform) : opacityOp(g.flat);
      }
      warn('An opacity mask made from a picture is left out');
      return '';
    };

    const element = (n: XmlNode, inherited: number, sink: string[], outer: number[]): void => {
      const kind = localName(n.name);
      if (!['Canvas', 'Path', 'Glyphs'].includes(kind)) return;
      const opacity = inherited * Number(attr(n, 'Opacity') ?? 1);
      sink.push('q');
      let ctm = outer;
      const transformText = attr(n, 'RenderTransform');
      const known = transformText ? STATIC.exec(transformText) : null;
      const matrix = known ? matrixOf(attr(resources.get(known[1]) ?? n, 'Matrix')) : matrixOf(transformText) ?? matrixOf(attr(xmlChild(xmlChild(n, `${kind}.RenderTransform`) ?? n, 'MatrixTransform') ?? n, 'Matrix'));
      if (matrix) {
        sink.push(`${matrix} cm`);
        ctm = product(matrix.split(' ').map(Number), outer);
      }
      const clip = geometryOf(n, 'Clip', resources);
      if (clip) {
        const { ops, evenOdd } = xpsPathToPdf(clip);
        sink.push(`${ops}\n${evenOdd ? 'W*' : 'W'} n`);
      }
      const mask = maskFor(n, kind);
      if (mask) sink.push(mask.trim());
      if (kind === 'Canvas') {
        loadResources(xmlChild(n, 'Canvas.Resources'));
        for (const c of xmlChildren(n)) element(c, opacity, sink, ctm);
      } else if (kind === 'Path') {
        const dataAttr = geometryOf(n, 'Data', resources);
        if (dataAttr) {
          const { ops, evenOdd } = xpsPathToPdf(dataAttr);
          paint(n, 'Fill', ops, evenOdd ? 'f*' : 'f', opacity, ctm, sink, '');
          const dash = attr(n, 'StrokeDashArray')?.split(/[\s,]+/).filter(Boolean).map(Number);
          const thick = Number(attr(n, 'StrokeThickness') ?? 1);
          const caps: Record<string, number> = { Flat: 0, Round: 1, Square: 2, Triangle: 1 };
          const joins: Record<string, number> = { Miter: 0, Round: 1, Bevel: 2 };
          let setup = `${fmt(thick)} w `;
          setup += `${caps[attr(n, 'StrokeStartLineCap') ?? 'Flat'] ?? 0} J ${joins[attr(n, 'StrokeLineJoin') ?? 'Miter'] ?? 0} j ${fmt(Number(attr(n, 'StrokeMiterLimit') ?? 10))} M `;
          // Dash lengths go in widths of the line.
          if (dash?.length) setup += `[${dash.map((v) => fmt(v * thick)).join(' ')}] ${fmt(Number(attr(n, 'StrokeDashOffset') ?? 0) * thick)} d `;
          paint(n, 'Stroke', ops, 'S', opacity, ctm, sink, setup);
        }
      } else {
        const text = attr(n, 'UnicodeString') ?? '';
        const indices = attr(n, 'Indices');
        if (text || indices) {
          const handle = fontFor(attr(n, 'FontUri'), text || 'a');
          const name = addFontResource(doc, page, handle);
          const size = Number(attr(n, 'FontRenderingEmSize') ?? 12);
          const originX = Number(attr(n, 'OriginX') ?? 0);
          const originY = Number(attr(n, 'OriginY') ?? 0);
          const simulated = attr(n, 'StyleSimulations') ?? '';
          const slant = /Italic/.test(simulated) ? 0.33 : 0;
          const rightToLeft = Number(attr(n, 'BidiLevel') ?? 0) % 2 === 1;
          const direct = hexColor(attr(n, 'Fill'));
          let color = '0 g\n';
          if (direct) color = `${opacityOp(direct.alpha * opacity)}${direct.rgb.map((v) => fmt(v)).join(' ')} rg\n`;
          else {
            const b = brushNode(n, 'Fill');
            const solid = b && localName(b.name) === 'SolidColorBrush' ? hexColor(attr(b, 'Color')) : null;
            if (solid) color = `${opacityOp(solid.alpha * Number(attr(b!, 'Opacity') ?? 1) * opacity)}${solid.rgb.map((v) => fmt(v)).join(' ')} rg\n`;
            else if (b) {
              // Words in a gradient or a picture take its first color, which keeps them as words.
              const stops = xmlChild(b, `${localName(b.name)}.GradientStops`);
              const first = hexColor(attr((stops && xmlChildren(stops)[0]) ?? b, 'Color'));
              if (first) color = `${opacityOp(first.alpha * opacity)}${first.rgb.map((v) => fmt(v)).join(' ')} rg\n`;
              warn('Text filled with a gradient or picture takes one color from it');
            }
          }
          const bold = /Bold/.test(simulated) ? `2 Tr ${fmt(size * 0.03)} w ${color.replace(/rg\n$/, 'RG\n')}` : '';
          const glyphs = readIndices(indices, text);
          if (!glyphs) {
            const encoded = hexOfBytes(handle.encode(text));
            // The page is flipped to XPS's downward y, so text flips back to stay upright.
            sink.push(`q ${color}${bold}BT /${name} ${fmt(size)} Tf 1 0 ${fmt(slant)} -1 ${fmt(originX)} ${fmt(originY)} Tm <${encoded}> Tj ET Q`);
          } else {
            // Each glyph goes where the file says, since its spacing is part of what it says.
            let x = originX;
            let body = `q ${color}${bold}BT /${name} ${fmt(size)} Tf\n`;
            for (const g of glyphs) {
              const chars = g.text;
              const gid = g.gid;
              const encoded = gid !== null && handle.encodeGlyphs ? hexOfBytes(handle.encodeGlyphs([gid], chars)) : chars ? hexOfBytes(handle.encode(chars)) : '';
              const natural = chars ? handle.widthOf(chars, size) : 0;
              const advance = g.advance !== null ? (g.advance / 100) * size : natural;
              if (rightToLeft) x -= advance;
              const px = x + (g.dx / 100) * size;
              const py = originY - (g.dy / 100) * size;
              if (encoded) body += `1 0 ${fmt(slant)} -1 ${fmt(px)} ${fmt(py)} Tm <${encoded}> Tj\n`;
              if (!rightToLeft) x += advance;
            }
            sink.push(`${body}ET Q`);
          }
        }
      }
      sink.push('Q');
    };
    for (const c of xmlChildren(root)) element(c, 1, content, [0.75, 0, 0, -0.75, 0, heightPt]);
    tree.setContentBytes(page, latin1Bytes(`${content.join('\n')}\n`));
  }
  return { doc, pages: pagesOf(doc).count, warnings };
}
