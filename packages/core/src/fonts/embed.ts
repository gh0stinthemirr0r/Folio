import type { PdfDocument } from '../document';
import { N, PdfDict, PdfRef, PdfStream, PdfString } from '../objects';
import { setStreamData } from '../filters';
import { buildToUnicode } from './cmap';
import { unicodeToGlyphName, winAnsiCode, symbolTable, zapfTable } from './encodings';
import { STANDARD_FONT_NAMES, StandardFontName, closestStandardFont, standardAscent, standardCapHeight, standardDescent, standardWidth } from './standard14';
import { TrueTypeFont } from './truetype';
import { sha1 } from '../crypto/primitives';

/** A font that can be used to write new text into a document. */
export interface FontHandle {
  readonly ref: PdfRef;
  readonly name: string;
  readonly embedded: boolean;
  /** Bytes for a text-showing operator. Characters outside the font degrade to '?'. */
  encode(text: string): Uint8Array;
  /** PDF string operand for the encoded text. */
  encodeString(text: string): PdfString;
  /** Width of the text at the given size, in points. */
  widthOf(text: string, size: number): number;
  canDisplay(text: string): boolean;
  readonly ascent: number;
  readonly descent: number;
  readonly capHeight: number;
  /** A line as this font sets it, in thousandths of its size, for those that say: above the baseline, below it, and between lines. */
  readonly lineMetrics?: { ascent: number; descent: number; gap: number };
  /** How far each letter sits from the one before, in thousandths of the size, for those that know. */
  kerningOf?(text: string): number[];
  /** The text a run of this font's own glyph numbers stands for, for fonts that know theirs. Null when some have no character. */
  textForGlyphs?(glyphs: number[]): string | null;
  /** The font program itself, for those that have one here. */
  readonly program?: TrueTypeFont;
  /** Bytes that show particular glyphs, for ones no character reaches, with the text they stand for. */
  encodeGlyphs?(glyphs: number[], text?: string): Uint8Array;
}

class StandardHandle implements FontHandle {
  readonly embedded = false;
  readonly ascent: number;
  readonly descent: number;
  readonly capHeight: number;
  private revSpecial: Map<string, number> | null = null;

  constructor(
    readonly ref: PdfRef,
    readonly name: StandardFontName,
  ) {
    this.ascent = standardAscent(name);
    this.descent = standardDescent(name);
    this.capHeight = standardCapHeight(name);
  }

  private codeOf(ch: string): number {
    if (this.name === 'Symbol' || this.name === 'ZapfDingbats') {
      if (!this.revSpecial) {
        this.revSpecial = new Map();
        const t = this.name === 'Symbol' ? symbolTable() : zapfTable();
        t.forEach((s, c) => {
          if (s) this.revSpecial!.set(s, c);
        });
      }
      return this.revSpecial.get(ch) ?? -1;
    }
    return winAnsiCode(ch);
  }

  encode(text: string): Uint8Array {
    const out: number[] = [];
    for (const ch of text) {
      const c = this.codeOf(ch);
      out.push(c >= 0 ? c : 0x3f);
    }
    return Uint8Array.from(out);
  }

  encodeString(text: string): PdfString {
    return new PdfString(this.encode(text));
  }

  canDisplay(text: string): boolean {
    for (const ch of text) {
      if (ch === '\n' || ch === '\r' || ch === '\t') continue;
      if (this.codeOf(ch) < 0) return false;
    }
    return true;
  }

  widthOf(text: string, size: number): number {
    let w = 0;
    for (const ch of text) {
      const cp = ch.codePointAt(0)!;
      const name = unicodeToGlyphName(cp) ?? 'question';
      w += standardWidth(this.name, name) ?? standardWidth(this.name, 'question') ?? 500;
    }
    return (w * size) / 1000;
  }
}

/** Embedded TrueType with Identity-H encoding, subsetted on save. */
class EmbeddedHandle implements FontHandle {
  readonly embedded = true;
  readonly ref: PdfRef;
  readonly name: string;
  readonly ascent: number;
  readonly descent: number;
  readonly capHeight: number;
  readonly lineMetrics: { ascent: number; descent: number; gap: number };
  /** New glyph id for each original glyph, in first-use order; index 0 is .notdef. */
  private order: number[] = [0];
  private newId = new Map<number, number>([[0, 0]]);
  private unicode = new Map<number, string>();
  private finalizedCount = -1;
  private fileStream: PdfStream;
  private tuStream: PdfStream;
  private cidSetStream: PdfStream;
  private cidFont: PdfDict;
  private type0: PdfDict;
  private descriptor: PdfDict;

  constructor(
    private readonly doc: PdfDocument,
    private readonly font: TrueTypeFont,
  ) {
    this.name = font.postScriptName || 'FolioFont';
    this.ascent = font.scale(font.ascent);
    this.descent = font.scale(font.descent);
    this.capHeight = font.scale(font.capHeight);
    this.lineMetrics = { ascent: font.scale(font.lineAscent), descent: font.scale(font.lineDescent), gap: font.scale(font.lineExternal) };
    const fileDict = new PdfDict();
    this.fileStream = new PdfStream(fileDict, new Uint8Array(0));
    this.tuStream = new PdfStream(new PdfDict(), new Uint8Array(0));
    this.cidSetStream = new PdfStream(new PdfDict(), new Uint8Array(0));
    let flags = 4;
    if (font.isFixedPitch) flags |= 1;
    if (font.isSerif) flags |= 2;
    if (font.italicAngle !== 0) flags |= 64;
    this.descriptor = new PdfDict({
      Type: N('FontDescriptor'),
      FontName: N(this.name),
      Flags: flags,
      FontBBox: font.bbox.map((v) => Math.round(font.scale(v))),
      ItalicAngle: font.italicAngle,
      Ascent: Math.round(this.ascent),
      Descent: Math.round(this.descent),
      CapHeight: Math.round(this.capHeight),
      StemV: font.weightClass >= 700 ? 140 : 80,
      FontWeight: font.weightClass,
    });
    const fileKey = font.isCff ? 'FontFile3' : 'FontFile2';
    this.descriptor.set(fileKey, doc.alloc(this.fileStream));
    if (font.isCff) fileDict.set('Subtype', N('OpenType'));
    this.cidFont = new PdfDict({
      Type: N('Font'),
      Subtype: N(font.isCff ? 'CIDFontType0' : 'CIDFontType2'),
      BaseFont: N(this.name),
      CIDSystemInfo: new PdfDict({ Registry: PdfString.fromLatin1('Adobe'), Ordering: PdfString.fromLatin1('Identity'), Supplement: 0 }),
      FontDescriptor: doc.alloc(this.descriptor),
      DW: 1000,
    });
    if (!font.isCff) this.cidFont.set('CIDToGIDMap', N('Identity'));
    this.type0 = new PdfDict({
      Type: N('Font'),
      Subtype: N('Type0'),
      BaseFont: N(this.name),
      Encoding: N('Identity-H'),
      DescendantFonts: [doc.alloc(this.cidFont)],
      ToUnicode: doc.alloc(this.tuStream),
    });
    this.ref = doc.alloc(this.type0);
    doc.beforeSave.push(() => this.finalize());
    this.finalize();
  }

  private idFor(orig: number): number {
    const existing = this.newId.get(orig);
    if (existing !== undefined) return existing;
    if (this.font.isCff) {
      // CFF OpenType programs embed whole, so glyph ids stay as they are.
      this.newId.set(orig, orig);
      return orig;
    }
    const id = this.order.length;
    this.order.push(orig);
    this.newId.set(orig, id);
    for (const c of this.font.components(orig)) this.idFor(c);
    return id;
  }

  private gidOf(cp: number): number {
    return this.font.glyphForCodePoint(cp);
  }

  encode(text: string): Uint8Array {
    const out: number[] = [];
    for (const ch of text) {
      const cp = ch.codePointAt(0)!;
      const orig = this.gidOf(cp);
      const id = this.idFor(orig);
      if (orig !== 0 && !this.unicode.has(id)) this.unicode.set(id, ch);
      out.push((id >> 8) & 0xff, id & 0xff);
    }
    return Uint8Array.from(out);
  }

  encodeString(text: string): PdfString {
    return PdfString.hexOf(this.encode(text));
  }

  canDisplay(text: string): boolean {
    for (const ch of text) {
      if (ch === '\n' || ch === '\r' || ch === '\t') continue;
      if (this.gidOf(ch.codePointAt(0)!) === 0) return false;
    }
    return true;
  }

  widthOf(text: string, size: number): number {
    let w = 0;
    for (const ch of text) w += this.font.advance(this.gidOf(ch.codePointAt(0)!));
    return (this.font.scale(w) * size) / 1000;
  }

  get program(): TrueTypeFont {
    return this.font;
  }

  encodeGlyphs(glyphs: number[], text?: string): Uint8Array {
    const out: number[] = [];
    glyphs.forEach((g, i) => {
      const id = this.idFor(g);
      if (text && i === 0 && !this.unicode.has(id)) this.unicode.set(id, text);
      out.push((id >> 8) & 0xff, id & 0xff);
    });
    return Uint8Array.from(out);
  }

  private reverse: Map<number, number> | null = null;

  textForGlyphs(glyphs: number[]): string | null {
    if (!this.reverse) this.reverse = this.font.buildReverseCmap();
    let out = '';
    for (const g of glyphs) {
      const cp = this.reverse.get(g);
      if (cp === undefined) return null;
      out += String.fromCodePoint(cp);
    }
    return out;
  }

  kerningOf(text: string): number[] {
    const out: number[] = [];
    let last = -1;
    for (const ch of text) {
      const g = this.gidOf(ch.codePointAt(0)!);
      if (last >= 0) out.push(this.font.scale(this.font.kerning(last, g)));
      last = g;
    }
    return out;
  }

  finalize(): void {
    const stamp = this.order.length + this.unicode.size * 65536;
    if (stamp === this.finalizedCount) return;
    this.finalizedCount = stamp;
    const data = this.font.isCff ? this.font.data : this.font.subset(this.order);
    setStreamData(this.fileStream, data);
    this.fileStream.dict.set('Length1', data.length);
    setStreamData(this.tuStream, buildToUnicode(this.unicode));
    if (!this.font.isCff) {
      const widths = this.order.map((g) => Math.round(this.font.scale(this.font.advance(g))));
      this.cidFont.set('W', [0, widths]);
      const setLen = (this.order.length + 7) >> 3;
      const bits = new Uint8Array(setLen);
      for (let i = 0; i < this.order.length; i++) bits[i >> 3] |= 0x80 >> (i & 7);
      setStreamData(this.cidSetStream, bits);
      if (!this.descriptor.has('CIDSet')) this.descriptor.set('CIDSet', this.doc.alloc(this.cidSetStream));
      // A deterministic tag: the same glyph set gives the same subset name.
      const tag = subsetTag(this.order);
      const subsetName = N(`${tag}+${this.name}`);
      this.type0.set('BaseFont', subsetName);
      this.cidFont.set('BaseFont', subsetName);
      this.descriptor.set('FontName', subsetName);
    } else {
      const w: number[] = [];
      for (let g = 0; g < this.font.numGlyphs; g++) w.push(Math.round(this.font.scale(this.font.advance(g))));
      this.cidFont.set('W', [0, w]);
    }
  }
}

function subsetTag(order: number[]): string {
  const b = new Uint8Array(order.length * 2);
  order.forEach((g, i) => {
    b[i * 2] = g >> 8;
    b[i * 2 + 1] = g & 0xff;
  });
  const h = sha1(b);
  let s = '';
  for (let i = 0; i < 6; i++) s += String.fromCharCode(65 + (h[i] % 26));
  return s;
}

/** Hosts provide font bytes: bundled Liberation fonts, or system fonts on desktop. */
export type FontProvider = (family: string, opts: { bold?: boolean; italic?: boolean; text?: string }) => Uint8Array | null;

let defaultProvider: FontProvider | null = null;
export function setDefaultFontProvider(p: FontProvider | null): void {
  defaultProvider = p;
}
export function getDefaultFontProvider(): FontProvider | null {
  return defaultProvider;
}

/**
 * Hosts provide a font program to stand in for each of the standard 14, either TrueType or bare CFF,
 * for when a file must carry its fonts. Empty where the host has none.
 */
export type StandardFontProvider = (name: StandardFontName) => Uint8Array | null;

let standardProvider: StandardFontProvider | null = null;
export function setStandardFontProvider(p: StandardFontProvider | null): void {
  standardProvider = p;
}
export function getStandardFontProvider(): StandardFontProvider | null {
  return standardProvider;
}

/** The bundled file that stands in for each standard font. Names are those in pdf.js's standard_fonts folder. */
export function standardFontFile(name: StandardFontName): string {
  const table: Record<StandardFontName, string> = {
    Helvetica: 'LiberationSans-Regular.ttf',
    'Helvetica-Bold': 'LiberationSans-Bold.ttf',
    'Helvetica-Oblique': 'LiberationSans-Italic.ttf',
    'Helvetica-BoldOblique': 'LiberationSans-BoldItalic.ttf',
    'Times-Roman': 'FoxitSerif.pfb',
    'Times-Bold': 'FoxitSerifBold.pfb',
    'Times-Italic': 'FoxitSerifItalic.pfb',
    'Times-BoldItalic': 'FoxitSerifBoldItalic.pfb',
    Courier: 'FoxitFixed.pfb',
    'Courier-Bold': 'FoxitFixedBold.pfb',
    'Courier-Oblique': 'FoxitFixedItalic.pfb',
    'Courier-BoldOblique': 'FoxitFixedBoldItalic.pfb',
    Symbol: 'FoxitSymbol.pfb',
    ZapfDingbats: 'FoxitDingbats.pfb',
  };
  return table[name];
}

/** Hosts look on the machine for a font by the family a document names, where they can. */
export type NamedFontProvider = (family: string, opts: { bold?: boolean; italic?: boolean }) => Uint8Array | null;

let namedProvider: NamedFontProvider | null = null;
export function setNamedFontProvider(p: NamedFontProvider | null): void {
  namedProvider = p;
}

/**
 * Open fonts drawn to the same widths, so that lines break in the same places when the original is not here. Each pair
 * was measured with fontTools against the font on Windows 11 (tools/font_metrics_check.py): Liberation and Carlito match
 * on every Western character, TeX Gyre Schola on 94.5% of them with no drift over a line. Folio ships all of these.
 */
export const SAME_WIDTHS: Record<string, string[]> = {
  calibri: ['Carlito'],
  arial: ['Liberation Sans', 'Arimo'],
  helvetica: ['Liberation Sans', 'Arimo'],
  'times new roman': ['Liberation Serif', 'Tinos'],
  times: ['Liberation Serif', 'Tinos'],
  'courier new': ['Liberation Mono', 'Cousine'],
  courier: ['Liberation Mono', 'Cousine'],
  'century schoolbook': ['TeX Gyre Schola'],
  'new century schoolbook': ['TeX Gyre Schola'],
  century: ['TeX Gyre Schola'],
};

/**
 * Open fonts that look like the original but set to other widths, so lines may break elsewhere: better than a font of
 * another kind altogether. Caladea is offered as Cambria's match, but measured against Windows 11's Cambria its widths
 * differ on six characters in ten, so here it is only a look-alike.
 */
export const LOOK_ALIKE: Record<string, string[]> = {
  'calibri light': ['Carlito'],
  cambria: ['Caladea'],
  'book antiqua': ['TeX Gyre Pagella'],
  'palatino linotype': ['TeX Gyre Pagella'],
  palatino: ['TeX Gyre Pagella'],
};

/** What stood in for a font a document named, and how close it is. */
export interface FontStandIn {
  family: string;
  usedFamily: string;
  kind: 'same-widths' | 'look-alike' | 'other';
}

export class FontManager {
  private std = new Map<string, StandardHandle>();
  private embedded = new Map<string, EmbeddedHandle>();
  /** Hashing a large font for every word would be slow, and the same bytes are usually handed over each time. */
  private seen = new WeakMap<Uint8Array, EmbeddedHandle>();

  constructor(readonly doc: PdfDocument) {}

  standard(name: StandardFontName): FontHandle {
    let h = this.std.get(name);
    if (!h) {
      const d = new PdfDict({ Type: N('Font'), Subtype: N('Type1'), BaseFont: N(name) });
      if (name !== 'Symbol' && name !== 'ZapfDingbats') d.set('Encoding', N('WinAnsiEncoding'));
      h = new StandardHandle(this.doc.alloc(d), name);
      this.std.set(name, h);
    }
    return h;
  }

  embed(fontBytes: Uint8Array): FontHandle {
    const known = this.seen.get(fontBytes);
    if (known) return known;
    let hash = '';
    for (const x of sha1(fontBytes)) hash += x.toString(16);
    let h = this.embedded.get(hash);
    if (!h) {
      const font = new TrueTypeFont(fontBytes);
      h = new EmbeddedHandle(this.doc, font);
      this.embedded.set(hash, h);
    }
    this.seen.set(fontBytes, h);
    return h;
  }

  /** Fonts a document named that were not here, and what stood in for each. */
  readonly standIns = new Map<string, FontStandIn>();

  /**
   * The font a document asks for by name, where this machine has it or one set to the same widths, then one that looks
   * like it, else the nearest standard one. Each stand-in is recorded, so that a conversion can say what it used.
   */
  forFamily(family: string, text: string, opts: { bold?: boolean; italic?: boolean } = {}): FontHandle {
    const key = family.toLowerCase();
    if (namedProvider && !/^(helvetica|times|times-roman|courier|symbol|zapfdingbats)$/i.test(family)) {
      const tries: Array<[string, FontStandIn['kind'] | null]> = [[family, null], ...(SAME_WIDTHS[key] ?? []).map((n): [string, FontStandIn['kind']] => [n, 'same-widths']), ...(LOOK_ALIKE[key] ?? []).map((n): [string, FontStandIn['kind']] => [n, 'look-alike'])];
      for (const [name, kind] of tries) {
        const bytes = namedProvider(name, opts);
        if (!bytes) continue;
        try {
          const h = this.embed(bytes);
          if (h.canDisplay(text)) {
            if (kind && !this.standIns.has(key)) this.standIns.set(key, { family, usedFamily: name, kind });
            return h;
          }
        } catch {
          // A font this cannot read is as good as absent.
        }
        break;
      }
    }
    const h = this.forText(family, text, opts);
    // Helvetica, Times and Courier are what PDF itself names the standard fonts, and those are not stand-ins.
    if (namedProvider && text.trim() && !this.standIns.has(key) && !/^(helvetica|times|times-roman|courier|symbol|zapfdingbats)$/i.test(family)) {
      this.standIns.set(key, { family, usedFamily: h.program?.familyName || h.name, kind: 'other' });
    }
    return h;
  }

  /** Picks the best available font: the provider first when the text needs it, then Standard 14. */
  forText(family: string, text: string, opts: { bold?: boolean; italic?: boolean; forceEmbed?: boolean } = {}): FontHandle {
    const stdName = closestStandardFont(family, { bold: opts.bold, italic: opts.italic });
    const std = this.standard(stdName);
    if (!opts.forceEmbed && std.canDisplay(text) && (STANDARD_FONT_NAMES as readonly string[]).includes(stdName)) return std;
    const bytes = defaultProvider?.(family, { ...opts, text });
    if (bytes) {
      const h = this.embed(bytes);
      if (h.canDisplay(text) || !std.canDisplay(text)) return h;
    }
    return std;
  }
}

export function fontsOf(doc: PdfDocument): FontManager {
  return ((doc as unknown as { __fonts?: FontManager }).__fonts ??= new FontManager(doc));
}

