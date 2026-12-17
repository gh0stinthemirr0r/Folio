/**
 * An OpenType font's MATH table: the measurements that lay out formulas, the larger forms of brackets and
 * operators, and the parts that taller ones are built from.
 */

export interface GlyphVariant {
  glyph: number;
  advance: number;
}

export interface AssemblyPart {
  glyph: number;
  startConnector: number;
  endConnector: number;
  fullAdvance: number;
  extender: boolean;
}

export interface GlyphConstruction {
  variants: GlyphVariant[];
  parts: AssemblyPart[] | null;
}

const SIGNED_HEAD = ['scriptPercentScaleDown', 'scriptScriptPercentScaleDown', 'delimitedSubFormulaMinHeight', 'displayOperatorMinHeight'] as const;
const VALUES = [
  'mathLeading',
  'axisHeight',
  'accentBaseHeight',
  'flattenedAccentBaseHeight',
  'subscriptShiftDown',
  'subscriptTopMax',
  'subscriptBaselineDropMin',
  'superscriptShiftUp',
  'superscriptShiftUpCramped',
  'superscriptBottomMin',
  'superscriptBaselineDropMax',
  'subSuperscriptGapMin',
  'superscriptBottomMaxWithSubscript',
  'spaceAfterScript',
  'upperLimitGapMin',
  'upperLimitBaselineRiseMin',
  'lowerLimitGapMin',
  'lowerLimitBaselineDropMin',
  'stackTopShiftUp',
  'stackTopDisplayStyleShiftUp',
  'stackBottomShiftDown',
  'stackBottomDisplayStyleShiftDown',
  'stackGapMin',
  'stackDisplayStyleGapMin',
  'stretchStackTopShiftUp',
  'stretchStackBottomShiftDown',
  'stretchStackGapAboveMin',
  'stretchStackGapBelowMin',
  'fractionNumeratorShiftUp',
  'fractionNumeratorDisplayStyleShiftUp',
  'fractionDenominatorShiftDown',
  'fractionDenominatorDisplayStyleShiftDown',
  'fractionNumeratorGapMin',
  'fractionNumDisplayStyleGapMin',
  'fractionRuleThickness',
  'fractionDenominatorGapMin',
  'fractionDenomDisplayStyleGapMin',
  'skewedFractionHorizontalGap',
  'skewedFractionVerticalGap',
  'overbarVerticalGap',
  'overbarRuleThickness',
  'overbarExtraAscender',
  'underbarVerticalGap',
  'underbarRuleThickness',
  'underbarExtraDescender',
  'radicalVerticalGap',
  'radicalDisplayStyleVerticalGap',
  'radicalRuleThickness',
  'radicalExtraAscender',
  'radicalKernBeforeDegree',
  'radicalKernAfterDegree',
] as const;

export type MathConstantName = (typeof SIGNED_HEAD)[number] | (typeof VALUES)[number] | 'radicalDegreeBottomRaisePercent';
export type MathConstants = Record<MathConstantName, number>;

/** Sensible values, in thousandths of the size, for fonts that say nothing about formulas. */
export const DEFAULT_MATH_CONSTANTS: MathConstants = {
  scriptPercentScaleDown: 73,
  scriptScriptPercentScaleDown: 60,
  delimitedSubFormulaMinHeight: 1500,
  displayOperatorMinHeight: 1400,
  mathLeading: 150,
  axisHeight: 250,
  accentBaseHeight: 450,
  flattenedAccentBaseHeight: 660,
  subscriptShiftDown: 210,
  subscriptTopMax: 370,
  subscriptBaselineDropMin: 160,
  superscriptShiftUp: 360,
  superscriptShiftUpCramped: 290,
  superscriptBottomMin: 110,
  superscriptBaselineDropMax: 360,
  subSuperscriptGapMin: 150,
  superscriptBottomMaxWithSubscript: 340,
  spaceAfterScript: 50,
  upperLimitGapMin: 100,
  upperLimitBaselineRiseMin: 110,
  lowerLimitGapMin: 100,
  lowerLimitBaselineDropMin: 600,
  stackTopShiftUp: 440,
  stackTopDisplayStyleShiftUp: 680,
  stackBottomShiftDown: 350,
  stackBottomDisplayStyleShiftDown: 680,
  stackGapMin: 120,
  stackDisplayStyleGapMin: 280,
  stretchStackTopShiftUp: 440,
  stretchStackBottomShiftDown: 350,
  stretchStackGapAboveMin: 120,
  stretchStackGapBelowMin: 120,
  fractionNumeratorShiftUp: 390,
  fractionNumeratorDisplayStyleShiftUp: 680,
  fractionDenominatorShiftDown: 340,
  fractionDenominatorDisplayStyleShiftDown: 680,
  fractionNumeratorGapMin: 40,
  fractionNumDisplayStyleGapMin: 120,
  fractionRuleThickness: 50,
  fractionDenominatorGapMin: 40,
  fractionDenomDisplayStyleGapMin: 120,
  skewedFractionHorizontalGap: 280,
  skewedFractionVerticalGap: 80,
  overbarVerticalGap: 120,
  overbarRuleThickness: 50,
  overbarExtraAscender: 50,
  underbarVerticalGap: 120,
  underbarRuleThickness: 50,
  underbarExtraDescender: 50,
  radicalVerticalGap: 60,
  radicalDisplayStyleVerticalGap: 150,
  radicalRuleThickness: 50,
  radicalExtraAscender: 50,
  radicalKernBeforeDegree: 280,
  radicalKernAfterDegree: -500,
  radicalDegreeBottomRaisePercent: 60,
};

function coverage(v: DataView, at: number): Map<number, number> {
  const out = new Map<number, number>();
  const format = v.getUint16(at);
  if (format === 1) {
    const n = v.getUint16(at + 2);
    for (let i = 0; i < n; i++) out.set(v.getUint16(at + 4 + i * 2), i);
  } else if (format === 2) {
    const n = v.getUint16(at + 2);
    for (let i = 0; i < n; i++) {
      const q = at + 4 + i * 6;
      const [start, end, first] = [v.getUint16(q), v.getUint16(q + 2), v.getUint16(q + 4)];
      for (let g = start; g <= end && g - start < 65536; g++) out.set(g, first + g - start);
    }
  }
  return out;
}

export class MathTable {
  readonly constants: MathConstants;
  readonly minConnectorOverlap: number;
  private readonly italicsMap = new Map<number, number>();
  private readonly accentMap = new Map<number, number>();
  private verticalMap = new Map<number, number>();
  private horizontalMap = new Map<number, number>();
  private readonly v: DataView;
  private readonly variantsAt: number;
  private vertOffset = 0;
  private horizOffset = 0;
  private readonly seen = new Map<string, GlyphConstruction | null>();

  constructor(bytes: Uint8Array) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.v = v;
    const [constantsAt, infoAt, variantsAt] = [v.getUint16(4), v.getUint16(6), v.getUint16(8)];
    const c = { ...DEFAULT_MATH_CONSTANTS };
    if (constantsAt) {
      c.scriptPercentScaleDown = v.getInt16(constantsAt);
      c.scriptScriptPercentScaleDown = v.getInt16(constantsAt + 2);
      c.delimitedSubFormulaMinHeight = v.getUint16(constantsAt + 4);
      c.displayOperatorMinHeight = v.getUint16(constantsAt + 6);
      VALUES.forEach((name, i) => {
        c[name] = v.getInt16(constantsAt + 8 + i * 4);
      });
      c.radicalDegreeBottomRaisePercent = v.getInt16(constantsAt + 8 + VALUES.length * 4);
    }
    this.constants = c;
    if (infoAt) {
      const italicsAt = v.getUint16(infoAt);
      const accentAt = v.getUint16(infoAt + 2);
      if (italicsAt) {
        const q = infoAt + italicsAt;
        const cover = coverage(v, q + v.getUint16(q));
        for (const [g, i] of cover) this.italicsMap.set(g, v.getInt16(q + 4 + i * 4));
      }
      if (accentAt) {
        const q = infoAt + accentAt;
        const cover = coverage(v, q + v.getUint16(q));
        for (const [g, i] of cover) this.accentMap.set(g, v.getInt16(q + 4 + i * 4));
      }
    }
    this.variantsAt = variantsAt;
    this.minConnectorOverlap = variantsAt ? v.getUint16(variantsAt) : 0;
    if (variantsAt) {
      const [vertCover, horizCover, vertCount] = [v.getUint16(variantsAt + 2), v.getUint16(variantsAt + 4), v.getUint16(variantsAt + 6)];
      this.vertOffset = variantsAt + 10;
      this.horizOffset = this.vertOffset + vertCount * 2;
      if (vertCover) this.verticalMap = coverage(v, variantsAt + vertCover);
      if (horizCover) this.horizontalMap = coverage(v, variantsAt + horizCover);
    }
  }

  italics(glyph: number): number {
    return this.italicsMap.get(glyph) ?? 0;
  }

  topAccent(glyph: number): number | null {
    return this.accentMap.get(glyph) ?? null;
  }

  private construction(index: number, base: number): GlyphConstruction {
    const v = this.v;
    const at = this.variantsAt + v.getUint16(base + index * 2);
    const assemblyAt = v.getUint16(at);
    const count = v.getUint16(at + 2);
    const variants: GlyphVariant[] = [];
    for (let i = 0; i < count; i++) variants.push({ glyph: v.getUint16(at + 4 + i * 4), advance: v.getUint16(at + 6 + i * 4) });
    let parts: AssemblyPart[] | null = null;
    if (assemblyAt) {
      const q = at + assemblyAt;
      const n = v.getUint16(q + 4);
      parts = [];
      for (let i = 0; i < n; i++) {
        const p = q + 6 + i * 10;
        parts.push({ glyph: v.getUint16(p), startConnector: v.getUint16(p + 2), endConnector: v.getUint16(p + 4), fullAdvance: v.getUint16(p + 6), extender: !!(v.getUint16(p + 8) & 1) });
      }
    }
    return { variants, parts };
  }

  vertical(glyph: number): GlyphConstruction | null {
    const key = `v${glyph}`;
    if (!this.seen.has(key)) {
      const i = this.verticalMap.get(glyph);
      this.seen.set(key, i === undefined ? null : this.construction(i, this.vertOffset));
    }
    return this.seen.get(key)!;
  }

  horizontal(glyph: number): GlyphConstruction | null {
    const key = `h${glyph}`;
    if (!this.seen.has(key)) {
      const i = this.horizontalMap.get(glyph);
      this.seen.set(key, i === undefined ? null : this.construction(i, this.horizOffset));
    }
    return this.seen.get(key)!;
  }
}
