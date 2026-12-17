import { Font, FontNames } from '@pdf-lib/standard-fonts';

export const STANDARD_FONT_NAMES = [
  'Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique',
  'Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic',
  'Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique',
  'Symbol', 'ZapfDingbats',
] as const;
export type StandardFontName = (typeof STANDARD_FONT_NAMES)[number];

const cache = new Map<string, Font>();
export function standardMetrics(name: StandardFontName): Font {
  let f = cache.get(name);
  if (!f) {
    f = Font.load(name as FontNames);
    cache.set(name, f);
  }
  return f;
}

export function standardWidth(name: StandardFontName, glyph: string): number | undefined {
  const w = standardMetrics(name).getWidthOfGlyph(glyph);
  return typeof w === 'number' ? w : undefined;
}

const ALIASES: Array<[RegExp, StandardFontName]> = [
  [/^(arial|helvetica|arialmt|sans)(?!.*(bold|black|heavy|oblique|italic))/i, 'Helvetica'],
  [/^(arial|helvetica).*(bold|black|heavy).*(oblique|italic)/i, 'Helvetica-BoldOblique'],
  [/^(arial|helvetica).*(oblique|italic).*(bold|black|heavy)/i, 'Helvetica-BoldOblique'],
  [/^(arial|helvetica).*(bold|black|heavy)/i, 'Helvetica-Bold'],
  [/^(arial|helvetica).*(oblique|italic)/i, 'Helvetica-Oblique'],
  [/^(times|timesnewroman|tnr|serif).*(bold).*(italic|oblique)/i, 'Times-BoldItalic'],
  [/^(times|timesnewroman|tnr|serif).*(bold)/i, 'Times-Bold'],
  [/^(times|timesnewroman|tnr|serif).*(italic|oblique)/i, 'Times-Italic'],
  [/^(times|timesnewroman|tnr|serif)/i, 'Times-Roman'],
  [/^(courier|couriernew|mono).*(bold).*(oblique|italic)/i, 'Courier-BoldOblique'],
  [/^(courier|couriernew|mono).*(bold)/i, 'Courier-Bold'],
  [/^(courier|couriernew|mono).*(oblique|italic)/i, 'Courier-Oblique'],
  [/^(courier|couriernew|mono)/i, 'Courier'],
  [/^symbol/i, 'Symbol'],
  [/^(zapf|dingbats)/i, 'ZapfDingbats'],
];

/** Maps a font family name to its nearest Standard 14 equivalent. */
export function closestStandardFont(name: string, flags?: { bold?: boolean; italic?: boolean; serif?: boolean; mono?: boolean }): StandardFontName {
  const clean = name.replace(/^[A-Z]{6}\+/, '').replace(/[\s,_-]/g, '');
  const wantsStyle = !!flags?.bold || !!flags?.italic;
  if (!wantsStyle) {
    if ((STANDARD_FONT_NAMES as readonly string[]).includes(name)) return name as StandardFontName;
    for (const [re, std] of ALIASES) if (re.test(clean)) return std;
  } else if (/^(symbol|zapf|dingbats)/i.test(clean)) {
    return /^symbol/i.test(clean) ? 'Symbol' : 'ZapfDingbats';
  }
  // Explicit style flags override what the family name alone would select.
  if (wantsStyle) {
    const family = /^(times|timesnewroman|tnr|serif)/i.test(clean) ? 'serif' : /^(courier|couriernew|mono)/i.test(clean) ? 'mono' : /^(arial|helvetica|sans)/i.test(clean) ? 'sans' : null;
    if (family) flags = { ...flags, serif: family === 'serif', mono: family === 'mono' };
  }
  const bold = flags?.bold || /bold|black|heavy|semibold|demi/i.test(clean);
  const italic = flags?.italic || /italic|oblique/i.test(clean);
  if (flags?.mono || /mono|consol|code|typewriter/i.test(clean)) {
    return bold ? (italic ? 'Courier-BoldOblique' : 'Courier-Bold') : italic ? 'Courier-Oblique' : 'Courier';
  }
  if (flags?.serif || /serif|roman|garamond|georgia|cambria|minion|palatino|book/i.test(clean)) {
    if (!/sans/i.test(clean)) return bold ? (italic ? 'Times-BoldItalic' : 'Times-Bold') : italic ? 'Times-Italic' : 'Times-Roman';
  }
  return bold ? (italic ? 'Helvetica-BoldOblique' : 'Helvetica-Bold') : italic ? 'Helvetica-Oblique' : 'Helvetica';
}

export function standardAscent(name: StandardFontName): number {
  const m = standardMetrics(name) as unknown as { Ascender?: number; FontBBox: number[] };
  return m.Ascender ?? m.FontBBox[3];
}
export function standardDescent(name: StandardFontName): number {
  const m = standardMetrics(name) as unknown as { Descender?: number; FontBBox: number[] };
  return m.Descender ?? m.FontBBox[1];
}
export function standardCapHeight(name: StandardFontName): number {
  const m = standardMetrics(name) as unknown as { CapHeight?: number; FontBBox: number[] };
  return m.CapHeight ?? m.FontBBox[3] * 0.9;
}
