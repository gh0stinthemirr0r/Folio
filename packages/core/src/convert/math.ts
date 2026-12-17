/**
 * Equations in Office files, set as Word sets them. Sizes, gaps and the taller forms of brackets come from the
 * font's MATH table where it has one. A machine without a math font gets the plain alphabet, with brackets stretched.
 */
import { PdfDocument } from '../document';
import { PdfDict, PdfString, formatNumber as fmt } from '../objects';
import { XmlNode, localName, xmlChild, xmlChildren, xmlText } from '../xml';
import { FontHandle, fontsOf } from '../fonts/embed';
import { addFontResource } from '../edit/stamping';
import { hexString } from '../annots/appearance';
import { AssemblyPart, DEFAULT_MATH_CONSTANTS, MathConstantName, MathTable } from '../fonts/math-table';

export type MathRgb = [number, number, number];
export type MathClass = 'ord' | 'op' | 'bin' | 'rel' | 'open' | 'close' | 'punct' | 'inner';

/** How one run is to look, as far as the document says. */
export interface MathRunLook {
  size?: number;
  color?: MathRgb;
  family?: string;
  bold?: boolean;
  italic?: boolean;
}

export interface MathSetup {
  doc: PdfDocument;
  size: number;
  color: MathRgb;
  /** The look a run's own properties ask for. */
  runLook?: (rPr: XmlNode | undefined) => MathRunLook;
  notes?: Set<string>;
}

export interface MathPicture {
  w: number;
  asc: number;
  desc: number;
  paint(x: number, y: number, page: PdfDict): string;
}

interface Painter {
  page: PdfDict;
  doc: PdfDocument;
  out: string[];
}

interface Box {
  w: number;
  asc: number;
  desc: number;
  cls: MathClass;
  /** Extra room a slanted letter leaves at its top right. */
  italic?: number;
  /** One character, whose scripts sit by the font's measurements rather than by its own height. */
  single?: boolean;
  /** Where an accent goes, from the left. */
  accentAt?: number;
  /** Marks a column boundary in an equation array. */
  align?: boolean;
  /** Set as an operator, so that limits may go above and below. */
  large?: boolean;
  paint(x: number, y: number, p: Painter): void;
}

interface Style {
  level: 0 | 1 | 2;
  /** The outermost level of a display, where operators are large and fractions spread out. */
  display: boolean;
  /** Anywhere in a display: fractions keep the running size however deep they go. */
  fullSize: boolean;
  cramped: boolean;
  size: number;
  color: MathRgb;
}

const MATH_FAMILIES = ['Cambria Math', 'STIX Two Math', 'Latin Modern Math', 'XITS Math', 'TeX Gyre Termes Math', 'Libertinus Math', 'DejaVu Math TeX Gyre'];

const RELATIONS = '=<>≠≤≥≈≡∼≃≅∝∈∉∋∌⊂⊃⊆⊇⊄⊅≪≫≺≻⪯⪰∥⊥∣→←↔⇒⇐⇔↦⟶⟵⟷⟹⟸⟺∶∷≐≔≕≜≝≟≍≎≏≑≒≓≖≗≘≙≚≛≞≠';
const BINARIES = '+−±∓×÷·∘∗⋅⊕⊖⊗⊘⊙∩∪∧∨∖⋆†‡⊎⊓⊔≀⊞⊟⊠⊡△▽◁▷';
const OPENERS = '([{⟨⌈⌊⟦⟪〈';
const CLOSERS = ')]}⟩⌉⌋⟧⟫〉';
const PUNCTUATION = ',;';

function classOf(ch: string): MathClass {
  if (RELATIONS.includes(ch)) return 'rel';
  if (BINARIES.includes(ch)) return 'bin';
  if (OPENERS.includes(ch)) return 'open';
  if (CLOSERS.includes(ch)) return 'close';
  if (PUNCTUATION.includes(ch)) return 'punct';
  return 'ord';
}

type Spacing = 0 | 1 | 2 | 3;
/** The gap between neighbours, in sixths of a thick space: none, thin, medium or thick. Negative means only outside scripts. */
const GAPS: Record<MathClass, Partial<Record<MathClass, number>>> = {
  ord: { op: 1, bin: -2, rel: -3, inner: -1 },
  op: { ord: 1, op: 1, rel: -3, inner: -1 },
  bin: { ord: -2, op: -2, open: -2, inner: -2 },
  rel: { ord: -3, op: -3, open: -3, inner: -3 },
  open: {},
  close: { op: 1, bin: -2, rel: -3, inner: -1 },
  punct: { ord: -1, op: -1, rel: -1, open: -1, close: -1, punct: -1, inner: -1 },
  inner: { ord: -1, op: 1, bin: -2, rel: -3, open: -1, punct: -1, inner: -1 },
};
const GAP_EMS: Record<Spacing, number> = { 0: 0, 1: 1 / 6, 2: 2 / 9, 3: 5 / 18 };

function alphabetChar(cp: number, variant: string): number {
  const upper = cp >= 0x41 && cp <= 0x5a;
  const lower = cp >= 0x61 && cp <= 0x7a;
  const digit = cp >= 0x30 && cp <= 0x39;
  const greekUpper = cp >= 0x391 && cp <= 0x3a9;
  const greekLower = cp >= 0x3b1 && cp <= 0x3c9;
  const letter = (a: number, b: number): number => (upper ? a + cp - 0x41 : b + cp - 0x61);
  const holes = (t: Record<string, number>): number | undefined => t[String.fromCharCode(cp)];
  switch (variant) {
    case 'i':
      if (cp === 0x68) return 0x210e;
      if (upper || lower) return letter(0x1d434, 0x1d44e);
      if (greekUpper) return 0x1d6e2 + cp - 0x391;
      if (greekLower) return 0x1d6fc + cp - 0x3b1;
      return cp;
    case 'b':
      if (upper || lower) return letter(0x1d400, 0x1d41a);
      if (digit) return 0x1d7ce + cp - 0x30;
      if (greekUpper) return 0x1d6a8 + cp - 0x391;
      if (greekLower) return 0x1d6c2 + cp - 0x3b1;
      return cp;
    case 'bi':
      if (upper || lower) return letter(0x1d468, 0x1d482);
      if (digit) return 0x1d7ce + cp - 0x30;
      if (greekUpper) return 0x1d71c + cp - 0x391;
      if (greekLower) return 0x1d736 + cp - 0x3b1;
      return cp;
    case 'script':
      if (upper || lower) return holes({ B: 0x212c, E: 0x2130, F: 0x2131, H: 0x210b, I: 0x2110, L: 0x2112, M: 0x2133, R: 0x211b, e: 0x212f, g: 0x210a, o: 0x2134 }) ?? letter(0x1d49c, 0x1d4b6);
      return cp;
    case 'scriptb':
      return upper || lower ? letter(0x1d4d0, 0x1d4ea) : cp;
    case 'fraktur':
      if (upper || lower) return holes({ C: 0x212d, H: 0x210c, I: 0x2111, R: 0x211c, Z: 0x2128 }) ?? letter(0x1d504, 0x1d51e);
      return cp;
    case 'frakturb':
      return upper || lower ? letter(0x1d56c, 0x1d586) : cp;
    case 'double-struck':
      if (upper || lower) return holes({ C: 0x2102, H: 0x210d, N: 0x2115, P: 0x2119, Q: 0x211a, R: 0x211d, Z: 0x2124 }) ?? letter(0x1d538, 0x1d552);
      if (digit) return 0x1d7d8 + cp - 0x30;
      return cp;
    case 'sans-serif':
      if (upper || lower) return letter(0x1d5a0, 0x1d5ba);
      if (digit) return 0x1d7e2 + cp - 0x30;
      return cp;
    case 'sans-serifb':
      if (upper || lower) return letter(0x1d5d4, 0x1d5ee);
      if (digit) return 0x1d7ec + cp - 0x30;
      return cp;
    case 'sans-serifi':
      return upper || lower ? letter(0x1d608, 0x1d622) : cp;
    case 'sans-serifbi':
      return upper || lower ? letter(0x1d63c, 0x1d656) : cp;
    case 'monospace':
      if (upper || lower) return letter(0x1d670, 0x1d68a);
      if (digit) return 0x1d7f6 + cp - 0x30;
      return cp;
    default:
      return cp;
  }
}

/** Characters that take up no room, or a set one, whatever the font says, by code point. */
const FIXED_WIDTHS = new Map<number, number>([
  [0x2061, 0],
  [0x2062, 0],
  [0x2063, 0],
  [0x2064, 0],
  [0x200b, 0],
  [0x200a, 1 / 18],
  [0x2009, 1 / 6],
  [0x2005, 2 / 9],
  [0x205f, 2 / 9],
  [0x2004, 1 / 3],
  [0x2002, 1 / 2],
  [0x2003, 1],
  [0xa0, 0.25],
]);

const on = (node: XmlNode | undefined, fallback = true): boolean => {
  if (!node) return fallback;
  const v = node.attrs['m:val'] ?? node.attrs.val;
  return v === undefined ? true : v !== '0' && v !== 'off' && v !== 'false';
};
const val = (node: XmlNode | undefined): string | undefined => node?.attrs['m:val'] ?? node?.attrs.val;

class MathSetter {
  private readonly font: FontHandle;
  private readonly table: MathTable | null;
  private readonly upm: number;

  constructor(private readonly s: MathSetup) {
    const manager = fontsOf(s.doc);
    let found: FontHandle | null = null;
    for (const family of MATH_FAMILIES) {
      const h = manager.forFamily(family, 'x', {});
      if (h.program?.mathTable()) {
        found = h;
        break;
      }
    }
    this.font = found ?? manager.forFamily('Times New Roman', 'x', {});
    this.table = found?.program?.mathTable() ?? null;
    this.upm = this.table ? (found?.program?.unitsPerEm ?? 1000) : 1000;
  }

  private fs(st: Style): number {
    const c = this.table?.constants ?? DEFAULT_MATH_CONSTANTS;
    // Word takes script sizes down to the half point below.
    if (st.level === 1) return Math.floor((st.size * c.scriptPercentScaleDown) / 50) / 2;
    if (st.level === 2) return Math.floor((st.size * c.scriptScriptPercentScaleDown) / 50) / 2;
    return st.size;
  }

  private c(name: MathConstantName, st: Style): number {
    const t = this.table?.constants ?? DEFAULT_MATH_CONSTANTS;
    return (t[name] * this.fs(st)) / this.upm;
  }

  private axis(st: Style): number {
    return this.c('axisHeight', st);
  }

  // ---------------------------------------------------------------- leaves

  private colorOps(c: MathRgb): string {
    const s = c.map(fmt).join(' ');
    return `${s} rg ${s} RG`;
  }

  private drawString(p: Painter, font: FontHandle, hex: string, x: number, y: number, size: number, color: MathRgb, xScale = 1, yScale = 1): void {
    const name = addFontResource(p.doc, p.page, font);
    p.out.push(`q ${this.colorOps(color)} BT /${name} ${fmt(size)} Tf ${fmt(xScale)} 0 0 ${fmt(yScale)} ${fmt(x)} ${fmt(y)} Tm ${hex} Tj ET Q`);
  }

  private glyphBox(gid: number, size: number, color: MathRgb, cls: MathClass, text?: string): Box {
    const font = this.font;
    const prog = font.program!;
    const scale = size / prog.unitsPerEm;
    const b = prog.glyphBounds(gid);
    const w = prog.advance(gid) * scale;
    const self = this;
    return {
      w,
      asc: b ? b[3] * scale : 0,
      desc: b ? -b[1] * scale : 0,
      cls,
      italic: (this.table?.italics(gid) ?? 0) * scale,
      single: true,
      paint(x, y, p) {
        const bytes = font.encodeGlyphs!([gid], text);
        self.drawString(p, font, hexString(new PdfString(bytes, true)), x, y, size, color);
      },
    };
  }

  /** One character from the math font when it can show it, or from a plain font in the same style. */
  private charBox(ch: string, st: Style, variant: string, cls: MathClass, look?: MathRunLook): Box {
    const size = look?.size !== undefined ? (look.size * this.fs(st)) / st.size : this.fs(st);
    const color = look?.color ?? st.color;
    const fixed = FIXED_WIDTHS.get(ch.codePointAt(0)!);
    if (fixed !== undefined) return { w: fixed * size, asc: 0, desc: 0, cls: 'ord', paint() {} };
    if (ch === ' ') return { w: 0.25 * size, asc: 0, desc: 0, cls: 'ord', paint() {} };
    const font = this.font;
    const prog = font.program;
    const mapped = String.fromCodePoint(alphabetChar(ch.codePointAt(0)!, variant));
    if (prog) {
      const gid = prog.glyphForCodePoint(mapped.codePointAt(0)!);
      if (gid) return this.glyphBox(gid, size, color, cls, mapped);
    }
    // No such letter in this font. An italic or bold of a plain one says the same thing.
    const plain = fontsOf(this.s.doc).forFamily('Times New Roman', ch, { italic: variant === 'i' || variant === 'bi', bold: variant === 'b' || variant === 'bi' });
    const target = plain.canDisplay(ch) ? plain : fontsOf(this.s.doc).standard('Symbol');
    const shown = target.canDisplay(ch) ? ch : ch;
    const w = target.widthOf(shown, size);
    const self = this;
    const descends = /[gjpqy,;()[\]{}|]/.test(ch);
    return {
      w,
      asc: (target.capHeight / 1000) * size,
      desc: descends ? (Math.abs(target.descent) / 1000) * size : 0,
      cls,
      single: true,
      italic: variant === 'i' || variant === 'bi' ? 0.05 * size : 0,
      paint(x, y, p) {
        self.drawString(p, target, hexString(target.encodeString(shown)), x, y, size, color);
      },
    };
  }

  private textBox(text: string, look: MathRunLook, st: Style): Box {
    const family = look.family ?? 'Cambria Math';
    const font = fontsOf(this.s.doc).forFamily(family, text, { bold: look.bold, italic: look.italic });
    const size = look.size !== undefined ? (look.size * this.fs(st)) / st.size : this.fs(st);
    const color = look.color ?? st.color;
    const self = this;
    const metrics = font.lineMetrics ?? { ascent: font.ascent, descent: Math.abs(font.descent), gap: 0 };
    return {
      w: font.widthOf(text, size),
      asc: (font.capHeight / 1000) * size || (metrics.ascent / 1000) * size * 0.8,
      desc: /[gjpqy,;()[\]{}|]/.test(text) ? (Math.abs(metrics.descent) / 1000) * size * 0.8 : 0,
      cls: 'ord',
      paint(x, y, p) {
        self.drawString(p, font, hexString(font.encodeString(text)), x, y, size, color);
      },
    };
  }

  // ---------------------------------------------------------------- arrangement

  private empty(cls: MathClass = 'ord'): Box {
    return { w: 0, asc: 0, desc: 0, cls, paint() {} };
  }

  private hbox(items: Box[], st: Style, cls: MathClass = 'ord'): Box {
    if (items.length === 1) return { ...items[0], cls: items[0].cls };
    let w = 0;
    let asc = 0;
    let desc = 0;
    const placed: Array<[Box, number]> = [];
    let previous: MathClass | null = null;
    const classes = this.settle(items);
    items.forEach((box, i) => {
      if (previous !== null) w += this.gap(previous, classes[i], st);
      placed.push([box, w]);
      w += box.w;
      asc = Math.max(asc, box.asc);
      desc = Math.max(desc, box.desc);
      previous = classes[i];
    });
    return {
      w,
      asc,
      desc,
      cls,
      italic: items[items.length - 1]?.italic,
      paint(x, y, p) {
        for (const [box, dx] of placed) box.paint(x + dx, y, p);
      },
    };
  }

  /** A binary operator with nothing to its left to join is an ordinary mark, as a leading minus is. */
  private settle(items: Box[]): MathClass[] {
    const classes = items.map((b) => b.cls);
    for (let i = 0; i < classes.length; i++) {
      if (classes[i] !== 'bin') continue;
      const before = i ? classes[i - 1] : null;
      const after = classes[i + 1];
      if (before === null || before === 'bin' || before === 'op' || before === 'rel' || before === 'open' || before === 'punct') classes[i] = 'ord';
      else if (after === undefined || after === 'rel' || after === 'close' || after === 'punct') classes[i] = 'ord';
    }
    return classes;
  }

  private gap(a: MathClass, b: MathClass, st: Style): number {
    const g = GAPS[a]?.[b] ?? 0;
    if (!g) return 0;
    if (g < 0 && st.level > 0) return 0;
    return GAP_EMS[Math.abs(g) as Spacing] * this.fs(st);
  }

  private shifted(box: Box, up: number, cls = box.cls): Box {
    return {
      ...box,
      asc: box.asc + up,
      desc: box.desc - up,
      cls,
      paint(x, y, p) {
        box.paint(x, y + up, p);
      },
    };
  }

  private rule(x: number, y: number, w: number, h: number, color: MathRgb, p: Painter): void {
    p.out.push(`q ${color.map(fmt).join(' ')} rg ${fmt(x)} ${fmt(y)} ${fmt(w)} ${fmt(h)} re f Q`);
  }

  private stretchParts(parts: AssemblyPart[], target: number, size: number, color: MathRgb, vertical: boolean, cls: MathClass, text?: string): Box {
    const prog = this.font.program!;
    const scale = size / prog.unitsPerEm;
    const minOverlap = (this.table?.minConnectorOverlap ?? 0) * scale;
    const extenders = parts.filter((q) => q.extender);
    const fixedTotal = parts.filter((q) => !q.extender).reduce((a, q) => a + q.fullAdvance * scale, 0);
    const extenderTotal = extenders.reduce((a, q) => a + q.fullAdvance * scale, 0);
    const heightWith = (r: number): number => {
      const count = parts.length - extenders.length + extenders.length * r;
      return fixedTotal + extenderTotal * r - Math.max(0, count - 1) * minOverlap;
    };
    let repeats = 0;
    if (extenders.length) while (heightWith(repeats) < target && repeats < 400) repeats++;
    const sequence: AssemblyPart[] = [];
    for (const q of parts) {
      const n = q.extender ? repeats : 1;
      for (let i = 0; i < n; i++) sequence.push(q);
    }
    // Any extra is taken up by overlapping more at each joint, as far as the connectors allow.
    const joints = Math.max(1, sequence.length - 1);
    const extra = Math.max(0, heightWith(repeats) - target) / joints;
    const placed: Array<{ gid: number; at: number; bounds: [number, number, number, number] | null }> = [];
    let at = 0;
    sequence.forEach((q, i) => {
      placed.push({ gid: q.glyph, at, bounds: prog.glyphBounds(q.glyph) });
      const next = sequence[i + 1];
      if (next) {
        const room = Math.min(q.endConnector, next.startConnector) * scale;
        at += q.fullAdvance * scale - Math.min(room, minOverlap + extra);
      } else at += q.fullAdvance * scale;
    });
    const total = at;
    const across = placed.reduce((m, q) => Math.max(m, vertical ? (q.bounds ? q.bounds[2] * scale : 0) : (q.bounds ? q.bounds[3] * scale : 0)), 0);
    const below = placed.reduce((m, q) => Math.max(m, !vertical && q.bounds ? -q.bounds[1] * scale : 0), 0);
    const font = this.font;
    const self = this;
    return {
      w: vertical ? prog.advance(parts[0].glyph) * scale : total,
      asc: vertical ? total : across,
      desc: vertical ? 0 : below,
      cls,
      paint(x, y, p) {
        placed.forEach((q) => {
          const hex = hexString(new PdfString(font.encodeGlyphs!([q.gid], text), true));
          const inkStart = q.bounds ? (vertical ? q.bounds[1] : q.bounds[0]) * scale : 0;
          if (vertical) self.drawString(p, font, hex, x, y + q.at - inkStart, size, color);
          else self.drawString(p, font, hex, x + q.at - inkStart, y, size, color);
        });
      },
    };
  }

  /** The smallest form of a character that reaches a height, built from parts if none does. */
  private tall(ch: string, target: number, st: Style, cls: MathClass, color: MathRgb = st.color): Box {
    const size = this.fs(st);
    const prog = this.font.program;
    const gid = prog?.glyphForCodePoint(ch.codePointAt(0)!) ?? 0;
    if (prog && this.table && gid) {
      const scale = size / prog.unitsPerEm;
      const construction = this.table.vertical(gid);
      if (construction) {
        for (const v of construction.variants) {
          if (v.advance * scale >= target) return this.glyphBox(v.glyph, size, color, cls, ch);
        }
        if (construction.parts?.length) return this.stretchParts(construction.parts, target, size, color, true, cls, ch);
        const last = construction.variants[construction.variants.length - 1];
        if (last) return this.glyphBox(last.glyph, size, color, cls, ch);
      }
      return this.glyphBox(gid, size, color, cls, ch);
    }
    const base = this.charBox(ch, st, 'p', cls);
    const natural = base.asc + base.desc || size;
    if (natural >= target) return base;
    // With no taller form to hand, the glyph itself is stretched.
    const factor = target / natural;
    return {
      ...base,
      asc: base.asc * factor,
      desc: base.desc * factor,
      paint(x, y, p) {
        const inner: Painter = { ...p, out: [] };
        base.paint(0, 0, inner);
        p.out.push(`q 1 0 0 ${fmt(factor)} ${fmt(x)} ${fmt(y)} cm ${inner.out.join(' ')} Q`);
      },
    };
  }

  /** The smallest form of a mark that spans a width, built from parts if none does. */
  private wide(ch: string, target: number, st: Style, color: MathRgb = st.color): Box {
    const size = this.fs(st);
    const prog = this.font.program;
    const gid = prog?.glyphForCodePoint(ch.codePointAt(0)!) ?? 0;
    if (prog && this.table && gid) {
      const scale = size / prog.unitsPerEm;
      const construction = this.table.horizontal(gid);
      if (construction) {
        for (const v of construction.variants) {
          if (v.advance * scale >= target) return this.glyphBox(v.glyph, size, color, 'ord', ch);
        }
        if (construction.parts?.length) return this.stretchParts(construction.parts, target, size, color, false, 'ord', ch);
      }
      return this.glyphBox(gid, size, color, 'ord', ch);
    }
    return this.charBox(ch, st, 'p', 'ord');
  }

  private centered(box: Box, st: Style): Box {
    const shift = this.axis(st) - (box.asc - box.desc) / 2;
    return this.shifted(box, shift);
  }

  private script(st: Style, cramped = st.cramped): Style {
    return { ...st, level: st.level >= 1 ? 2 : 1, display: false, fullSize: false, cramped };
  }

  // ---------------------------------------------------------------- reading

  private seq(nodes: XmlNode[], st: Style): Box {
    const items: Box[] = [];
    for (const n of nodes) items.push(...this.element(n, st));
    if (!items.length) return this.empty();
    return this.hbox(items, st);
  }

  private child(n: XmlNode, name: string, st: Style): Box {
    const c = xmlChild(n, name);
    return c ? this.seq(xmlChildren(c), st) : this.empty();
  }

  private runBoxes(r: XmlNode, st: Style): Box[] {
    const props = xmlChild(r, 'rPr');
    const mathProps = props && xmlChildren(props).some((c) => c.name.startsWith('m:')) ? props : xmlChildren(r).find((c) => c.name === 'm:rPr');
    const wordProps = xmlChildren(r).find((c) => c.name === 'w:rPr') ?? (props && !props.name.startsWith('m:') ? props : undefined);
    const look = this.s.runLook?.(wordProps) ?? {};
    const text = xmlChildren(r).filter((c) => localName(c.name) === 't').map(xmlText).join('');
    if (!text) return [];
    const normal = on(mathProps ? xmlChild(mathProps, 'nor') : undefined, false);
    if (normal) return [this.textBox(text, look, st)];
    const sty = val(mathProps ? xmlChild(mathProps, 'sty') : undefined);
    const scr = val(mathProps ? xmlChild(mathProps, 'scr') : undefined);
    let variant: string;
    const styled = sty ?? 'i';
    if (scr && scr !== 'roman') {
      const suffix = scr === 'sans-serif' ? (styled === 'i' ? 'i' : styled === 'bi' ? 'bi' : styled === 'b' ? 'b' : '') : styled === 'b' || styled === 'bi' ? 'b' : '';
      variant = `${scr}${suffix}`;
    } else variant = styled;
    const out: Box[] = [];
    const chars = [...text];
    chars.forEach((ch0, i) => {
      if (ch0 === '&') {
        out.push({ ...this.empty(), align: true });
        return;
      }
      // Word shows a typed hyphen as a minus, and a typed star as a centered one.
      const ch = ch0 === '-' ? '−' : ch0 === '*' ? '∗' : ch0 === "'" ? '′' : ch0;
      let cls = classOf(ch);
      // A comma or point between digits belongs to the number.
      if ((ch === ',' || ch === '.') && /\d/.test(chars[i - 1] ?? '') && /\d/.test(chars[i + 1] ?? '')) cls = 'ord';
      out.push(this.charBox(ch, st, variant, cls, look));
    });
    return out;
  }

  private element(n: XmlNode, st: Style): Box[] {
    switch (localName(n.name)) {
      case 'r':
        return this.runBoxes(n, st);
      case 'f':
        return [this.fraction(n, st)];
      case 'sSup': {
        const base = this.child(n, 'e', st);
        return [this.scripts(base, this.child(n, 'sup', this.script(st)), null, st)];
      }
      case 'sSub': {
        const base = this.child(n, 'e', st);
        return [this.scripts(base, null, this.child(n, 'sub', this.script(st, true)), st)];
      }
      case 'sSubSup': {
        const base = this.child(n, 'e', st);
        return [this.scripts(base, this.child(n, 'sup', this.script(st)), this.child(n, 'sub', this.script(st, true)), st)];
      }
      case 'sPre':
        return [this.preScripts(n, st)];
      case 'rad':
        return [this.radical(n, st)];
      case 'nary':
        return [this.nary(n, st)];
      case 'd':
        return [this.delimited(n, st)];
      case 'func':
        return [this.func(n, st)];
      case 'acc':
        return [this.accent(n, st)];
      case 'bar':
        return [this.bar(n, st)];
      case 'limLow':
      case 'limUpp':
        return [this.limit(n, st, localName(n.name) === 'limUpp')];
      case 'groupChr':
        return [this.groupChar(n, st)];
      case 'box':
        return [this.child(n, 'e', st)];
      case 'borderBox':
        return [this.border(n, st)];
      case 'eqArr':
        return [this.eqArray(n, st)];
      case 'm':
        return [this.matrix(n, st)];
      case 'phant':
        return [this.phantom(n, st)];
      case 'oMath':
      case 'oMathPara':
      case 'e':
      case 'ins':
      case 'smartTag':
      case 'sdt':
      case 'sdtContent':
        return xmlChildren(n).flatMap((c) => this.element(c, st));
      case 'argPr':
      case 'ctrlPr':
      case 'bookmarkStart':
      case 'bookmarkEnd':
      case 'del':
      case 'proofErr':
        return [];
      default:
        return [];
    }
  }

  // ---------------------------------------------------------------- structures

  private fraction(n: XmlNode, st: Style): Box {
    const props = xmlChild(n, 'fPr');
    const type = val(props ? xmlChild(props, 'type') : undefined) ?? 'bar';
    const size = this.fs(st);
    if (type === 'lin') {
      const [num, den] = [this.child(n, 'num', st), this.child(n, 'den', st)];
      return this.hbox([num, this.charBox('/', st, 'p', 'ord'), den], st);
    }
    // In a display a fraction stays at the running size, however deep it goes. In running text it steps down.
    const inner: Style = st.fullSize && st.level === 0 ? { ...st, display: false, cramped: false } : this.script(st, false);
    const den0: Style = { ...inner, cramped: true };
    const num = this.child(n, 'num', inner);
    const den = this.child(n, 'den', den0);
    if (type === 'skw') {
      const gap = this.c('skewedFractionHorizontalGap', st) * 0.1;
      const raised = this.shifted(num, size * 0.3);
      const lowered = this.shifted(den, -size * 0.22);
      const slash = this.charBox('/', st, 'p', 'ord');
      const w = raised.w + gap * 0.3 + slash.w + gap * 0.3 + lowered.w;
      return {
        w,
        asc: Math.max(raised.asc, slash.asc),
        desc: Math.max(lowered.desc, slash.desc),
        cls: 'inner',
        paint(x, y, p) {
          raised.paint(x, y, p);
          slash.paint(x + raised.w + gap * 0.3, y, p);
          lowered.paint(x + raised.w + gap * 0.6 + slash.w, y, p);
        },
      };
    }
    const pad = 0.08 * size;
    const width = Math.max(num.w, den.w) + pad * 2;
    let up: number;
    let down: number;
    const axis = this.axis(st);
    if (type === 'noBar') {
      up = st.display ? this.c('stackTopDisplayStyleShiftUp', st) : this.c('stackTopShiftUp', st);
      down = st.display ? this.c('stackBottomDisplayStyleShiftDown', st) : this.c('stackBottomShiftDown', st);
      const minGap = st.display ? this.c('stackDisplayStyleGapMin', st) : this.c('stackGapMin', st);
      const gap = up - num.desc + down - den.asc;
      if (gap < minGap) {
        up += (minGap - gap) / 2;
        down += (minGap - gap) / 2;
      }
    } else {
      const thick = this.c('fractionRuleThickness', st);
      up = st.display ? this.c('fractionNumeratorDisplayStyleShiftUp', st) : this.c('fractionNumeratorShiftUp', st);
      down = st.display ? this.c('fractionDenominatorDisplayStyleShiftDown', st) : this.c('fractionDenominatorShiftDown', st);
      const gapUp = st.display ? this.c('fractionNumDisplayStyleGapMin', st) : this.c('fractionNumeratorGapMin', st);
      const gapDown = st.display ? this.c('fractionDenomDisplayStyleGapMin', st) : this.c('fractionDenominatorGapMin', st);
      up = Math.max(up, axis + thick / 2 + gapUp + num.desc);
      down = Math.max(down, gapDown - axis + thick / 2 + den.asc);
    }
    const thick = this.c('fractionRuleThickness', st);
    const self = this;
    return {
      w: width,
      asc: up + num.asc,
      desc: down + den.desc,
      cls: 'inner',
      paint(x, y, p) {
        num.paint(x + (width - num.w) / 2, y + up, p);
        den.paint(x + (width - den.w) / 2, y - down, p);
        if (type !== 'noBar') self.rule(x, y + axis - thick / 2, width, thick, st.color, p);
      },
    };
  }

  private scripts(base: Box, sup: Box | null, sub: Box | null, st: Style): Box {
    const small = base.single ?? false;
    let up = 0;
    let down = 0;
    if (sup) {
      const shift = st.cramped ? this.c('superscriptShiftUpCramped', st) : this.c('superscriptShiftUp', st);
      up = Math.max(shift, sup.desc + this.c('superscriptBottomMin', st), small ? 0 : base.asc - this.c('superscriptBaselineDropMax', st));
    }
    if (sub) {
      down = Math.max(this.c('subscriptShiftDown', st), sub.asc - this.c('subscriptTopMax', st), small ? 0 : base.desc + this.c('subscriptBaselineDropMin', st));
    }
    if (sup && sub) {
      const gap = up - sup.desc + down - sub.asc;
      const min = this.c('subSuperscriptGapMin', st);
      if (gap < min) {
        down += min - gap;
        const room = this.c('superscriptBottomMaxWithSubscript', st) - (up - sup.desc);
        if (room > 0) {
          up += room;
          down -= room;
        }
      }
    }
    const after = this.c('spaceAfterScript', st);
    const italic = base.italic ?? 0;
    const w = base.w + Math.max(sup ? italic + sup.w : 0, sub ? sub.w : 0) + after;
    return {
      w,
      asc: Math.max(base.asc, sup ? sup.asc + up : 0),
      desc: Math.max(base.desc, sub ? sub.desc + down : 0),
      cls: base.cls === 'op' ? 'op' : base.cls,
      paint(x, y, p) {
        base.paint(x, y, p);
        if (sup) sup.paint(x + base.w + italic, y + up, p);
        if (sub) sub.paint(x + base.w, y - down, p);
      },
    };
  }

  private preScripts(n: XmlNode, st: Style): Box {
    const sup = this.child(n, 'sup', this.script(st));
    const sub = this.child(n, 'sub', this.script(st, true));
    const base = this.child(n, 'e', st);
    const stub = this.scripts({ ...this.empty(), single: true }, sup, sub, st);
    const room = stub.w;
    return {
      w: room + base.w,
      asc: Math.max(stub.asc, base.asc),
      desc: Math.max(stub.desc, base.desc),
      cls: base.cls,
      italic: base.italic,
      paint(x, y, p) {
        stub.paint(x + room - stub.w, y, p);
        base.paint(x + room, y, p);
      },
    };
  }

  private radical(n: XmlNode, st: Style): Box {
    const props = xmlChild(n, 'radPr');
    const hide = on(props ? xmlChild(props, 'degHide') : undefined, false);
    const inner = this.child(n, 'e', { ...st, cramped: true });
    const gap0 = st.display ? this.c('radicalDisplayStyleVerticalGap', st) : this.c('radicalVerticalGap', st);
    const thick = this.c('radicalRuleThickness', st);
    const extra = this.c('radicalExtraAscender', st);
    const needed = inner.asc + inner.desc + gap0 + thick;
    const surd = this.tall('√', needed, st, 'ord');
    const height = surd.asc + surd.desc;
    const gap = gap0 + Math.max(0, height - needed) / 2;
    // The surd's top lines up with the top of the bar, and the bar runs from where it ends.
    const top = inner.asc + gap + thick;
    const drop = top - surd.asc;
    const degree = hide ? null : this.child(n, 'deg', { ...st, level: 2, display: false, fullSize: false, cramped: true });
    const hasDegree = !!degree && degree.w > 0;
    const before = hasDegree ? this.c('radicalKernBeforeDegree', st) : 0;
    const afterDegree = hasDegree ? this.c('radicalKernAfterDegree', st) : 0;
    const raise = hasDegree ? ((this.table?.constants.radicalDegreeBottomRaisePercent ?? 60) / 100) * height : 0;
    const left = hasDegree ? Math.max(0, before + degree!.w + afterDegree) : 0;
    const w = left + surd.w + inner.w;
    const self = this;
    return {
      w,
      asc: Math.max(top + extra, hasDegree ? drop - surd.desc + raise + degree!.asc + degree!.desc : 0),
      desc: Math.max(inner.desc, surd.desc - drop),
      cls: 'ord',
      paint(x, y, p) {
        if (hasDegree) degree!.paint(x + before, y + drop - surd.desc + raise + degree!.desc, p);
        surd.paint(x + left, y + drop, p);
        self.rule(x + left + surd.w, y + top - thick, inner.w, thick, st.color, p);
        inner.paint(x + left + surd.w, y, p);
      },
    };
  }

  private nary(n: XmlNode, st: Style): Box {
    const props = xmlChild(n, 'naryPr');
    const chr = val(props ? xmlChild(props, 'chr') : undefined) ?? '∫';
    const under = (val(props ? xmlChild(props, 'limLoc') : undefined) ?? 'subSup') === 'undOvr';
    const hideSub = on(props ? xmlChild(props, 'subHide') : undefined, false);
    const hideSup = on(props ? xmlChild(props, 'supHide') : undefined, false);
    const grow = on(props ? xmlChild(props, 'grow') : undefined, false);
    const body = this.child(n, 'e', st);
    const integral = /[\u222b-\u2233\u2a0b-\u2a1c]/.test(chr);
    const minDisplay = st.display ? this.c('displayOperatorMinHeight', st) * (integral ? 1.5 : 1) : 0;
    const target = Math.max(minDisplay, grow ? body.asc + body.desc : 0);
    const op = this.centered(target ? this.tall(chr, target, st, 'op') : this.charBox(chr, st, 'p', 'op'), st);
    const big: Box = { ...op, single: false, large: true };
    const sup = hideSup ? null : this.child(n, 'sup', this.script(st));
    const sub = hideSub ? null : this.child(n, 'sub', this.script(st, true));
    const hasSup = !!sup && sup.w > 0;
    const hasSub = !!sub && sub.w > 0;
    let symbol: Box;
    if (under && (hasSup || hasSub)) symbol = this.stackLimits(big, hasSup ? sup : null, hasSub ? sub : null, st);
    else if (hasSup || hasSub) symbol = this.scripts(big, hasSup ? sup : null, hasSub ? sub : null, st);
    else symbol = big;
    return this.hbox([{ ...symbol, cls: 'op' }, body], st, 'ord');
  }

  private stackLimits(base: Box, sup: Box | null, sub: Box | null, st: Style): Box {
    const w = Math.max(base.w, sup?.w ?? 0, sub?.w ?? 0);
    const italic = base.italic ?? 0;
    const up = sup ? Math.max(this.c('upperLimitBaselineRiseMin', st) + sup.desc, this.c('upperLimitGapMin', st) + sup.desc) : 0;
    const down = sub ? Math.max(this.c('lowerLimitBaselineDropMin', st) - sub.asc, this.c('lowerLimitGapMin', st)) : 0;
    return {
      w,
      asc: base.asc + (sup ? up + sup.asc : 0),
      desc: base.desc + (sub ? down + sub.asc + sub.desc : 0),
      cls: 'op',
      paint(x, y, p) {
        base.paint(x + (w - base.w) / 2, y, p);
        if (sup) sup.paint(x + (w - sup.w) / 2 + italic / 2, y + base.asc + up, p);
        if (sub) sub.paint(x + (w - sub.w) / 2 - italic / 2, y - base.desc - down - sub.asc, p);
      },
    };
  }

  private delimited(n: XmlNode, st: Style): Box {
    const props = xmlChild(n, 'dPr');
    const beg = val(props ? xmlChild(props, 'begChr') : undefined) ?? '(';
    const end = val(props ? xmlChild(props, 'endChr') : undefined) ?? ')';
    const sep = val(props ? xmlChild(props, 'sepChr') : undefined) ?? '|';
    const grow = on(props ? xmlChild(props, 'grow') : undefined, true);
    const parts = xmlChildren(n, 'e').map((e) => this.seq(xmlChildren(e), st));
    const axis = this.axis(st);
    const reach = parts.reduce((m, b) => Math.max(m, b.asc - axis, b.desc + axis), 0);
    const height = reach * 2;
    const need = grow ? Math.max(0.901 * height, height - 0.5 * this.fs(st)) : 0;
    const side = (ch: string, cls: MathClass): Box | null => {
      if (!ch) return null;
      const box = grow ? this.tall(ch, need, st, cls) : this.charBox(ch, st, 'p', cls);
      return grow ? { ...this.centered(box, st), cls } : box;
    };
    const items: Box[] = [];
    const open = side(beg, 'open');
    if (open) items.push(open);
    const barLike = /[|\u2016\u2223\u2225\u2758\u2502]/.test(sep);
    parts.forEach((b, i) => {
      if (i && sep) items.push(barLike ? side(sep, 'ord')! : this.charBox(sep, st, 'p', classOf(sep)));
      items.push(b);
    });
    const close = side(end, 'close');
    if (close) items.push(close);
    return { ...this.hbox(items, st), cls: 'ord', italic: 0, single: false };
  }

  private func(n: XmlNode, st: Style): Box {
    const name = this.child(n, 'fName', st);
    const arg = this.child(n, 'e', st);
    const startsOpen = arg.w > 0 && arg.cls === 'inner';
    const space = startsOpen ? 0 : this.fs(st) / 6;
    return {
      w: name.w + space + arg.w,
      asc: Math.max(name.asc, arg.asc),
      desc: Math.max(name.desc, arg.desc),
      cls: 'op',
      paint(x, y, p) {
        name.paint(x, y, p);
        arg.paint(x + name.w + space, y, p);
      },
    };
  }

  private accent(n: XmlNode, st: Style): Box {
    const props = xmlChild(n, 'accPr');
    const chr = val(props ? xmlChild(props, 'chr') : undefined) ?? '̂';
    const base = this.child(n, 'e', { ...st, cramped: true });
    const prog = this.font.program;
    const size = this.fs(st);
    const gid = prog?.glyphForCodePoint(chr.codePointAt(0)!) ?? 0;
    const lift = Math.max(0, base.asc - this.c('accentBaseHeight', st));
    if (!prog || !gid) {
      const mark = this.charBox(chr, st, 'p', 'ord');
      return {
        ...base,
        asc: base.asc + mark.asc * 0.5 + size * 0.1,
        paint(x, y, p) {
          base.paint(x, y, p);
          mark.paint(x + (base.w - mark.w) / 2, y + lift, p);
        },
      };
    }
    const scale = size / prog.unitsPerEm;
    const construction = this.table?.horizontal(gid);
    // Over one letter the mark keeps its size. Over more it takes the form nearest their width.
    const ink = (g: number): number => {
      const b = prog.glyphBounds(g);
      return b ? (b[2] - b[0]) * scale : 0;
    };
    let chosen = gid;
    let built: Box | null = null;
    if (construction && !base.single && ink(gid) < base.w * 0.75) {
      const fit = construction.variants.find((v) => v.advance * scale >= base.w * 0.75);
      if (fit) chosen = fit.glyph;
      else if (construction.parts?.length) built = this.wide(chr, base.w, st);
      else chosen = construction.variants[construction.variants.length - 1]?.glyph ?? gid;
    }
    const mark = built ?? this.glyphBox(chosen, size, st.color, 'ord', chr);
    const bounds = prog.glyphBounds(chosen);
    const attach = this.table?.topAccent(chosen);
    const ownCenter = built ? built.w / 2 : attach !== null && attach !== undefined ? attach * scale : bounds ? ((bounds[0] + bounds[2]) / 2) * scale : mark.w / 2;
    const center = base.accentAt ?? base.w / 2 + (base.italic ?? 0) / 2;
    return {
      w: base.w,
      asc: Math.max(base.asc, lift + mark.asc),
      desc: base.desc,
      cls: 'ord',
      italic: base.italic,
      single: false,
      paint(x, y, p) {
        base.paint(x, y, p);
        mark.paint(x + center - ownCenter, y + lift, p);
      },
    };
  }

  private bar(n: XmlNode, st: Style): Box {
    const props = xmlChild(n, 'barPr');
    const top = (val(props ? xmlChild(props, 'pos') : undefined) ?? 'bot') === 'top';
    const base = this.child(n, 'e', top ? { ...st, cramped: true } : st);
    const self = this;
    const thick = top ? this.c('overbarRuleThickness', st) : this.c('underbarRuleThickness', st);
    const gap = top ? this.c('overbarVerticalGap', st) : this.c('underbarVerticalGap', st);
    const extra = top ? this.c('overbarExtraAscender', st) : this.c('underbarExtraDescender', st);
    return {
      w: base.w,
      asc: top ? base.asc + gap + thick + extra : base.asc,
      desc: top ? base.desc : base.desc + gap + thick + extra,
      cls: base.cls,
      paint(x, y, p) {
        base.paint(x, y, p);
        const at = top ? y + base.asc + gap : y - base.desc - gap - thick;
        self.rule(x, at, base.w, thick, st.color, p);
      },
    };
  }

  private limit(n: XmlNode, st: Style, upper: boolean): Box {
    const base = this.child(n, 'e', st);
    const lim = this.child(n, 'lim', this.script(st, !upper));
    const box = upper ? this.stackLimits(base, lim, null, st) : this.stackLimits(base, null, lim, st);
    return { ...box, cls: 'op' };
  }

  private groupChar(n: XmlNode, st: Style): Box {
    const props = xmlChild(n, 'groupChrPr');
    const chr = val(props ? xmlChild(props, 'chr') : undefined) ?? '⏟';
    const top = (val(props ? xmlChild(props, 'pos') : undefined) ?? 'bot') === 'top';
    const base = this.child(n, 'e', st);
    const mark = this.wide(chr, base.w, st);
    const gap = this.c('stretchStackGapAboveMin', st);
    const up = top ? base.asc + gap + mark.desc : -(base.desc + gap + mark.asc);
    return {
      w: Math.max(base.w, mark.w),
      asc: top ? up + mark.asc : base.asc,
      desc: top ? base.desc : -up + mark.desc,
      cls: 'ord',
      paint(x, y, p) {
        const w = Math.max(base.w, mark.w);
        base.paint(x + (w - base.w) / 2, y, p);
        mark.paint(x + (w - mark.w) / 2, y + up, p);
      },
    };
  }

  private border(n: XmlNode, st: Style): Box {
    const props = xmlChild(n, 'borderBoxPr');
    const hidden = (name: string): boolean => on(props ? xmlChild(props, name) : undefined, false);
    const base = this.child(n, 'e', st);
    const thick = this.c('fractionRuleThickness', st);
    const pad = this.fs(st) * 0.08;
    const color = st.color.map(fmt).join(' ');
    const [w, asc, desc] = [base.w + pad * 2 + thick * 2, base.asc + pad + thick, base.desc + pad + thick];
    return {
      w,
      asc,
      desc,
      cls: 'ord',
      paint(x, y, p) {
        base.paint(x + pad + thick, y, p);
        const [l, r, b, t] = [x + thick / 2, x + w - thick / 2, y - desc + thick / 2, y + asc - thick / 2];
        const lines: string[] = [];
        const seg = (x0: number, y0: number, x1: number, y1: number): void => {
          lines.push(`${fmt(x0)} ${fmt(y0)} m ${fmt(x1)} ${fmt(y1)} l S`);
        };
        if (!hidden('hideTop')) seg(l, t, r, t);
        if (!hidden('hideBot')) seg(l, b, r, b);
        if (!hidden('hideLeft')) seg(l, b, l, t);
        if (!hidden('hideRight')) seg(r, b, r, t);
        if (hidden('strikeH')) seg(l, y + (asc - desc) / 2, r, y + (asc - desc) / 2);
        if (hidden('strikeV')) seg((l + r) / 2, b, (l + r) / 2, t);
        if (hidden('strikeBLTR')) seg(l, b, r, t);
        if (hidden('strikeTLBR')) seg(l, t, r, b);
        p.out.push(`q ${color} RG ${fmt(thick)} w ${lines.join(' ')} Q`);
      },
    };
  }

  private phantom(n: XmlNode, st: Style): Box {
    const props = xmlChild(n, 'phantPr');
    const show = on(props ? xmlChild(props, 'show') : undefined, false);
    const base = this.child(n, 'e', st);
    return {
      ...base,
      w: on(props ? xmlChild(props, 'zeroWid') : undefined, false) ? 0 : base.w,
      asc: on(props ? xmlChild(props, 'zeroAsc') : undefined, false) ? 0 : base.asc,
      desc: on(props ? xmlChild(props, 'zeroDesc') : undefined, false) ? 0 : base.desc,
      paint: show ? base.paint : () => {},
    };
  }

  /** Rows of columns, with a baseline on the math axis. */
  private grid(rows: Box[][], aligns: Array<'left' | 'center' | 'right'>, st: Style, opts: { columnGap: (i: number) => number; rowGap: number; strut?: [number, number] }): Box {
    const cols = Math.max(0, ...rows.map((r) => r.length));
    const widths = Array.from({ length: cols }, (_, i) => Math.max(0, ...rows.map((r) => r[i]?.w ?? 0)));
    const strut = opts.strut ?? [0, 0];
    const heights = rows.map((r) => ({ asc: Math.max(strut[0], ...r.map((b) => b.asc)), desc: Math.max(strut[1], ...r.map((b) => b.desc)) }));
    let total = 0;
    heights.forEach((h, i) => {
      total += h.asc + h.desc + (i ? opts.rowGap : 0);
    });
    const axis = this.axis(st);
    const top = total / 2 + axis;
    let w = 0;
    const xs = widths.map((cw, i) => {
      if (i) w += opts.columnGap(i - 1);
      const at = w;
      w += cw;
      return at;
    });
    return {
      w,
      asc: top,
      desc: total - top,
      cls: 'inner',
      paint(x, y, p) {
        let cursor = y + top;
        rows.forEach((row, ri) => {
          const baseline = cursor - heights[ri].asc;
          row.forEach((cell, ci) => {
            const slack = widths[ci] - cell.w;
            const a = aligns[ci] ?? 'center';
            const dx = a === 'left' ? 0 : a === 'right' ? slack : slack / 2;
            cell.paint(x + xs[ci] + dx, baseline, p);
          });
          cursor = baseline - heights[ri].desc - opts.rowGap;
        });
      },
    };
  }

  private eqArray(n: XmlNode, st: Style): Box {
    const size = this.fs(st);
    const inner: Style = { ...st, display: st.display };
    const rows = xmlChildren(n, 'e').map((e) => {
      const items = xmlChildren(e).flatMap((c) => this.element(c, inner));
      const plain = items.filter((b) => !b.align);
      const classes = this.settle(plain);
      const cells: Box[][] = [[]];
      let index = 0;
      let pendingMark = false;
      for (const b of items) {
        if (b.align) {
          cells.push([]);
          pendingMark = true;
          continue;
        }
        // The gap a mark falls in stays with the text before it, so that what lines up is the next letter.
        if (pendingMark && index > 0) {
          const gap = this.gap(classes[index - 1], classes[index], inner);
          const before = cells[cells.length - 2];
          if (gap && before) before.push({ ...this.empty(), w: gap });
        }
        pendingMark = false;
        cells[cells.length - 1].push(b);
        index++;
      }
      return cells.map((c) => (c.length ? this.hbox(c, inner) : this.empty()));
    });
    const cols = Math.max(0, ...rows.map((r) => r.length));
    // Marks come in pairs: the first in each pair lines rows up, and the second only ends a stretch of text.
    const aligns = Array.from({ length: cols }, (_, i): 'left' | 'right' => (i % 2 ? 'left' : 'right'));
    return this.grid(rows, cols === 1 ? ['left'] as Array<'left'> : aligns, st, { columnGap: () => 0, rowGap: 0, strut: [size * 0.84, size * 0.335] });
  }

  private matrix(n: XmlNode, st: Style): Box {
    const props = xmlChild(n, 'mPr');
    const size = this.fs(st);
    const inner: Style = { ...st, display: false };
    const rows = xmlChildren(n, 'mr').map((r) => xmlChildren(r, 'e').map((e) => this.seq(xmlChildren(e), inner)));
    const cols = Math.max(0, ...rows.map((r) => r.length));
    const aligns: Array<'left' | 'center' | 'right'> = [];
    for (const mc of props ? xmlChildren(xmlChild(props, 'mcs') ?? props, 'mc') : []) {
      const mcPr = xmlChild(mc, 'mcPr');
      const count = Number(val(mcPr ? xmlChild(mcPr, 'count') : undefined) ?? 1);
      const jc = val(mcPr ? xmlChild(mcPr, 'mcJc') : undefined) ?? 'center';
      for (let i = 0; i < count; i++) aligns.push(jc === 'left' || jc === 'right' ? jc : 'center');
    }
    while (aligns.length < cols) aligns.push('center');
    return this.grid(rows, aligns, st, { columnGap: () => size, rowGap: 0, strut: [size * 0.84, size * 0.335] });
  }

  // ---------------------------------------------------------------- the whole thing

  layout(node: XmlNode, display: boolean, width?: number): MathPicture {
    const st: Style = { level: 0, display, fullSize: display, cramped: false, size: this.s.size, color: this.s.color };
    const paragraphs = localName(node.name) === 'oMathPara' ? xmlChildren(node, 'oMath') : [node];
    const lines: Box[] = [];
    for (const m of paragraphs) lines.push(...this.lines(m, st, width));
    if (!lines.length) lines.push(this.empty());
    const gapBetween = this.s.size * 0.3;
    const groupW = Math.max(...lines.map((l) => l.w));
    let asc = lines[0].asc;
    let cursor = 0;
    const placed = lines.map((l, i) => {
      if (i) cursor += lines[i - 1].desc + gapBetween + l.asc;
      return { box: l, down: cursor };
    });
    const desc = cursor + lines[lines.length - 1].desc;
    asc = Math.max(asc, 0);
    return {
      w: groupW,
      asc,
      desc,
      paint: (x, y, page) => {
        const p: Painter = { page, doc: this.s.doc, out: [] };
        placed.forEach((q, i) => {
          // A long equation that had to break keeps its first line left and its last to the right.
          const dx = lines.length > 1 && paragraphs.length === 1 ? (i === 0 ? 0 : i === lines.length - 1 ? groupW - q.box.w : (groupW - q.box.w) / 2) : (groupW - q.box.w) / 2;
          q.box.paint(x + dx, y - q.down, p);
        });
        return `${p.out.join('\n')}\n`;
      },
    };
  }

  /** One equation, broken before operators if it is too wide. */
  private lines(m: XmlNode, st: Style, width?: number): Box[] {
    const items = xmlChildren(m).flatMap((c) => this.element(c, st));
    if (!items.length) return [];
    const whole = this.hbox(items, st);
    if (!width || whole.w <= width || items.length < 2) return [whole];
    const lines: Box[] = [];
    let current: Box[] = [];
    let currentWidth = 0;
    const classes = this.settle(items);
    items.forEach((b, i) => {
      const breakable = current.length > 0 && (classes[i] === 'rel' || classes[i] === 'bin');
      if (breakable && currentWidth + b.w > width * 0.9) {
        lines.push(this.hbox(current, st));
        current = [];
        currentWidth = 0;
      }
      current.push(b);
      currentWidth += b.w + (i ? this.gap(classes[i - 1], classes[i], st) : 0);
    });
    if (current.length) lines.push(this.hbox(current, st));
    return lines;
  }
}

/** Lays out an equation from Office's XML. */
export function layoutMath(node: XmlNode, setup: MathSetup, opts: { display: boolean; width?: number }): MathPicture {
  return new MathSetter(setup).layout(node, opts.display, opts.width);
}
