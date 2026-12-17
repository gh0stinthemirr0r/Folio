import { XmlNode, escapeXml, localName, parseXml, xmlDescend } from './xml';
import { formatNumber as fmtNumber } from './objects';
import { PdfDocument } from './document';
import { ColorSpaceInfo, DEVICE_SPACES, initialColor, parseColorSpace, rgbToCmyk } from './content/color';
import { ContentOp, op, parseContentStream, serializeContent } from './content/parser';
import { analyzePage } from './content/interpreter';
import { Rect } from './geometry';
import { N, PdfDict, PdfObject, PdfRef, PdfStream, Str, formatNumber as fmt, isName, isRef as isRefObject, isStream } from './objects';
import { newStream } from './filters';
import { pagesOf } from './pages';
import { saveDocument } from './writer';
import { PageRewriter } from './edit/rewrite';
import { decodeImageStream, imageXObjectFromFile, rawImageSamples, writeImagePixels } from './images/xobject';
import { IccProfile, RenderingIntent, iccDeviceLink, iccTransform, labToXyz } from './color/icc';
import { grayIccProfile, srgbIccProfile } from './preflight/icc';
import { OptimizeOptions, optimizeDocument } from './optimize';
import { expandInlineDict, recolorShading } from './print/plates';
import { encodePng } from './images/codecs';
import { OcrWord, addOcrTextLayer } from './ocr';
import { extractPageText } from './text/extract';
import { addFontResource } from './edit/stamping';
import { fontsOf } from './fonts/embed';
import { drawPlateOnPage } from './print/plates';
import type { TrapSettings } from './print/trap';

// ------------------------------------------------------------------ color rewriting

export interface ColorTarget {
  fill: (space: ColorSpaceInfo, comps: number[]) => ContentOp;
  stroke: (space: ColorSpaceInfo, comps: number[]) => ContentOp;
}

type ColorMapper = (space: ColorSpaceInfo, comps: number[], stroke: boolean) => ContentOp | null;
type ShadingMapper = (shading: PdfObject, res: PdfDict) => PdfRef | null;

/**
 * Walks a content stream replacing every color operator through the mapper, tracking color spaces
 * across q/Q. Form XObjects are rewritten recursively and shared forms are copied.
 */
function rewriteOps(doc: PdfDocument, ops: ContentOp[], resources: PdfDict, map: ColorMapper, imageMap: ((s: PdfStream, res: PdfDict) => PdfStream | null) | null, seen: Map<PdfStream, PdfStream>, shadingMap: ShadingMapper | null = null, patterns: Map<string, PdfRef> = new Map()): { ops: ContentOp[]; resources: PdfDict } {
  const out: ContentOp[] = [];
  let fillCS: ColorSpaceInfo = DEVICE_SPACES.gray;
  let strokeCS: ColorSpaceInfo = DEVICE_SPACES.gray;
  const stack: Array<[ColorSpaceInfo, ColorSpaceInfo]> = [];
  let res = resources;
  let xoCopy: PdfDict | null = null;
  // Resources are copied before they change, since others may share them.
  const own = (part: 'Shading' | 'Pattern' | 'ColorSpace'): PdfDict => {
    const copy = doc.dictOf(res.get(part))?.clone() ?? new PdfDict();
    res = res.clone();
    res.set(part, copy);
    return copy;
  };
  const inlineCount = { n: 0 };
  const emit = (space: ColorSpaceInfo, comps: number[], stroke: boolean, original: ContentOp[]): void => {
    const m = map(space, comps, stroke);
    if (m) out.push(m);
    else out.push(...original);
  };
  for (const o of ops) {
    switch (o.op) {
      case 'q':
        stack.push([fillCS, strokeCS]);
        out.push(o);
        break;
      case 'Q': {
        const s = stack.pop();
        if (s) [fillCS, strokeCS] = s;
        out.push(o);
        break;
      }
      case 'g':
        fillCS = DEVICE_SPACES.gray;
        emit(fillCS, [o.args[0] as number], false, [o]);
        break;
      case 'G':
        strokeCS = DEVICE_SPACES.gray;
        emit(strokeCS, [o.args[0] as number], true, [o]);
        break;
      case 'rg':
        fillCS = DEVICE_SPACES.rgb;
        emit(fillCS, o.args as number[], false, [o]);
        break;
      case 'RG':
        strokeCS = DEVICE_SPACES.rgb;
        emit(strokeCS, o.args as number[], true, [o]);
        break;
      case 'k':
        fillCS = DEVICE_SPACES.cmyk;
        emit(fillCS, o.args as number[], false, [o]);
        break;
      case 'K':
        strokeCS = DEVICE_SPACES.cmyk;
        emit(strokeCS, o.args as number[], true, [o]);
        break;
      case 'cs':
      case 'CS': {
        const isStroke = o.op === 'CS';
        const cs = parseColorSpace(doc, o.args[0], res);
        if (isStroke) strokeCS = cs;
        else fillCS = cs;
        // Setting the space selects its initial color, which must be mapped as well.
        if (cs.family === 'Pattern') out.push(o);
        else emit(cs, initialColor(cs), isStroke, [o]);
        break;
      }
      case 'sc':
      case 'scn':
      case 'SC':
      case 'SCN': {
        const isStroke = o.op === 'SC' || o.op === 'SCN';
        const cs = isStroke ? strokeCS : fillCS;
        if (cs.family === 'Pattern' || o.args.some((x) => isName(x))) {
          const name = o.args[o.args.length - 1];
          if (shadingMap && isName(name)) {
            const made = newPattern(name.name);
            if (made) own('Pattern').set(name.name, made);
            // A pattern that takes its color when used has that color in a space of its own.
            const tint = o.args.filter((x) => typeof x === 'number') as number[];
            const under = tint.length && cs.base ? map(cs.base, tint, isStroke) : null;
            const space = under ? { k: 'DeviceCMYK', K: 'DeviceCMYK', rg: 'DeviceRGB', RG: 'DeviceRGB', g: 'DeviceGray', G: 'DeviceGray' }[under.op] : undefined;
            if (under && space) {
              const key = `FolioPattern${space}`;
              own('ColorSpace').set(key, [N('Pattern'), N(space)]);
              out.push({ op: isStroke ? 'CS' : 'cs', args: [N(key)] }, { op: o.op, args: [...under.args, name] });
              break;
            }
          }
          out.push(o);
          break;
        }
        emit(cs, o.args.filter((x) => typeof x === 'number') as number[], isStroke, [o]);
        break;
      }
      case 'Do': {
        const name = isName(o.args[0]) ? o.args[0].name : '';
        const xo = doc.dictOf(res.get('XObject'));
        const target = xo ? doc.resolve(xo.get(name)) : undefined;
        if (!isStream(target)) {
          out.push(o);
          break;
        }
        const sub = doc.nameOf(target.dict.get('Subtype'));
        let replacement: PdfStream | null = null;
        if (seen.has(target)) replacement = seen.get(target)!;
        else if (sub === 'Form') {
          const formRes = doc.dictOf(target.dict.get('Resources')) ?? res;
          const r = rewriteOps(doc, parseContentStream(doc.streamData(target)), formRes, map, imageMap, seen, shadingMap, patterns);
          const d = target.dict.clone();
          d.delete('Filter');
          d.delete('DecodeParms');
          d.set('Resources', r.resources);
          replacement = newStream(serializeContent(r.ops), d);
          seen.set(target, replacement);
        } else if (sub === 'Image' && imageMap) {
          replacement = imageMap(target, res);
          if (replacement) seen.set(target, replacement);
        }
        if (replacement) {
          if (!xoCopy) {
            xoCopy = (xo as PdfDict).clone();
            res = res.clone();
            res.set('XObject', xoCopy);
          }
          xoCopy.set(name, doc.alloc(replacement));
        }
        out.push(o);
        break;
      }
      case 'sh': {
        const name = isName(o.args[0]) ? o.args[0].name : '';
        const shading = doc.dictOf(res.get('Shading'))?.get(name);
        const made = shading !== undefined && shadingMap ? shadingMap(shading, res) : null;
        if (made) own('Shading').set(name, made);
        out.push(o);
        break;
      }
      default:
        if (o.inline && imageMap) {
          const image = new PdfStream(expandInlineDict(o.inline.dict), o.inline.data);
          const replacement = doc.resolve(image.dict.get('ImageMask')) === true ? null : imageMap(image, res);
          if (replacement) {
            if (!xoCopy) {
              xoCopy = doc.dictOf(res.get('XObject'))?.clone() ?? new PdfDict();
              res = res.clone();
              res.set('XObject', xoCopy);
            }
            const name = `FolioInline${xoCopy.keys().length}_${inlineCount.n++}`;
            replacement.dict.set('Type', N('XObject'));
            replacement.dict.set('Subtype', N('Image'));
            xoCopy.set(name, doc.alloc(replacement));
            out.push({ op: 'Do', args: [N(name)] });
            break;
          }
        }
        out.push(o);
    }
  }
  return { ops: out, resources: res };

  function newPattern(name: string): PdfRef | null {
    const value = doc.dictOf(res.get('Pattern'))?.get(name);
    const target = doc.resolve(value);
    const dict = isStream(target) ? target.dict : doc.dictOf(target);
    if (!dict) return null;
    const key = String(isRefObject(value) ? value.num : name);
    const known = patterns.get(key);
    if (known) return known;
    let made: PdfRef | null = null;
    if (doc.numberOf(dict.get('PatternType'), 1) === 2) {
      const shading = shadingMap!(dict.get('Shading') as PdfObject, res);
      if (shading) {
        const copy = dict.clone();
        copy.set('Shading', shading);
        made = doc.alloc(copy);
      }
    } else if (isStream(target)) {
      const inner = doc.dictOf(dict.get('Resources')) ?? res;
      const r = rewriteOps(doc, parseContentStream(doc.streamData(target)), inner, map, imageMap, seen, shadingMap, patterns);
      const copy = dict.clone();
      copy.delete('Filter');
      copy.delete('DecodeParms');
      copy.set('Resources', r.resources);
      made = doc.alloc(newStream(serializeContent(r.ops), copy));
    }
    if (made) patterns.set(key, made);
    return made;
  }
}

function rewritePageColors(doc: PdfDocument, pageIndex: number, map: ColorMapper, imageMap: ((s: PdfStream, res: PdfDict) => PdfStream | null) | null, shadingMap: ShadingMapper | null = null): void {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const res = doc.dictOf(tree.inherited(page, 'Resources')) ?? new PdfDict();
  const ops = parseContentStream(tree.contentBytes(page));
  const r = rewriteOps(doc, ops, res, map, imageMap, new Map(), shadingMap);
  page.set('Resources', r.resources);
  tree.setContentBytes(page, serializeContent(r.ops));
}

export interface ConvertColorsOptions {
  target: 'DeviceCMYK' | 'DeviceRGB' | 'DeviceGray';
  pages?: number[];
  /** Leave Separation and DeviceN inks alone (true by default for CMYK targets). */
  preserveSpots?: boolean;
  /** Also convert raster images. */
  images?: boolean;
  /** Keeps 100% K text as pure black, a press requirement. */
  preserveBlack?: boolean;
  /** An ICC profile to convert to. Without one, conversions are simple device approximations. */
  profile?: Uint8Array;
  intent?: RenderingIntent;
  blackPointCompensation?: boolean;
  /** Profiles for device colors in the file, which have none of their own. sRGB and gamma 2.2 otherwise. */
  assumeRgb?: Uint8Array;
  assumeCmyk?: Uint8Array;
  assumeGray?: Uint8Array;
  /** Records the profile as what the file is meant for. */
  outputIntent?: boolean;
}

const TARGET_COMPONENTS = { DeviceGray: 1, DeviceRGB: 3, DeviceCMYK: 4 };

/** Conversions through a real profile, from whichever one each color in the document has. */
class ProfileConversion {
  readonly target: IccProfile;
  private readonly sRgb = new IccProfile(srgbIccProfile());
  private readonly profiles = new Map<unknown, IccProfile | null>();
  private readonly colors = new Map<IccProfile, (c: number[]) => number[]>();
  private readonly links = new Map<IccProfile, (c: number[]) => number[]>();
  private readonly settings: { intent: RenderingIntent; blackPointCompensation?: boolean };

  constructor(
    private readonly doc: PdfDocument,
    private readonly o: ConvertColorsOptions,
  ) {
    this.target = new IccProfile(o.profile!);
    if (this.target.components !== TARGET_COMPONENTS[o.target]) throw new Error(`Converting to ${o.target} needs a profile for it, and this one is for ${this.target.colorSpace.trim()}`);
    if (!this.target.canBeDestination) throw new Error('That profile can only be converted from, not to');
    this.settings = { intent: o.intent ?? 'relative', blackPointCompensation: o.blackPointCompensation };
  }

  private device(key: string, make: () => Uint8Array | undefined): IccProfile | null {
    if (!this.profiles.has(key)) {
      const bytes = make();
      this.profiles.set(key, bytes ? new IccProfile(bytes) : null);
    }
    return this.profiles.get(key)!;
  }

  /** The profile for a color space, or nothing for spaces that go through RGB. */
  sourceFor(space: ColorSpaceInfo): IccProfile | null {
    switch (space.family) {
      case 'ICCBased': {
        if (this.profiles.has(space.iccRef)) return this.profiles.get(space.iccRef)!;
        let found: IccProfile | null = null;
        try {
          const stream = this.doc.resolve(space.iccRef);
          if (isStream(stream)) found = new IccProfile(this.doc.streamData(stream));
        } catch {
          found = null;
        }
        if (found && found.components !== space.components) found = null;
        // A damaged profile leaves what the file gives as its alternate.
        found ??= space.components === 4 ? this.device('cmyk', () => this.o.assumeCmyk) : space.components === 1 ? this.device('gray', () => this.o.assumeGray ?? grayIccProfile()) : this.device('rgb', () => this.o.assumeRgb ?? srgbIccProfile());
        this.profiles.set(space.iccRef, found);
        return found;
      }
      case 'DeviceRGB':
        return this.device('rgb', () => this.o.assumeRgb ?? srgbIccProfile());
      case 'DeviceGray':
        return this.device('gray', () => this.o.assumeGray ?? grayIccProfile());
      case 'DeviceCMYK':
        return this.device('cmyk', () => this.o.assumeCmyk);
      default:
        return null;
    }
  }

  private colorThrough(source: IccProfile): (c: number[]) => number[] {
    let f = this.colors.get(source);
    if (!f) {
      f = iccTransform(source, this.target, this.settings);
      this.colors.set(source, f);
    }
    return f;
  }

  linkFrom(source: IccProfile): (c: number[]) => number[] {
    let f = this.links.get(source);
    if (!f) {
      f = iccDeviceLink(source, this.target, this.settings);
      this.links.set(source, f);
    }
    return f;
  }

  get fallback(): IccProfile {
    return this.sRgb;
  }

  /** The color in the target's values. */
  convert(space: ColorSpaceInfo, comps: number[]): number[] {
    if (space.family === 'Lab') return this.target.fromXyz(labToXyz(comps as [number, number, number]), this.settings.intent);
    const source = this.sourceFor(space);
    if (source) return this.colorThrough(source)(comps);
    return this.colorThrough(this.sRgb)(space.toRgb(comps));
  }

  recordOutputIntent(): void {
    const name = this.target.description || 'Custom';
    this.doc.catalog.set('OutputIntents', [new PdfDict({
      Type: N('OutputIntent'),
      S: N('GTS_PDFX'),
      OutputConditionIdentifier: Str(name),
      Info: Str(name),
      DestOutputProfile: this.doc.alloc(newStream(this.o.profile!, new PdfDict({ N: this.target.components }))),
    })]);
  }
}

/**
 * Gives spot inks an alternate in CMYK where theirs is anything else, for a standard that wants nothing but press colors. An
 * ink stays the ink it is, and only what it looks like where it cannot be printed changes hands. Returns how many changed.
 */
export function cmykAlternates(doc: PdfDocument): number {
  const tree = pagesOf(doc);
  const seen = new Set<PdfDict | PdfStream>();
  let changed = 0;
  const done = new Map<unknown, PdfObject>();
  const fix = (value: PdfObject | undefined, res: PdfDict): PdfObject | null => {
    const array = doc.resolve(value);
    if (!Array.isArray(array)) return null;
    const family = doc.nameOf(array[0]);
    if (family === 'Indexed') {
      const base = fix(array[1], res);
      return base ? [array[0], base, array[2], array[3]] : null;
    }
    if (family !== 'Separation' && family !== 'DeviceN') return null;
    const known = done.get(array);
    if (known) return known;
    const space = parseColorSpace(doc, array, res);
    const alternate = doc.nameOf(array[2]);
    if (alternate === 'DeviceCMYK' || alternate === 'DeviceGray') return null;
    const inputs = space.components || 1;
    // Beyond three inks a grid gets too big to be worth carrying, and the rules say so instead.
    if (inputs > 3) return null;
    const size = inputs === 1 ? 256 : inputs === 2 ? 33 : 17;
    const count = size ** inputs;
    const samples = new Uint8Array(count * 4);
    for (let i = 0; i < count; i++) {
      const comps: number[] = [];
      let rest = i;
      for (let k = 0; k < inputs; k++) {
        comps.push((rest % size) / (size - 1));
        rest = Math.floor(rest / size);
      }
      const rgb = space.toRgb(comps);
      rgbToCmyk(rgb[0], rgb[1], rgb[2]).forEach((v, k) => {
        samples[i * 4 + k] = Math.round(Math.max(0, Math.min(1, v)) * 255);
      });
    }
    const tint = doc.alloc(new PdfStream(new PdfDict({ FunctionType: 0, Domain: new Array(inputs).fill([0, 1]).flat(), Range: [0, 1, 0, 1, 0, 1, 0, 1], Size: new Array(inputs).fill(size), BitsPerSample: 8 }), samples));
    const made: PdfObject = [array[0], array[1], N('DeviceCMYK'), tint, ...array.slice(4)];
    done.set(array, made);
    changed++;
    return made;
  };
  const visit = (res: PdfDict | undefined): void => {
    if (!res || seen.has(res)) return;
    seen.add(res);
    const spaces = doc.dictOf(res.get('ColorSpace'));
    for (const k of spaces?.keys() ?? []) {
      const made = fix(spaces!.get(k), res);
      if (made) spaces!.set(k, made);
    }
    const xobjects = doc.dictOf(res.get('XObject'));
    for (const k of xobjects?.keys() ?? []) {
      const s = doc.resolve(xobjects!.get(k));
      if (!isStream(s) || seen.has(s)) continue;
      seen.add(s);
      const made = s.dict.has('ColorSpace') ? fix(s.dict.get('ColorSpace'), res) : null;
      if (made) s.dict.set('ColorSpace', made);
      visit(doc.dictOf(s.dict.get('Resources')));
    }
    const patterns = doc.dictOf(res.get('Pattern'));
    for (const k of patterns?.keys() ?? []) {
      const s = doc.resolve(patterns!.get(k));
      if (isStream(s)) visit(doc.dictOf(s.dict.get('Resources')));
    }
  };
  for (const p of tree.list()) visit(doc.dictOf(tree.inherited(p.dict, 'Resources')));
  return changed;
}

/** Print Production: Convert Colors. With a profile these are true ICC conversions, and device approximations otherwise. */
export function convertColors(doc: PdfDocument, o: ConvertColorsOptions): { colorsChanged: number; imagesChanged: number; imagesSkipped: number } {
  const tree = pagesOf(doc);
  const pages = o.pages ?? tree.list().map((_, i) => i);
  const stats = { colorsChanged: 0, imagesChanged: 0, imagesSkipped: 0 };
  const preserveSpots = o.preserveSpots ?? o.target === 'DeviceCMYK';
  const profiled = o.profile ? new ProfileConversion(doc, o) : null;
  const write = (values: number[], stroke: boolean): ContentOp => (values.length === 4 ? op(stroke ? 'K' : 'k', values[0], values[1], values[2], values[3]) : values.length === 3 ? op(stroke ? 'RG' : 'rg', values[0], values[1], values[2]) : op(stroke ? 'G' : 'g', values[0]));
  const map: ColorMapper = (space, comps, stroke) => {
    // Colors already in the target's own space have nothing to go by unless a profile for them was given.
    if (space.family === o.target && (!profiled || !profiled.sourceFor(space) || (o.target === 'DeviceCMYK' && !o.assumeCmyk))) return null;
    if (preserveSpots && (space.family === 'Separation' || space.family === 'DeviceN')) return null;
    if (o.target === 'DeviceCMYK' && o.preserveBlack && ((space.family === 'DeviceGray' && comps[0] === 0) || (!!profiled && space.family === 'DeviceRGB' && comps.every((v) => v === 0)))) {
      stats.colorsChanged++;
      return op(stroke ? 'K' : 'k', 0, 0, 0, 1);
    }
    if (profiled) {
      stats.colorsChanged++;
      return write(profiled.convert(space, comps), stroke);
    }
    const rgb = space.toRgb(comps);
    stats.colorsChanged++;
    switch (o.target) {
      case 'DeviceRGB':
        return op(stroke ? 'RG' : 'rg', rgb[0], rgb[1], rgb[2]);
      case 'DeviceGray':
        return op(stroke ? 'G' : 'g', 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]);
      default: {
        const c = rgbToCmyk(rgb[0], rgb[1], rgb[2]);
        return op(stroke ? 'K' : 'k', c[0], c[1], c[2], c[3]);
      }
    }
  };
  const imageMap = o.images === false ? null : (s: PdfStream, res: PdfDict): PdfStream | null => {
    const cs = parseColorSpace(doc, s.dict.get('ColorSpace'), res);
    if (doc.resolve(s.dict.get('ImageMask')) === true) return null;
    if (profiled) {
      if (cs.family === o.target && (o.target !== 'DeviceRGB' && o.target !== 'DeviceGray') && !o.assumeCmyk) return null;
      const out = profiledImage(doc, s, res, cs, profiled, o.target);
      if (out) stats.imagesChanged++;
      else stats.imagesSkipped++;
      return out;
    }
    if (cs.family === o.target) return null;
    if (o.target === 'DeviceCMYK') {
      // CMYK images need a true profile conversion to look right, which this path does not attempt.
      stats.imagesSkipped++;
      return null;
    }
    const dec = decodeImageStream(doc, s.dict, s.raw, res);
    if (!dec) {
      stats.imagesSkipped++;
      return null;
    }
    const out = new PdfStream(s.dict.clone(), new Uint8Array(0));
    writeImagePixels(doc, out, dec.rgba, dec.width, dec.height, { gray: o.target === 'DeviceGray' });
    stats.imagesChanged++;
    return out;
  };
  // Gradients go by their colors along the way, so those are what change.
  const known = new Map<unknown, PdfRef>();
  const shadingMap: ShadingMapper = (shading, res) => {
    const dict = doc.dictOf(doc.resolve(shading) instanceof PdfStream ? (doc.resolve(shading) as PdfStream).dict : shading);
    if (!dict) return null;
    const from = parseColorSpace(doc, dict.get('ColorSpace'), res);
    if (from.family === o.target || (preserveSpots && (from.family === 'Separation' || from.family === 'DeviceN'))) return null;
    const made = known.get(dict) ?? recolorShading(doc, shading, res, o.target, (space, comps) => {
      if (profiled) return profiled.convert(space, comps);
      const rgb = space.toRgb(comps);
      if (o.target === 'DeviceRGB') return rgb;
      if (o.target === 'DeviceGray') return [0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]];
      return rgbToCmyk(rgb[0], rgb[1], rgb[2]);
    });
    if (made) {
      known.set(dict, made);
      stats.colorsChanged++;
    }
    return made;
  };
  for (const i of pages) rewritePageColors(doc, i, map, imageMap, shadingMap);
  if (profiled && o.outputIntent) profiled.recordOutputIntent();
  return stats;
}

/** A picture's samples through a profile, as a new stream of eight bits per component in the target's space. */
function profiledImage(doc: PdfDocument, s: PdfStream, res: PdfDict, cs: ColorSpaceInfo, conversion: ProfileConversion, target: ConvertColorsOptions['target']): PdfStream | null {
  const outputs = TARGET_COMPONENTS[target];
  const direct = ['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'ICCBased'].includes(cs.family) ? conversion.sourceFor(cs) : null;
  const raw = direct ? rawImageSamples(doc, s.dict, s.raw, res) : null;
  let width: number;
  let height: number;
  let samples: Uint8Array;
  if (raw && direct && raw.components === direct.components) {
    ({ width, height } = raw);
    const n = direct.components;
    const link = conversion.linkFrom(direct);
    samples = new Uint8Array(width * height * outputs);
    const v = new Array<number>(n);
    let last = -1;
    let result: number[] = [];
    for (let i = 0, at = 0; i < width * height; i++) {
      let key = 0;
      for (let c = 0; c < n; c++) {
        const sample = raw.data[i * n + c];
        key = key * 256 + sample;
        v[c] = (raw.inverted ? 255 - sample : sample) / 255;
      }
      // Pictures have long runs of one color, which need not be worked out again.
      if (key !== last) {
        result = link(v);
        last = key;
      }
      for (let c = 0; c < outputs; c++) samples[at++] = Math.round(result[c] * 255);
    }
  } else {
    // Palettes, odd bit depths and the like are read through their own color space.
    const decoded = decodeImageStream(doc, s.dict, s.raw, res);
    if (!decoded) return null;
    ({ width, height } = decoded);
    const link = conversion.linkFrom(conversion.fallback);
    samples = new Uint8Array(width * height * outputs);
    for (let i = 0, at = 0; i < width * height; i++) {
      const result = link([decoded.rgba[i * 4] / 255, decoded.rgba[i * 4 + 1] / 255, decoded.rgba[i * 4 + 2] / 255]);
      for (let c = 0; c < outputs; c++) samples[at++] = Math.round(result[c] * 255);
    }
  }
  const dict = s.dict.clone();
  dict.delete('Filter');
  dict.delete('DecodeParms');
  dict.delete('Decode');
  dict.set('ColorSpace', N(target));
  dict.set('BitsPerComponent', 8);
  return newStream(samples, dict);
}

// ------------------------------------------------------------------ inks and separations

export interface InkInfo {
  name: string;
  kind: 'process' | 'spot';
  alternate?: [number, number, number];
}

const PROCESS = ['Cyan', 'Magenta', 'Yellow', 'Black'];

/** Every ink a page needs: process plates plus spot colors. */
export function listInks(doc: PdfDocument, pageIndex?: number): InkInfo[] {
  const tree = pagesOf(doc);
  const pages = pageIndex !== undefined ? [pageIndex] : tree.list().map((_, i) => i);
  const process = new Set<string>();
  const spots = new Map<string, InkInfo>();
  const note = (cs: ColorSpaceInfo, comps?: number[]): void => {
    if (cs.family === 'Separation' || cs.family === 'DeviceN') {
      for (const name of cs.colorants ?? []) {
        if (name === 'None' || name === 'All') continue;
        if (PROCESS.includes(name)) process.add(name);
        else if (!spots.has(name)) {
          const sample = new Array(cs.components).fill(0);
          sample[cs.colorants!.indexOf(name)] = 1;
          spots.set(name, { name, kind: 'spot', alternate: cs.toRgb(sample) });
        }
      }
    } else if (cs.family === 'DeviceCMYK' || (cs.family === 'ICCBased' && cs.components === 4)) {
      const c = comps ?? [1, 1, 1, 1];
      PROCESS.forEach((p, i) => {
        if ((c[i] ?? 0) > 0) process.add(p);
      });
    } else if (cs.family === 'Pattern') {
      /* Patterns paint their own colors, which their own stream declares. */
    } else if (cs.family === 'DeviceGray' || cs.family === 'CalGray') process.add('Black');
    else if (cs.family === 'Indexed' && cs.base) note(cs.base);
    else PROCESS.forEach((p) => process.add(p));
  };
  for (const i of pages) {
    const c = analyzePage(doc, tree.page(i).dict);
    for (const t of c.texts) if (t.renderMode !== 3) note(t.fill.space, t.fill.comps);
    for (const p of c.paths) {
      if (p.fill) note(p.fillColor.space, p.fillColor.comps);
      if (p.stroke) note(p.strokeColor.space, p.strokeColor.comps);
    }
    for (const im of c.images) {
      const d = im.stream?.dict ?? im.inline?.dict;
      const v = d?.get('ColorSpace');
      if (v !== undefined) note(parseColorSpace(doc, v, im.scope.resources));
      else if (im.isMask) note(im.state.fill.space, im.state.fill.comps);
    }
    for (const it of c.items) {
      if (it.kind !== 'shading') continue;
      const name = isName(it.scope.ops[it.opIndex]?.args[0]) ? (it.scope.ops[it.opIndex].args[0] as { name: string }).name : '';
      const shading = doc.dictOf(doc.dictOf(it.scope.resources.get('Shading'))?.get(name));
      if (shading) note(parseColorSpace(doc, shading.get('ColorSpace'), it.scope.resources));
    }
  }
  return [...PROCESS.filter((p) => process.has(p)).map((name): InkInfo => ({ name, kind: 'process' })), ...spots.values()];
}

/**
 * Output Preview: a copy of a page showing one plate as grayscale (black is full ink), so the
 * standard renderer can show a separation.
 */
export function separationPreview(src: Uint8Array, pageIndex: number, ink: string, password?: string): Uint8Array {
  const doc = PdfDocument.load(src, { password });
  drawPlateOnPage(doc, pageIndex, ink);
  return saveDocument(doc);
}

/** Converts spot inks to process, or merges one spot into another via aliasing, at the content level. */
export function convertSpotsToProcess(doc: PdfDocument, aliases: Record<string, string> = {}): number {
  let n = 0;
  const tree = pagesOf(doc);
  const map: ColorMapper = (space, comps, stroke) => {
    if (space.family !== 'Separation' && space.family !== 'DeviceN') return null;
    n++;
    const alias = space.colorants?.length === 1 ? aliases[space.colorants[0]] : undefined;
    if (alias && PROCESS.includes(alias)) {
      const c = [0, 0, 0, 0];
      c[PROCESS.indexOf(alias)] = comps[0] ?? 0;
      return op(stroke ? 'K' : 'k', c[0], c[1], c[2], c[3]);
    }
    const rgb = space.toRgb(comps);
    const c = rgbToCmyk(rgb[0], rgb[1], rgb[2]);
    return op(stroke ? 'K' : 'k', c[0], c[1], c[2], c[3]);
  };
  tree.list().forEach((_, i) => rewritePageColors(doc, i, map, null));
  return n;
}

// ------------------------------------------------------------------ hairlines, trapping

export function fixHairlines(doc: PdfDocument, o: { threshold?: number; replaceWith?: number; pages?: number[] } = {}): number {
  const threshold = o.threshold ?? 0.25;
  const width = o.replaceWith ?? 0.5;
  const tree = pagesOf(doc);
  let count = 0;
  for (const i of o.pages ?? tree.list().map((_, k) => k)) {
    const page = tree.page(i).dict;
    const content = analyzePage(doc, page);
    const rw = new PageRewriter(doc, page);
    for (const p of content.paths) {
      if (!p.stroke || p.pageLineWidth >= threshold) continue;
      const scale = Math.sqrt(Math.abs(p.state.ctm[0] * p.state.ctm[3] - p.state.ctm[1] * p.state.ctm[2])) || 1;
      const ops = p.scope.ops;
      // Scoped with q/Q so the wider stroke cannot leak into later paths. Paths that clip must stay unscoped.
      const clipping = ops.slice(p.startOp, p.opIndex + 1).some((x) => x.op === 'W' || x.op === 'W*');
      if (clipping) {
        rw.replaceOp(p.scope, p.startOp, [op('w', width / scale), ops[p.startOp]]);
        rw.replaceOp(p.scope, p.opIndex, [ops[p.opIndex], op('w', p.lineWidth)]);
      } else {
        rw.replaceOp(p.scope, p.startOp, [op('q'), op('w', width / scale), ops[p.startOp]]);
        rw.replaceOp(p.scope, p.opIndex, [ops[p.opIndex], op('Q')]);
      }
      count++;
    }
    rw.commit();
  }
  return count;
}

/** Marks the trapped state. Applying traps themselves happens on the RIP using these settings. */
export function setTrapped(doc: PdfDocument, state: 'True' | 'False' | 'Unknown'): void {
  doc.info.set('Trapped', N(state));
}

export type TrapPreset = TrapSettings;

export const DEFAULT_TRAP_PRESET: TrapPreset = { name: 'Default', defaultWidth: 0.25, blackWidth: 0.5, imageTrap: 'Neutral', join: 'Miter', end: 'Miter', stepLimit: 10, blackColorLimit: 100, blackDensityLimit: 1.6, slidingTrapLimit: 70, trapColorReduction: 100 };

// ------------------------------------------------------------------ printer marks

export interface PrinterMarkOptions {
  trimMarks?: boolean;
  bleedMarks?: boolean;
  registrationMarks?: boolean;
  colorBars?: boolean;
  pageInfo?: boolean;
  weight?: number;
  /** Distance of the marks from the trim box. */
  offset?: number;
  pages?: number[];
  style?: 'western' | 'japanese';
  bleed?: number;
}

/** Adds marks outside the trim area, growing the media box and using the Registration colorant so they print on all plates. */
export function addPrinterMarks(doc: PdfDocument, o: PrinterMarkOptions = {}): number {
  const tree = pagesOf(doc);
  const pages = o.pages ?? tree.list().map((_, i) => i);
  const offset = o.offset ?? 6;
  const len = 18;
  const margin = offset + len + 18 + (o.bleed ?? 0);
  const weight = o.weight ?? 0.25;
  const regCS = doc.alloc([N('Separation'), N('All'), N('DeviceCMYK'), doc.alloc(new PdfDict({ FunctionType: 2, Domain: [0, 1], N: 1, C0: [0, 0, 0, 0], C1: [1, 1, 1, 1] }))]);
  for (const i of pages) {
    const page = tree.page(i).dict;
    const trim = tree.box(page, 'TrimBox');
    const media = tree.mediaBox(page);
    const out: Rect = { x0: Math.min(media.x0, trim.x0 - margin), y0: Math.min(media.y0, trim.y0 - margin), x1: Math.max(media.x1, trim.x1 + margin), y1: Math.max(media.y1, trim.y1 + margin) };
    if (!page.has('TrimBox')) page.set('TrimBox', [trim.x0, trim.y0, trim.x1, trim.y1]);
    if (o.bleed) {
      page.set('BleedBox', [trim.x0 - o.bleed, trim.y0 - o.bleed, trim.x1 + o.bleed, trim.y1 + o.bleed]);
    }
    page.set('MediaBox', [out.x0, out.y0, out.x1, out.y1]);
    page.set('CropBox', [out.x0, out.y0, out.x1, out.y1]);
    const res = tree.resources(page);
    let csDict = doc.dictOf(res.get('ColorSpace'));
    if (!csDict) {
      csDict = new PdfDict();
      res.set('ColorSpace', csDict);
    } else {
      csDict = csDict.clone();
      res.set('ColorSpace', csDict);
    }
    csDict.set('FolioReg', regCS);
    let s = `q /FolioReg CS 1 SCN /FolioReg cs 1 scn ${fmt(weight)} w\n`;
    const line = (a: number, b: number, c: number, d: number): void => {
      s += `${fmt(a)} ${fmt(b)} m ${fmt(c)} ${fmt(d)} l S\n`;
    };
    const { x0, y0, x1, y1 } = trim;
    if (o.trimMarks !== false) {
      line(x0 - offset - len, y0, x0 - offset, y0);
      line(x0, y0 - offset - len, x0, y0 - offset);
      line(x1 + offset, y0, x1 + offset + len, y0);
      line(x1, y0 - offset - len, x1, y0 - offset);
      line(x0 - offset - len, y1, x0 - offset, y1);
      line(x0, y1 + offset, x0, y1 + offset + len);
      line(x1 + offset, y1, x1 + offset + len, y1);
      line(x1, y1 + offset, x1, y1 + offset + len);
    }
    if (o.bleedMarks && o.bleed) {
      const b = o.bleed;
      line(x0 - b, y0 - offset - len, x0 - b, y0 - offset - len / 2);
      line(x1 + b, y0 - offset - len, x1 + b, y0 - offset - len / 2);
      line(x0 - b, y1 + offset + len / 2, x0 - b, y1 + offset + len);
      line(x1 + b, y1 + offset + len / 2, x1 + b, y1 + offset + len);
    }
    if (o.registrationMarks) {
      const target = (cx: number, cy: number): void => {
        const r = 4;
        const k = r * 0.5523;
        s += `${fmt(cx - r)} ${fmt(cy)} m ${fmt(cx - r)} ${fmt(cy + k)} ${fmt(cx - k)} ${fmt(cy + r)} ${fmt(cx)} ${fmt(cy + r)} c ${fmt(cx + k)} ${fmt(cy + r)} ${fmt(cx + r)} ${fmt(cy + k)} ${fmt(cx + r)} ${fmt(cy)} c ${fmt(cx + r)} ${fmt(cy - k)} ${fmt(cx + k)} ${fmt(cy - r)} ${fmt(cx)} ${fmt(cy - r)} c ${fmt(cx - k)} ${fmt(cy - r)} ${fmt(cx - r)} ${fmt(cy - k)} ${fmt(cx - r)} ${fmt(cy)} c S\n`;
        line(cx - r - 3, cy, cx + r + 3, cy);
        line(cx, cy - r - 3, cx, cy + r + 3);
      };
      const mx = (x0 + x1) / 2;
      const my = (y0 + y1) / 2;
      target(mx, y1 + offset + len / 2);
      target(mx, y0 - offset - len / 2);
      target(x0 - offset - len / 2, my);
      target(x1 + offset + len / 2, my);
    }
    s += 'Q\n';
    if (o.colorBars) {
      const swatches: number[][] = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1], [1, 1, 0, 0], [0, 1, 1, 0], [1, 0, 1, 0], [0, 0, 0, 0.5], [0, 0, 0, 0.25]];
      swatches.forEach((c, k) => {
        s += `q ${c.map(fmt).join(' ')} k ${fmt(x0 + 24 + k * 10)} ${fmt(y1 + offset + 2)} 10 8 re f Q\n`;
      });
    }
    if (o.pageInfo) {
      const f = fontsOf(doc).standard('Helvetica');
      const name = addFontResource(doc, page, f);
      const label = `Page ${i + 1}  ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;
      s += `q BT /${name} 6 Tf ${fmt(x0)} ${fmt(y0 - offset - len - 2)} Td (${label}) Tj ET Q\n`;
    }
    tree.addContent(page, new TextEncoder().encode(s));
  }
  return pages.length;
}

// ------------------------------------------------------------------ transparency flattening

export interface TransparencyReport {
  pageIndex: number;
  usesTransparency: boolean;
  objects: number;
  blendModes: string[];
  softMasks: number;
}

export function analyzeTransparency(doc: PdfDocument): TransparencyReport[] {
  const tree = pagesOf(doc);
  return tree.list().map((p, i) => {
    const c = analyzePage(doc, p.dict);
    const blend = new Set<string>();
    let masks = 0;
    let objects = 0;
    const scan = (s: { fillAlpha: number; strokeAlpha: number; blendMode: string; softMask: boolean }): void => {
      if (s.blendMode !== 'Normal') blend.add(s.blendMode);
      if (s.softMask) masks++;
      if (s.fillAlpha < 1 || s.strokeAlpha < 1 || s.blendMode !== 'Normal' || s.softMask) objects++;
    };
    for (const t of c.texts) if (t.renderMode % 4 !== 3) scan(t.state);
    for (const q of c.paths) scan(q.state);
    for (const im of c.images) {
      scan(im.state);
      if (im.stream?.dict.has('SMask')) {
        objects++;
        masks++;
      }
    }
    return { pageIndex: i, usesTransparency: objects > 0 || !!doc.dictOf(p.dict.get('Group')), objects, blendModes: [...blend], softMasks: masks };
  });
}

/**
 * Flattens by page rasterization: the host supplies pixels from its renderer. Text is preserved as an
 * invisible layer only when `keepText` is set. Vector-preserving atomic-region flattening is out of scope.
 */
export function replacePageWithRaster(doc: PdfDocument, pageIndex: number, rgba: Uint8Array, width: number, height: number, o: { jpegQuality?: number } = {}): void {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const crop = tree.cropBox(page);
  const stream = new PdfStream(new PdfDict({ Type: N('XObject'), Subtype: N('Image') }), new Uint8Array(0));
  writeImagePixels(doc, stream, rgba, width, height, { jpegQuality: o.jpegQuality });
  const ref = doc.alloc(stream);
  page.set('Resources', new PdfDict({ XObject: new PdfDict({ Flat: ref }) }));
  tree.setContentBytes(page, new TextEncoder().encode(`q ${fmt(crop.x1 - crop.x0)} 0 0 ${fmt(crop.y1 - crop.y0)} ${fmt(crop.x0)} ${fmt(crop.y0)} cm /Flat Do Q\n`));
  page.delete('Group');
}

export function totalAreaCoverage(plates: Uint8Array[], width: number, height: number): { max: number; avg: number; overLimit: (limit: number) => number } {
  // Plates hold grayscale where 0 is full ink.
  const n = width * height;
  const sum = new Uint16Array(n);
  for (const p of plates) for (let i = 0; i < n; i++) sum[i] += 255 - p[i];
  let max = 0;
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (sum[i] > max) max = sum[i];
    total += sum[i];
  }
  return {
    max: (max / 255) * 100,
    avg: (total / n / 255) * 100,
    overLimit: (limit) => {
      const t = (limit / 100) * 255;
      let c = 0;
      for (let i = 0; i < n; i++) if (sum[i] > t) c++;
      return c / n;
    },
  };
}

/**
 * Replaces an upright page's drawing with a picture of it, which leaves nothing transparent for a printing
 * workflow to trip over. The words stay findable and selectable through a hidden text layer, as with OCR.
 * Comments and form fields are left as they are. Returns false for a rotated page, which it leaves alone.
 */
export function flattenPageToImage(doc: PdfDocument, pageIndex: number, picture: { width: number; height: number; data: Uint8Array | Uint8ClampedArray }, jpeg?: Uint8Array): boolean {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  if (tree.rotation(page) !== 0) return false;
  const crop = tree.cropBox(page);
  const scale = picture.width / (crop.x1 - crop.x0);
  const words: OcrWord[] = [];
  extractPageText(doc, page, pageIndex).lines.forEach((line, n) => {
    for (const w of line.words) {
      if (!w.text.trim()) continue;
      words.push({ text: w.text, x0: (w.rect.x0 - crop.x0) * scale, y0: (crop.y1 - w.rect.y1) * scale, x1: (w.rect.x1 - crop.x0) * scale, y1: (crop.y1 - w.rect.y0) * scale, confidence: 100, line: n });
    }
  });
  const rgb = new Uint8Array(picture.width * picture.height * 3);
  for (let i = 0, o = 0; o < rgb.length; i += 4, o += 3) {
    rgb[o] = picture.data[i];
    rgb[o + 1] = picture.data[i + 1];
    rgb[o + 2] = picture.data[i + 2];
  }
  const image = imageXObjectFromFile(doc, jpeg ?? encodePng({ width: picture.width, height: picture.height, components: 3, data: rgb }));
  const resources = new PdfDict({ XObject: new PdfDict({ FlatPage: image.ref }) });
  page.set('Resources', resources);
  tree.setContentBytes(page, new TextEncoder().encode(`q ${crop.x1 - crop.x0} 0 0 ${crop.y1 - crop.y0} ${crop.x0} ${crop.y0} cm /FlatPage Do Q\n`));
  page.delete('Group');
  addOcrTextLayer(doc, pageIndex, { width: picture.width, height: picture.height, words, confidence: 100 });
  return true;
}

// ------------------------------------------------------------------ total ink

export interface InkLimitFinding {
  pageIndex: number;
  kind: 'text' | 'shape' | 'image';
  /** Percent, where solid cyan, magenta, yellow and black together would be 400. */
  total: number;
  rect: Rect;
}

/**
 * Finds text, shapes and pictures that ask for more ink than a press can take, in the colors they are given in CMYK.
 * Colors in other spaces depend on the conversion the press applies, so those are not counted.
 */
export function checkInkLimit(doc: PdfDocument, limit = 300, pages?: number[]): { limit: number; highest: number; findings: InkLimitFinding[] } {
  const findings: InkLimitFinding[] = [];
  let highest = 0;
  const tree = pagesOf(doc);
  const check = (pageIndex: number, kind: InkLimitFinding['kind'], color: { space: ColorSpaceInfo; comps: number[] }, rect: Rect): void => {
    const cmyk = color.space.family === 'DeviceCMYK' || (color.space.family === 'ICCBased' && color.space.components === 4);
    if (!cmyk) return;
    const total = Math.round(color.comps.reduce((n, v) => n + Math.max(0, v), 0) * 100);
    highest = Math.max(highest, total);
    if (total > limit) findings.push({ pageIndex, kind, total, rect });
  };
  (pages ?? tree.list().map((_, i) => i)).forEach((pageIndex) => {
    const content = analyzePage(doc, tree.page(pageIndex).dict);
    for (const t of content.texts) check(pageIndex, 'text', t.fill, t.bbox);
    for (const p of content.paths) {
      if (p.fill) check(pageIndex, 'shape', p.fillColor, p.bbox);
      if (p.stroke) check(pageIndex, 'shape', p.strokeColor, p.bbox);
    }
    for (const image of content.images) {
      const stream = image.stream;
      if (!stream) continue;
      const peak = imageInkPeak(doc, stream, image.scope.resources);
      if (peak === null) continue;
      highest = Math.max(highest, peak);
      if (peak > limit) findings.push({ pageIndex, kind: 'image', total: peak, rect: image.bbox });
    }
  });
  return { limit, highest, findings: findings.slice(0, 500) };
}

/** Maps one spot ink to another, so that both print on the same plate. Returns how many color spaces changed. */
export function aliasInks(doc: PdfDocument, aliases: Record<string, string>): number {
  const wanted = new Map(Object.entries(aliases).filter(([from, to]) => from && to && from !== to));
  if (!wanted.size) return 0;
  let changed = 0;
  for (const num of doc.objectNumbers()) {
    const obj = doc.resolve(new PdfRef(num, 0));
    changed += renameInks(doc, obj, wanted, 0);
  }
  return changed;
}

function renameInks(doc: PdfDocument, obj: unknown, wanted: Map<string, string>, depth: number): number {
  if (depth > 6) return 0;
  let changed = 0;
  if (Array.isArray(obj)) {
    const head = doc.nameOf(obj[0]);
    if (head === 'Separation') {
      const name = doc.nameOf(obj[1]);
      const to = name ? wanted.get(name) : undefined;
      if (to) {
        obj[1] = N(to);
        changed++;
      }
    } else if (head === 'DeviceN') {
      const names = doc.arrayOf(obj[1]);
      if (names) {
        names.forEach((n, i) => {
          const name = doc.nameOf(n);
          const to = name ? wanted.get(name) : undefined;
          if (to) {
            names[i] = N(to);
            changed++;
          }
        });
      }
    }
    for (const item of obj) if (Array.isArray(item)) changed += renameInks(doc, item, wanted, depth + 1);
  } else if (obj instanceof PdfDict) {
    for (const v of obj.map.values()) if (Array.isArray(v) || v instanceof PdfDict) changed += renameInks(doc, v, wanted, depth + 1);
  }
  return changed;
}

/** The most ink a CMYK picture asks for at any point, in percent of one solid ink. */
function imageInkPeak(doc: PdfDocument, stream: PdfStream, res: PdfDict): number | null {
  const space = parseColorSpace(doc, stream.dict.get('ColorSpace'), res);
  if (!(space.family === 'DeviceCMYK' || (space.family === 'ICCBased' && space.components === 4))) return null;
  const image = rawImageSamples(doc, stream.dict, stream.raw, res);
  if (!image || image.components !== 4) return null;
  // A single stray pixel does not choke a press, so the highest few are set aside.
  const counts = new Uint32Array(1021);
  const samples = image.data;
  const pixels = image.width * image.height;
  for (let i = 0; i < pixels; i++) {
    const sum = samples[i * 4] + samples[i * 4 + 1] + samples[i * 4 + 2] + samples[i * 4 + 3];
    counts[image.inverted ? 1020 - sum : sum]++;
  }
  let left = Math.ceil(pixels * 0.001);
  for (let v = 1020; v >= 0; v--) {
    left -= counts[v];
    if (left < 0) return Math.round((v / 255) * 100);
  }
  return 0;
}

// ------------------------------------------------------------------ job definitions

export interface JobTicketSummary {
  jobName?: string;
  types: string[];
  files: string[];
  quantity?: number;
  sides?: string;
  colorants: string[];
  media?: { width: number; height: number };
  binding?: string;
  status?: string;
}

/** Reads a JDF job ticket: what it asks to be printed, on what, and how many. */
export function readJobTicket(xml: string): JobTicketSummary {
  const root = parseXml(xml);
  if (localName(root.name) !== 'JDF') throw new Error('This is not a JDF job ticket');
  const named = (name: string): XmlNode[] => xmlDescend(root, name);
  const dim = named('Media')[0]?.attrs.Dimension?.trim().split(/\s+/).map(Number);
  const finishing = (root.attrs.Types ?? '').split(/\s+/).find((t: string) => /Stitching|Binding|Folding/.test(t));
  return {
    jobName: root.attrs.JobID,
    types: (root.attrs.Types ?? root.attrs.Type ?? '').split(/\s+/).filter(Boolean),
    files: named('FileSpec').map((f) => f.attrs.URL).filter((u): u is string => !!u).map((u) => decodeURI(u.replace(/^\.\//, ''))),
    quantity: [...named('ComponentLink'), ...named('Component')].map((c) => Number(c.attrs.Amount)).find((n: number) => n > 0),
    sides: named('LayoutPreparationParams')[0]?.attrs.Sides ?? named('DigitalPrintingParams')[0]?.attrs.Sides,
    colorants: named('SeparationSpec').map((c) => c.attrs.Name).filter((n): n is string => !!n),
    media: dim?.length === 2 && dim.every((n) => n > 0) ? { width: dim[0], height: dim[1] } : undefined,
    binding: finishing,
    status: root.attrs.Status,
  };
}

/** What a Distiller settings file says, in terms this can act on. */
export interface JobOptions {
  compatibility?: string;
  colorDpi?: number;
  grayDpi?: number;
  monoDpi?: number;
  downsampleColor: boolean;
  downsampleGray: boolean;
  downsampleMono: boolean;
  embedFonts?: boolean;
  subsetFonts?: boolean;
  colorConversion?: string;
  optimize?: boolean;
  /** JPEG quality from 1 to 100, for pictures in color and in gray. */
  colorQuality?: number;
  grayQuality?: number;
  /** Everything the file sets, as written. */
  raw: Record<string, string | number | boolean>;
}

// Distiller's quality settings by name, from Maximum to Minimum, against what they come to in JPEG quality.
const Q_FACTORS: Array<[number, number]> = [[0.15, 95], [0.4, 85], [0.76, 75], [1.3, 55], [2.4, 35]];

function qualityOf(q: number): number {
  if (q <= Q_FACTORS[0][0]) return Q_FACTORS[0][1];
  for (let i = 1; i < Q_FACTORS.length; i++) {
    const [a, x] = Q_FACTORS[i - 1];
    const [b, y] = Q_FACTORS[i];
    if (q <= b) return Math.round(x + ((y - x) * (q - a)) / (b - a));
  }
  return Q_FACTORS[Q_FACTORS.length - 1][1];
}

/** What of a settings file can be done to a finished PDF, as optimizer settings. */
export function jobOptionsToOptimize(o: JobOptions): OptimizeOptions {
  const threshold = (key: string): number => (typeof o.raw[key] === 'number' ? (o.raw[key] as number) : 1.5);
  const jpeg = (kind: string): boolean => o.raw[`${kind}ImageFilter`] === 'DCTEncode' || o.raw[`AutoFilter${kind}Images`] === true;
  const images = (kind: 'Color' | 'Gray', on: boolean, dpi: number | undefined, quality: number | undefined): OptimizeOptions['colorImages'] => (on && dpi ? { targetDpi: dpi, aboveDpi: dpi * threshold(`${kind}ImageDownsampleThreshold`), jpegQuality: quality ?? 75, convertLosslessToJpeg: jpeg(kind) } : undefined);
  const version = Number(o.compatibility);
  return {
    colorImages: images('Color', o.downsampleColor, o.colorDpi, o.colorQuality),
    grayImages: images('Gray', o.downsampleGray, o.grayDpi, o.grayQuality),
    monoImages: o.downsampleMono && o.monoDpi ? { targetDpi: o.monoDpi, aboveDpi: o.monoDpi * threshold('MonoImageDownsampleThreshold') } : undefined,
    recompressStreams: o.raw.CompressPages !== false,
    objectStreams: version >= 1.5 || o.raw.CompressObjects === '/Tags' || o.raw.CompressObjects === 'All',
    deduplicate: true,
    linearize: o.optimize,
    discardObjects: { deadReferences: true, unusedResources: true },
  };
}

/** Applies a settings file to a finished PDF, and says what was done and what can only be done when distilling. */
export function applyJobOptions(bytes: Uint8Array, o: JobOptions, fontsDone = false): { bytes: Uint8Array; applied: string[]; notApplied: string[] } {
  const applied: string[] = [];
  const notApplied: string[] = [];
  const say = (on: boolean, text: string): void => {
    if (on) applied.push(text);
  };
  say(o.downsampleColor && !!o.colorDpi, `color pictures to ${o.colorDpi} dpi`);
  say(o.downsampleGray && !!o.grayDpi, `gray pictures to ${o.grayDpi} dpi`);
  say(o.downsampleMono && !!o.monoDpi, `black and white pictures to ${o.monoDpi} dpi`);
  say(!!o.optimize, 'fast web view');
  let out = bytes;
  const strategy = o.colorConversion;
  if (strategy === 'sRGB' || strategy === 'CMYK' || strategy === 'Gray') {
    const doc = PdfDocument.load(out);
    convertColors(doc, { target: strategy === 'sRGB' ? 'DeviceRGB' : strategy === 'CMYK' ? 'DeviceCMYK' : 'DeviceGray', preserveBlack: true });
    out = saveDocument(doc);
    applied.push(`colors to ${strategy}`);
  } else if (strategy && strategy !== 'LeaveColorUnchanged') notApplied.push(`color strategy ${strategy}`);
  if (o.compatibility) {
    const doc = PdfDocument.load(out);
    const need = versionNeeded(doc);
    const level = Number(o.compatibility) < need ? need.toFixed(1) : o.compatibility;
    doc.report.pdfVersion = level;
    doc.catalog.delete('Version');
    out = saveDocument(doc);
    if (level === o.compatibility) applied.push(`compatibility level ${o.compatibility}`);
    else notApplied.push(`compatibility level ${o.compatibility}, since the file has what takes ${level}`);
  }
  if (!fontsDone && (o.embedFonts !== undefined || o.subsetFonts !== undefined)) notApplied.push('font embedding, which happens as the file is distilled');
  return { bytes: optimizeDocument(out, jobOptionsToOptimize(o)).bytes, applied, notApplied };
}

/** The lowest PDF version, as a number such as 1.4, whose readers can show what is in a file, of the things a program can put there. */
export function versionNeeded(doc: PdfDocument): number {
  let need = 1.2;
  const look = (obj: PdfObject | undefined): void => {
    if (Array.isArray(obj)) {
      for (const x of obj) look(x);
      return;
    }
    const d = obj instanceof PdfStream ? obj.dict : obj instanceof PdfDict ? obj : null;
    if (!d) return;
    for (const v of d.map.values()) if (v instanceof PdfDict || Array.isArray(v)) look(v);
    if (d.has('SMask') || d.has('BM') || d.has('ca') || d.has('CA')) {
      const blend = d.get('BM');
      const plainBlend = blend === undefined || (isName(blend) && (blend.name === 'Normal' || blend.name === 'Compatible'));
      if (!plainBlend || d.has('SMask') || (d.get('ca') ?? 1) !== 1 || (d.get('CA') ?? 1) !== 1) need = Math.max(need, 1.4);
    }
    if (obj instanceof PdfStream) {
      if (d.get('BitsPerComponent') === 16) need = Math.max(need, 1.5);
      const filter = d.get('Filter');
      if (isName(filter) && filter.name === 'JPXDecode') need = Math.max(need, 1.5);
      if (d.get('FunctionType') === 4) need = Math.max(need, 1.3);
    }
    if (isName(d.get('Subtype')) && (d.get('Subtype') as { name: string }).name === 'CIDFontType0') need = Math.max(need, 1.3);
    if (d.has('FontFile3')) need = Math.max(need, 1.3);
  };
  for (const num of doc.objectNumbers()) look(doc.getObject(num));
  return need;
}

/** What a settings file asks to be checked against, in the terms of the standards commands. */
export function complianceOf(text: string): Array<{ pdfa?: { part: number; conformance: string }; pdfx?: 'PDF/X-1:2001' | 'PDF/X-3:2002' | 'PDF/X-4' }> {
  const list = /\/CheckCompliance\s*\[([^\]]*)\]/.exec(text)?.[1] ?? '';
  const out: Array<{ pdfa?: { part: number; conformance: string }; pdfx?: 'PDF/X-1:2001' | 'PDF/X-3:2002' | 'PDF/X-4' }> = [];
  for (const m of list.matchAll(/\/([A-Za-z0-9:]+)/g)) {
    const a = /^PDFA(\d)([AUB])/i.exec(m[1]);
    if (a) out.push({ pdfa: { part: Number(a[1]), conformance: a[2].toUpperCase() } });
    else if (/^PDFX1a/i.test(m[1])) out.push({ pdfx: 'PDF/X-1:2001' });
    else if (/^PDFX3/i.test(m[1])) out.push({ pdfx: 'PDF/X-3:2002' });
    else if (/^PDFX4/i.test(m[1])) out.push({ pdfx: 'PDF/X-4' });
  }
  return out;
}

/** Reads a .joboptions file, the settings for making PDFs that Adobe's programs save and share. */
export function readJobOptions(text: string): JobOptions {
  const raw: Record<string, string | number | boolean> = {};
  // Lines look like /Key value, inside a PostScript dictionary. Nested ones are not settings of this kind.
  const inner = /<<([\s\S]*?)>>\s*setdistillerparams/.exec(text)?.[1] ?? text;
  for (const m of inner.matchAll(/\/([A-Za-z][\w]*)\s+(\/[\w.-]+|\([^)]*\)|\[[^\]]*\]|true|false|-?[\d.]+)(?=\s|$)/gm)) {
    const v = m[2];
    raw[m[1]] = v === 'true' ? true : v === 'false' ? false : /^-?[\d.]+$/.test(v) ? Number(v) : v.replace(/^[/(]|\)$/g, '');
  }
  if (!Object.keys(raw).length) throw new Error('No settings were found. This does not look like a .joboptions file.');
  const number = (k: string): number | undefined => (typeof raw[k] === 'number' ? (raw[k] as number) : undefined);
  const flag = (k: string): boolean | undefined => (typeof raw[k] === 'boolean' ? (raw[k] as boolean) : undefined);
  const factorOf = (dict: string): number | undefined => {
    const m = new RegExp(`/${dict}\\s*<<[^>]*?/QFactor\\s+([\\d.]+)`).exec(text);
    return m ? qualityOf(Number(m[1])) : undefined;
  };
  return {
    compatibility: raw.CompatibilityLevel !== undefined ? String(raw.CompatibilityLevel) : undefined,
    colorDpi: number('ColorImageResolution'),
    grayDpi: number('GrayImageResolution'),
    monoDpi: number('MonoImageResolution'),
    downsampleColor: flag('DownsampleColorImages') ?? false,
    downsampleGray: flag('DownsampleGrayImages') ?? false,
    downsampleMono: flag('DownsampleMonoImages') ?? false,
    embedFonts: flag('EmbedAllFonts'),
    subsetFonts: flag('SubsetFonts'),
    colorConversion: typeof raw.ColorConversionStrategy === 'string' ? (raw.ColorConversionStrategy as string) : undefined,
    optimize: flag('Optimize'),
    colorQuality: factorOf('ColorACSImageDict') ?? factorOf('ColorImageDict'),
    grayQuality: factorOf('GrayACSImageDict') ?? factorOf('GrayImageDict'),
    raw,
  };
}

export interface JobTicketOptions {
  fileName: string;
  jobName?: string;
  customer?: string;
  quantity?: number;
  sides?: 'OneSided' | 'TwoSidedHeadToHead' | 'TwoSidedHeadToFoot';
  binding?: 'None' | 'Saddle' | 'Perfect' | 'Spiral' | 'Staple';
  colorants?: 'CMYK' | 'Black';
}

/** A JDF job ticket: what to print, on what, how many, and how to finish it. It describes the job, and prints nothing itself. */
export function buildJobTicket(doc: PdfDocument, o: JobTicketOptions): string {
  const tree = pagesOf(doc);
  const pages = tree.count;
  const box = tree.mediaBox(tree.page(0).dict);
  const esc = (v: string): string => escapeXml(v);
  const job = esc(o.jobName || o.fileName.replace(/\.[^.]+$/, ''));
  const quantity = Math.max(1, Math.floor(o.quantity ?? 1));
  const colorants = o.colorants === 'Black' ? ['Black'] : ['Cyan', 'Magenta', 'Yellow', 'Black'];
  const finishing = o.binding && o.binding !== 'None'
    ? { Saddle: 'Stitching', Perfect: 'AdhesiveBinding', Spiral: 'CoilBinding', Staple: 'Stitching' }[o.binding]
    : undefined;
  const types = ['DigitalPrinting', ...(finishing ? [finishing] : [])].join(' ');
  const url = `./${encodeURI(o.fileName).replace(/&/g, '&amp;').replace(/'/g, '%27').replace(/"/g, '%22')}`;
  const finishingResource = finishing ? `\n    <${finishing}Params ID="r5" Class="Parameter" Status="Available"/>` : '';
  const finishingLink = finishing ? `\n    <${finishing}ParamsLink rRef="r5" Usage="Input"/>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<JDF xmlns="http://www.CIP4.org/JDFSchema_1_1" ID="job1" Type="Combined" Types="${types}" Version="1.4" JobID="${job}" JobPartID="1" Status="Waiting" DescriptiveName="${job}">${o.customer ? `\n  <CustomerInfo CustomerJobName="${job}" CustomerID="${esc(o.customer)}"/>` : ''}
  <ResourcePool>
    <RunList ID="r1" Class="Parameter" Status="Available" NPage="${pages}">
      <LayoutElement><FileSpec URL="${url}" MimeType="application/pdf"/></LayoutElement>
    </RunList>
    <Media ID="r2" Class="Consumable" Status="Available" MediaType="Paper" Dimension="${fmtNumber(box.x1 - box.x0)} ${fmtNumber(box.y1 - box.y0)}"/>
    <DigitalPrintingParams ID="r3" Class="Parameter" Status="Available" Sides="${o.sides ?? 'OneSided'}"/>
    <ColorantControl ID="r4" Class="Parameter" Status="Available"><ColorantParams><SeparationSpec Name="${colorants.join('"/><SeparationSpec Name="')}"/></ColorantParams></ColorantControl>${finishingResource}
    <Component ID="r6" Class="Quantity" Status="Unavailable" ComponentType="FinalProduct" Amount="${quantity}"/>
  </ResourcePool>
  <ResourceLinkPool>
    <RunListLink rRef="r1" Usage="Input"/>
    <MediaLink rRef="r2" Usage="Input"/>
    <DigitalPrintingParamsLink rRef="r3" Usage="Input"/>
    <ColorantControlLink rRef="r4" Usage="Input"/>${finishingLink}
    <ComponentLink rRef="r6" Usage="Output" Amount="${quantity}"/>
  </ResourceLinkPool>
</JDF>
`;
}
