import type { PdfDocument } from '../document';
import { PdfDict, PdfObject, PdfString, isArr, isName, isStream } from '../objects';
import { PdfFunction, buildFunction } from './functions';

export type RGB = [number, number, number];

export interface ColorSpaceInfo {
  /** Family name: DeviceGray, DeviceRGB, DeviceCMYK, CalGray, CalRGB, Lab, ICCBased, Indexed, Separation, DeviceN, Pattern. */
  family: string;
  components: number;
  /** Colorant names for Separation/DeviceN. */
  colorants?: string[];
  base?: ColorSpaceInfo;
  tint?: PdfFunction | null;
  lookup?: Uint8Array;
  hival?: number;
  labRange?: number[];
  /** ICC stream reference, for preflight. */
  iccRef?: PdfObject;
  toRgb(comps: number[]): RGB;
  /** For a Separation or DeviceN space: the tint transform as the file has it. */
  tintSource?: PdfObject;
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

export function cmykToRgb(c: number, m: number, y: number, k: number): RGB {
  // A polynomial approximation of a SWOP-like press, closer to viewer output than the naive 1-(c+k).
  const r =
    255 +
    c * (-4.387332384609988 * c + 54.48615194189176 * m + 18.82290502165302 * y + 212.25662451639585 * k - 285.2331026137004) +
    m * (1.7149763477362134 * m - 5.6299079473128 * y - 17.873870861415444 * k - 5.497006427196366) +
    y * (-2.5217340131683033 * y - 21.248923337353073 * k + 17.5119270841813) +
    k * (-21.86122147463605 * k - 189.48180835922747);
  const g =
    255 +
    c * (8.841041422036149 * c + 60.118027045597366 * m + 6.871425592049007 * y + 31.159100130055922 * k - 79.2970844816548) +
    m * (-15.310361306967817 * m + 17.575251261109482 * y + 131.35250912493976 * k - 190.9453302588951) +
    y * (4.444339102852739 * y + 9.8632861493405 * k - 24.86741582555878) +
    k * (-20.737325471181034 * k - 187.80453709719578);
  const b =
    255 +
    c * (0.8842522430003296 * c + 8.078677503112928 * m + 30.89978309703729 * y - 0.23883238689178934 * k - 14.183576799673286) +
    m * (10.49593273432072 * m + 63.02378494754052 * y + 50.606957656360734 * k - 112.23884253719248) +
    y * (0.03296041114873217 * y + 115.60384449646641 * k - 193.58209356861505) +
    k * (-22.33816807309886 * k - 180.12613974708367);
  return [clamp01(r / 255), clamp01(g / 255), clamp01(b / 255)];
}

export function rgbToCmyk(r: number, g: number, b: number): [number, number, number, number] {
  const k = 1 - Math.max(r, g, b);
  if (k >= 0.9999) return [0, 0, 0, 1];
  return [(1 - r - k) / (1 - k), (1 - g - k) / (1 - k), (1 - b - k) / (1 - k), k];
}

function labToRgb(L: number, a: number, b: number): RGB {
  const fy = (L + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const f = (t: number): number => (t > 6 / 29 ? t * t * t : 3 * (6 / 29) * (6 / 29) * (t - 4 / 29));
  const X = 0.9642 * f(fx);
  const Y = f(fy);
  const Z = 0.8249 * f(fz);
  // D50 to linear sRGB, then companding.
  const lin = [
    3.1338561 * X - 1.6168667 * Y - 0.4906146 * Z,
    -0.9787684 * X + 1.9161415 * Y + 0.033454 * Z,
    0.0719453 * X - 0.2289914 * Y + 1.4052427 * Z,
  ];
  return lin.map((v) => clamp01(v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055)) as RGB;
}

const compand = (v: number): number => clamp01(v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);

/** XYZ measured against a white point, to sRGB, by way of the Bradford adaptation to sRGB's own white. */
function xyzToRgb(x: number, y: number, z: number, white: number[]): RGB {
  const toCone = (X: number, Y: number, Z: number): number[] => [0.8951 * X + 0.2664 * Y - 0.1614 * Z, -0.7502 * X + 1.7135 * Y + 0.0367 * Z, 0.0389 * X - 0.0685 * Y + 1.0296 * Z];
  const from = toCone(white[0] || 0.9505, white[1] || 1, white[2] || 1.089);
  const to = toCone(0.9505, 1, 1.089);
  const [l, m, s] = toCone(x, y, z).map((v, i) => (v * to[i]) / (from[i] || 1));
  const X = 0.9869929 * l - 0.1470543 * m + 0.1599627 * s;
  const Y = 0.4323053 * l + 0.5183603 * m + 0.0492912 * s;
  const Z = -0.0085287 * l + 0.0400428 * m + 0.9684867 * s;
  return [3.2406 * X - 1.5372 * Y - 0.4986 * Z, -0.9689 * X + 1.8758 * Y + 0.0415 * Z, 0.0557 * X - 0.204 * Y + 1.057 * Z].map(compand) as RGB;
}

const GRAY: ColorSpaceInfo = { family: 'DeviceGray', components: 1, toRgb: ([g = 0]) => [clamp01(g), clamp01(g), clamp01(g)] };
const RGB_CS: ColorSpaceInfo = { family: 'DeviceRGB', components: 3, toRgb: ([r = 0, g = 0, b = 0]) => [clamp01(r), clamp01(g), clamp01(b)] };
const CMYK_CS: ColorSpaceInfo = { family: 'DeviceCMYK', components: 4, toRgb: ([c = 0, m = 0, y = 0, k = 0]) => cmykToRgb(clamp01(c), clamp01(m), clamp01(y), clamp01(k)) };
const PATTERN_CS: ColorSpaceInfo = { family: 'Pattern', components: 0, toRgb: () => [0.5, 0.5, 0.5] };

export const DEVICE_SPACES = { gray: GRAY, rgb: RGB_CS, cmyk: CMYK_CS };

/** Interprets a color space object, consulting page resources for named spaces. */
export function parseColorSpace(doc: PdfDocument, obj: PdfObject | undefined, resources?: PdfDict, depth = 0): ColorSpaceInfo {
  if (depth > 8) return GRAY;
  const o = doc.resolve(obj);
  if (isName(o)) {
    switch (o.name) {
      case 'DeviceGray':
      case 'G':
      case 'CalGray':
        return GRAY;
      case 'DeviceRGB':
      case 'RGB':
      case 'CalRGB':
        return RGB_CS;
      case 'DeviceCMYK':
      case 'CMYK':
        return CMYK_CS;
      case 'Pattern':
        return PATTERN_CS;
    }
    const csd = resources ? doc.dictOf(resources.get('ColorSpace')) : undefined;
    const named = csd?.get(o.name);
    if (named !== undefined) return parseColorSpace(doc, named, resources, depth + 1);
    return GRAY;
  }
  if (!isArr(o) || o.length === 0) return GRAY;
  const fam = doc.nameOf(o[0]) ?? 'DeviceGray';
  switch (fam) {
    case 'DeviceGray':
    case 'G':
      return GRAY;
    case 'DeviceRGB':
    case 'RGB':
      return RGB_CS;
    case 'DeviceCMYK':
    case 'CMYK':
      return CMYK_CS;
    case 'CalGray': {
      const d = doc.dictOf(o[1]);
      const gamma = d ? doc.numberOf(d.get('Gamma'), 1) : 1;
      return {
        ...GRAY,
        family: 'CalGray',
        toRgb: ([a = 0]) => {
          const v = compand(Math.pow(clamp01(a), gamma > 0 ? gamma : 1));
          return [v, v, v];
        },
      };
    }
    case 'CalRGB': {
      const d = doc.dictOf(o[1]);
      const numbers = (key: string, fallback: number[]): number[] => {
        const v = d ? doc.arrayOf(d.get(key))?.map((x) => doc.numberOf(x, 0)) : undefined;
        return v && v.length === fallback.length ? v : fallback;
      };
      const gamma = numbers('Gamma', [1, 1, 1]);
      const m = numbers('Matrix', [1, 0, 0, 0, 1, 0, 0, 0, 1]);
      const white = numbers('WhitePoint', [0.9505, 1, 1.089]);
      return {
        ...RGB_CS,
        family: 'CalRGB',
        toRgb: ([a = 0, b = 0, c = 0]) => {
          const [A, B, C] = [clamp01(a), clamp01(b), clamp01(c)].map((v, i) => Math.pow(v, gamma[i] > 0 ? gamma[i] : 1));
          return xyzToRgb(m[0] * A + m[3] * B + m[6] * C, m[1] * A + m[4] * B + m[7] * C, m[2] * A + m[5] * B + m[8] * C, white);
        },
      };
    }
    case 'Lab': {
      const d = doc.dictOf(o[1]);
      const range = d ? doc.arrayOf(d.get('Range'))?.map((x) => doc.numberOf(x, 0)) : undefined;
      return {
        family: 'Lab',
        components: 3,
        labRange: range ?? [-100, 100, -100, 100],
        toRgb: ([L = 0, a = 0, b = 0]) => labToRgb(L, a, b),
      };
    }
    case 'ICCBased': {
      const s = doc.resolve(o[1]);
      const n = isStream(s) ? doc.numberOf(s.dict.get('N'), 3) : 3;
      const base = n === 1 ? GRAY : n === 4 ? CMYK_CS : RGB_CS;
      return { family: 'ICCBased', components: n, iccRef: o[1], toRgb: base.toRgb, base };
    }
    case 'Indexed':
    case 'I': {
      const base = parseColorSpace(doc, o[1], resources, depth + 1);
      const hival = doc.numberOf(o[2], 255);
      const lk = doc.resolve(o[3]);
      const lookup = lk instanceof PdfString ? lk.bytes : isStream(lk) ? doc.streamData(lk) : new Uint8Array(0);
      const bc = base.components;
      return {
        family: 'Indexed',
        components: 1,
        base,
        hival,
        lookup,
        toRgb: ([i = 0]) => {
          const idx = Math.max(0, Math.min(hival, Math.round(i)));
          const comps: number[] = [];
          for (let c = 0; c < bc; c++) {
            const v = (lookup[idx * bc + c] ?? 0) / 255;
            if (base.family === 'Lab') {
              const r = base.labRange!;
              comps.push(c === 0 ? v * 100 : r[(c - 1) * 2] + v * (r[(c - 1) * 2 + 1] - r[(c - 1) * 2]));
            } else comps.push(v);
          }
          return base.toRgb(comps);
        },
      };
    }
    case 'Separation':
    case 'DeviceN': {
      const namesObj = doc.resolve(o[1]);
      const colorants = isArr(namesObj) ? namesObj.map((n) => doc.nameOf(n) ?? '') : isName(namesObj) ? [namesObj.name] : [];
      const alt = parseColorSpace(doc, o[2], resources, depth + 1);
      const tint = buildFunction(doc, o[3]);
      return {
        family: fam,
        components: colorants.length,
        colorants,
        base: alt,
        tint,
        tintSource: o[3],
        toRgb: (comps) => {
          if (tint) {
            const out = tint(comps.length ? comps : new Array(colorants.length).fill(1));
            return alt.toRgb(out);
          }
          const v = 1 - (comps[0] ?? 0);
          return [v, v, v];
        },
      };
    }
    case 'Pattern': {
      const under = o[1] !== undefined ? parseColorSpace(doc, o[1], resources, depth + 1) : undefined;
      return { family: 'Pattern', components: under?.components ?? 0, base: under, toRgb: () => [0.5, 0.5, 0.5] };
    }
  }
  return GRAY;
}

export function initialColor(cs: ColorSpaceInfo): number[] {
  switch (cs.family) {
    case 'DeviceCMYK':
      return [0, 0, 0, 1];
    case 'ICCBased':
      return cs.components === 4 ? [0, 0, 0, 1] : new Array(cs.components).fill(0);
    case 'Separation':
    case 'DeviceN':
      return new Array(cs.components).fill(1);
    default:
      return new Array(cs.components).fill(0);
  }
}
