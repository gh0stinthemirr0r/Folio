// Pages as PostScript: paths stay paths, text stays in fonts, images keep their inks, and overprinting and spot colors go
// through. Transparency has no place in PostScript, so what has it should be flattened first.
import { functionToPostScript } from '../content/functions';
import { hiddenLayerTest } from '../layers';
import type { PdfDocument } from '../document';
import { ColorSpaceInfo, DEVICE_SPACES, initialColor, parseColorSpace, rgbToCmyk } from '../content/color';
import { buildFunction } from '../content/functions';
import { ContentOp, parseContentStream } from '../content/parser';
import { ContentScope, TextRun, analyzePage } from '../content/interpreter';
import { decodeStreamData, deflate } from '../filters';
import { LoadedFont } from '../fonts/loaded';
import { OutlineOp } from '../fonts/programs';
import { Matrix, invert, mul } from '../geometry';
import { decodeImageStream } from '../images/xobject';
import { N, PdfDict, PdfObject, PdfStream, formatNumber as fmt, isName, isStream } from '../objects';
import { pagesOf } from '../pages';
import { PROCESS_INKS, addPlatePages } from './plates';

export interface PageToPostScriptOptions {
  /** Pages to write, from 0. All of them when left out. */
  pages?: number[];
  title?: string;
  /** One page for each ink instead of the page in all its colors. */
  separations?: boolean;
  /** Plates to write, when separating. All of them when left out. */
  inks?: string[];
  /** Screen for each ink, when separating. */
  screens?: Record<string, { frequency: number; angle: number }>;
  negative?: boolean;
  /** Emulsion down: the page reads right from the other side of the film. */
  mirror?: boolean;
  /** A single page as Encapsulated PostScript. */
  eps?: boolean;
}

export interface PageToPostScriptResult {
  data: Uint8Array;
  notes: string[];
  pages: number;
}

const encoder = new TextEncoder();

// PostScript stops at line settings that PDF readers put up with.
const capOrJoin = (v: unknown): number => (v === 1 || v === 2 ? v : 0);
// Below 1 every join is cut off, which is what 1 does too.
const miterLimit = (v: unknown): number => (typeof v === 'number' && v > 1 ? v : 1);

function dashSetting(values: number[], phase: number): string {
  const total = values.reduce((a, b) => a + b, 0);
  if (values.some((v) => v < 0) || total <= 0) return '[] 0 setdash';
  // An odd list goes through twice before it comes round again.
  const period = values.length % 2 ? total * 2 : total;
  return `[${values.map(fmt).join(' ')}] ${fmt(phase < 0 ? (phase % period) + period : phase)} setdash`;
}

function ascii85(data: Uint8Array): string {
  const parts: string[] = [];
  let line = '';
  const push = (s: string): void => {
    line += s;
    if (line.length >= 76) {
      parts.push(line);
      line = '';
    }
  };
  let i = 0;
  for (; i + 4 <= data.length; i += 4) {
    const v = data[i] * 16777216 + (data[i + 1] << 16) + (data[i + 2] << 8) + data[i + 3];
    if (v === 0) {
      push('z');
      continue;
    }
    const c = [0, 0, 0, 0, 0];
    let r = v;
    for (let k = 4; k >= 0; k--) {
      c[k] = r % 85;
      r = Math.floor(r / 85);
    }
    push(String.fromCharCode(c[0] + 33, c[1] + 33, c[2] + 33, c[3] + 33, c[4] + 33));
  }
  const left = data.length - i;
  if (left) {
    let v = 0;
    for (let k = 0; k < 4; k++) v = v * 256 + (k < left ? data[i + k] : 0);
    const c = [0, 0, 0, 0, 0];
    let r = v;
    for (let k = 4; k >= 0; k--) {
      c[k] = r % 85;
      r = Math.floor(r / 85);
    }
    push(String.fromCharCode(...c.slice(0, left + 1).map((x) => x + 33)));
  }
  parts.push(`${line}~>`);
  return parts.join('\n');
}

const hexOf = (data: Uint8Array | number[]): string => {
  let out = '';
  for (let i = 0; i < data.length; i++) {
    out += (data[i] < 16 ? '0' : '') + data[i].toString(16);
    if (i % 40 === 39) out += '\n';
  }
  return out;
};

const psString = (s: string): string => `(${s.replace(/[\\()]/g, (c) => `\\${c}`).replace(/[^\x20-\x7e]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`)})`;

/** The fonts the pages draw with, written ahead of them once it is known what they use. */
class FontWriter {
  private fonts = new Map<LoadedFont, { index: number; slots: Map<number, [number, number]>; chunks: Array<Map<number, number>> }>();
  private resident = new Map<LoadedFont, number>();
  private type3 = new Map<LoadedFont, { index: number; codes: Set<number> }>();
  notes = new Set<string>();

  constructor(private doc: PdfDocument, private translateType3: (font: LoadedFont, name: string) => string) {}

  /** Where a code is, in fonts of 256 slots. */
  slot(font: LoadedFont, code: number): { name: string; slot: number } | null {
    if (font.isType3) {
      let t = this.type3.get(font);
      if (!t) {
        t = { index: this.fonts.size + this.resident.size + this.type3.size, codes: new Set() };
        this.type3.set(font, t);
      }
      t.codes.add(code);
      return { name: `FT${t.index}`, slot: code & 255 };
    }
    const outline = font.embedded ? font.outlineOf(code) : null;
    if (!outline) {
      if (font.isType0) {
        this.notes.add(`Text in ${font.displayName} is left out: the font is not in the file, and has too many characters to ask a printer for by name.`);
        return null;
      }
      let index = this.resident.get(font);
      if (index === undefined) {
        index = this.fonts.size + this.resident.size + this.type3.size;
        this.resident.set(font, index);
      }
      return { name: `FR${index}`, slot: code & 255 };
    }
    let entry = this.fonts.get(font);
    if (!entry) {
      entry = { index: this.fonts.size + this.resident.size + this.type3.size, slots: new Map(), chunks: [new Map()] };
      this.fonts.set(font, entry);
    }
    let place = entry.slots.get(code);
    if (!place) {
      let chunk = entry.chunks.length - 1;
      if (entry.chunks[chunk].size >= 255) {
        entry.chunks.push(new Map());
        chunk++;
      }
      const slot = entry.chunks[chunk].size + 1;
      entry.chunks[chunk].set(slot, code);
      place = [chunk, slot];
      entry.slots.set(code, place);
    }
    return { name: `F${entry.index}_${place[0]}`, slot: place[1] };
  }

  write(): string {
    let out = '';
    for (const [font, entry] of this.fonts) {
      entry.chunks.forEach((chunk, c) => {
        out += `%%BeginResource: font F${entry.index}_${c}\n12 dict begin\n/FontType 3 def\n/FontMatrix [0.001 0 0 0.001 0 0] def\n/FontBBox [-2000 -2000 4000 4000] def\n`;
        out += '/Encoding 256 array def 0 1 255 {Encoding exch /.notdef put} for\n';
        for (const [slot] of chunk) out += `Encoding ${slot} /g${slot} put\n`;
        out += `/CharProcs ${chunk.size + 2} dict def CharProcs begin\n/.notdef {0 0 setcharwidth} def\n`;
        for (const [slot, code] of chunk) {
          const ops = font.outlineOf(code) ?? [];
          out += `/g${slot} {${glyphProc(ops, font.widthOfCode(code))}} def\n`;
        }
        out += 'end\n/BuildGlyph {exch /CharProcs get exch 2 copy known not {pop /.notdef} if get exec} bind def\n/BuildChar {1 index /Encoding get exch get 1 index /BuildGlyph get exec} bind def\n';
        out += `currentdict end /F${entry.index}_${c} exch definefont pop\n%%EndResource\n`;
      });
    }
    for (const [font, index] of this.resident) {
      const names: string[] = [];
      for (let code = 0; code < 256; code++) names.push(`/${font.glyphNameOf(code)?.replace(/[^\w.-]/g, '') || '.notdef'}`);
      out += `/${font.standardEquivalent} findfont dup length dict begin {1 index /FID ne {def} {pop pop} ifelse} forall\n/Encoding [${names.join(' ')}] def\ncurrentdict end /FR${index} exch definefont pop\n`;
    }
    for (const [font, t] of this.type3) out += this.translateType3Font(font, t.index, t.codes);
    return out;
  }

  private translateType3Font(font: LoadedFont, index: number, codes: Set<number>): string {
    const doc = this.doc;
    const dict = font.dict;
    const matrix = (doc.arrayOf(dict.get('FontMatrix')) ?? [0.001, 0, 0, 0.001, 0, 0]).map((v) => doc.numberOf(v, 0));
    const box = (doc.arrayOf(dict.get('FontBBox')) ?? [0, 0, 1000, 1000]).map((v) => doc.numberOf(v, 0));
    let out = `12 dict begin\n/FontType 3 def\n/FontMatrix [${matrix.map(fmt).join(' ')}] def\n/FontBBox [${box.map(fmt).join(' ')}] def\n`;
    out += '/Encoding 256 array def 0 1 255 {Encoding exch /.notdef put} for\n';
    const procs: string[] = [];
    for (const code of codes) {
      const name = font.glyphNameOf(code);
      if (!name) continue;
      out += `Encoding ${code} /g${code} put\n`;
      procs.push(`/g${code} {\n${this.translateType3(font, name)}\n} def\n`);
    }
    out += `/CharProcs ${procs.length + 2} dict def CharProcs begin\n/.notdef {0 0 setcharwidth} def\n${procs.join('')}end\n`;
    out += '/BuildGlyph {exch /CharProcs get exch 2 copy known not {pop /.notdef} if get exec} bind def\n/BuildChar {1 index /Encoding get exch get 1 index /BuildGlyph get exec} bind def\n';
    out += `currentdict end /FT${index} exch definefont pop\n`;
    return out;
  }
}

function glyphProc(ops: OutlineOp[], width: number): string {
  if (!ops.length) return `${fmt(width)} 0 setcharwidth`;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const op of ops) {
    for (let i = 1; i + 1 < op.length; i += 2) {
      const x = op[i] as number;
      const y = op[i + 1] as number;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return `${fmt(width)} 0 ${fmt(Math.floor(x0))} ${fmt(Math.floor(y0))} ${fmt(Math.ceil(x1))} ${fmt(Math.ceil(y1))} setcachedevice ${outlinePath(ops)} fill`;
}

function outlinePath(ops: OutlineOp[], m?: Matrix): string {
  const p = (x: number, y: number): string => (m ? `${fmt(m[0] * x + m[2] * y + m[4])} ${fmt(m[1] * x + m[3] * y + m[5])}` : `${fmt(x)} ${fmt(y)}`);
  let out = '';
  for (const op of ops) {
    if (op[0] === 'm') out += `${p(op[1], op[2])} m `;
    else if (op[0] === 'l') out += `${p(op[1], op[2])} l `;
    else if (op[0] === 'c') out += `${p(op[1], op[2])} ${p(op[3], op[4])} ${p(op[5], op[6])} c `;
    else out += 'h ';
  }
  return out;
}

interface WriterState {
  fillSpace: ColorSpaceInfo;
  strokeSpace: ColorSpaceInfo;
  fill: string;
  stroke: string;
  fillInk: boolean;
  strokeInk: boolean;
}

/** One document's PostScript. Pages are written to memory first, since fonts and color spaces go ahead of them. */
class PageWriter {
  readonly fonts: FontWriter;
  readonly spaces = new Map<string, string>();
  private patterns = 0;
  /** How many procedures are being written around what comes next. */
  private procedures = 0;
  readonly notes = new Set<string>();
  /** Whether anything has been painted on the page so far, for leaving out empty plates. */
  inked = false;
  readonly processUsed = new Set<string>();
  readonly spotsUsed = new Map<string, number[]>();
  private hidden: ((target: PdfObject | undefined) => boolean) | null = null;

  constructor(private doc: PdfDocument) {
    this.fonts = new FontWriter(doc, (font, name) => this.type3Glyph(font, name));
  }

  private layerHidden(target: PdfObject | undefined): boolean {
    this.hidden ??= hiddenLayerTest(this.doc);
    return this.hidden(target);
  }

  /** A color space ahead of the pages, named so that it can be set again quickly. */
  private spaceRef(space: ColorSpaceInfo): string {
    const names = space.colorants ?? [];
    const key = `${space.family}:${names.join('\u0001')}`;
    let ref = this.spaces.get(key);
    if (ref) return ref;
    ref = `CS${this.spaces.size}`;
    // What each ink looks like in process colors, for a device that cannot print it.
    const looks = names.map((_, i) => {
      const unit = new Array(names.length).fill(0);
      unit[i] = 1;
      const rgb = space.toRgb(unit);
      const base = space.base;
      if (space.tint && base?.family === 'DeviceCMYK') return space.tint(unit);
      return rgbToCmyk(rgb[0], rgb[1], rgb[2]);
    });
    names.forEach((n, i) => {
      if (n !== 'None' && n !== 'All' && !PROCESS_INKS.includes(n)) this.spotsUsed.set(n, looks[i]);
    });
    const inks = names.map((n) => `${psString(n)} cvn`).join(' ');
    let def: string;
    // Where the tint transform can be written as it is and goes to a plain device space, a device sees exactly what the file says.
    const alternate = space.base?.family === 'DeviceCMYK' || (space.base?.family === 'ICCBased' && space.base.components === 4) ? '/DeviceCMYK' : space.base?.family === 'DeviceRGB' || (space.base?.family === 'ICCBased' && space.base.components === 3) ? '/DeviceRGB' : space.base?.family === 'DeviceGray' || (space.base?.family === 'ICCBased' && space.base.components === 1) ? '/DeviceGray' : null;
    const exact = alternate && space.tintSource !== undefined ? functionToPostScript(this.doc, space.tintSource) : null;
    if (exact && space.family === 'Separation') def = `/${ref} [/Separation ${inks} ${alternate} ${exact}] def\n`;
    else if (exact) def = `/${ref} [/DeviceN [${inks}] ${alternate} ${exact}] def\n`;
    else if (space.family === 'Separation') {
      const c = looks[0];
      const straight = [0.25, 0.5, 0.75].every((t) => {
        const rgb = space.toRgb([t]);
        const [r, g, b] = rgbToCmyk(rgb[0], rgb[1], rgb[2]);
        const full = space.toRgb([1]);
        const [fr, fg, fb] = rgbToCmyk(full[0], full[1], full[2]);
        return Math.abs(r - fr * t) + Math.abs(g - fg * t) + Math.abs(b - fb * t) < 0.3;
      });
      if (straight) def = `/${ref} [/Separation ${inks} /DeviceCMYK {dup ${fmt(c[0])} mul exch dup ${fmt(c[1])} mul exch dup ${fmt(c[2])} mul exch ${fmt(c[3])} mul}] def\n`;
      else {
        // A tint that bends goes by a table of what it looks like along the way.
        const table: string[] = [];
        for (let i = 0; i < 256; i++) table.push(space.toRgb([i / 255]).map((v) => fmt(Math.round(v * 1000) / 1000)).join(' '));
        def = `/${ref}T [${table.map((row) => `[${row}]`).join(' ')}] def\n/${ref} [/Separation ${inks} /DeviceRGB {255 mul round cvi dup 0 lt {pop 0} if dup 255 gt {pop 255} if ${ref}T exch get aload pop}] def\n`;
      }
    } else {
      const n = names.length;
      // The inks stay on the stack, under the four values worked out from them.
      const values = [0, 1, 2, 3].map((k) => {
        const terms = names.map((_, i) => `${n - 1 - i + k} index ${fmt(looks[i][k])} mul`);
        return `${terms[0]} ${terms.slice(1).map((t) => `${t} add`).join(' ')} dup 1 gt {pop 1} if`;
      });
      def = `/${ref} [/DeviceN [${inks}] /DeviceCMYK {${values.join(' ')} ${n + 4} 4 roll ${new Array(n).fill('pop').join(' ')}}] def\n`;
    }
    this.spaces.set(key, ref);
    this.spaceDefs.push(def);
    return ref;
  }
  readonly spaceDefs: string[] = [];

  /** PostScript that sets a color, and whether the color puts any ink down. */
  private color(space: ColorSpaceInfo, comps: number[]): string {
    const family = space.family;
    if (family === 'DeviceGray' || (family === 'ICCBased' && space.components === 1)) return `${fmt(comps[0] ?? 0)} setgray`;
    if (family === 'DeviceCMYK' || (family === 'ICCBased' && space.components === 4)) return `${fmt(comps[0] ?? 0)} ${fmt(comps[1] ?? 0)} ${fmt(comps[2] ?? 0)} ${fmt(comps[3] ?? 0)} setcmykcolor`;
    if (family === 'DeviceRGB' || (family === 'ICCBased' && space.components === 3)) return `${fmt(comps[0] ?? 0)} ${fmt(comps[1] ?? 0)} ${fmt(comps[2] ?? 0)} setrgbcolor`;
    if (family === 'Separation' || family === 'DeviceN') return `${this.spaceRef(space)} setcolorspace ${comps.map(fmt).join(' ')} setcolor`;
    if (family === 'Indexed' && space.base) {
      const n = space.base.components;
      const index = Math.round(comps[0] ?? 0);
      const base: number[] = [];
      for (let k = 0; k < n; k++) base.push((space.lookup?.[index * n + k] ?? 0) / 255);
      return this.color(space.base, base);
    }
    const rgb = space.toRgb(comps);
    return `${fmt(rgb[0])} ${fmt(rgb[1])} ${fmt(rgb[2])} setrgbcolor`;
  }

  private isClear(space: ColorSpaceInfo, comps: number[]): boolean {
    if (space.family === 'DeviceGray') return (comps[0] ?? 0) >= 1;
    return false;
  }

  private spaceForShading(space: ColorSpaceInfo): { ps: string; convert: ((c: number[]) => number[]) | null; components: number } {
    const family = space.family;
    if (family === 'DeviceGray' || (family === 'ICCBased' && space.components === 1)) return { ps: '/DeviceGray', convert: null, components: 1 };
    if (family === 'DeviceCMYK' || (family === 'ICCBased' && space.components === 4)) return { ps: '/DeviceCMYK', convert: null, components: 4 };
    if (family === 'DeviceRGB' || (family === 'ICCBased' && space.components === 3)) return { ps: '/DeviceRGB', convert: null, components: 3 };
    if (family === 'Separation' || family === 'DeviceN') return { ps: this.spaceRef(space), convert: null, components: space.components };
    return { ps: '/DeviceRGB', convert: (c) => space.toRgb(c), components: 3 };
  }

  private shadingDict(shading: PdfObject, res: PdfDict): string | null {
    const doc = this.doc;
    const target = doc.resolve(shading);
    const dict = isStream(target) ? target.dict : doc.dictOf(target);
    if (!dict) return null;
    const type = doc.numberOf(dict.get('ShadingType'), 2);
    const space = parseColorSpace(doc, dict.get('ColorSpace'), res);
    const mapped = this.spaceForShading(space);
    let out = `<< /ShadingType ${type} /ColorSpace ${mapped.ps}\n`;
    const numbers = (key: string): void => {
      const v = doc.arrayOf(dict.get(key));
      if (v) out += `/${key} [${v.map((x) => fmt(doc.numberOf(x, 0))).join(' ')}]\n`;
    };
    numbers('Coords');
    numbers('Domain');
    numbers('BBox');
    numbers('Matrix');
    const extend = doc.arrayOf(dict.get('Extend'));
    if (extend) out += `/Extend [${extend.map((x) => (doc.resolve(x) === true ? 'true' : 'false')).join(' ')}]\n`;
    const background = doc.arrayOf(dict.get('Background'))?.map((v) => doc.numberOf(v, 0));
    if (background) out += `/Background [${(mapped.convert ? mapped.convert(background) : background).map(fmt).join(' ')}]\n`;
    const fnObject = dict.get('Function') as PdfObject | undefined;
    const raw = fnObject !== undefined ? doc.resolve(fnObject) : undefined;
    const fns = Array.isArray(raw) ? raw.map((f) => buildFunction(doc, f)) : raw !== undefined ? [buildFunction(doc, fnObject!)] : [];
    const fn = fns.length ? (x: number[]): number[] => fns.flatMap((f) => (f ? f(x) : [0])) : null;
    if (type <= 3) {
      const dimensions = type === 1 ? 2 : 1;
      const domain = doc.arrayOf(dict.get('Domain'))?.map((v) => doc.numberOf(v, 0)) ?? (dimensions === 2 ? [0, 1, 0, 1] : [0, 1]);
      const size = dimensions === 2 ? [64, 64] : [256];
      const samples: number[] = [];
      const take = (input: number[]): void => {
        const c = fn ? fn(input) : input;
        for (const v of mapped.convert ? mapped.convert(c) : c) samples.push(Math.round(Math.max(0, Math.min(1, v)) * 255));
      };
      if (dimensions === 1) for (let i = 0; i < 256; i++) take([domain[0] + ((domain[1] - domain[0]) * i) / 255]);
      else {
        for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) take([domain[0] + ((domain[1] - domain[0]) * x) / 63, domain[2] + ((domain[3] - domain[2]) * y) / 63]);
      }
      const range = new Array(mapped.components).fill('0 1').join(' ');
      out += `/Function << /FunctionType 0 /Domain [${domain.map(fmt).join(' ')}] /Range [${range}] /Size [${size.join(' ')}] /BitsPerSample 8 /Order 1 /DataSource <${hexOf(samples)}> >>\n`;
    } else if (isStream(target)) {
      for (const key of ['BitsPerCoordinate', 'BitsPerComponent', 'BitsPerFlag', 'VerticesPerRow']) {
        const v = dict.get(key);
        if (v !== undefined) out += `/${key} ${fmt(doc.numberOf(v, 0))}\n`;
      }
      numbers('Decode');
      if (fn) {
        const decode = doc.arrayOf(dict.get('Decode'))?.map((v) => doc.numberOf(v, 0)) ?? [0, 1, 0, 1, 0, 1];
        const lo = decode[4];
        const hi = decode[5];
        const samples: number[] = [];
        for (let i = 0; i < 256; i++) for (const v of fn([lo + ((hi - lo) * i) / 255])) samples.push(Math.round(Math.max(0, Math.min(1, v)) * 255));
        out += `/Function << /FunctionType 0 /Domain [${fmt(lo)} ${fmt(hi)}] /Range [${new Array(mapped.components).fill('0 1').join(' ')}] /Size [256] /BitsPerSample 8 /Order 1 /DataSource <${hexOf(samples)}> >>\n`;
      }
      out += `/DataSource <${hexOf(doc.streamData(target))}>\n`;
    }
    return `${out}>>`;
  }

  /** Sets a pattern as the color, made while the coordinates are those it is defined against. */
  private patternColor(pattern: PdfObject, comps: number[], under: ColorSpaceInfo | undefined, res: PdfDict, base: string): { setup: string; color: string } | null {
    const doc = this.doc;
    const target = doc.resolve(pattern);
    const dict = isStream(target) ? target.dict : doc.dictOf(target);
    if (!dict) return null;
    // A pattern is set up once on a page, however many things it fills, unless its color is given each time.
    if (doc.numberOf(dict.get('PaintType'), 1) !== 2) {
      const known = this.patternsDone.get(dict)?.get(base);
      if (known) return { setup: '', color: known };
    }
    const matrix = (doc.arrayOf(dict.get('Matrix')) ?? [1, 0, 0, 1, 0, 0]).map((v) => doc.numberOf(v, 0));
    const id = `FolioP${this.patterns++}`;
    if (doc.numberOf(dict.get('PatternType'), 1) === 2) {
      const shading = this.shadingDict(dict.get('Shading') as PdfObject, res);
      if (!shading) return null;
      this.rememberPattern(dict, base, `${id} setpattern`);
      return {
        setup: `gsave ${base} setmatrix << /PatternType 2 /Shading ${shading} >> [${matrix.map(fmt).join(' ')}] makepattern grestore /${id} exch def\n`,
        color: `${id} setpattern`,
      };
    }
    if (!isStream(target)) return null;
    const paint = doc.numberOf(dict.get('PaintType'), 1);
    const box = (doc.arrayOf(dict.get('BBox')) ?? [0, 0, 1, 1]).map((v) => doc.numberOf(v, 0));
    const inner = doc.dictOf(dict.get('Resources')) ?? res;
    const scope: ContentScope = { id: `p${id}`, kind: 'pattern', ops: parseContentStream(doc.streamData(target)), resources: inner, toPage: [1, 0, 0, 1, 0, 0] };
    this.procedures++;
    const content = this.translate(scope, new Map(), new Map(), 'matrix currentmatrix', { paintType: paint });
    this.procedures--;
    const setup = `gsave ${base} setmatrix << /PatternType 1 /PaintType ${paint} /TilingType ${doc.numberOf(dict.get('TilingType'), 1)} /BBox [${box.map(fmt).join(' ')}] /XStep ${fmt(doc.numberOf(dict.get('XStep'), 1))} /YStep ${fmt(doc.numberOf(dict.get('YStep'), 1))} /PaintProc { pop\n${content}\n} >> [${matrix.map(fmt).join(' ')}] makepattern grestore /${id} exch def\n`;
    if (paint === 2 && under) {
      const f = under.family;
      const cs = f === 'DeviceCMYK' || (f === 'ICCBased' && under.components === 4) ? '/DeviceCMYK' : f === 'DeviceGray' || f === 'CalGray' || (f === 'ICCBased' && under.components === 1) ? '/DeviceGray' : '/DeviceRGB';
      const values = cs === '/DeviceRGB' ? under.toRgb(comps) : comps;
      return { setup, color: `[/Pattern ${cs}] setcolorspace ${values.map(fmt).join(' ')} ${id} setcolor` };
    }
    this.rememberPattern(dict, base, `${id} setpattern`);
    return { setup, color: `${id} setpattern` };
  }

  private patternsDone = new Map<PdfDict, Map<string, string>>();

  private rememberPattern(dict: PdfDict, base: string, color: string): void {
    let bases = this.patternsDone.get(dict);
    if (!bases) {
      bases = new Map();
      this.patternsDone.set(dict, bases);
    }
    bases.set(base, color);
  }

  /** What was set up for one page does not carry to the next, which may lie differently. */
  startPage(): void {
    this.inked = false;
    this.patternsDone.clear();
  }

  private type3Glyph(font: LoadedFont, name: string): string {
    const doc = this.doc;
    const procs = doc.dictOf(font.dict.get('CharProcs'));
    const proc = doc.resolve(procs?.get(name));
    if (!isStream(proc)) return '0 0 setcharwidth';
    const res = doc.dictOf(font.dict.get('Resources')) ?? new PdfDict();
    const scope: ContentScope = { id: `t3${name}`, kind: 'pattern', ops: parseContentStream(doc.streamData(proc)), resources: res, toPage: [1, 0, 0, 1, 0, 0] };
    this.procedures++;
    const glyph = this.translate(scope, new Map(), new Map(), 'matrix currentmatrix');
    this.procedures--;
    return glyph;
  }

  /**
   * An image and its data. The data normally follows in the file, to be read as it is reached. A procedure runs later, when
   * the file has moved on, so inside one the data is carried along in strings, which hold at most 65535 bytes each.
   */
  private drawImage(entries: string, operator: 'image' | 'imagemask', data: Uint8Array, filter: 'FlateDecode' | 'DCTDecode'): string {
    if (!this.procedures) return `<< ${entries} /DataSource currentfile /ASCII85Decode filter /${filter} filter >> ${operator}\n${ascii85(data)}\n`;
    const strings: string[] = [];
    for (let at = 0; at < data.length; at += 65000) strings.push(`<~${ascii85(data.subarray(at, at + 65000))}`);
    return `/FolioData [${strings.join('\n')}] def /FolioNext 0 def\n<< ${entries} /DataSource { FolioNext FolioData length lt { FolioData FolioNext get /FolioNext FolioNext 1 add def } { () } ifelse } /${filter} filter >> ${operator}\n`;
  }

  private image(stream: PdfStream, res: PdfDict, st: WriterState): string {
    const doc = this.doc;
    const { dict, raw } = stream;
    const width = doc.numberOf(dict.get('Width'), 0);
    const height = doc.numberOf(dict.get('Height'), 0);
    if (width <= 0 || height <= 0) return '';
    const matrix = `[${width} 0 0 ${-height} 0 ${height}]`;
    const decoded = decodeStreamData(raw, dict, (o) => doc.resolve(o));
    const filter = decoded.imageFilter?.name;
    const decodeArray = doc.arrayOf(dict.get('Decode'))?.map((v) => doc.numberOf(v, 0));
    const interpolate = doc.resolve(dict.get('Interpolate')) === true;
    if (doc.resolve(dict.get('ImageMask')) === true) {
      this.inked = true;
      const decode = decodeArray && decodeArray[0] === 1 ? '[1 0]' : '[0 1]';
      let bits: Uint8Array = decoded.data;
      let inverted = decode;
      if (filter) {
        const pic = decodeImageStream(doc, dict, raw, res);
        if (!pic) return '';
        const rowBytes = (width + 7) >> 3;
        bits = new Uint8Array(rowBytes * height);
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            // Painted pixels are zeros, with the default way of reading a mask.
            if (!pic.rgba[(y * width + x) * 4 + 3]) bits[y * rowBytes + (x >> 3)] |= 0x80 >> (x & 7);
          }
        }
        inverted = '[0 1]';
      }
      return `${st.fill}\n${this.drawImage(`/ImageType 1 /Width ${width} /Height ${height} /BitsPerComponent 1 /Decode ${inverted} /ImageMatrix ${matrix} /Interpolate ${interpolate}`, 'imagemask', deflate(bits), 'FlateDecode')}`;
    }
    this.inked = true;
    const space = dict.has('ColorSpace') ? parseColorSpace(doc, dict.get('ColorSpace'), res) : DEVICE_SPACES.rgb;
    const family = space.family;
    const bpc = doc.numberOf(dict.get('BitsPerComponent'), 8);
    let spacePs: string | null = null;
    if (family === 'DeviceGray' || (family === 'ICCBased' && space.components === 1)) spacePs = '/DeviceGray setcolorspace';
    else if (family === 'DeviceRGB' || (family === 'ICCBased' && space.components === 3)) spacePs = '/DeviceRGB setcolorspace';
    else if (family === 'DeviceCMYK' || (family === 'ICCBased' && space.components === 4)) spacePs = '/DeviceCMYK setcolorspace';
    else if (family === 'Separation' || family === 'DeviceN') spacePs = `${this.spaceRef(space)} setcolorspace`;
    else if (family === 'Indexed' && space.base && space.lookup) {
      const f = space.base.family;
      const b = space.base;
      if (f === 'DeviceCMYK' || f === 'DeviceRGB' || f === 'DeviceGray' || (f === 'ICCBased' && [1, 3, 4].includes(b.components))) {
        const device = b.components === 4 ? '/DeviceCMYK' : b.components === 3 ? '/DeviceRGB' : '/DeviceGray';
        spacePs = `[/Indexed ${device} ${space.hival ?? 255} <${hexOf(space.lookup)}>] setcolorspace`;
      }
    }
    const n = space.components || 1;
    const defaultDecode = family === 'Indexed' ? `[0 ${2 ** bpc - 1}]` : `[${new Array(n).fill('0 1').join(' ')}]`;
    const decodeText = decodeArray ? `[${decodeArray.map(fmt).join(' ')}]` : defaultDecode;
    const keyed = doc.arrayOf(dict.get('Mask'));
    const type = keyed && !isStream(doc.resolve(dict.get('Mask'))) ? `/ImageType 4 /MaskColor [${keyed.map((v) => fmt(doc.numberOf(v, 0))).join(' ')}]` : '/ImageType 1';
    if (spacePs && (filter === 'DCTDecode' || filter === 'DCT')) {
      // JPEG goes as it is.
      return `${spacePs}\n${this.drawImage(`${type} /Width ${width} /Height ${height} /BitsPerComponent 8 /Decode ${decodeText} /ImageMatrix ${matrix} /Interpolate ${interpolate}`, 'image', decoded.data, 'DCTDecode')}`;
    }
    if (spacePs && !filter) {
      return `${spacePs}\n${this.drawImage(`${type} /Width ${width} /Height ${height} /BitsPerComponent ${bpc} /Decode ${decodeText} /ImageMatrix ${matrix} /Interpolate ${interpolate}`, 'image', deflate(decoded.data), 'FlateDecode')}`;
    }
    // What cannot go through as it is goes by the colors it shows.
    const pic = decodeImageStream(doc, dict, raw, res);
    if (!pic) {
      this.notes.add('An image could not be read, and was left out.');
      return '';
    }
    const rgb = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i++) {
      rgb[i * 3] = pic.rgba[i * 4];
      rgb[i * 3 + 1] = pic.rgba[i * 4 + 1];
      rgb[i * 3 + 2] = pic.rgba[i * 4 + 2];
    }
    return `/DeviceRGB setcolorspace\n${this.drawImage(`/ImageType 1 /Width ${width} /Height ${height} /BitsPerComponent 8 /Decode [0 1 0 1 0 1] /ImageMatrix ${matrix} /Interpolate ${interpolate}`, 'image', deflate(rgb), 'FlateDecode')}`;
  }

  /** The glyphs of one text operator, placed from where the analysis found them. */
  private text(run: TextRun, st: WriterState, base: string): { draw: string; clip: string } {
    const mode = run.renderMode;
    const m = run.trm;
    const inverse = invert(m);
    if (!inverse || !run.glyphs.length) return { draw: '', clip: '' };
    const place = (x: number, y: number): [number, number] => [inverse[0] * x + inverse[2] * y + inverse[4], inverse[1] * x + inverse[3] * y + inverse[5]];
    const base3 = mode % 4;
    const fills = base3 === 0 || base3 === 2;
    const strokes = base3 === 1 || base3 === 2;
    const clips = mode >= 4;
    let draw = '';
    let clip = '';
    if ((fills && !strokes && !clips) && !(run.font.embedded === false && run.font.isType0)) {
      // Plain filled text goes in fonts, in stretches that share one.
      const stretches: Array<{ name: string; slots: number[]; points: Array<[number, number]> }> = [];
      for (const g of run.glyphs) {
        const found = this.fonts.slot(run.font, g.code);
        if (!found) continue;
        if (stretches[stretches.length - 1]?.name !== found.name) stretches.push({ name: found.name, slots: [], points: [] });
        const stretch = stretches[stretches.length - 1];
        stretch.slots.push(found.slot);
        stretch.points.push(place(g.x, g.y));
      }
      for (const { name, slots, points } of stretches) {
        const offsets: string[] = [];
        for (let i = 0; i < points.length; i++) {
          const next = points[i + 1];
          offsets.push(next ? `${fmt(next[0] - points[i][0])} ${fmt(next[1] - points[i][1])}` : '0 0');
        }
        draw += `/${name} 1 selectfont ${fmt(points[0][0])} ${fmt(points[0][1])} moveto <${slots.map((v) => v.toString(16).padStart(2, '0')).join('')}> [${offsets.join(' ')}] xyshow\n`;
      }
      if (draw) draw = `gsave ${base} setmatrix [${m.map(fmt).join(' ')}] concat\n${st.fill}\n${draw}grestore\n`;
      if (draw && st.fillInk) this.inked = true;
      return { draw, clip };
    }
    // Stroked text and text that clips are drawn as paths, which a font of pictures of glyphs cannot give.
    let path = '';
    for (const g of run.glyphs) {
      const outline = run.font.outlineOf(g.code);
      if (!outline) continue;
      const [u, v] = place(g.x, g.y);
      const glyph: Matrix = mul([0.001, 0, 0, 0.001, u, v], m);
      path += `${outlinePath(outline, glyph)}\n`;
    }
    if (!path) return { draw: '', clip: '' };
    if (fills || strokes) {
      this.inked = true;
      const width = run.state.lineWidth * Math.sqrt(Math.abs(run.state.ctm[0] * run.state.ctm[3] - run.state.ctm[1] * run.state.ctm[2]));
      draw = `gsave ${base} setmatrix newpath ${path}`;
      if (fills && strokes) draw += `gsave ${st.fill} fill grestore ${st.stroke} ${fmt(width)} setlinewidth stroke`;
      else if (fills) draw += `${st.fill} fill`;
      else draw += `${st.stroke} ${fmt(width)} setlinewidth stroke`;
      draw += ' grestore\n';
    }
    if (clips) clip = path;
    return { draw, clip };
  }

  /** The operators of a page, a form or a pattern, as PostScript. */
  translate(scope: ContentScope, runs: Map<ContentScope, Map<number, TextRun>>, children: Map<ContentScope, Map<number, ContentScope>>, baseExpr: string, o: { paintType?: number } = {}): string {
    const doc = this.doc;
    const res = scope.resources;
    const parts: string[] = [];
    const base = `FolioBase${scope.id.replace(/\W/g, '_')}`;
    parts.push(`/${base} ${baseExpr} def\n`);
    const uncolored = o.paintType === 2;
    let st: WriterState = { fillSpace: DEVICE_SPACES.gray, strokeSpace: DEVICE_SPACES.gray, fill: uncolored ? '' : '0 setgray', stroke: uncolored ? '' : '0 setgray', fillInk: true, strokeInk: true };
    const stack: WriterState[] = [];
    let path = '';
    let pendingClip: string | null = null;
    let textClip = '';
    let hiddenDepth = 0;
    const marks: boolean[] = [];
    const out = (s: string): void => {
      parts.push(s);
    };
    const paint = (ps: string, fill: boolean, stroke: boolean): void => {
      const hidden = hiddenDepth > 0;
      let body = `${path}`;
      if (!hidden && ((fill && st.fillInk) || (stroke && st.strokeInk))) this.inked = true;
      if (!hidden && pendingClip) body += `gsave ${ps} grestore ${pendingClip} newpath\n`;
      else if (!hidden) body += `${ps}\n`;
      else if (pendingClip) body += `${pendingClip} newpath\n`;
      else body += 'newpath\n';
      pendingClip = null;
      path = '';
      out(body);
    };
    const fillPs = (rule: string): string => `${st.fill} ${rule}`;
    const strokePs = (): string => `${st.stroke} stroke`;
    const setColor = (stroke: boolean, space: ColorSpaceInfo, comps: number[]): void => {
      if (uncolored) return;
      const ps = this.color(space, comps);
      if (stroke) {
        st.strokeSpace = space;
        st.stroke = ps;
        st.strokeInk = !this.isClear(space, comps);
      } else {
        st.fillSpace = space;
        st.fill = ps;
        st.fillInk = !this.isClear(space, comps);
      }
    };
    scope.ops.forEach((o2: ContentOp, i: number) => {
      const a = o2.args;
      switch (o2.op) {
        case 'q':
          stack.push({ ...st });
          out('gsave\n');
          break;
        case 'Q':
          st = stack.pop() ?? st;
          out('grestore\n');
          break;
        case 'cm':
          out(`[${(a as number[]).map(fmt).join(' ')}] concat\n`);
          break;
        case 'w':
          out(`${fmt(a[0] as number)} setlinewidth\n`);
          break;
        case 'J':
          out(`${capOrJoin(a[0])} setlinecap\n`);
          break;
        case 'j':
          out(`${capOrJoin(a[0])} setlinejoin\n`);
          break;
        case 'M':
          out(`${fmt(miterLimit(a[0]))} setmiterlimit\n`);
          break;
        case 'd':
          out(`${dashSetting(((a[0] as number[]) ?? []).map((v) => doc.numberOf(v, 0)), doc.numberOf(a[1], 0))}\n`);
          break;
        case 'gs': {
          const g = isName(a[0]) ? doc.dictOf(doc.dictOf(res.get('ExtGState'))?.get(a[0].name)) : null;
          if (!g) break;
          let s = '';
          for (const [key, value] of g.map) {
            const v = doc.resolve(value);
            if (key === 'LW' && typeof v === 'number') s += `${fmt(v)} setlinewidth `;
            else if (key === 'LC' && typeof v === 'number') s += `${capOrJoin(v)} setlinecap `;
            else if (key === 'LJ' && typeof v === 'number') s += `${capOrJoin(v)} setlinejoin `;
            else if (key === 'ML' && typeof v === 'number') s += `${fmt(miterLimit(v))} setmiterlimit `;
            else if (key === 'D' && Array.isArray(v)) {
              s += `${dashSetting(doc.arrayOf(v[0])?.map((x) => doc.numberOf(x, 0)) ?? [], doc.numberOf(v[1], 0))} `;
            } else if (key === 'OP') s += `${v === true} setoverprint `;
            else if (key === 'op' && !g.has('OP')) s += `${v === true} setoverprint `;
            else if (key === 'OPM' && typeof v === 'number') s += `${v} FolioOPM `;
          }
          if (s) out(`${s}\n`);
          break;
        }
        case 'm':
          path += `${fmt(a[0] as number)} ${fmt(a[1] as number)} m\n`;
          break;
        case 'l':
          path += `${fmt(a[0] as number)} ${fmt(a[1] as number)} l\n`;
          break;
        case 'c':
          path += `${(a as number[]).map(fmt).join(' ')} c\n`;
          break;
        case 'v':
          path += `${(a as number[]).map(fmt).join(' ')} v\n`;
          break;
        case 'y':
          path += `${(a as number[]).map(fmt).join(' ')} y\n`;
          break;
        case 'h':
          path += 'h\n';
          break;
        case 're':
          path += `${(a as number[]).map(fmt).join(' ')} re\n`;
          break;
        case 'W':
          pendingClip = 'clip';
          break;
        case 'W*':
          pendingClip = 'eoclip';
          break;
        case 'n':
          if (pendingClip) out(`${path}${pendingClip} newpath\n`);
          else if (path) out('newpath\n');
          path = '';
          pendingClip = null;
          break;
        case 'f':
        case 'F':
          paint(fillPs('fill'), true, false);
          break;
        case 'f*':
          paint(fillPs('eofill'), true, false);
          break;
        case 'S':
          paint(strokePs(), false, true);
          break;
        case 's':
          path += 'h\n';
          paint(strokePs(), false, true);
          break;
        case 'B':
          paint(`gsave ${fillPs('fill')} grestore ${strokePs()}`, true, true);
          break;
        case 'B*':
          paint(`gsave ${fillPs('eofill')} grestore ${strokePs()}`, true, true);
          break;
        case 'b':
          path += 'h\n';
          paint(`gsave ${fillPs('fill')} grestore ${strokePs()}`, true, true);
          break;
        case 'b*':
          path += 'h\n';
          paint(`gsave ${fillPs('eofill')} grestore ${strokePs()}`, true, true);
          break;
        case 'g':
        case 'G':
          setColor(o2.op === 'G', DEVICE_SPACES.gray, [a[0] as number]);
          break;
        case 'rg':
        case 'RG':
          setColor(o2.op === 'RG', DEVICE_SPACES.rgb, a as number[]);
          break;
        case 'k':
        case 'K':
          setColor(o2.op === 'K', DEVICE_SPACES.cmyk, a as number[]);
          break;
        case 'cs':
        case 'CS': {
          const stroke = o2.op === 'CS';
          const space = parseColorSpace(doc, a[0] as PdfObject, res);
          if (space.family === 'Pattern') {
            if (stroke) st.strokeSpace = space;
            else st.fillSpace = space;
          } else setColor(stroke, space, initialColor(space));
          break;
        }
        case 'sc':
        case 'scn':
        case 'SC':
        case 'SCN': {
          const stroke = o2.op === 'SC' || o2.op === 'SCN';
          const space = stroke ? st.strokeSpace : st.fillSpace;
          const last = a[a.length - 1];
          const comps = a.filter((x) => typeof x === 'number') as number[];
          if (isName(last)) {
            const pattern = doc.dictOf(res.get('Pattern'))?.get(last.name);
            const made = pattern !== undefined ? this.patternColor(pattern, comps, space.base, res, base) : null;
            if (made) {
              out(made.setup);
              if (stroke) st.stroke = made.color;
              else st.fill = made.color;
              if (stroke) st.strokeInk = true;
              else st.fillInk = true;
            }
          } else setColor(stroke, space, comps);
          break;
        }
        case 'Tj':
        case 'TJ':
        case "'":
        case '"': {
          const run = runs.get(scope)?.get(i);
          if (run && hiddenDepth === 0 && run.renderMode !== 3) {
            // Text positions are worked out all the way to the page, so forms do not count, only what they sit inside.
            let owner: ContentScope = scope;
            while (owner.kind === 'form' && owner.parent) owner = owner.parent;
            const made = this.text(run, st, `FolioBase${owner.id.replace(/\W/g, '_')}`);
            out(made.draw);
            textClip += made.clip;
          }
          break;
        }
        case 'ET':
          if (textClip) {
            out(`matrix currentmatrix ${base} setmatrix newpath ${textClip}clip newpath setmatrix\n`);
            textClip = '';
          }
          break;
        case 'BDC':
        case 'BMC': {
          let hide = false;
          if (o2.op === 'BDC' && isName(a[0], 'OC') && isName(a[1])) hide = this.layerHidden(doc.dictOf(res.get('Properties'))?.get(a[1].name));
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
          if (sub === 'Image') {
            out(`gsave\n${this.image(target, res, st)}grestore\n`);
          } else if (sub === 'Form') {
            const child = children.get(scope)?.get(i);
            const form = child ?? ({ id: `f${i}${scope.id}`, kind: 'form', ops: parseContentStream(doc.streamData(target)), resources: doc.dictOf(target.dict.get('Resources')) ?? res, toPage: [1, 0, 0, 1, 0, 0] } as ContentScope);
            const m = (doc.arrayOf(target.dict.get('Matrix')) ?? [1, 0, 0, 1, 0, 0]).map((v) => doc.numberOf(v, 0));
            const box = (doc.arrayOf(target.dict.get('BBox')) ?? []).map((v) => doc.numberOf(v, 0));
            let head = `gsave [${m.map(fmt).join(' ')}] concat\n`;
            if (box.length === 4) head += `${fmt(box[0])} ${fmt(box[1])} ${fmt(box[2] - box[0])} ${fmt(box[3] - box[1])} re clip newpath\n`;
            out(head);
            out(this.translate(form, runs, children, 'matrix currentmatrix'));
            out('grestore\n');
          }
          break;
        }
        case 'sh': {
          if (hiddenDepth > 0) break;
          const name = isName(a[0]) ? a[0].name : '';
          const shading = doc.dictOf(res.get('Shading'))?.get(name);
          const dict = shading !== undefined ? this.shadingDict(shading, res) : null;
          if (dict) {
            this.inked = true;
            out(`gsave ${dict} shfill grestore\n`);
          }
          break;
        }
        case 'd0':
          out(`${fmt(a[0] as number)} ${fmt(a[1] as number)} setcharwidth\n`);
          break;
        case 'd1':
          out(`${(a as number[]).map(fmt).join(' ')} setcachedevice\n`);
          st.fill = '';
          st.stroke = '';
          break;
        default:
          if (o2.inline && hiddenDepth === 0) {
            const names: Record<string, string> = { W: 'Width', H: 'Height', BPC: 'BitsPerComponent', CS: 'ColorSpace', D: 'Decode', DP: 'DecodeParms', F: 'Filter', IM: 'ImageMask', I: 'Interpolate' };
            const values: Record<string, string> = { G: 'DeviceGray', RGB: 'DeviceRGB', CMYK: 'DeviceCMYK', AHx: 'ASCIIHexDecode', A85: 'ASCII85Decode', LZW: 'LZWDecode', Fl: 'FlateDecode', RL: 'RunLengthDecode', CCF: 'CCITTFaxDecode', DCT: 'DCTDecode' };
            const dict = new PdfDict();
            const expand = (v: PdfObject): PdfObject => {
              if (isName(v)) return values[v.name] ? N(values[v.name]) : v;
              return Array.isArray(v) ? v.map(expand) : v;
            };
            for (const [k, v] of o2.inline.dict.map) dict.set(names[k] ?? k, expand(v));
            out(`gsave\n${this.image(new PdfStream(dict, o2.inline.data), res, st)}grestore\n`);
          }
      }
    });
    return parts.join('');
  }
}

// Devices differ in what setoverprintmode takes, or lack it.
const PROLOG = `/FolioOPM {/setoverprintmode where {pop dup {setoverprintmode} stopped {pop 0 ne {setoverprintmode} stopped {pop} if} {pop} ifelse} {pop} ifelse} def
/m {moveto} bind def /l {lineto} bind def /c {curveto} bind def /h {closepath} bind def
/v {currentpoint 6 2 roll curveto} bind def /y {2 copy curveto} bind def
/re {4 2 roll moveto exch dup 0 rlineto exch 0 exch rlineto neg 0 rlineto closepath} bind def
`;

/** The operators of a page, with the text and forms the analysis found in them. */
function analyzed(doc: PdfDocument, page: PdfDict): { root: ContentScope; runs: Map<ContentScope, Map<number, TextRun>>; children: Map<ContentScope, Map<number, ContentScope>> } {
  const content = analyzePage(doc, page);
  const runs = new Map<ContentScope, Map<number, TextRun>>();
  const children = new Map<ContentScope, Map<number, ContentScope>>();
  const note = (scope: ContentScope): void => {
    for (let s: ContentScope | undefined = scope; s?.parent; s = s.parent) {
      let kids = children.get(s.parent);
      if (!kids) {
        kids = new Map();
        children.set(s.parent, kids);
      }
      if (s.parentOp !== undefined) kids.set(s.parentOp, s);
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
  return { root: content.root, runs, children };
}

/** Writes pages as PostScript Level 3, in one color at a time if asked. */
export function documentToPostScript(doc: PdfDocument, o: PageToPostScriptOptions = {}): PageToPostScriptResult {
  const tree = pagesOf(doc);
  const chosen = o.pages ?? tree.list().map((_, i) => i);
  const writer = new PageWriter(doc);
  const bodies: string[] = [];
  let count = 0;
  let boxW = 0;
  let boxH = 0;
  const pageBody = (index: number, setup: string, label: string, plate?: string): void => {
    const page = tree.page(index).dict;
    const crop = tree.cropBox(page);
    const rotate = ((tree.rotation(page) % 360) + 360) % 360;
    const w = crop.x1 - crop.x0;
    const h = crop.y1 - crop.y0;
    const pw = rotate % 180 ? h : w;
    const ph = rotate % 180 ? w : h;
    boxW = Math.max(boxW, pw);
    boxH = Math.max(boxH, ph);
    let place: Matrix = [1, 0, 0, 1, -crop.x0, -crop.y0];
    if (rotate === 90) place = mul(place, [0, -1, 1, 0, 0, w]);
    else if (rotate === 180) place = mul(place, [-1, 0, 0, -1, w, h]);
    else if (rotate === 270) place = mul(place, [0, 1, -1, 0, h, 0]);
    if (o.mirror) place = mul(place, [-1, 0, 0, 1, pw, 0]);
    const { root, runs, children } = analyzed(doc, page);
    writer.startPage();
    const content = writer.translate(root, runs, children, 'matrix currentmatrix');
    if (plate && !writer.inked) return;
    count++;
    let body = `%%Page: ${label} ${count}\n`;
    if (plate) body += `%%PlateColor: ${plate}\n`;
    body += `%%PageBoundingBox: 0 0 ${Math.ceil(pw)} ${Math.ceil(ph)}\n%%BeginPageSetup\n`;
    if (!o.eps) body += `<< /PageSize [${fmt(pw)} ${fmt(ph)}] >> setpagedevice\n`;
    body += `${setup}%%EndPageSetup\ngsave\n[${place.map(fmt).join(' ')}] concat\n${content}grestore\n`;
    if (!o.eps) body += 'showpage\n';
    body += '%%PageTrailer\n';
    bodies.push(body);
  };
  if (o.separations) {
    for (const index of chosen) {
      const inks = [...PROCESS_INKS.map((name) => ({ name, kind: 'process' as const })), ...spotsOn(doc, index)];
      const made = addPlatePages(doc, index, inks);
      for (const n of made.notes) writer.notes.add(n);
      for (const plate of made.plates) {
        if (o.inks && !o.inks.includes(plate.name)) continue;
        let setup = '';
        const screen = o.screens?.[plate.name];
        if (screen) setup += `${fmt(screen.frequency)} ${fmt(screen.angle)} {dup mul exch dup mul add 1 exch sub} setscreen\n`;
        if (o.negative) setup += '{1 exch sub} settransfer\n';
        pageBody(plate.page, setup, `(${index + 1}:${plate.name.replace(/[()\\]/g, '')})`, plate.name);
      }
    }
  } else {
    for (const index of chosen) {
      pageBody(index, o.negative ? '{1 exch sub} settransfer\n' : '', `${index + 1}`);
    }
  }
  const fontDefs = writer.fonts.write();
  for (const note of writer.fonts.notes) writer.notes.add(note);
  let head = o.eps ? '%!PS-Adobe-3.0 EPSF-3.0\n' : '%!PS-Adobe-3.0\n';
  head += `%%Creator: Folio\n%%Title: ${(o.title ?? 'Document').replace(/[\r\n]/g, ' ')}\n%%LanguageLevel: 3\n%%BoundingBox: 0 0 ${Math.ceil(boxW)} ${Math.ceil(boxH)}\n%%HiResBoundingBox: 0 0 ${fmt(boxW)} ${fmt(boxH)}\n%%Pages: ${count}\n`;
  if (writer.spotsUsed.size) {
    head += `%%DocumentCustomColors: ${[...writer.spotsUsed.keys()].map((n) => `(${n.replace(/[()\\]/g, '')})`).join(' ')}\n`;
    for (const [n, c] of writer.spotsUsed) head += `%%CMYKCustomColor: ${c.map(fmt).join(' ')} (${n.replace(/[()\\]/g, '')})\n`;
  }
  head += `%%EndComments\n%%BeginProlog\n${PROLOG}%%EndProlog\n%%BeginSetup\n${writer.spaceDefs.join('')}${fontDefs}%%EndSetup\n`;
  const tail = `%%Trailer\n%%EOF\n`;
  const chunks = [head, ...bodies, tail].map((s) => encoder.encode(s));
  const data = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    data.set(c, at);
    at += c.length;
  }
  return { data, notes: [...writer.notes], pages: count };
}

function spotsOn(doc: PdfDocument, index: number): Array<{ name: string; kind: 'spot' }> {
  // Plates work them out as they go. Here only what the page's color spaces name is needed to start with.
  const spots = new Map<string, { name: string; kind: 'spot' }>();
  const page = pagesOf(doc).page(index).dict;
  const content = analyzePage(doc, page);
  const look = (space: ColorSpaceInfo): void => {
    if (space.family === 'Separation' || space.family === 'DeviceN') {
      for (const n of space.colorants ?? []) if (n !== 'None' && n !== 'All' && !PROCESS_INKS.includes(n)) spots.set(n, { name: n, kind: 'spot' });
    }
  };
  for (const t of content.texts) look(t.fill.space);
  for (const p of content.paths) {
    look(p.fillColor.space);
    look(p.strokeColor.space);
  }
  for (const im of content.images) {
    const v = (im.stream?.dict ?? im.inline?.dict)?.get('ColorSpace');
    if (v !== undefined) look(parseColorSpace(doc, v, im.scope.resources));
  }
  return [...spots.values()];
}
