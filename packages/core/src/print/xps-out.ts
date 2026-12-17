// Pages as XPS, the form Windows printer drivers are handed: paths stay paths, text stays text in real fonts with its
// Unicode beside it, so it prints sharp at the printer's own resolution and stays searchable in a PDF printer's output.
// Fonts of every kind are rebuilt from their glyph outlines as TrueType, since XPS carries only TrueType and OpenType,
// and a PDF's own may be Type 1, bare CFF, a subset with tables missing, or not embedded at all. What XPS cannot say is
// drawn as a picture, and noted: transparency should be flattened first, as for PostScript.
import { strToU8, zipSync, Zippable } from 'fflate';
import type { PdfDocument } from '../document';
import { ColorSpaceInfo, DEVICE_SPACES, initialColor, parseColorSpace } from '../content/color';
import { buildFunction } from '../content/functions';
import { ContentOp, parseContentStream } from '../content/parser';
import { ContentScope, TextRun, analyzePage } from '../content/interpreter';
import { LoadedFont } from '../fonts/loaded';
import { CffProgram, OutlineOp, Type1Program } from '../fonts/programs';
import { TrueTypeFont } from '../fonts/truetype';
import { contoursToOutline } from '../fonts/loaded';
import { unicodeToGlyphName } from '../fonts/encodings';
import { getStandardFontProvider } from '../fonts/embed';
import { buildTrueType, BuiltGlyph } from '../fonts/ttf-build';
import { Matrix, invert, mul } from '../geometry';
import { decodeImageStream } from '../images/xobject';
import { encodePng } from '../images/codecs';
import { hiddenLayerTest } from '../layers';
import { PdfDict, PdfObject, PdfStream, isName, isStream } from '../objects';
import { pagesOf } from '../pages';
import { expandInlineDict } from './plates';

export interface DocumentToXpsOptions {
  /** Pages to write, from 0. All of them when left out. */
  pages?: number[];
  title?: string;
  /** Draw every page in shades of gray. */
  gray?: boolean;
  /** Resolution of the pictures made for what XPS cannot say, such as mesh gradients. */
  rasterDpi?: number;
}

export interface DocumentToXpsResult {
  /** The XPS package, a ZIP file. */
  data: Uint8Array;
  pages: number;
  notes: string[];
  /** Fonts written, with how many glyphs each holds. */
  fonts: Array<{ name: string; glyphs: number }>;
}

const XPS_NS = 'http://schemas.microsoft.com/xps/2005/06';
/** XPS measures in 96ths of an inch. */
const UNIT = 96 / 72;

/** A number as XPS reads it: no exponents, and no more digits than matter. */
function n(v: number): string {
  if (!Number.isFinite(v)) return '0';
  const r = Math.round(v * 10000) / 10000;
  if (Object.is(r, -0) || r === 0) return '0';
  let s = r.toFixed(4);
  s = s.replace(/\.?0+$/, '');
  return s;
}

const mat = (m: Matrix): string => `${n(m[0])},${n(m[1])},${n(m[2])},${n(m[3])},${n(m[4])},${n(m[5])}`;

function xmlEscape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&apos;'));
}

/** Characters XML 1.0 has no room for, which a font's text can still hold. */
const xmlSafe = (s: string): string => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '�').replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '�');

const hex2 = (v: number): string => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0').toUpperCase();

interface Brush {
  /** A color for an attribute, or null when an element is needed. */
  attr: string | null;
  /** The element, written inside a property element. */
  element?: string;
  /** A pattern, made into a brush when something is painted with it, for the matrix in force then. */
  pattern?: { object: PdfObject; comps: number[]; under?: ColorSpaceInfo; res: PdfDict; base: Matrix };
}

interface Clip {
  /** Geometry in page space. */
  data: string;
}

interface XState {
  ctm: Matrix;
  fillSpace: ColorSpaceInfo;
  strokeSpace: ColorSpaceInfo;
  fill: Brush;
  stroke: Brush;
  fillRgb: [number, number, number];
  lineWidth: number;
  lineCap: number;
  lineJoin: number;
  miterLimit: number;
  dash: number[];
  dashPhase: number;
  fillAlpha: number;
  strokeAlpha: number;
  clips: Clip[];
}

const SOLID_BLACK: Brush = { attr: '#FF000000' };

/** One font of the document, rebuilt: the glyphs used, by code. */
class RebuiltFont {
  readonly glyphs: BuiltGlyph[] = [];
  readonly byCode = new Map<number, number>();
  constructor(readonly name: string, readonly part: string, readonly bold: boolean, readonly italic: boolean) {}
}

/** Where a font not in the file gets its shapes: the standard font that stands in for it, if the host has one. */
class Substitutes {
  private cache = new Map<string, { tt?: TrueTypeFont; t1?: Type1Program; cff?: CffProgram } | null>();
  outline(font: LoadedFont, unicode: string): OutlineOp[] | null {
    const std = (font as unknown as { stdName?: string }).stdName ?? 'Helvetica';
    let prog = this.cache.get(std);
    if (prog === undefined) {
      prog = null;
      const bytes = getStandardFontProvider()?.(std as never);
      if (bytes) {
        try {
          // Hosts hand over TrueType, or bare CFF as pdf.js's own stand-ins are, or Type 1.
          if ((bytes[0] === 0 && bytes[1] === 1) || String.fromCharCode(...bytes.subarray(0, 4)) === 'true') prog = { tt: new TrueTypeFont(bytes) };
          else if (bytes[0] === 1 && bytes[1] === 0) prog = { cff: new CffProgram(bytes) };
          else prog = { t1: new Type1Program(bytes) };
        } catch {
          prog = null;
        }
      }
      this.cache.set(std, prog);
    }
    if (!prog || !unicode) return null;
    const cp = unicode.codePointAt(0)!;
    if (prog.tt) {
      const gid = prog.tt.cmapTable(3, 1)?.(cp) ?? 0;
      return gid ? contoursToOutline(prog.tt, gid) : null;
    }
    const name = unicodeToGlyphName(cp);
    if (!name) return null;
    if (prog.cff) {
      const gid = prog.cff.gidOfName(name);
      return gid ? prog.cff.outline(gid) : null;
    }
    return prog.t1!.outline(name);
  }
}

class XpsWriter {
  readonly notes = new Set<string>();
  readonly files: Zippable = {};
  private fonts = new Map<LoadedFont, RebuiltFont>();
  private imageCount = 0;
  private hidden: ((target: PdfObject | undefined) => boolean) | null = null;
  private substitutes = new Substitutes();
  /** The page's element text, with clip canvases opened as needed. */
  private out: string[] = [];
  private open: Clip[] = [];
  private pageDepth = 0;

  constructor(private doc: PdfDocument, private o: DocumentToXpsOptions) {}

  private layerHidden(target: PdfObject | undefined): boolean {
    this.hidden ??= hiddenLayerTest(this.doc);
    return this.hidden(target);
  }

  // ------------------------------------------------------------------ colors

  private rgbOf(space: ColorSpaceInfo, comps: number[]): [number, number, number] {
    let rgb: [number, number, number];
    try {
      const c = space.toRgb(comps);
      rgb = [c[0] * 255, c[1] * 255, c[2] * 255];
    } catch {
      rgb = [0, 0, 0];
    }
    if (this.o.gray) {
      const y = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
      rgb = [y, y, y];
    }
    return rgb;
  }

  private colorAttr(rgb: [number, number, number], alpha: number): string {
    return `#${hex2(alpha * 255)}${hex2(rgb[0])}${hex2(rgb[1])}${hex2(rgb[2])}`;
  }

  private madeBrushes = new Map<string, Brush>();
  private patternIds = new Map<object, number>();

  /** A brush ready to write for an element whose own space reaches the page by `toPage`. */
  private brushFor(b: Brush, toPage: Matrix, st: XState): Brush {
    if (!b.pattern) return b;
    const toLocal = invert(toPage);
    if (!toLocal) return { attr: '#00000000' };
    const target = this.doc.resolve(b.pattern.object) as object;
    let id = this.patternIds.get(target);
    if (id === undefined) {
      id = this.patternIds.size;
      this.patternIds.set(target, id);
    }
    const key = `${id}|${b.pattern.comps.join(',')}|${mat(b.pattern.base)}|${mat(toPage)}|${st.fillAlpha}`;
    let made = this.madeBrushes.get(key);
    if (!made) {
      made = this.patternBrush(b.pattern.object, b.pattern.comps, b.pattern.under, b.pattern.res, b.pattern.base, st, toLocal) ?? { attr: this.colorAttr([128, 128, 128], 1) };
      if (this.madeBrushes.size < 4096) this.madeBrushes.set(key, made);
    }
    return made;
  }

  // ------------------------------------------------------------------ fonts

  private rebuilt(font: LoadedFont): RebuiltFont {
    let f = this.fonts.get(font);
    if (!f) {
      // The same font copied onto many sheets is one font: alike in name, kind, encoding and program.
      const key = this.fontKey(font);
      f = this.byKey.get(key);
      if (!f) {
        const index = this.byKey.size;
        const name = (font.displayName || 'Font').replace(/^[A-Z]{6}\+/, '');
        f = new RebuiltFont(name, `/Resources/Fonts/F${index}.ttf`, !!(font as unknown as { isBold?: boolean }).isBold, !!(font as unknown as { isItalic?: boolean }).isItalic);
        this.byKey.set(key, f);
      }
      this.fonts.set(font, f);
    }
    return f;
  }

  private byKey = new Map<string, RebuiltFont>();

  private fontKey(font: LoadedFont): string {
    const doc = this.doc;
    const d = font.dict;
    const owner = font.isType0 ? doc.dictOf(doc.arrayOf(d.get('DescendantFonts'))?.[0]) : d;
    const fd = doc.dictOf(owner?.get('FontDescriptor'));
    const file = doc.resolve(fd?.get('FontFile') ?? fd?.get('FontFile2') ?? fd?.get('FontFile3'));
    let program = 'none';
    if (isStream(file)) {
      const raw = file.raw;
      let h = 2166136261;
      for (let i = 0; i < raw.length; i += Math.max(1, Math.floor(raw.length / 4096))) h = Math.imul(h ^ raw[i], 16777619) >>> 0;
      program = `${raw.length}:${h}`;
    }
    const enc = doc.resolve(d.get('Encoding'));
    const encoding = isName(enc) ? enc.name : enc ? JSON.stringify(serializeLite(doc, enc)) : '';
    return [doc.nameOf(d.get('Subtype')), doc.nameOf(d.get('BaseFont')), encoding, program].join('|');
  }

  /** The glyph index in the rebuilt font for a code, adding it the first time. Null when there is no shape to be had. */
  private glyphFor(font: LoadedFont, code: number, unicode: string): number | null {
    const f = this.rebuilt(font);
    const known = f.byCode.get(code);
    if (known !== undefined) return known;
    let ops = font.embedded ? font.outlineOf(code) : null;
    if (!ops && !font.embedded) ops = this.substitutes.outline(font, unicode);
    if (!ops && font.embedded) {
      // A subset glyph that is truly empty, such as a space, is still a glyph.
      ops = [];
    }
    if (!ops) {
      this.notes.add(`Some text in ${f.name} has no shape to print with: the font is not in the file, and nothing here stands in for it.`);
      f.byCode.set(code, 0);
      return 0;
    }
    f.glyphs.push({ ops, advance: font.widthOfCode(code) });
    const gid = f.glyphs.length;
    f.byCode.set(code, gid);
    return gid;
  }

  writeFonts(): Array<{ name: string; glyphs: number }> {
    const list: Array<{ name: string; glyphs: number }> = [];
    // Every font a page names must be in the package, even one whose glyphs could all not be had.
    for (const f of new Set(this.fonts.values())) {
      this.files[f.part.slice(1)] = [buildTrueType(f.glyphs, { family: f.name, bold: f.bold, italic: f.italic }), { level: 6 }];
      list.push({ name: f.name, glyphs: f.glyphs.length });
    }
    return list;
  }

  // ------------------------------------------------------------------ output with clips

  private emit(element: string, clips: Clip[]): void {
    let k = 0;
    while (k < this.open.length && k < clips.length && this.open[k] === clips[k]) k++;
    while (this.open.length > k) {
      this.out.push('</Canvas>');
      this.open.pop();
    }
    for (let i = k; i < clips.length; i++) {
      this.out.push(`<Canvas Clip="${clips[i].data}">`);
      this.open.push(clips[i]);
    }
    this.out.push(element);
  }

  private closeClips(): void {
    while (this.open.length) {
      this.out.push('</Canvas>');
      this.open.pop();
    }
  }

  // ------------------------------------------------------------------ geometry

  /** Path data for segments, in the space they were made in. */
  private static pathData(segs: Array<[string, ...number[]]>, evenOdd: boolean, m?: Matrix): string {
    const p = (x: number, y: number): string => (m ? `${n(m[0] * x + m[2] * y + m[4])},${n(m[1] * x + m[3] * y + m[5])}` : `${n(x)},${n(y)}`);
    let s = evenOdd ? 'F0' : 'F1';
    let open = false;
    for (const seg of segs) {
      if (seg[0] === 'm') {
        s += ` M ${p(seg[1], seg[2])}`;
        open = true;
      } else if (seg[0] === 'l') {
        if (!open) s += ` M ${p(seg[1], seg[2])}`;
        s += ` L ${p(seg[1], seg[2])}`;
        open = true;
      } else if (seg[0] === 'c') s += ` C ${p(seg[1], seg[2])} ${p(seg[3], seg[4])} ${p(seg[5], seg[6])}`;
      else if (seg[0] === 'h') {
        s += ' Z';
      }
    }
    return s;
  }

  private static outlineSegs(ops: OutlineOp[]): Array<[string, ...number[]]> {
    return ops.map((op) => (op[0] === 'h' ? ['h'] : ([...op] as [string, ...number[]])));
  }

  // ------------------------------------------------------------------ shadings

  /** Stops for a function of one input, sampled finely enough for its kind. */
  private stops(fn: ((x: number[]) => number[]) | null, space: ColorSpaceInfo, t0: number, t1: number, alpha: number, map: (s: number) => number = (s) => s): string {
    const count = 33;
    const parts: string[] = [];
    for (let i = 0; i < count; i++) {
      const s = i / (count - 1);
      const t = t0 + (t1 - t0) * s;
      let comps: number[];
      try {
        comps = fn ? fn([t]) : [t];
      } catch {
        comps = initialColor(space);
      }
      const rgb = this.rgbOf(space, comps);
      parts.push(`<GradientStop Color="${this.colorAttr(rgb, alpha)}" Offset="${n(Math.max(0, Math.min(1, map(s))))}"/>`);
    }
    return parts.join('');
  }

  /** A brush for a shading, in the space whose coordinates the shading uses, or null when XPS has no brush for it. */
  private shadingBrush(shading: PdfObject, res: PdfDict, toLocal: Matrix, alpha: number): { brush: string; extraClip?: Array<[string, ...number[]]> | null; evenOddClip?: boolean } | null {
    const doc = this.doc;
    const target = doc.resolve(shading);
    const dict = isStream(target) ? target.dict : doc.dictOf(target);
    if (!dict) return null;
    const type = doc.numberOf(dict.get('ShadingType'), 2);
    if (type !== 2 && type !== 3) return null;
    const space = parseColorSpace(doc, dict.get('ColorSpace'), res);
    const coords = (doc.arrayOf(dict.get('Coords')) ?? []).map((v) => doc.numberOf(v, 0));
    const domain = (doc.arrayOf(dict.get('Domain')) ?? [0, 1]).map((v) => doc.numberOf(v, 0));
    const extend = (doc.arrayOf(dict.get('Extend')) ?? [false, false]).map((v) => doc.resolve(v) === true);
    const fnObject = dict.get('Function') as PdfObject | undefined;
    const raw = fnObject !== undefined ? doc.resolve(fnObject) : undefined;
    const fns = Array.isArray(raw) ? raw.map((f) => buildFunction(doc, f)) : raw !== undefined ? [buildFunction(doc, fnObject!)] : [];
    const fn = fns.length ? (x: number[]): number[] => fns.flatMap((f) => (f ? f(x) : [0])) : null;
    const transform = mat(toLocal);
    if (type === 2 && coords.length >= 4) {
      const [x0, y0, x1, y1] = coords;
      const brush = `<LinearGradientBrush MappingMode="Absolute" StartPoint="${n(x0)},${n(y0)}" EndPoint="${n(x1)},${n(y1)}" SpreadMethod="Pad" Transform="${transform}"><LinearGradientBrush.GradientStops>${this.stops(fn, space, domain[0], domain[1], alpha)}</LinearGradientBrush.GradientStops></LinearGradientBrush>`;
      let extraClip: Array<[string, ...number[]]> | null = null;
      if (!extend[0] || !extend[1]) {
        // Without an extension the gradient stops at its ends: a band across the axis, wide enough for anything.
        const dx = x1 - x0;
        const dy = y1 - y0;
        const len = Math.hypot(dx, dy) || 1;
        const ux = dx / len;
        const uy = dy / len;
        const big = 1e5;
        const a0 = extend[0] ? -big : 0;
        const a1 = extend[1] ? len + big : len;
        const px = -uy * big;
        const py = ux * big;
        const at = (a: number, side: number): [number, number] => [x0 + ux * a + px * side, y0 + uy * a + py * side];
        const p1 = at(a0, -1);
        const p2 = at(a1, -1);
        const p3 = at(a1, 1);
        const p4 = at(a0, 1);
        extraClip = [['m', ...p1], ['l', ...p2], ['l', ...p3], ['l', ...p4], ['h']];
      }
      return { brush, extraClip };
    }
    if (type === 3 && coords.length >= 6) {
      const [cx0, cy0, r0, cx1, cy1, r1] = coords;
      if (r1 <= 0) return null;
      const concentric = Math.abs(cx0 - cx1) < 1e-6 && Math.abs(cy0 - cy1) < 1e-6;
      if (r0 > 1e-9 && !concentric) return null;
      if (r0 > r1) return null;
      // XPS gradients run from a point to a circle; a gradient from a circle starts its colors that far out.
      const inner = r0 / r1;
      const brush = `<RadialGradientBrush MappingMode="Absolute" Center="${n(cx1)},${n(cy1)}" GradientOrigin="${n(cx0)},${n(cy0)}" RadiusX="${n(r1)}" RadiusY="${n(r1)}" SpreadMethod="Pad" Transform="${transform}"><RadialGradientBrush.GradientStops>${this.stops(fn, space, domain[0], domain[1], alpha, (s) => inner + (1 - inner) * s)}</RadialGradientBrush.GradientStops></RadialGradientBrush>`;
      const circle = (cx: number, cy: number, r: number): Array<[string, ...number[]]> => {
        const k = 0.5522847498 * r;
        return [['m', cx + r, cy], ['c', cx + r, cy + k, cx + k, cy + r, cx, cy + r], ['c', cx - k, cy + r, cx - r, cy + k, cx - r, cy], ['c', cx - r, cy - k, cx - k, cy - r, cx, cy - r], ['c', cx + k, cy - r, cx + r, cy - k, cx + r, cy], ['h']];
      };
      let extraClip: Array<[string, ...number[]]> | null = null;
      let evenOddClip = false;
      if (!extend[1]) extraClip = circle(cx1, cy1, r1);
      if (!extend[0] && r0 > 1e-9) {
        const big = 1e5;
        const outer: Array<[string, ...number[]]> = extraClip ?? [['m', cx1 - big, cy1 - big], ['l', cx1 + big, cy1 - big], ['l', cx1 + big, cy1 + big], ['l', cx1 - big, cy1 + big], ['h']];
        extraClip = [...outer, ...circle(cx0, cy0, r0)];
        evenOddClip = true;
      }
      return { brush, extraClip, evenOddClip };
    }
    return null;
  }

  /**
   * A shading XPS has no brush for, drawn as a picture of the area it covers on the page. Function-based shadings and
   * radial ones between circles apart are sampled point by point; meshes are drawn triangle by triangle.
   */
  private shadingPicture(shading: PdfObject, res: PdfDict, toPage: Matrix, area: { x0: number; y0: number; x1: number; y1: number }, alpha: number): { png: Uint8Array; w: number; h: number } | null {
    const doc = this.doc;
    const target = doc.resolve(shading);
    const dict = isStream(target) ? target.dict : doc.dictOf(target);
    if (!dict) return null;
    const type = doc.numberOf(dict.get('ShadingType'), 2);
    const dpi = this.o.rasterDpi ?? 150;
    const w = Math.max(1, Math.min(4000, Math.ceil(((area.x1 - area.x0) * dpi) / 72)));
    const h = Math.max(1, Math.min(4000, Math.ceil(((area.y1 - area.y0) * dpi) / 72)));
    const rgba = new Uint8Array(w * h * 4);
    const space = parseColorSpace(doc, dict.get('ColorSpace'), res);
    const fnObject = dict.get('Function') as PdfObject | undefined;
    const raw = fnObject !== undefined ? doc.resolve(fnObject) : undefined;
    const fns = Array.isArray(raw) ? raw.map((f) => buildFunction(doc, f)) : raw !== undefined ? [buildFunction(doc, fnObject!)] : [];
    const fn = fns.length ? (x: number[]): number[] => fns.flatMap((f) => (f ? f(x) : [0])) : null;
    const inv = invert(toPage);
    if (!inv) return null;
    const px = (i: number, j: number): [number, number] => {
      // The center of a pixel, top row first, in the shading's space.
      const x = area.x0 + ((i + 0.5) / w) * (area.x1 - area.x0);
      const y = area.y1 - ((j + 0.5) / h) * (area.y1 - area.y0);
      return [inv[0] * x + inv[2] * y + inv[4], inv[1] * x + inv[3] * y + inv[5]];
    };
    const put = (i: number, j: number, comps: number[]): void => {
      const rgb = this.rgbOf(space, comps);
      const q = (j * w + i) * 4;
      rgba[q] = rgb[0];
      rgba[q + 1] = rgb[1];
      rgba[q + 2] = rgb[2];
      rgba[q + 3] = Math.round(alpha * 255);
    };
    const domainOf = (def: number[]): number[] => (doc.arrayOf(dict.get('Domain')) ?? def).map((v) => doc.numberOf(v, 0));
    if (type === 1) {
      const domain = domainOf([0, 1, 0, 1]);
      const m = (doc.arrayOf(dict.get('Matrix')) ?? [1, 0, 0, 1, 0, 0]).map((v) => doc.numberOf(v, 0)) as Matrix;
      const mi = invert(m);
      if (!mi || !fn) return null;
      for (let j = 0; j < h; j++) {
        for (let i = 0; i < w; i++) {
          const [sx, sy] = px(i, j);
          const u = mi[0] * sx + mi[2] * sy + mi[4];
          const v = mi[1] * sx + mi[3] * sy + mi[5];
          if (u < domain[0] || u > domain[1] || v < domain[2] || v > domain[3]) continue;
          put(i, j, fn([u, v]));
        }
      }
    } else if (type === 2 || type === 3) {
      const coords = (doc.arrayOf(dict.get('Coords')) ?? []).map((v) => doc.numberOf(v, 0));
      const domain = domainOf([0, 1]);
      const extend = (doc.arrayOf(dict.get('Extend')) ?? [false, false]).map((v) => doc.resolve(v) === true);
      const color = (s: number): number[] | null => {
        if (s < 0) {
          if (!extend[0]) return null;
          s = 0;
        }
        if (s > 1) {
          if (!extend[1]) return null;
          s = 1;
        }
        const t = domain[0] + (domain[1] - domain[0]) * s;
        return fn ? fn([t]) : [t];
      };
      for (let j = 0; j < h; j++) {
        for (let i = 0; i < w; i++) {
          const [x, y] = px(i, j);
          let s: number | null = null;
          if (type === 2) {
            const [x0, y0, x1, y1] = coords;
            const dx = x1 - x0;
            const dy = y1 - y0;
            const d = dx * dx + dy * dy;
            s = d ? ((x - x0) * dx + (y - y0) * dy) / d : 0;
          } else {
            // The largest s for which the point lies on the circle between the two, as the standard says.
            const [x0, y0, r0, x1, y1, r1] = coords;
            const cdx = x1 - x0;
            const cdy = y1 - y0;
            const dr = r1 - r0;
            const pdx = x - x0;
            const pdy = y - y0;
            const a = cdx * cdx + cdy * cdy - dr * dr;
            const b = pdx * cdx + pdy * cdy + r0 * dr;
            const c = pdx * pdx + pdy * pdy - r0 * r0;
            const ok = (t: number): boolean => r0 + t * dr >= 0;
            if (Math.abs(a) < 1e-9) {
              const t = c / (2 * b);
              if (b !== 0 && ok(t)) s = t;
            } else {
              const disc = b * b - a * c;
              if (disc >= 0) {
                const sq = Math.sqrt(disc);
                const t1 = (b + sq) / a;
                const t2 = (b - sq) / a;
                const best = [t1, t2].filter(ok).sort((p, q) => q - p);
                for (const t of best) {
                  if ((t >= 0 && t <= 1) || (t < 0 && extend[0]) || (t > 1 && extend[1])) {
                    s = t;
                    break;
                  }
                }
              }
            }
          }
          if (s === null) continue;
          const c = color(s);
          if (c) put(i, j, c);
        }
      }
    } else if (type >= 4 && type <= 7 && isStream(target)) {
      const triangles = meshTriangles(doc, target, type);
      if (!triangles) return null;
      const toPx = (x: number, y: number): [number, number] => {
        const pxx = toPage[0] * x + toPage[2] * y + toPage[4];
        const pyy = toPage[1] * x + toPage[3] * y + toPage[5];
        return [((pxx - area.x0) / (area.x1 - area.x0)) * w - 0.5, ((area.y1 - pyy) / (area.y1 - area.y0)) * h - 0.5];
      };
      for (const tri of triangles) {
        const pts = tri.map((v) => ({ p: toPx(v.x, v.y), c: v.c }));
        const minX = Math.max(0, Math.floor(Math.min(...pts.map((v) => v.p[0]))));
        const maxX = Math.min(w - 1, Math.ceil(Math.max(...pts.map((v) => v.p[0]))));
        const minY = Math.max(0, Math.floor(Math.min(...pts.map((v) => v.p[1]))));
        const maxY = Math.min(h - 1, Math.ceil(Math.max(...pts.map((v) => v.p[1]))));
        const [a, b, c] = pts;
        const det = (b.p[1] - c.p[1]) * (a.p[0] - c.p[0]) + (c.p[0] - b.p[0]) * (a.p[1] - c.p[1]);
        if (Math.abs(det) < 1e-12) continue;
        for (let j = minY; j <= maxY; j++) {
          for (let i = minX; i <= maxX; i++) {
            const l1 = ((b.p[1] - c.p[1]) * (i - c.p[0]) + (c.p[0] - b.p[0]) * (j - c.p[1])) / det;
            const l2 = ((c.p[1] - a.p[1]) * (i - c.p[0]) + (a.p[0] - c.p[0]) * (j - c.p[1])) / det;
            const l3 = 1 - l1 - l2;
            if (l1 < -1e-6 || l2 < -1e-6 || l3 < -1e-6) continue;
            const comps = a.c.map((v, k) => v * l1 + b.c[k] * l2 + c.c[k] * l3);
            put(i, j, fn ? fn([comps[0]]) : comps);
          }
        }
      }
    } else return null;
    return { png: encodePng({ width: w, height: h, components: 3, data: rgbOnly(rgba), alpha: alphaOnly(rgba) }), w, h };
  }

  // ------------------------------------------------------------------ images

  private addImagePart(png: Uint8Array, ext: 'png' | 'jpg' = 'png'): string {
    const part = `Resources/Images/I${this.imageCount++}.${ext}`;
    this.files[part] = [png, { level: 0 }];
    return `/${part}`;
  }

  /** A picture laid over a unit square by the matrix, as images are. */
  private imageElement(part: string, w: number, h: number, m: Matrix, clips: Clip[]): void {
    const place = mul([1, 0, 0, -1, 0, 1], m);
    this.emit(`<Path Data="M 0,0 L 1,0 1,1 0,1 Z" RenderTransform="${mat(place)}"><Path.Fill><ImageBrush ImageSource="${part}" Viewbox="0,0,${w},${h}" ViewboxUnits="Absolute" Viewport="0,0,1,1" ViewportUnits="Absolute" TileMode="None"/></Path.Fill></Path>`, clips);
  }

  private image(dict: PdfDict, raw: Uint8Array, res: PdfDict, st: XState): void {
    const doc = this.doc;
    const decoded = (() => {
      try {
        return decodeImageStream(doc, dict, raw, res);
      } catch {
        return null;
      }
    })();
    if (!decoded) {
      this.notes.add('A picture in a form this cannot read was left out.');
      return;
    }
    const { width, height, rgba } = decoded;
    const isMask = doc.resolve(dict.get('ImageMask')) === true;
    const rgb = new Uint8Array(width * height * 3);
    const alpha = new Uint8Array(width * height);
    let anyAlpha = false;
    const fill = st.fillRgb;
    for (let i = 0, j = 0, k = 0; i < rgba.length; i += 4, j += 3, k++) {
      if (isMask) {
        rgb[j] = fill[0];
        rgb[j + 1] = fill[1];
        rgb[j + 2] = fill[2];
        alpha[k] = Math.round(rgba[i + 3] * st.fillAlpha);
      } else {
        let r = rgba[i];
        let g = rgba[i + 1];
        let b = rgba[i + 2];
        if (this.o.gray) r = g = b = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
        rgb[j] = r;
        rgb[j + 1] = g;
        rgb[j + 2] = b;
        alpha[k] = Math.round(rgba[i + 3] * st.fillAlpha);
      }
      if (alpha[k] !== 255) anyAlpha = true;
    }
    const png = encodePng({ width, height, components: 3, data: rgb, alpha: anyAlpha ? alpha : undefined });
    this.imageElement(this.addImagePart(png), width, height, st.ctm, st.clips);
  }

  // ------------------------------------------------------------------ text

  private text(run: TextRun, st: XState): void {
    const mode = run.renderMode;
    const m = run.trm;
    const inverse = invert(m);
    if (!inverse || !run.glyphs.length) return;
    const local = (x: number, y: number): [number, number] => [inverse[0] * x + inverse[2] * y + inverse[4], inverse[1] * x + inverse[3] * y + inverse[5]];
    const base = mode % 4;
    const fills = base === 0 || base === 2;
    const strokes = base === 1 || base === 2;
    const invisible = base === 3;
    const font = run.font;
    if (font.isType3) {
      this.type3Text(run, st);
      return;
    }
    if (strokes) {
      // Outlined text is drawn as paths, with its words beside it unseen.
      let segs: Array<[string, ...number[]]> = [];
      for (const g of run.glyphs) {
        const outline = font.embedded ? font.outlineOf(g.code) : this.substitutes.outline(font, g.text);
        if (!outline) continue;
        const [u, v] = local(g.x, g.y);
        const glyph = mul([0.001, 0, 0, 0.001, u, v], m);
        segs = segs.concat(XpsWriter.outlineSegs(outline).map((s) => transformSeg(s, glyph)));
      }
      if (segs.length) {
        const width = st.lineWidth * Math.sqrt(Math.abs(st.ctm[0] * st.ctm[3] - st.ctm[1] * st.ctm[2])) || 0.24;
        const fb = this.brushFor(st.fill, [1, 0, 0, 1, 0, 0], st);
        const sb = this.brushFor(st.stroke, [1, 0, 0, 1, 0, 0], st);
        const fillAttr = fills && fb.attr ? ` Fill="${fb.attr}"` : '';
        const strokeAttr = sb.attr ? ` Stroke="${sb.attr}" StrokeThickness="${n(width)}"` : '';
        this.emit(`<Path Data="${XpsWriter.pathData(segs, false)}"${fillAttr}${strokeAttr}/>`, st.clips);
      }
    }
    // The text itself, which is what a reader of the printed file searches. Seen when filled, and present when not.
    const clusters: Array<{ chars: string; glyphs: Array<{ gid: number; adv: number; du: number; dv: number }> }> = [];
    const E = 100;
    const baseV = local(run.glyphs[0].x, run.glyphs[0].y)[1];
    // Where the advances so far put the pen. XPS takes no advance below nothing, so a glyph set back to the left, as kerning
    // and right-to-left text do, gets an advance of nothing and an offset that puts it where it belongs.
    let nominal = local(run.glyphs[0].x, run.glyphs[0].y)[0];
    for (let i = 0; i < run.glyphs.length; i++) {
      const g = run.glyphs[i];
      const gid = this.glyphFor(font, g.code, g.text) ?? 0;
      const [u, v] = local(g.x, g.y);
      const next = run.glyphs[i + 1];
      const du = u - nominal;
      let adv: number;
      if (next) {
        const [nu] = local(next.x, next.y);
        adv = Math.max(0, nu - nominal);
      } else adv = Math.max(0, font.widthOfCode(g.code) / 1000);
      nominal += adv;
      const dv = v - baseV;
      const chars = xmlSafe(g.text);
      const glyph = { gid, adv: adv * 100, du: du * 100, dv: dv * 100 };
      if (!chars && clusters.length) clusters[clusters.length - 1].glyphs.push(glyph);
      else clusters.push({ chars: chars || ' ', glyphs: [glyph] });
    }
    const [u0, v0] = local(run.glyphs[0].x, run.glyphs[0].y);
    let indices = '';
    let unicode = '';
    let first = true;
    for (const c of clusters) {
      unicode += c.chars;
      c.glyphs.forEach((g, k) => {
        if (!first) indices += ';';
        first = false;
        const spec = k === 0 && (c.chars.length !== 1 || c.glyphs.length !== 1) ? `(${c.chars.length}:${c.glyphs.length})` : '';
        // A glyph away from where the advances put it is offset, in hundredths of the em: along the line, and across it,
        // up being positive, as vertical text and text set back need.
        const off = Math.abs(g.du) > 1e-4 || Math.abs(g.dv) > 1e-4 ? `,${n(g.du)},${n(g.dv)}` : '';
        indices += `${spec}${g.gid},${n(g.adv)}${off}`;
      });
    }
    // Glyph space is y up at an em of one; Glyphs draw y down at the em given.
    const place = mul([1 / E, 0, 0, -1 / E, u0, v0], m);
    let fill = invisible || !fills ? '#00FFFFFF' : st.fill.attr ?? '#FF000000';
    const resolved = this.brushFor(st.fill, place, st);
    if (!invisible && fills && resolved.attr) fill = resolved.attr;
    const brushElement = !invisible && fills && !resolved.attr && resolved.element ? `<Glyphs.Fill>${resolved.element}</Glyphs.Fill>` : '';
    const fillAttr = brushElement ? '' : ` Fill="${fill}"`;
    const text = unicode.startsWith('{') ? `{}${unicode}` : unicode;
    const el = `<Glyphs${fillAttr} FontUri="${this.rebuilt(font).part}" FontRenderingEmSize="${E}" OriginX="0" OriginY="0" StyleSimulations="None" RenderTransform="${mat(place)}" UnicodeString="${xmlEscape(text)}" Indices="${indices}"${brushElement ? '>' + brushElement + '</Glyphs>' : '/>'}`;
    this.emit(el, st.clips);
  }

  private type3Text(run: TextRun, st: XState): void {
    const doc = this.doc;
    const font = run.font;
    const m = run.trm;
    const inverse = invert(m);
    if (!inverse) return;
    const procs = doc.dictOf(font.dict.get('CharProcs'));
    const res = doc.dictOf(font.dict.get('Resources')) ?? new PdfDict();
    const fm = font.fontMatrix as Matrix;
    if (run.renderMode % 4 === 3) return;
    for (const g of run.glyphs) {
      const name = font.glyphNameOf(g.code);
      const proc = name ? doc.resolve(procs?.get(name)) : undefined;
      if (!isStream(proc)) continue;
      const u = inverse[0] * g.x + inverse[2] * g.y + inverse[4];
      const v = inverse[1] * g.x + inverse[3] * g.y + inverse[5];
      const ctm = mul(mul(fm, [1, 0, 0, 1, u, v]), m);
      const ops = parseContentStream(doc.streamData(proc));
      // A glyph that begins d1 is a shape in the text's color; one that begins d0 brings colors of its own.
      const colored = ops.find((x) => x.op === 'd0' || x.op === 'd1')?.op === 'd0';
      const scope: ContentScope = { id: `t3${name}`, kind: 'pattern', ops, resources: res, toPage: ctm };
      this.translate(scope, new Map(), new Map(), { ...st, ctm, clips: st.clips }, ctm, !colored);
    }
  }

  // ------------------------------------------------------------------ patterns

  private patternBrush(pattern: PdfObject, comps: number[], under: ColorSpaceInfo | undefined, res: PdfDict, base: Matrix, st: XState, toLocal: Matrix): Brush | null {
    const doc = this.doc;
    const target = doc.resolve(pattern);
    const dict = isStream(target) ? target.dict : doc.dictOf(target);
    if (!dict) return null;
    const pm = (doc.arrayOf(dict.get('Matrix')) ?? [1, 0, 0, 1, 0, 0]).map((v) => doc.numberOf(v, 0)) as Matrix;
    if (doc.numberOf(dict.get('PatternType'), 1) === 2) {
      // The pattern's space to the element's: pattern matrix, the base of the content it was named in, then back.
      const made = this.shadingBrush(dict.get('Shading') as PdfObject, res, mul(mul(pm, base), toLocal), st.fillAlpha);
      if (!made) {
        this.notes.add('A gradient fill of a kind XPS cannot draw was printed in one color.');
        return null;
      }
      return { attr: null, element: made.brush };
    }
    if (!isStream(target)) return null;
    const paint = doc.numberOf(dict.get('PaintType'), 1);
    const box = (doc.arrayOf(dict.get('BBox')) ?? [0, 0, 1, 1]).map((v) => doc.numberOf(v, 0));
    const xs = Math.abs(doc.numberOf(dict.get('XStep'), box[2] - box[0])) || 1;
    const ys = Math.abs(doc.numberOf(dict.get('YStep'), box[3] - box[1])) || 1;
    const inner = doc.dictOf(dict.get('Resources')) ?? res;
    const scope: ContentScope = { id: `pat${this.imageCount}`, kind: 'pattern', ops: parseContentStream(doc.streamData(target)), resources: inner, toPage: [1, 0, 0, 1, 0, 0] };
    // The cell is drawn on its own, then tiled. Uncolored patterns take the color given with them.
    const saved = { out: this.out, open: this.open };
    this.out = [];
    this.open = [];
    let cellFill = st.fill;
    let cellRgb = st.fillRgb;
    if (paint === 2 && under) {
      cellRgb = this.rgbOf(under, comps);
      cellFill = { attr: this.colorAttr(cellRgb, st.fillAlpha) };
    }
    const cellState: XState = { ...st, ctm: [1, 0, 0, 1, 0, 0], clips: [], fill: paint === 2 ? cellFill : SOLID_BLACK, stroke: paint === 2 ? cellFill : SOLID_BLACK, fillRgb: paint === 2 ? cellRgb : [0, 0, 0] };
    this.translate(scope, new Map(), new Map(), cellState, [1, 0, 0, 1, 0, 0], paint === 2);
    this.closeClips();
    const cell = this.out.join('');
    this.out = saved.out;
    this.open = saved.open;
    const clip = `M ${n(box[0])},${n(box[1])} L ${n(box[2])},${n(box[1])} ${n(box[2])},${n(box[3])} ${n(box[0])},${n(box[3])} Z`;
    const toEl = mul(mul(pm, base), toLocal);
    const element = `<VisualBrush Viewbox="${n(box[0])},${n(box[1])},${n(xs)},${n(ys)}" ViewboxUnits="Absolute" Viewport="${n(box[0])},${n(box[1])},${n(xs)},${n(ys)}" ViewportUnits="Absolute" TileMode="Tile" Transform="${mat(toEl)}"><VisualBrush.Visual><Canvas Clip="${clip}">${cell || '<Path Data="M 0,0 Z"/>'}</Canvas></VisualBrush.Visual></VisualBrush>`;
    return { attr: null, element };
  }

  // ------------------------------------------------------------------ the operators

  /**
   * Translates a content stream. `base` is the matrix that patterns named here are defined against. Inside a Type 3
   * glyph described as uncolored, color operators are ignored and the text's color stands.
   */
  translate(scope: ContentScope, runs: Map<ContentScope, Map<number, TextRun>>, children: Map<ContentScope, Map<number, ContentScope>>, start: XState, base: Matrix, uncolored = false): void {
    const doc = this.doc;
    const res = scope.resources;
    let st: XState = { ...start };
    const stack: XState[] = [];
    let segs: Array<[string, ...number[]]> = [];
    let cur: [number, number] = [0, 0];
    let pendingClip: 'W' | 'W*' | null = null;
    let textClip: Array<[string, ...number[]]> = [];
    let hiddenDepth = 0;
    const marks: boolean[] = [];
    const uniformScale = (): number => Math.sqrt(Math.abs(st.ctm[0] * st.ctm[3] - st.ctm[1] * st.ctm[2])) || 1;
    const setColor = (stroke: boolean, space: ColorSpaceInfo, comps: number[]): void => {
      if (uncolored) return;
      const rgb = this.rgbOf(space, comps);
      if (stroke) {
        st.strokeSpace = space;
        st.stroke = { attr: this.colorAttr(rgb, st.strokeAlpha) };
      } else {
        st.fillSpace = space;
        st.fillRgb = rgb;
        st.fill = { attr: this.colorAttr(rgb, st.fillAlpha) };
      }
    };
    const strokeAttrs = (): string => {
      let lw = st.lineWidth;
      // A width of nothing is the thinnest line the device can draw: a three-hundredth of an inch here.
      if (lw <= 0) lw = 0.24 / uniformScale();
      let s = ` StrokeThickness="${n(lw)}"`;
      const cap = st.lineCap === 1 ? 'Round' : st.lineCap === 2 ? 'Square' : 'Flat';
      if (cap !== 'Flat') s += ` StrokeStartLineCap="${cap}" StrokeEndLineCap="${cap}" StrokeDashCap="${cap}"`;
      if (st.lineJoin === 1) s += ' StrokeLineJoin="Round"';
      else if (st.lineJoin === 2) s += ' StrokeLineJoin="Bevel"';
      else s += ` StrokeMiterLimit="${n(Math.max(1, st.miterLimit))}"`;
      const total = st.dash.reduce((a, b) => a + b, 0);
      if (st.dash.length && total > 0 && st.dash.every((d) => d >= 0)) {
        // XPS counts dashes in widths of the line.
        const list = st.dash.length % 2 ? [...st.dash, ...st.dash] : st.dash;
        s += ` StrokeDashArray="${list.map((d) => n(d / lw)).join(' ')}" StrokeDashOffset="${n(st.dashPhase / lw)}"`;
      }
      return s;
    };
    const paint = (fill: boolean, stroke: boolean, evenOdd: boolean): void => {
      const hidden = hiddenDepth > 0;
      if (!hidden && segs.length && (fill || stroke)) {
        const data = XpsWriter.pathData(segs, evenOdd);
        let attrs = '';
        let props = '';
        if (fill) {
          const b = this.brushFor(st.fill, st.ctm, st);
          if (b.attr) attrs += ` Fill="${b.attr}"`;
          else if (b.element) props += `<Path.Fill>${b.element}</Path.Fill>`;
        }
        if (stroke) {
          const b = this.brushFor(st.stroke, st.ctm, st);
          if (b.attr) attrs += ` Stroke="${b.attr}"`;
          else if (b.element) props += `<Path.Stroke>${b.element}</Path.Stroke>`;
          attrs += strokeAttrs();
        }
        const el = props ? `<Path Data="${data}" RenderTransform="${mat(st.ctm)}"${attrs}>${props}</Path>` : `<Path Data="${data}" RenderTransform="${mat(st.ctm)}"${attrs}/>`;
        this.emit(el, st.clips);
      }
      if (pendingClip && segs.length) st.clips = [...st.clips, { data: XpsWriter.pathData(segs, pendingClip === 'W*', st.ctm) }];
      else if (pendingClip) st.clips = [...st.clips, { data: 'M 0,0 Z' }];
      pendingClip = null;
      segs = [];
    };
    const fillPatternOrColor = (stroke: boolean, a: PdfObject[]): void => {
      const space = stroke ? st.strokeSpace : st.fillSpace;
      const last = a[a.length - 1];
      const comps = a.filter((x) => typeof x === 'number') as number[];
      if (isName(last)) {
        if (uncolored) return;
        const pattern = doc.dictOf(res.get('Pattern'))?.get(last.name);
        if (pattern === undefined) return;
        const brush: Brush = { attr: null, pattern: { object: pattern, comps, under: space.base, res, base } };
        if (stroke) st.stroke = brush;
        else st.fill = brush;
      } else setColor(stroke, space, comps);
    };

    scope.ops.forEach((o: ContentOp, i: number) => {
      const a = o.args;
      const num = (k: number): number => (typeof a[k] === 'number' ? (a[k] as number) : 0);
      switch (o.op) {
        case 'q':
          stack.push({ ...st, dash: [...st.dash] });
          break;
        case 'Q':
          if (stack.length) st = stack.pop()!;
          break;
        case 'cm':
          if (a.length >= 6) {
            st.ctm = mul((a as number[]).slice(0, 6) as Matrix, st.ctm);
            // A brush set from a pattern was made for the matrix before; it is made again when it is next set.
          }
          break;
        case 'w':
          st.lineWidth = num(0);
          break;
        case 'J':
          st.lineCap = num(0);
          break;
        case 'j':
          st.lineJoin = num(0);
          break;
        case 'M':
          st.miterLimit = num(0);
          break;
        case 'd':
          st.dash = (doc.arrayOf(a[0] as PdfObject) ?? []).map((v) => doc.numberOf(v, 0));
          st.dashPhase = doc.numberOf(a[1], 0);
          break;
        case 'gs': {
          const g = isName(a[0]) ? doc.dictOf(doc.dictOf(res.get('ExtGState'))?.get(a[0].name)) : null;
          if (!g) break;
          for (const [key, value] of g.map) {
            const v = doc.resolve(value);
            if (key === 'LW' && typeof v === 'number') st.lineWidth = v;
            else if (key === 'LC' && typeof v === 'number') st.lineCap = v;
            else if (key === 'LJ' && typeof v === 'number') st.lineJoin = v;
            else if (key === 'ML' && typeof v === 'number') st.miterLimit = v;
            else if (key === 'D' && Array.isArray(v)) {
              st.dash = (doc.arrayOf(v[0]) ?? []).map((x) => doc.numberOf(x, 0));
              st.dashPhase = doc.numberOf(v[1], 0);
            } else if (key === 'ca' && typeof v === 'number') {
              st.fillAlpha = Math.max(0, Math.min(1, v));
              if (st.fill.attr) st.fill = { attr: this.colorAttr(st.fillRgb, st.fillAlpha) };
            } else if (key === 'CA' && typeof v === 'number') st.strokeAlpha = Math.max(0, Math.min(1, v));
          }
          break;
        }
        case 'm':
          cur = [num(0), num(1)];
          segs.push(['m', cur[0], cur[1]]);
          break;
        case 'l':
          cur = [num(0), num(1)];
          segs.push(['l', cur[0], cur[1]]);
          break;
        case 'c':
          segs.push(['c', num(0), num(1), num(2), num(3), num(4), num(5)]);
          cur = [num(4), num(5)];
          break;
        case 'v':
          segs.push(['c', cur[0], cur[1], num(0), num(1), num(2), num(3)]);
          cur = [num(2), num(3)];
          break;
        case 'y':
          segs.push(['c', num(0), num(1), num(2), num(3), num(2), num(3)]);
          cur = [num(2), num(3)];
          break;
        case 'h':
          segs.push(['h']);
          break;
        case 're': {
          const [x, y, w, h] = [num(0), num(1), num(2), num(3)];
          segs.push(['m', x, y], ['l', x + w, y], ['l', x + w, y + h], ['l', x, y + h], ['h']);
          cur = [x, y];
          break;
        }
        case 'W':
          pendingClip = 'W';
          break;
        case 'W*':
          pendingClip = 'W*';
          break;
        case 'n':
          paint(false, false, false);
          break;
        case 'f':
        case 'F':
          paint(true, false, false);
          break;
        case 'f*':
          paint(true, false, true);
          break;
        case 'S':
          paint(false, true, false);
          break;
        case 's':
          segs.push(['h']);
          paint(false, true, false);
          break;
        case 'B':
          paint(true, true, false);
          break;
        case 'B*':
          paint(true, true, true);
          break;
        case 'b':
          segs.push(['h']);
          paint(true, true, false);
          break;
        case 'b*':
          segs.push(['h']);
          paint(true, true, true);
          break;
        case 'g':
        case 'G':
          setColor(o.op === 'G', DEVICE_SPACES.gray, [num(0)]);
          break;
        case 'rg':
        case 'RG':
          setColor(o.op === 'RG', DEVICE_SPACES.rgb, [num(0), num(1), num(2)]);
          break;
        case 'k':
        case 'K':
          setColor(o.op === 'K', DEVICE_SPACES.cmyk, [num(0), num(1), num(2), num(3)]);
          break;
        case 'cs':
        case 'CS': {
          if (uncolored) break;
          const stroke = o.op === 'CS';
          const space = parseColorSpace(doc, a[0] as PdfObject, res);
          if (space.family === 'Pattern') {
            if (stroke) st.strokeSpace = space;
            else st.fillSpace = space;
          } else setColor(stroke, space, initialColor(space));
          break;
        }
        case 'sc':
        case 'scn':
          fillPatternOrColor(false, a as PdfObject[]);
          break;
        case 'SC':
        case 'SCN':
          fillPatternOrColor(true, a as PdfObject[]);
          break;
        case 'Tj':
        case 'TJ':
        case "'":
        case '"': {
          const run = runs.get(scope)?.get(i);
          if (run && hiddenDepth === 0) {
            this.text(run, st);
            if (run.renderMode >= 4) {
              for (const g of run.glyphs) {
                const outline = run.font.embedded ? run.font.outlineOf(g.code) : this.substitutes.outline(run.font, g.text);
                const inv = invert(run.trm);
                if (!outline || !inv) continue;
                const u = inv[0] * g.x + inv[2] * g.y + inv[4];
                const v = inv[1] * g.x + inv[3] * g.y + inv[5];
                const glyph = mul([0.001, 0, 0, 0.001, u, v], run.trm);
                textClip = textClip.concat(XpsWriter.outlineSegs(outline).map((s) => transformSeg(s, glyph)));
              }
            }
          }
          break;
        }
        case 'ET':
          if (textClip.length) {
            st.clips = [...st.clips, { data: XpsWriter.pathData(textClip, false) }];
            textClip = [];
          }
          break;
        case 'BDC':
        case 'BMC': {
          let hide = false;
          if (o.op === 'BDC' && isName(a[0], 'OC') && isName(a[1])) hide = this.layerHidden(doc.dictOf(res.get('Properties'))?.get(a[1].name));
          marks.push(hide);
          if (hide) hiddenDepth++;
          break;
        }
        case 'EMC':
          if (marks.pop()) hiddenDepth--;
          break;
        case 'Do': {
          if (hiddenDepth > 0) break;
          const name = isName(a[0]) ? a[0].name : '';
          const target = doc.resolve(doc.dictOf(res.get('XObject'))?.get(name));
          if (!isStream(target)) break;
          if (target.dict.has('OC') && this.layerHidden(target.dict.get('OC') as PdfObject)) break;
          const sub = doc.nameOf(target.dict.get('Subtype'));
          if (sub === 'Image') this.image(target.dict, target.raw, res, st);
          else if (sub === 'Form') {
            const child = children.get(scope)?.get(i);
            const fm = (doc.arrayOf(target.dict.get('Matrix')) ?? [1, 0, 0, 1, 0, 0]).map((v) => doc.numberOf(v, 0)) as Matrix;
            const ctm = mul(fm, st.ctm);
            const form = child ?? ({ id: `f${i}${scope.id}`, kind: 'form', ops: parseContentStream(doc.streamData(target)), resources: doc.dictOf(target.dict.get('Resources')) ?? res, toPage: ctm } as ContentScope);
            const box = (doc.arrayOf(target.dict.get('BBox')) ?? []).map((v) => doc.numberOf(v, 0));
            let clips = st.clips;
            if (box.length === 4) clips = [...clips, { data: XpsWriter.pathData([['m', box[0], box[1]], ['l', box[2], box[1]], ['l', box[2], box[3]], ['l', box[0], box[3]], ['h']], false, ctm) }];
            this.translate(form, runs, children, { ...st, ctm, clips }, ctm, uncolored);
          }
          break;
        }
        case 'BI': {
          if (hiddenDepth > 0 || !o.inline) break;
          const dict = expandInlineDict(o.inline.dict);
          this.image(dict, o.inline.data, res, st);
          break;
        }
        case 'sh': {
          if (hiddenDepth > 0) break;
          const name = isName(a[0]) ? a[0].name : '';
          const shading = doc.dictOf(res.get('Shading'))?.get(name);
          if (shading === undefined) break;
          this.shading(shading, res, st);
          break;
        }
        default:
          break;
      }
    });
  }

  /** The sh operator: a shading painted over the whole of the area the clip leaves. */
  private shading(shading: PdfObject, res: PdfDict, st: XState): void {
    const doc = this.doc;
    const page = this.pageBox;
    const big: Array<[string, ...number[]]> = [['m', page.x0, page.y0], ['l', page.x1, page.y0], ['l', page.x1, page.y1], ['l', page.x0, page.y1], ['h']];
    const made = this.shadingBrush(shading, res, st.ctm, st.fillAlpha);
    if (made) {
      let clips = st.clips;
      if (made.extraClip) clips = [...clips, { data: XpsWriter.pathData(made.extraClip, !!made.evenOddClip, st.ctm) }];
      this.emit(`<Path Data="${XpsWriter.pathData(big, false)}"><Path.Fill>${made.brush}</Path.Fill></Path>`, clips);
      return;
    }
    const target = doc.resolve(shading);
    const dict = isStream(target) ? target.dict : doc.dictOf(target);
    const bbox = dict ? doc.arrayOf(dict.get('BBox'))?.map((v) => doc.numberOf(v, 0)) : undefined;
    let area = page;
    if (bbox && bbox.length === 4) {
      const pts = [[bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[2], bbox[3]], [bbox[0], bbox[3]]].map(([x, y]) => [st.ctm[0] * x + st.ctm[2] * y + st.ctm[4], st.ctm[1] * x + st.ctm[3] * y + st.ctm[5]]);
      area = { x0: Math.max(page.x0, Math.min(...pts.map((p) => p[0]))), y0: Math.max(page.y0, Math.min(...pts.map((p) => p[1]))), x1: Math.min(page.x1, Math.max(...pts.map((p) => p[0]))), y1: Math.min(page.y1, Math.max(...pts.map((p) => p[1]))) };
      if (area.x1 <= area.x0 || area.y1 <= area.y0) return;
    }
    const pic = this.shadingPicture(shading, res, st.ctm, area, st.fillAlpha);
    if (!pic) {
      this.notes.add('A gradient of a kind this cannot draw was left out.');
      return;
    }
    this.notes.add(`Gradients XPS has no brush for were drawn as pictures at ${this.o.rasterDpi ?? 150} dpi.`);
    const m: Matrix = [area.x1 - area.x0, 0, 0, area.y1 - area.y0, area.x0, area.y0];
    this.imageElement(this.addImagePart(pic.png), pic.w, pic.h, m, st.clips);
  }

  private pageBox = { x0: 0, y0: 0, x1: 612, y1: 792 };

  page(index: number): { xml: string; width: number; height: number } {
    const doc = this.doc;
    const tree = pagesOf(doc);
    const page = tree.page(index).dict;
    const crop = tree.cropBox(page);
    this.pageBox = crop;
    const rot = tree.rotation(page);
    const w = crop.x1 - crop.x0;
    const h = crop.y1 - crop.y0;
    const W = (rot % 180 ? h : w) * UNIT;
    const H = (rot % 180 ? w : h) * UNIT;
    const s = UNIT;
    let root: Matrix;
    if (rot === 90) root = [0, s, s, 0, -s * crop.y0, -s * crop.x0];
    else if (rot === 180) root = [-s, 0, 0, s, s * crop.x1, -s * crop.y0];
    else if (rot === 270) root = [0, -s, -s, 0, s * crop.y1, s * crop.x1];
    else root = [s, 0, 0, -s, -s * crop.x0, s * crop.y1];
    const content = analyzePage(doc, page);
    const runs = new Map<ContentScope, Map<number, TextRun>>();
    const children = new Map<ContentScope, Map<number, ContentScope>>();
    const note = (sc: ContentScope): void => {
      for (let x: ContentScope | undefined = sc; x?.parent; x = x.parent) {
        let kids = children.get(x.parent);
        if (!kids) {
          kids = new Map();
          children.set(x.parent, kids);
        }
        if (x.parentOp !== undefined) kids.set(x.parentOp, x);
      }
    };
    for (const t of content.texts) {
      let list = runs.get(t.scope);
      if (!list) {
        list = new Map();
        runs.set(t.scope, list);
      }
      list.set(t.opIndex, t);
      note(t.scope);
    }
    for (const it of content.items) note(it.scope);
    for (const f of content.forms) note(f.scope);
    this.out = [];
    this.open = [];
    const start: XState = {
      ctm: [1, 0, 0, 1, 0, 0],
      fillSpace: DEVICE_SPACES.gray,
      strokeSpace: DEVICE_SPACES.gray,
      fill: SOLID_BLACK,
      stroke: SOLID_BLACK,
      fillRgb: [0, 0, 0],
      lineWidth: 1,
      lineCap: 0,
      lineJoin: 0,
      miterLimit: 10,
      dash: [],
      dashPhase: 0,
      fillAlpha: 1,
      strokeAlpha: 1,
      clips: [{ data: `M ${n(crop.x0)},${n(crop.y0)} L ${n(crop.x1)},${n(crop.y0)} ${n(crop.x1)},${n(crop.y1)} ${n(crop.x0)},${n(crop.y1)} Z` }],
    };
    this.pageDepth++;
    this.translate(content.root, runs, children, start, [1, 0, 0, 1, 0, 0]);
    this.closeClips();
    this.pageDepth--;
    const body = this.out.join('\n');
    this.out = [];
    const xml = `<FixedPage xmlns="${XPS_NS}" xml:lang="und" Width="${n(W)}" Height="${n(H)}">\n<Canvas RenderTransform="${mat(root)}">\n${body}\n</Canvas>\n</FixedPage>`;
    return { xml, width: W, height: H };
  }
}

/** Enough of an object's value to tell encodings apart. */
function serializeLite(doc: PdfDocument, o: unknown, depth = 0): unknown {
  if (depth > 4) return null;
  const v = doc.resolve(o as PdfObject);
  if (Array.isArray(v)) return v.map((x) => serializeLite(doc, x, depth + 1));
  if (v instanceof PdfDict) return [...v.map].map(([k, x]) => [k, serializeLite(doc, x, depth + 1)]);
  if (isName(v)) return `/${v.name}`;
  return typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean' ? v : null;
}

function transformSeg(seg: [string, ...number[]], m: Matrix): [string, ...number[]] {
  const out: [string, ...number[]] = [seg[0]];
  for (let i = 1; i + 1 < seg.length; i += 2) {
    const x = seg[i] as number;
    const y = seg[i + 1] as number;
    out.push(m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]);
  }
  return out;
}

function rgbOnly(rgba: Uint8Array): Uint8Array {
  const out = new Uint8Array((rgba.length / 4) * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    out[j] = rgba[i];
    out[j + 1] = rgba[i + 1];
    out[j + 2] = rgba[i + 2];
  }
  return out;
}

function alphaOnly(rgba: Uint8Array): Uint8Array {
  const out = new Uint8Array(rgba.length / 4);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j++) out[j] = rgba[i + 3];
  return out;
}

/** Reads a mesh shading's triangles: free-form and lattice meshes as they are, patches divided into small ones. */
export function meshTriangles(doc: PdfDocument, stream: PdfStream, type: number): Array<Array<{ x: number; y: number; c: number[] }>> | null {
  const dict = stream.dict;
  const data = doc.streamData(stream);
  const bpCoord = doc.numberOf(dict.get('BitsPerCoordinate'), 0);
  const bpComp = doc.numberOf(dict.get('BitsPerComponent'), 0);
  const bpFlag = doc.numberOf(dict.get('BitsPerFlag'), 0);
  const decode = (doc.arrayOf(dict.get('Decode')) ?? []).map((v) => doc.numberOf(v, 0));
  if (!bpCoord || !bpComp || decode.length < 6) return null;
  const hasFn = dict.has('Function');
  const nComps = hasFn ? 1 : (decode.length - 4) / 2;
  let bit = 0;
  const read = (bits: number): number | null => {
    let v = 0;
    for (let k = 0; k < bits; k++) {
      const byte = data[bit >> 3];
      if (byte === undefined) return null;
      v = v * 2 + ((byte >> (7 - (bit & 7))) & 1);
      bit++;
    }
    return v;
  };
  const align = (): void => {
    bit = (bit + 7) & ~7;
  };
  const dec = (v: number, bits: number, lo: number, hi: number): number => lo + (v * (hi - lo)) / (2 ** bits - 1);
  const vertex = (): { x: number; y: number; c: number[] } | null => {
    const x = read(bpCoord);
    const y = read(bpCoord);
    if (x === null || y === null) return null;
    const c: number[] = [];
    for (let k = 0; k < nComps; k++) {
      const v = read(bpComp);
      if (v === null) return null;
      c.push(dec(v, bpComp, decode[4 + k * 2], decode[5 + k * 2]));
    }
    return { x: dec(x, bpCoord, decode[0], decode[1]), y: dec(y, bpCoord, decode[2], decode[3]), c };
  };
  const out: Array<Array<{ x: number; y: number; c: number[] }>> = [];
  if (type === 4) {
    // Each vertex has a flag: 0 starts a triangle of three, 1 and 2 add one more to the last two, or the last and the third.
    const ps: Array<{ x: number; y: number; c: number[] }> = [];
    let left = 0;
    for (let guard = 0; guard < 1e6; guard++) {
      const flag = read(bpFlag || 8);
      if (flag === null) break;
      const v = vertex();
      if (!v) break;
      align();
      if (left === 0) {
        if (flag === 0) left = 3;
        else if (flag === 1 && ps.length >= 2) {
          ps.push(ps[ps.length - 2], ps[ps.length - 1]);
          left = 1;
        } else if (flag === 2 && ps.length >= 3) {
          ps.push(ps[ps.length - 3], ps[ps.length - 1]);
          left = 1;
        } else left = 3;
      }
      ps.push(v);
      left--;
      if (left === 0) out.push(ps.slice(-3));
    }
    return out;
  }
  if (type === 5) {
    const perRow = doc.numberOf(dict.get('VerticesPerRow'), 2);
    const rows: Array<Array<{ x: number; y: number; c: number[] }>> = [];
    for (let guard = 0; guard < 1e5; guard++) {
      const row: Array<{ x: number; y: number; c: number[] }> = [];
      for (let k = 0; k < perRow; k++) {
        const v = vertex();
        if (!v) break;
        row.push(v);
      }
      if (row.length < perRow) break;
      rows.push(row);
    }
    for (let r = 0; r + 1 < rows.length; r++) {
      for (let k = 0; k + 1 < perRow; k++) {
        out.push([rows[r][k], rows[r][k + 1], rows[r + 1][k]], [rows[r][k + 1], rows[r + 1][k + 1], rows[r + 1][k]]);
      }
    }
    return out;
  }
  // Coons and tensor patches: twelve or sixteen points and four colors, with edges shared by a flag.
  const pointsPer = type === 6 ? 12 : 16;
  let prev: { pts: Array<[number, number]>; cols: number[][] } | null = null;
  for (let guard = 0; guard < 1e5; guard++) {
    const flag = read(bpFlag || 8);
    if (flag === null) break;
    const fresh = flag === 0 || !prev;
    const nPts = fresh ? pointsPer : pointsPer - 4;
    const nCol = fresh ? 4 : 2;
    const pts: Array<[number, number]> = [];
    let ok = true;
    for (let k = 0; k < nPts; k++) {
      const x = read(bpCoord);
      const y = read(bpCoord);
      if (x === null || y === null) {
        ok = false;
        break;
      }
      pts.push([dec(x, bpCoord, decode[0], decode[1]), dec(y, bpCoord, decode[2], decode[3])]);
    }
    const cols: number[][] = [];
    for (let k = 0; k < nCol && ok; k++) {
      const c: number[] = [];
      for (let q = 0; q < nComps; q++) {
        const v = read(bpComp);
        if (v === null) {
          ok = false;
          break;
        }
        c.push(dec(v, bpComp, decode[4 + q * 2], decode[5 + q * 2]));
      }
      cols.push(c);
    }
    align();
    if (!ok) break;
    // The boundary in the standard's order: 12 points round the edge, counterclockwise from the first corner.
    let edge: Array<[number, number]>;
    let corner: number[][];
    if (fresh) {
      edge = pts.slice(0, 12);
      corner = cols;
    } else {
      const p = prev!.pts;
      const c = prev!.cols;
      const shared: Array<[number, number]> = flag === 1 ? [p[3], p[4], p[5], p[6]] : flag === 2 ? [p[6], p[7], p[8], p[9]] : [p[9], p[10], p[11], p[0]];
      const sharedCols = flag === 1 ? [c[1], c[2]] : flag === 2 ? [c[2], c[3]] : [c[3], c[0]];
      edge = [...shared, ...pts.slice(0, 8)];
      corner = [...sharedCols, ...cols];
    }
    prev = { pts: edge, cols: corner };
    // Coons surface: the four boundary curves blended; colors bilinear between the corners.
    const bez = (p0: [number, number], p1: [number, number], p2: [number, number], p3: [number, number], t: number): [number, number] => {
      const u = 1 - t;
      return [u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0], u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1]];
    };
    const e = edge;
    const D1 = (u: number): [number, number] => bez(e[0], e[11], e[10], e[9], u);
    const D2 = (u: number): [number, number] => bez(e[3], e[4], e[5], e[6], u);
    const C1 = (v: number): [number, number] => bez(e[0], e[1], e[2], e[3], v);
    const C2 = (v: number): [number, number] => bez(e[9], e[8], e[7], e[6], v);
    const S = (u: number, v: number): [number, number] => {
      const a = C1(v);
      const b = C2(v);
      const c = D1(u);
      const d = D2(u);
      const x = (1 - u) * a[0] + u * b[0] + (1 - v) * c[0] + v * d[0] - ((1 - u) * (1 - v) * e[0][0] + u * (1 - v) * e[9][0] + (1 - u) * v * e[3][0] + u * v * e[6][0]);
      const y = (1 - u) * a[1] + u * b[1] + (1 - v) * c[1] + v * d[1] - ((1 - u) * (1 - v) * e[0][1] + u * (1 - v) * e[9][1] + (1 - u) * v * e[3][1] + u * v * e[6][1]);
      return [x, y];
    };
    const colAt = (u: number, v: number): number[] => corner[0].map((_, k) => (1 - u) * (1 - v) * corner[0][k] + (1 - u) * v * corner[1][k] + u * v * corner[2][k] + u * (1 - v) * corner[3][k]);
    const N = 12;
    for (let iu = 0; iu < N; iu++) {
      for (let iv = 0; iv < N; iv++) {
        const u0 = iu / N;
        const u1 = (iu + 1) / N;
        const v0 = iv / N;
        const v1 = (iv + 1) / N;
        const mk = (u: number, v: number): { x: number; y: number; c: number[] } => {
          const [x, y] = S(u, v);
          return { x, y, c: colAt(u, v) };
        };
        const p00 = mk(u0, v0);
        const p10 = mk(u1, v0);
        const p01 = mk(u0, v1);
        const p11 = mk(u1, v1);
        out.push([p00, p10, p11], [p00, p11, p01]);
      }
    }
  }
  return out;
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="fdseq" ContentType="application/vnd.ms-package.xps-fixeddocumentsequence+xml"/>
<Default Extension="fdoc" ContentType="application/vnd.ms-package.xps-fixeddocument+xml"/>
<Default Extension="fpage" ContentType="application/vnd.ms-package.xps-fixedpage+xml"/>
<Default Extension="ttf" ContentType="application/vnd.ms-opentype"/>
<Default Extension="png" ContentType="image/png"/>
<Default Extension="jpg" ContentType="image/jpeg"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>`;

/** The pages as an XPS document, ready for a printer driver or a viewer. */
export function documentToXps(doc: PdfDocument, o: DocumentToXpsOptions = {}): DocumentToXpsResult {
  const tree = pagesOf(doc);
  const chosen = o.pages ?? tree.list().map((_, i) => i);
  const w = new XpsWriter(doc, o);
  const pageEntries: string[] = [];
  chosen.forEach((index, k) => {
    const made = w.page(index);
    const name = `Documents/1/Pages/${k + 1}.fpage`;
    w.files[name] = [strToU8(made.xml), { level: 6 }];
    pageEntries.push(`<PageContent Source="/${name}" Width="${n(made.width)}" Height="${n(made.height)}"/>`);
  });
  const fonts = w.writeFonts();
  // Each page names the fonts and pictures it draws with, as XPS asks.
  for (let k = 0; k < chosen.length; k++) {
    const pagePart = `Documents/1/Pages/${k + 1}.fpage`;
    const xml = new TextDecoder().decode((w.files[pagePart] as [Uint8Array, unknown])[0]);
    const used = new Set<string>();
    for (const m of xml.matchAll(/(?:FontUri|ImageSource)="([^"]+)"/g)) used.add(m[1]);
    const rels = [...used].map((target, i) => `<Relationship Id="R${i}" Type="http://schemas.microsoft.com/xps/2005/06/required-resource" Target="${xmlEscape(target)}"/>`).join('');
    w.files[`Documents/1/Pages/_rels/${k + 1}.fpage.rels`] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`);
  }
  w.files['[Content_Types].xml'] = strToU8(CONTENT_TYPES);
  w.files['_rels/.rels'] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="R0" Type="http://schemas.microsoft.com/xps/2005/06/fixedrepresentation" Target="/FixedDocumentSequence.fdseq"/><Relationship Id="R1" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="/docProps/core.xml"/></Relationships>`);
  w.files['FixedDocumentSequence.fdseq'] = strToU8(`<FixedDocumentSequence xmlns="${XPS_NS}"><DocumentReference Source="/Documents/1/FixedDocument.fdoc"/></FixedDocumentSequence>`);
  w.files['Documents/1/FixedDocument.fdoc'] = strToU8(`<FixedDocument xmlns="${XPS_NS}">${pageEntries.join('')}</FixedDocument>`);
  w.files['docProps/core.xml'] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${xmlEscape(o.title ?? 'Document')}</dc:title><dc:creator>Folio</dc:creator></cp:coreProperties>`);
  return { data: zipSync(w.files, { level: 6 }), pages: chosen.length, notes: [...w.notes], fonts };
}
