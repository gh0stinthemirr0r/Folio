// A page's printing plates. Each plate is the page drawn again in gray, where black is full ink, by whatever renderer is
// to hand. What a plate shows depends on overprinting: an object that overprints leaves alone the plates it has no ink on,
// where one that knocks out clears them. Transparency works out too, since a plate's gray is the complement of its ink,
// which is how the standard says to blend in CMYK.
import type { PdfDocument } from '../document';
import { ColorSpaceInfo, DEVICE_SPACES, cmykToRgb, initialColor, parseColorSpace, rgbToCmyk } from '../content/color';
import { buildFunction } from '../content/functions';
import { ContentOp, parseContentStream, serializeContent } from '../content/parser';
import { decodeStreamData, newStream } from '../filters';
import { decodeImageStream } from '../images/xobject';
import * as jpegJs from 'jpeg-js';
import { N, PdfDict, PdfObject, PdfRef, PdfStream, isName, isStream } from '../objects';
import { pagesOf } from '../pages';

export const PROCESS_INKS = ['Cyan', 'Magenta', 'Yellow', 'Black'];

const isCmyk = (s: ColorSpaceInfo): boolean => s.family === 'DeviceCMYK' || (s.family === 'ICCBased' && s.components === 4);

/** How much of an ink a color puts down, 0 to 1. */
export function inkAmount(space: ColorSpaceInfo, comps: number[], ink: string): number {
  if (space.family === 'Separation' || space.family === 'DeviceN') {
    const names = space.colorants ?? [];
    const i = names.indexOf(ink);
    if (i >= 0) return comps[i] ?? 0;
    const all = names.indexOf('All');
    return all >= 0 ? comps[all] ?? 0 : 0;
  }
  const at = PROCESS_INKS.indexOf(ink);
  if (at < 0) return 0;
  if (isCmyk(space)) return comps[at] ?? 0;
  if (space.family === 'DeviceGray' || space.family === 'CalGray' || (space.family === 'ICCBased' && space.components === 1)) return at === 3 ? 1 - (comps[0] ?? 0) : 0;
  if (space.family === 'Indexed' && space.base) {
    const n = space.base.components;
    const index = Math.round(comps[0] ?? 0);
    const base: number[] = [];
    for (let k = 0; k < n; k++) base.push((space.lookup?.[index * n + k] ?? 0) / 255);
    return inkAmount(space.base, base, ink);
  }
  const rgb = space.toRgb(comps);
  return rgbToCmyk(rgb[0], rgb[1], rgb[2])[at];
}

/** Whether an object in this color changes a plate at all. */
function touchesPlate(ink: string, space: ColorSpaceInfo, comps: number[], overprint: boolean, mode: number): boolean {
  if (!overprint) return true;
  if (space.family === 'Separation' || space.family === 'DeviceN') {
    const names = space.colorants ?? [];
    return names.includes(ink) || names.includes('All');
  }
  const at = PROCESS_INKS.indexOf(ink);
  if (at < 0) return false;
  if (mode === 1 && space.family === 'DeviceCMYK') return (comps[at] ?? 0) > 0;
  return true;
}

interface PaintState {
  fillSpace: ColorSpaceInfo;
  strokeSpace: ColorSpaceInfo;
  fill: number[];
  stroke: number[];
  fillPattern: boolean;
  strokePattern: boolean;
  fillOverprint: boolean;
  strokeOverprint: boolean;
  mode: number;
  textMode: number;
}

const startState = (): PaintState => ({
  fillSpace: DEVICE_SPACES.gray,
  strokeSpace: DEVICE_SPACES.gray,
  fill: [0],
  stroke: [0],
  fillPattern: false,
  strokePattern: false,
  fillOverprint: false,
  strokeOverprint: false,
  mode: 0,
  textMode: 0,
});

/** Turns a page's drawing into one plate's. New objects go in the document, and what they replace stays as it was. */
class PlateWriter {
  private images = new Map<PdfStream, PdfRef | null>();
  private forms = new Map<string, PdfRef>();
  private patterns = new Map<string, PdfRef>();
  private shadings = new Map<string, PdfRef>();
  /** Inks that turned up on the way, which a list of what is painted can miss, with what each looks like. */
  readonly seen = new Map<string, [number, number, number]>();
  readonly notes = new Set<string>();

  constructor(private doc: PdfDocument, private ink: string) {}

  private noteSpace(space: ColorSpaceInfo): void {
    if (space.family === 'Separation' || space.family === 'DeviceN') {
      const names = space.colorants ?? [];
      names.forEach((n, i) => {
        if (n === 'None' || n === 'All' || PROCESS_INKS.includes(n) || this.seen.has(n)) return;
        const full = new Array(space.components).fill(0);
        full[i] = 1;
        this.seen.set(n, space.toRgb(full));
      });
    } else if (space.family === 'Indexed' && space.base) this.noteSpace(space.base);
  }

  /** A copy of a resource dictionary, with a part of it that can change. */
  private ownPart(res: PdfDict, key: string): PdfDict {
    const was = this.doc.dictOf(res.get(key));
    const copy = was ? was.clone() : new PdfDict();
    res.set(key, copy);
    return copy;
  }

  rewrite(ops: ContentOp[], resources: PdfDict, from?: PaintState): { ops: ContentOp[]; resources: PdfDict } {
    const doc = this.doc;
    const res = resources.clone();
    const out: ContentOp[] = [];
    let st: PaintState = { ...(from ?? startState()) };
    const stack: PaintState[] = [];
    let xobjects: PdfDict | null = null;
    let patterns: PdfDict | null = null;
    let shadings: PdfDict | null = null;
    let spaces: PdfDict | null = null;
    const counter = { n: 0 };
    const gray = (stroke: boolean, space: ColorSpaceInfo, comps: number[]): void => {
      out.push({ op: stroke ? 'G' : 'g', args: [1 - Math.max(0, Math.min(1, inkAmount(space, comps, this.ink)))] });
    };
    const fillTouches = (): boolean => st.fillPattern || touchesPlate(this.ink, st.fillSpace, st.fill, st.fillOverprint, st.mode);
    const strokeTouches = (): boolean => st.strokePattern || touchesPlate(this.ink, st.strokeSpace, st.stroke, st.strokeOverprint, st.mode);
    const setColor = (stroke: boolean, space: ColorSpaceInfo, comps: number[]): void => {
      if (stroke) {
        st.strokeSpace = space;
        st.stroke = comps;
        st.strokePattern = false;
      } else {
        st.fillSpace = space;
        st.fill = comps;
        st.fillPattern = false;
      }
      this.noteSpace(space);
      gray(stroke, space, comps);
    };

    for (const o of ops) {
      switch (o.op) {
        case 'q':
          stack.push({ ...st });
          out.push(o);
          break;
        case 'Q': {
          st = stack.pop() ?? st;
          out.push(o);
          // What was set since the q has been undone by it, in the copy as in the original.
          break;
        }
        case 'g':
        case 'G':
          setColor(o.op === 'G', DEVICE_SPACES.gray, [o.args[0] as number]);
          break;
        case 'rg':
        case 'RG':
          setColor(o.op === 'RG', DEVICE_SPACES.rgb, o.args as number[]);
          break;
        case 'k':
        case 'K':
          setColor(o.op === 'K', DEVICE_SPACES.cmyk, o.args as number[]);
          break;
        case 'cs':
        case 'CS': {
          const stroke = o.op === 'CS';
          const space = parseColorSpace(doc, o.args[0] as PdfObject, res);
          if (space.family === 'Pattern') {
            if (stroke) {
              st.strokeSpace = space;
              st.strokePattern = true;
            } else {
              st.fillSpace = space;
              st.fillPattern = true;
            }
          } else setColor(stroke, space, initialColor(space));
          break;
        }
        case 'sc':
        case 'scn':
        case 'SC':
        case 'SCN': {
          const stroke = o.op === 'SC' || o.op === 'SCN';
          const space = stroke ? st.strokeSpace : st.fillSpace;
          const last = o.args[o.args.length - 1];
          if (isName(last)) {
            const pattern = doc.dictOf(res.get('Pattern'))?.get(last.name);
            const comps = o.args.filter((x) => typeof x === 'number') as number[];
            const made = pattern !== undefined ? this.platePattern(pattern, space, comps, res) : null;
            if (!made) {
              // Nothing to draw with: the same as an empty pattern.
              out.push({ op: stroke ? 'G' : 'g', args: [1] });
              break;
            }
            patterns ??= this.ownPart(res, 'Pattern');
            const name = `Pl${counter.n++}`;
            patterns.set(name, made.ref);
            if (made.gray !== undefined) {
              spaces ??= this.ownPart(res, 'ColorSpace');
              spaces.set('PlPattern', [N('Pattern'), N('DeviceGray')]);
              out.push({ op: stroke ? 'CS' : 'cs', args: [N('PlPattern')] }, { op: stroke ? 'SCN' : 'scn', args: [made.gray, N(name)] });
            } else {
              out.push({ op: stroke ? 'CS' : 'cs', args: [N('Pattern')] }, { op: stroke ? 'SCN' : 'scn', args: [N(name)] });
            }
            break;
          }
          setColor(stroke, space, o.args.filter((x) => typeof x === 'number') as number[]);
          break;
        }
        case 'gs': {
          const g = isName(o.args[0]) ? doc.dictOf(doc.dictOf(res.get('ExtGState'))?.get(o.args[0].name)) : null;
          if (g) {
            const upper = doc.resolve(g.get('OP'));
            const lower = doc.resolve(g.get('op'));
            if (upper === true || upper === false) {
              st.strokeOverprint = upper;
              if (lower === undefined) st.fillOverprint = upper;
            }
            if (lower === true || lower === false) st.fillOverprint = lower;
            const mode = doc.resolve(g.get('OPM'));
            if (typeof mode === 'number') st.mode = mode;
          }
          out.push(o);
          break;
        }
        case 'Tr':
          st.textMode = o.args[0] as number;
          out.push(o);
          break;
        case 'f':
        case 'F':
        case 'f*':
          out.push(fillTouches() ? o : { op: 'n', args: [] });
          break;
        case 'S':
        case 's':
          out.push(strokeTouches() ? o : { op: 'n', args: [] });
          break;
        case 'B':
        case 'B*':
        case 'b':
        case 'b*': {
          const f = fillTouches();
          const s = strokeTouches();
          if (f && s) out.push(o);
          else if (!f && !s) out.push({ op: 'n', args: [] });
          else if (f) {
            if (o.op[0] === 'b') out.push({ op: 'h', args: [] });
            out.push({ op: o.op.endsWith('*') ? 'f*' : 'f', args: [] });
          } else out.push({ op: o.op[0] === 'b' ? 's' : 'S', args: [] });
          break;
        }
        case 'Tj':
        case 'TJ':
        case "'":
        case '"': {
          const base = st.textMode % 4;
          const clip = st.textMode >= 4 ? 4 : 0;
          const f = (base === 0 || base === 2) && fillTouches();
          const s = (base === 1 || base === 2) && strokeTouches();
          const mode = (f && s ? 2 : f ? 0 : s ? 1 : 3) + clip;
          if (mode !== st.textMode) out.push({ op: 'Tr', args: [mode] }, o, { op: 'Tr', args: [st.textMode] });
          else out.push(o);
          break;
        }
        case 'Do': {
          const name = isName(o.args[0]) ? o.args[0].name : '';
          const target = doc.resolve(doc.dictOf(res.get('XObject'))?.get(name));
          if (!isStream(target)) {
            out.push(o);
            break;
          }
          const sub = doc.nameOf(target.dict.get('Subtype'));
          if (sub === 'Image') {
            const placed = this.plateImageCall(target, res, st);
            if (placed === 'skip') break;
            if (placed) {
              xobjects ??= this.ownPart(res, 'XObject');
              xobjects.set(name, placed);
            }
            out.push(o);
          } else if (sub === 'Form') {
            xobjects ??= this.ownPart(res, 'XObject');
            xobjects.set(name, this.plateForm(target, res, st));
            out.push(o);
          } else out.push(o);
          break;
        }
        case 'sh': {
          const name = isName(o.args[0]) ? o.args[0].name : '';
          const shading = doc.dictOf(res.get('Shading'))?.get(name);
          const made = shading !== undefined ? this.plateShading(shading, res) : null;
          if (made) {
            shadings ??= this.ownPart(res, 'Shading');
            shadings.set(name, made);
            out.push(o);
          }
          break;
        }
        default:
          if (o.inline) {
            const image = new PdfStream(expandInlineDict(o.inline.dict), o.inline.data);
            const placed = this.plateImageCall(image, res, st);
            if (placed === 'skip') break;
            xobjects ??= this.ownPart(res, 'XObject');
            const name = `PlI${counter.n++}`;
            xobjects.set(name, placed ?? doc.alloc(image));
            out.push({ op: 'Do', args: [N(name)] });
          } else out.push(o);
      }
    }
    return { ops: out, resources: res };
  }

  private plateForm(form: PdfStream, res: PdfDict, st: PaintState): PdfRef {
    const key = `${this.keyOf(form)}/${st.fillOverprint}/${st.strokeOverprint}/${st.mode}/${st.fillSpace.family}/${st.fill.join()}/${st.strokeSpace.family}/${st.stroke.join()}`;
    const known = this.forms.get(key);
    if (known) return known;
    const inner = this.doc.dictOf(form.dict.get('Resources')) ?? res;
    const r = this.rewrite(parseContentStream(this.doc.streamData(form)), inner, st);
    const dict = form.dict.clone();
    dict.delete('Filter');
    dict.delete('DecodeParms');
    dict.set('Resources', r.resources);
    const group = this.doc.dictOf(dict.get('Group'));
    if (group?.has('CS')) {
      const copy = group.clone();
      copy.set('CS', N('DeviceGray'));
      dict.set('Group', copy);
    }
    const ref = this.doc.alloc(newStream(serializeContent(r.ops), dict));
    this.forms.set(key, ref);
    return ref;
  }

  private keys = new WeakMap<object, number>();
  private keyCounter = 0;
  private keyOf(o: object): number {
    let k = this.keys.get(o);
    if (k === undefined) {
      k = this.keyCounter++;
      this.keys.set(o, k);
    }
    return k;
  }

  private plateImageCall(image: PdfStream, res: PdfDict, st: PaintState): PdfRef | null | 'skip' {
    const doc = this.doc;
    if (doc.resolve(image.dict.get('ImageMask')) === true) return fillTouchesFor(this.ink, st) ? null : 'skip';
    const space = image.dict.has('ColorSpace') ? parseColorSpace(doc, image.dict.get('ColorSpace'), res) : DEVICE_SPACES.rgb;
    this.noteSpace(space);
    // Overprint mode does not apply to images: they put down every ink of their color space.
    if (!touchesPlate(this.ink, space, [], st.fillOverprint, 0)) return 'skip';
    let made = this.images.get(image);
    if (made === undefined) {
      made = this.plateImage(image, space, res);
      this.images.set(image, made);
    }
    return made;
  }

  /** An image's samples for this ink, as a gray image. */
  private plateImage(image: PdfStream, space: ColorSpaceInfo, res: PdfDict): PdfRef | null {
    const doc = this.doc;
    const { dict, raw } = image;
    const width = doc.numberOf(dict.get('Width'), 0);
    const height = doc.numberOf(dict.get('Height'), 0);
    if (width <= 0 || height <= 0) return null;
    const out = new Uint8Array(width * height);
    let keyMask: Uint8Array | null = null;
    const samples = imageSamples(doc, dict, raw, space);
    if (samples) {
      const n = samples.components;
      const comps = new Array<number>(n).fill(0);
      const memo = new Map<number, number>();
      const colorKey = doc.arrayOf(dict.get('Mask'))?.map((v) => doc.numberOf(v, 0));
      if (colorKey && !isStream(doc.resolve(dict.get('Mask')))) keyMask = new Uint8Array(width * height).fill(255);
      for (let i = 0; i < width * height; i++) {
        let key = 0;
        for (let k = 0; k < n; k++) key = key * 256 + samples.data[i * n + k];
        let v = n <= 4 ? memo.get(key) : undefined;
        if (v === undefined) {
          for (let k = 0; k < n; k++) comps[k] = samples.value(k, samples.data[i * n + k]);
          v = Math.round((1 - Math.max(0, Math.min(1, inkAmount(space, comps, this.ink)))) * 255);
          if (n <= 4 && memo.size < 200000) memo.set(key, v);
        }
        out[i] = v;
        if (keyMask && colorKey) {
          let inside = true;
          for (let k = 0; k < n; k++) {
            const raw8 = samples.original(k, samples.data[i * n + k]);
            if (raw8 < colorKey[k * 2] || raw8 > colorKey[k * 2 + 1]) inside = false;
          }
          if (inside) keyMask[i] = 0;
        }
      }
    } else {
      // What cannot be read sample by sample, such as JPEG 2000, goes by the colors it would show.
      const decoded = decodeImageStream(doc, dict, raw, res);
      if (!decoded) {
        this.notes.add('An image could not be separated, and is left out of the plates.');
        return null;
      }
      const at = PROCESS_INKS.indexOf(this.ink);
      for (let i = 0; i < width * height; i++) {
        const c = at >= 0 ? rgbToCmyk(decoded.rgba[i * 4] / 255, decoded.rgba[i * 4 + 1] / 255, decoded.rgba[i * 4 + 2] / 255)[at] : 0;
        out[i] = Math.round((1 - c) * 255);
      }
    }
    const next = new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: width, Height: height, BitsPerComponent: 8, ColorSpace: N('DeviceGray') });
    for (const k of ['SMask', 'Interpolate']) {
      const v = dict.get(k);
      if (v !== undefined) next.set(k, v);
    }
    const mask = dict.get('Mask');
    if (mask !== undefined && isStream(doc.resolve(mask))) next.set('Mask', mask);
    if (keyMask) {
      next.set('SMask', doc.alloc(new PdfStream(new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: width, Height: height, BitsPerComponent: 8, ColorSpace: N('DeviceGray') }), keyMask)));
    }
    return doc.alloc(new PdfStream(next, out));
  }

  private platePattern(pattern: PdfObject, space: ColorSpaceInfo, comps: number[], res: PdfDict): { ref: PdfRef; gray?: number } | null {
    const doc = this.doc;
    const target = doc.resolve(pattern);
    const dict = isStream(target) ? target.dict : doc.dictOf(target);
    if (!dict) return null;
    const under = space.base;
    const uncolored = doc.numberOf(dict.get('PaintType'), 1) === 2;
    const grayOf = uncolored && under ? 1 - inkAmount(under, comps, this.ink) : undefined;
    const key = `${this.keyOf(dict)}`;
    const known = this.patterns.get(key);
    if (known) return { ref: known, gray: grayOf };
    let ref: PdfRef | null = null;
    if (doc.numberOf(dict.get('PatternType'), 1) === 2) {
      const shading = this.plateShading(dict.get('Shading') as PdfObject, res);
      if (!shading) return null;
      const copy = dict.clone();
      copy.set('Shading', shading);
      ref = doc.alloc(copy);
    } else if (isStream(target)) {
      const inner = doc.dictOf(dict.get('Resources')) ?? res;
      const r = this.rewrite(parseContentStream(doc.streamData(target)), inner);
      const copy = dict.clone();
      copy.delete('Filter');
      copy.delete('DecodeParms');
      copy.set('Resources', r.resources);
      ref = doc.alloc(newStream(serializeContent(r.ops), copy));
    }
    if (!ref) return null;
    this.patterns.set(key, ref);
    return { ref, gray: grayOf };
  }

  /** A shading for this ink: the same geometry, with each color replaced by how much of the ink it has. */
  private plateShading(shading: PdfObject, res: PdfDict): PdfRef | null {
    const doc = this.doc;
    const target = doc.resolve(shading);
    const dict = isStream(target) ? target.dict : doc.dictOf(target);
    if (!dict) return null;
    const key = `${this.keyOf(dict)}`;
    const known = this.shadings.get(key);
    if (known) return known;
    this.noteSpace(parseColorSpace(doc, dict.get('ColorSpace'), res));
    const ref = recolorShading(doc, shading, res, 'DeviceGray', (space, comps) => [1 - Math.max(0, Math.min(1, inkAmount(space, comps, this.ink)))]);
    if (!ref) {
      if (doc.numberOf(dict.get('ShadingType'), 2) > 3) this.notes.add('A mesh gradient could not be separated, and is left out of the plates.');
      return null;
    }
    this.shadings.set(key, ref);
    return ref;
  }
}

/** The same shading, with the same geometry, and each of its colors put through a function into another color space. */
export function recolorShading(doc: PdfDocument, shading: PdfObject, res: PdfDict, spaceName: 'DeviceGray' | 'DeviceRGB' | 'DeviceCMYK', convert: (space: ColorSpaceInfo, comps: number[]) => number[]): PdfRef | null {
  const target = doc.resolve(shading);
  const dict = isStream(target) ? target.dict : doc.dictOf(target);
  if (!dict) return null;
  const space = parseColorSpace(doc, dict.get('ColorSpace'), res);
  const kind = doc.numberOf(dict.get('ShadingType'), 2);
  const n = spaceName === 'DeviceCMYK' ? 4 : spaceName === 'DeviceRGB' ? 3 : 1;
  const fn = dict.has('Function') ? shadingFunction(doc, dict.get('Function') as PdfObject) : null;
  const color = (comps: number[]): number[] => convert(space, comps);
  const copy = dict.clone();
  copy.set('ColorSpace', N(spaceName));
  copy.delete('Background');
  const background = doc.arrayOf(dict.get('Background'))?.map((v) => doc.numberOf(v, 0));
  if (background) copy.set('Background', color(background));
  const sampled = (samples: Uint8Array, size: number[], domain: number[]): PdfRef => doc.alloc(new PdfStream(new PdfDict({ FunctionType: 0, Domain: domain, Range: new Array(n).fill([0, 1]).flat(), Size: size, BitsPerSample: 8 }), samples));
  const put = (samples: Uint8Array, at: number, values: number[]): void => {
    for (let k = 0; k < n; k++) samples[at * n + k] = Math.round(Math.max(0, Math.min(1, values[k] ?? 0)) * 255);
  };
  if (kind === 2 || kind === 3) {
    const domain = doc.arrayOf(dict.get('Domain'))?.map((v) => doc.numberOf(v, 0)) ?? [0, 1];
    const samples = new Uint8Array(256 * n);
    for (let i = 0; i < 256; i++) {
      const t = domain[0] + ((domain[1] - domain[0]) * i) / 255;
      put(samples, i, color(fn ? fn([t]) : [t]));
    }
    copy.set('Function', sampled(samples, [256], domain));
    return doc.alloc(copy);
  }
  if (kind === 1) {
    const domain = doc.arrayOf(dict.get('Domain'))?.map((v) => doc.numberOf(v, 0)) ?? [0, 1, 0, 1];
    const samples = new Uint8Array(64 * 64 * n);
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        put(samples, y * 64 + x, color(fn ? fn([domain[0] + ((domain[1] - domain[0]) * x) / 63, domain[2] + ((domain[3] - domain[2]) * y) / 63]) : new Array(space.components || 1).fill(0)));
      }
    }
    copy.set('Function', sampled(samples, [64, 64], domain));
    return doc.alloc(copy);
  }
  if (!isStream(target)) return null;
  const data = recolorMesh(doc, target, kind, fn, color, n);
  if (!data) return null;
  copy.delete('Function');
  copy.delete('Filter');
  copy.delete('DecodeParms');
  copy.set('Decode', data.decode);
  copy.set('BitsPerComponent', 8);
  return doc.alloc(newStream(data.bytes, copy));
}

const fillTouchesFor = (ink: string, st: PaintState): boolean => st.fillPattern || touchesPlate(ink, st.fillSpace, st.fill, st.fillOverprint, st.mode);

function shadingFunction(doc: PdfDocument, f: PdfObject): ((x: number[]) => number[]) | null {
  const target = doc.resolve(f);
  if (Array.isArray(target)) {
    const fns = target.map((one) => buildFunction(doc, one));
    return (x) => fns.flatMap((one) => (one ? one(x) : [0]));
  }
  return buildFunction(doc, f);
}

/** Inline images use short names, which mean the same as the long ones. */
export function expandInlineDict(dict: PdfDict): PdfDict {
  const names: Record<string, string> = { W: 'Width', H: 'Height', BPC: 'BitsPerComponent', CS: 'ColorSpace', D: 'Decode', DP: 'DecodeParms', F: 'Filter', IM: 'ImageMask', I: 'Interpolate' };
  const values: Record<string, string> = { G: 'DeviceGray', RGB: 'DeviceRGB', CMYK: 'DeviceCMYK', I: 'Indexed', AHx: 'ASCIIHexDecode', A85: 'ASCII85Decode', LZW: 'LZWDecode', Fl: 'FlateDecode', RL: 'RunLengthDecode', CCF: 'CCITTFaxDecode', DCT: 'DCTDecode' };
  const expand = (v: PdfObject): PdfObject => {
    if (isName(v) && values[v.name]) return N(values[v.name]);
    if (Array.isArray(v)) return v.map(expand);
    return v;
  };
  const out = new PdfDict();
  for (const [k, v] of dict.map) out.set(names[k] ?? k, expand(v));
  return out;
}

interface ImageSamples {
  data: Uint8Array;
  components: number;
  /** A sample's value in its color space, by way of the image's Decode array. */
  value(component: number, sample: number): number;
  /** A sample as stored, for color key masks. */
  original(component: number, sample: number): number;
}

function imageSamples(doc: PdfDocument, dict: PdfDict, raw: Uint8Array, space: ColorSpaceInfo): ImageSamples | null {
  const width = doc.numberOf(dict.get('Width'), 0);
  const height = doc.numberOf(dict.get('Height'), 0);
  const decoded = decodeStreamData(raw, dict, (o) => doc.resolve(o));
  const filter = decoded.imageFilter?.name;
  const indexed = space.family === 'Indexed';
  const n = space.components || 1;
  const bpc = doc.numberOf(dict.get('BitsPerComponent'), 8);
  const decodeArray = doc.arrayOf(dict.get('Decode'))?.map((v) => doc.numberOf(v, 0));
  const labRange = space.family === 'Lab' ? space.labRange ?? [-100, 100, -100, 100] : null;
  const defaults = (k: number): [number, number] => {
    if (indexed) return [0, 2 ** bpc - 1];
    if (labRange) return k === 0 ? [0, 100] : [labRange[(k - 1) * 2], labRange[(k - 1) * 2 + 1]];
    return [0, 1];
  };
  const range = (k: number): [number, number] => (decodeArray && decodeArray.length >= (k + 1) * 2 ? [decodeArray[k * 2], decodeArray[k * 2 + 1]] : defaults(k));
  const top = indexed ? 2 ** Math.min(bpc, 8) - 1 : 255;
  const value = (k: number, sample: number): number => {
    const [lo, hi] = range(k);
    return lo + ((hi - lo) * sample) / top;
  };
  const original = (_k: number, sample: number): number => (bpc >= 8 ? sample : Math.round((sample * (2 ** bpc - 1)) / 255));
  if (filter === 'DCTDecode' || filter === 'DCT') {
    return dctSamples(decoded.data, width, height, n, value, original);
  }
  if (filter) return null;
  const count = width * height * n;
  if (bpc === 8) {
    if (decoded.data.length < count) return null;
    return { data: decoded.data, components: n, value, original };
  }
  if (bpc === 16) {
    const data = new Uint8Array(count);
    for (let i = 0; i < count; i++) data[i] = decoded.data[i * 2] ?? 0;
    return { data, components: n, value, original };
  }
  // Fewer than 8 bits: rows start on a byte, and each sample goes up to 8 bits, or stays an index.
  const data = new Uint8Array(count);
  const rowBytes = Math.ceil((width * n * bpc) / 8);
  const mask = 2 ** bpc - 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width * n; x++) {
      const bit = x * bpc;
      const byte = decoded.data[y * rowBytes + (bit >> 3)] ?? 0;
      const v = (byte >> (8 - bpc - (bit & 7))) & mask;
      data[y * width * n + x] = indexed ? v : Math.round((v * 255) / mask);
    }
  }
  return { data, components: n, value, original };
}

function dctSamples(jpeg: Uint8Array, width: number, height: number, n: number, value: ImageSamples['value'], original: ImageSamples['original']): ImageSamples | null {
  try {
    const decoded = jpegJs.decode(jpeg, { useTArray: true, formatAsRGBA: false, tolerantDecoding: true, maxMemoryUsageInMB: 2048 });
    if (decoded.width !== width || decoded.height !== height) return null;
    const data = decoded.data as unknown as Uint8Array;
    const components = Math.round(data.length / (width * height));
    if (components !== n) return null;
    return { data, components, value, original };
  } catch {
    return null;
  }
}

/** A mesh gradient's records again, with one gray where each set of colors was. */
function recolorMesh(doc: PdfDocument, stream: PdfStream, kind: number, fn: ((x: number[]) => number[]) | null, recolor: (comps: number[]) => number[], outputs: number): { bytes: Uint8Array; decode: number[] } | null {
  const d = stream.dict;
  const bitsCoord = doc.numberOf(d.get('BitsPerCoordinate'), 0);
  const bitsComp = doc.numberOf(d.get('BitsPerComponent'), 0);
  const bitsFlag = doc.numberOf(d.get('BitsPerFlag'), 8);
  const decode = doc.arrayOf(d.get('Decode'))?.map((v) => doc.numberOf(v, 0));
  if (!bitsCoord || !bitsComp || !decode || decode.length < 6) return null;
  const compCount = (decode.length - 4) / 2;
  const data = doc.streamData(stream);
  let bit = 0;
  const total = data.length * 8;
  const read = (n: number): number => {
    let v = 0;
    for (let i = 0; i < n; i++, bit++) v = v * 2 + (((data[bit >> 3] ?? 0) >> (7 - (bit & 7))) & 1);
    return v;
  };
  const outBits: number[] = [];
  const write = (v: number, n: number): void => {
    for (let i = n - 1; i >= 0; i--) outBits.push(Math.floor(v / 2 ** i) & 1);
  };
  const align = (): void => {
    bit = (bit + 7) & ~7;
    while (outBits.length % 8) outBits.push(0);
  };
  const point = (): void => {
    write(read(bitsCoord), bitsCoord);
    write(read(bitsCoord), bitsCoord);
  };
  const color = (): void => {
    const comps: number[] = [];
    for (let k = 0; k < compCount; k++) {
      const raw = read(bitsComp);
      comps.push(decode[4 + k * 2] + ((decode[5 + k * 2] - decode[4 + k * 2]) * raw) / (2 ** bitsComp - 1));
    }
    const values = recolor(fn ? fn(comps) : comps);
    for (let k = 0; k < outputs; k++) write(Math.round(Math.max(0, Math.min(1, values[k] ?? 0)) * 255), 8);
  };
  const coordinates = bitsCoord * 2;
  if (kind === 4) {
    while (bit + bitsFlag + coordinates + bitsComp * compCount <= total) {
      write(read(bitsFlag), bitsFlag);
      point();
      color();
      align();
    }
  } else if (kind === 5) {
    while (bit + coordinates + bitsComp * compCount <= total) {
      point();
      color();
      align();
    }
  } else if (kind === 6 || kind === 7) {
    const points = kind === 6 ? 12 : 16;
    while (bit + bitsFlag <= total) {
      const flag = read(bitsFlag);
      const pts = flag === 0 ? points : points - 4;
      const colors = flag === 0 ? 4 : 2;
      if (bit + pts * coordinates + colors * bitsComp * compCount > total) break;
      write(flag, bitsFlag);
      for (let i = 0; i < pts; i++) point();
      for (let i = 0; i < colors; i++) color();
      align();
    }
  } else return null;
  while (outBits.length % 8) outBits.push(0);
  const bytes = new Uint8Array(outBits.length / 8);
  for (let i = 0; i < bytes.length; i++) {
    let v = 0;
    for (let b = 0; b < 8; b++) v = v * 2 + outBits[i * 8 + b];
    bytes[i] = v;
  }
  return { bytes, decode: [decode[0], decode[1], decode[2], decode[3], ...new Array(outputs).fill([0, 1]).flat()] };
}

export interface PlatePages {
  bytes: Uint8Array;
  /** The page each ink's plate is on, in the file made. */
  plates: Array<{ name: string; kind: 'process' | 'spot'; page: number; alternate?: [number, number, number] }>;
  notes: string[];
}

/**
 * Adds a page to a document for each ink a page uses, and draws that page's plate on it. They are for a renderer to draw:
 * comments do not go on them, since they are not part of what is printed unless flattened into the page.
 */
export function addPlatePages(doc: PdfDocument, pageIndex: number, inks: Array<{ name: string; kind: 'process' | 'spot'; alternate?: [number, number, number] }>): Omit<PlatePages, 'bytes'> {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const resources = doc.dictOf(tree.inherited(page, 'Resources')) ?? new PdfDict();
  const ops = parseContentStream(tree.contentBytes(page));
  const notes = new Set<string>();
  const known = new Map(inks.map((i) => [i.name, i]));
  const plates: PlatePages['plates'] = [];
  const queue = [...inks];
  const seenSpots = new Map<string, [number, number, number]>();
  const write = (ink: { name: string; kind: 'process' | 'spot'; alternate?: [number, number, number] }): void => {
    const writer = new PlateWriter(doc, ink.name);
    const r = writer.rewrite(ops, resources);
    const crop = tree.cropBox(page);
    const made = tree.addPage([crop.x1 - crop.x0, crop.y1 - crop.y0]);
    for (const key of ['MediaBox', 'CropBox', 'Rotate'] as const) {
      const v = tree.inherited(page, key);
      if (v !== undefined) made.dict.set(key, v);
    }
    made.dict.set('Resources', r.resources);
    tree.setContentBytes(made.dict, serializeContent(r.ops));
    const group = doc.dictOf(page.get('Group'));
    if (group) {
      const copy = group.clone();
      if (copy.has('CS')) copy.set('CS', N('DeviceGray'));
      made.dict.set('Group', copy);
    }
    plates.push({ ...ink, page: tree.count - 1 });
    for (const note of writer.notes) notes.add(note);
    for (const [spot, look] of writer.seen) seenSpots.set(spot, look);
  };
  while (queue.length) write(queue.shift()!);
  // Spots that only a pattern or a form spoke of come to light on the way.
  for (const [spot, alternate] of seenSpots) {
    if (!known.has(spot)) {
      const ink = { name: spot, kind: 'spot' as const, alternate };
      known.set(spot, ink);
      write(ink);
    }
  }
  return { plates, notes: [...notes] };
}

/** Replaces a page's drawing with one plate of it, for a renderer to show. */
export function drawPlateOnPage(doc: PdfDocument, pageIndex: number, ink: string): void {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const resources = doc.dictOf(tree.inherited(page, 'Resources')) ?? new PdfDict();
  const r = new PlateWriter(doc, ink).rewrite(parseContentStream(tree.contentBytes(page)), resources);
  page.set('Resources', r.resources);
  tree.setContentBytes(page, serializeContent(r.ops));
}

export interface PlateRaster {
  name: string;
  kind: 'process' | 'spot';
  alternate?: [number, number, number];
  /** One byte a pixel: how much ink, from none at 0 to full at 255. */
  data: Uint8Array;
}

/** What the plates print as together: the page with overprinting showing, or with only some of its inks. */
export function compositePlates(width: number, height: number, plates: PlateRaster[]): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  const process = PROCESS_INKS.map((p) => plates.find((x) => x.name === p)?.data ?? null);
  const spots = plates.filter((p) => p.kind === 'spot' && !PROCESS_INKS.includes(p.name));
  const memo = new Map<number, [number, number, number]>();
  for (let i = 0; i < width * height; i++) {
    const c = process[0]?.[i] ?? 0;
    const m = process[1]?.[i] ?? 0;
    const y = process[2]?.[i] ?? 0;
    const k = process[3]?.[i] ?? 0;
    const key = (c << 24) + (m << 16) + (y << 8) + k;
    let rgb = memo.get(key);
    if (!rgb) {
      rgb = cmykToRgb(c / 255, m / 255, y / 255, k / 255);
      if (memo.size < 300000) memo.set(key, rgb);
    }
    let r = rgb[0];
    let g = rgb[1];
    let b = rgb[2];
    for (const spot of spots) {
      const a = spot.data[i] / 255;
      if (!a) continue;
      const alt = spot.alternate ?? [0.5, 0.5, 0.5];
      r *= 1 - a * (1 - alt[0]);
      g *= 1 - a * (1 - alt[1]);
      b *= 1 - a * (1 - alt[2]);
    }
    out[i * 4] = Math.round(r * 255);
    out[i * 4 + 1] = Math.round(g * 255);
    out[i * 4 + 2] = Math.round(b * 255);
    out[i * 4 + 3] = 255;
  }
  return out;
}
