import type { PdfDocument } from '../document';
import { PdfDict, PdfObject, isArr, isDict, isName, isNum, isStream } from '../objects';
import { CMap, loadPredefinedCMap, predefinedCodespaces, predefinedUnicodeDecoder } from './cmap';
import { glyphNameForSymbolCode, glyphNameToUnicode, macRomanTable, standardTable, symbolTable, unicodeToGlyphName, winAnsiTable, zapfTable } from './encodings';
import { STANDARD_FONT_NAMES, StandardFontName, closestStandardFont, standardWidth } from './standard14';
import { TrueTypeFont } from './truetype';
import { CffProgram, OutlineOp, Type1Program, cffBytesOf } from './programs';

export interface DecodedGlyph {
  code: number;
  byteLen: number;
  /** Text, or '' when no mapping exists. */
  unicode: string;
  /** Advance in glyph-space thousandths. */
  width: number;
  /** True for the single-byte space, which word spacing applies to (§9.3.3). */
  isSpace: boolean;
}

const stripSubset = (n: string): string => n.replace(/^[A-Z]{6}\+/, '');

/** A font as found in an existing document: read-only decoding, plus re-encoding where possible. */
export function contoursToOutline(program: TrueTypeFont, gid: number): OutlineOp[] {
  const k = 1000 / (program.unitsPerEm || 1000);
  const out: OutlineOp[] = [];
  for (const contour of program.glyphContours(gid)) {
    if (!contour.length) continue;
    // A contour starts on a point on the curve, or halfway between two that are not.
    const n = contour.length;
    let first = contour.findIndex((p) => p.on);
    let start: { x: number; y: number };
    if (first < 0) {
      first = 0;
      start = { x: (contour[0].x + contour[n - 1].x) / 2, y: (contour[0].y + contour[n - 1].y) / 2 };
    } else start = contour[first];
    out.push(['m', start.x * k, start.y * k]);
    let from = start;
    const steps = contour[first].on ? n - 1 : n;
    const offset = contour[first].on ? 1 : 0;
    let control: { x: number; y: number } | null = null;
    const quad = (c: { x: number; y: number }, to: { x: number; y: number }): void => {
      out.push(['c', (from.x + (2 / 3) * (c.x - from.x)) * k, (from.y + (2 / 3) * (c.y - from.y)) * k, (to.x + (2 / 3) * (c.x - to.x)) * k, (to.y + (2 / 3) * (c.y - to.y)) * k, to.x * k, to.y * k]);
      from = to;
    };
    for (let i = 0; i < steps; i++) {
      const p = contour[(first + offset + i) % n];
      if (p.on) {
        if (control) quad(control, p);
        else {
          out.push(['l', p.x * k, p.y * k]);
          from = p;
        }
        control = null;
      } else {
        if (control) quad(control, { x: (control.x + p.x) / 2, y: (control.y + p.y) / 2 });
        control = p;
      }
    }
    if (control) quad(control, start);
    out.push(['h']);
  }
  return out;
}

export class LoadedFont {
  baseFont = 'Unknown';
  subtype = 'Type1';
  isType0 = false;
  isType3 = false;
  embedded = false;
  isSubset = false;
  ascent = 800;
  descent = -200;
  capHeight = 700;
  italicAngle = 0;
  flags = 0;
  stemV = 0;
  fontWeight = 400;
  /** For Type3 fonts: glyph-space to text-space matrix. */
  fontMatrix: number[] = [0.001, 0, 0, 0.001, 0, 0];
  vertical = false;

  private toUni: CMap | null = null;
  private identityToUnicode = false;
  private encoding: Array<string | undefined> | null = null;
  private diffNames = new Map<number, string>();
  private widths = new Map<number, number>();
  private missingWidth = 0;
  private defaultWidth = 1000;
  private stdName: StandardFontName | null = null;
  private cmap: CMap | null = null;
  private predefinedDecoder: ((code: number, len: number) => string | undefined) | null = null;
  private cidOrdering: string | null = null;
  private cidToGid: Uint8Array | null = null;
  private program: TrueTypeFont | null = null;
  private gidToUnicode: Map<number, number> | null = null;
  private revCache: Map<string, number> | null = null;
  private outlines = new Map<number, OutlineOp[] | null>();
  private programs: { type1?: Type1Program; cff?: CffProgram; sfnt?: TrueTypeFont } | undefined;

  constructor(
    readonly doc: PdfDocument,
    readonly dict: PdfDict,
  ) {
    this.subtype = doc.nameOf(dict.get('Subtype')) ?? 'Type1';
    this.baseFont = doc.nameOf(dict.get('BaseFont')) ?? doc.textOf(dict.get('Name')) ?? 'Unknown';
    this.isSubset = /^[A-Z]{6}\+/.test(this.baseFont);
    const tu = doc.resolve(dict.get('ToUnicode'));
    // ToUnicode may be a predefined name: Identity-H means codes are already Unicode.
    if (isName(tu) && /^Identity/.test(tu.name)) this.identityToUnicode = true;
    else if (isStream(tu)) {
      try {
        this.toUni = CMap.parse(doc.streamData(tu));
      } catch {
        /* Text extraction falls back to the encoding. */
      }
    }
    if (this.subtype === 'Type0') this.initType0();
    else this.initSimple();
  }

  get displayName(): string {
    return stripSubset(this.baseFont);
  }

  get isBold(): boolean {
    return this.fontWeight >= 600 || !!(this.flags & (1 << 18)) || /bold|black|heavy/i.test(this.baseFont);
  }
  get isItalic(): boolean {
    return !!(this.flags & (1 << 6)) || this.italicAngle !== 0 || /italic|oblique/i.test(this.baseFont);
  }
  get isSerif(): boolean {
    return !!(this.flags & 2);
  }
  get isFixedPitch(): boolean {
    return !!(this.flags & 1);
  }
  get isSymbolic(): boolean {
    return !!(this.flags & 4);
  }

  private readDescriptor(fd: PdfDict | undefined): void {
    if (!fd) return;
    const d = this.doc;
    this.ascent = d.numberOf(fd.get('Ascent'), this.ascent) || this.ascent;
    this.descent = d.numberOf(fd.get('Descent'), this.descent) || this.descent;
    this.capHeight = d.numberOf(fd.get('CapHeight'), this.capHeight) || this.capHeight;
    this.italicAngle = d.numberOf(fd.get('ItalicAngle'), 0);
    this.flags = d.numberOf(fd.get('Flags'), 0);
    this.stemV = d.numberOf(fd.get('StemV'), 0);
    this.fontWeight = d.numberOf(fd.get('FontWeight'), this.stemV > 120 ? 700 : 400);
    this.missingWidth = d.numberOf(fd.get('MissingWidth'), 0);
    if (this.descent > 0) this.descent = -this.descent;
    const ff = fd.get('FontFile') ?? fd.get('FontFile2') ?? fd.get('FontFile3');
    this.embedded = ff !== undefined;
    const ff2 = d.resolve(fd.get('FontFile2'));
    if (isStream(ff2)) {
      try {
        this.program = new TrueTypeFont(d.streamData(ff2));
      } catch {
        this.program = null;
      }
    }
  }

  private initSimple(): void {
    const d = this.doc;
    const dict = this.dict;
    this.readDescriptor(d.dictOf(dict.get('FontDescriptor')));
    const first = d.numberOf(dict.get('FirstChar'), 0);
    const w = d.arrayOf(dict.get('Widths'));
    if (w) w.forEach((v, i) => {
      const n = d.resolve(v);
      if (isNum(n)) this.widths.set(first + i, n);
    });
    if (this.subtype === 'Type3') {
      this.isType3 = true;
      const m = d.arrayOf(dict.get('FontMatrix'));
      if (m) this.fontMatrix = m.map((x) => d.numberOf(x, 0));
    }
    const clean = stripSubset(this.baseFont);
    if ((STANDARD_FONT_NAMES as readonly string[]).includes(clean)) this.stdName = clean as StandardFontName;
    else if (!this.embedded && !this.isType3) this.stdName = closestStandardFont(clean, { bold: this.isBold, italic: this.isItalic, serif: this.isSerif, mono: this.isFixedPitch });

    let base: Array<string | undefined>;
    const encObj = d.resolve(dict.get('Encoding'));
    let encName = isName(encObj) ? encObj.name : undefined;
    if (isDict(encObj)) {
      const be = d.nameOf(encObj.get('BaseEncoding'));
      if (be) encName = be;
      const diffs = d.arrayOf(encObj.get('Differences'));
      if (diffs) {
        let code = 0;
        for (const it of diffs) {
          const v = d.resolve(it);
          if (isNum(v)) code = v;
          else if (isName(v)) this.diffNames.set(code++, v.name);
        }
      }
    }
    switch (encName) {
      case 'WinAnsiEncoding':
        base = winAnsiTable();
        break;
      case 'MacRomanEncoding':
        base = macRomanTable();
        break;
      case 'StandardEncoding':
        base = standardTable();
        break;
      default:
        if (clean === 'Symbol') base = symbolTable();
        else if (clean === 'ZapfDingbats') base = zapfTable();
        else if (this.subtype === 'TrueType') base = winAnsiTable();
        else base = standardTable();
    }
    this.encoding = base;
  }

  private initType0(): void {
    const d = this.doc;
    this.isType0 = true;
    const desc = d.arrayOf(this.dict.get('DescendantFonts'));
    const cid = d.dictOf(desc?.[0]);
    if (cid) {
      this.readDescriptor(d.dictOf(cid.get('FontDescriptor')));
      const ordering = d.textOf(d.dictOf(cid.get('CIDSystemInfo'))?.get('Ordering'));
      if (ordering && /^(GB1|CNS1|Japan1|Korea1|KR)$/.test(ordering)) this.cidOrdering = ordering;
      this.defaultWidth = d.numberOf(cid.get('DW'), 1000);
      this.parseW(d.arrayOf(cid.get('W')));
      const c2g = d.resolve(cid.get('CIDToGIDMap'));
      if (isStream(c2g)) this.cidToGid = d.streamData(c2g);
    }
    const enc = d.resolve(this.dict.get('Encoding'));
    if (isName(enc)) {
      if (enc.name === 'Identity-H' || enc.name === 'Identity-V') {
        this.cmap = CMap.identity(enc.name === 'Identity-V');
      } else {
        this.predefinedDecoder = predefinedUnicodeDecoder(enc.name);
        const real = loadPredefinedCMap(enc.name);
        if (real) this.cmap = real;
        else {
          this.cmap = new CMap();
          this.cmap.codespaces = predefinedCodespaces(enc.name);
          this.cmap.wmode = enc.name.endsWith('-V') ? 1 : 0;
        }
      }
    } else if (isStream(enc)) {
      this.cmap = CMap.parse(d.streamData(enc));
      const use = d.resolve(enc.dict.get('UseCMap'));
      const useName = isName(use) ? use.name : this.cmap.useCMapName;
      if (useName) {
        this.cmap.parent = loadPredefinedCMap(useName);
        if (this.cmap.codespaces.length === 0) this.cmap.codespaces = this.cmap.parent?.codespaces ?? predefinedCodespaces(useName);
      }
    } else this.cmap = CMap.identity();
    this.vertical = this.cmap.wmode === 1;
  }

  private parseW(w: PdfObject[] | undefined): void {
    if (!w) return;
    const d = this.doc;
    let i = 0;
    while (i < w.length) {
      const c = d.resolve(w[i]);
      const next = d.resolve(w[i + 1]);
      if (!isNum(c)) {
        i++;
        continue;
      }
      if (isArr(next)) {
        next.forEach((v, j) => {
          const n = d.resolve(v);
          if (isNum(n)) this.widths.set(c + j, n);
        });
        i += 2;
      } else if (isNum(next)) {
        const width = d.resolve(w[i + 2]);
        if (isNum(width)) {
          const end = Math.min(next, c + 70000);
          for (let k = c; k <= end; k++) this.widths.set(k, width);
        }
        i += 3;
      } else i++;
    }
  }

  /** The glyph name a simple font's own encoding gives a code. Undefined when it gives none. */
  glyphNameOf(code: number): string | undefined {
    return this.simpleGlyphName(code);
  }

  /** The name from the font dictionary alone, without falling back on what an unencoded font might hold. */
  namedByDictionary(code: number): string | undefined {
    if (this.diffNames.has(code)) return this.diffNames.get(code);
    const enc = this.doc.resolve(this.dict.get('Encoding'));
    const base = isName(enc) ? enc.name : isDict(enc) ? this.doc.nameOf(enc.get('BaseEncoding')) : undefined;
    if (!base) return undefined;
    const u = this.encoding?.[code];
    return u ? unicodeToGlyphName(u.codePointAt(0)!) : undefined;
  }

  /** What the font's own ToUnicode map says about a code, and nothing else. */
  toUnicodeMapOf(code: number): string | undefined {
    return this.toUni?.toUnicode(code);
  }

  /** The path a code draws, in thousandths of an em, or null when the font in the file cannot say. */
  outlineOf(code: number): OutlineOp[] | null {
    let cached = this.outlines.get(code);
    if (cached === undefined) {
      try {
        cached = this.readOutline(code);
      } catch {
        cached = null;
      }
      this.outlines.set(code, cached);
    }
    return cached;
  }

  private readOutline(code: number): OutlineOp[] | null {
    const d = this.doc;
    const owner = this.isType0 ? d.dictOf(d.arrayOf(this.dict.get('DescendantFonts'))?.[0]) : this.dict;
    const fd = d.dictOf(owner?.get('FontDescriptor'));
    if (!fd) return null;
    if (this.programs === undefined) {
      this.programs = {};
      const file1 = d.resolve(fd.get('FontFile'));
      const file3 = d.resolve(fd.get('FontFile3'));
      if (isStream(file1)) this.programs.type1 = new Type1Program(d.streamData(file1));
      else if (isStream(file3)) {
        const data = d.streamData(file3);
        if (data[0] === 0x4f && data[1] === 0x54 || data[0] === 0 && data[1] === 1) {
          const sfnt = new TrueTypeFont(data);
          if (sfnt.isCff) this.programs.cff = new CffProgram(cffBytesOf(data));
          else this.programs.sfnt = sfnt;
        } else this.programs.cff = new CffProgram(data);
      }
    }
    const { type1, cff, sfnt } = this.programs;
    const program = sfnt ?? this.program;
    if (this.isType0) {
      const cid = this.cmap!.toCid(code);
      if (cff) return cff.outline(cff.isCid ? cff.gidOfCid(cid) ?? 0 : cff.gidOfCid(cid) ?? 0);
      if (program) return contoursToOutline(program, this.cidToGid ? (this.cidToGid[cid * 2] << 8) | this.cidToGid[cid * 2 + 1] : cid);
      return null;
    }
    const named = this.diffNames.get(code) ?? this.namedByDictionary(code) ?? (this.encoding ? this.simpleGlyphName(code) : undefined);
    if (type1) {
      const fallback = type1.encoding.get(code) ?? (type1.usesStandardEncoding ? this.simpleGlyphName(code) : undefined);
      const name = named && type1.charStrings.has(named) ? named : fallback ?? named ?? '.notdef';
      return type1.outline(name) ?? type1.outline('.notdef');
    }
    if (cff) {
      if (cff.isCid) return cff.outline(code);
      const gid = (named !== undefined ? cff.gidOfName(named) : undefined) ?? cff.encoding.get(code) ?? 0;
      return cff.outline(gid);
    }
    if (program) {
      let gid = 0;
      const unicode = named ? glyphNameToUnicode(named) : undefined;
      const t31 = program.cmapTable(3, 1);
      const t30 = program.cmapTable(3, 0);
      const t10 = program.cmapTable(1, 0);
      if (!this.isSymbolic || !t30) {
        if (t31 && unicode) gid = t31(unicode.codePointAt(0)!);
        if (!gid && named) gid = program.glyphByName(named) ?? 0;
      }
      if (!gid && t30) gid = t30(code) || t30(0xf000 + code);
      if (!gid && t10) gid = t10(code);
      if (!gid && t31) gid = t31(code);
      return contoursToOutline(program, gid);
    }
    return null;
  }

  /** The CID a composite font gives a code. */
  cidOfCode(code: number): number {
    return this.cmap?.toCid(code) ?? code;
  }

  /** Widths written in the dictionary, by code for simple fonts and by CID for composite ones. */
  get writtenWidths(): ReadonlyMap<number, number> {
    return this.widths;
  }

  get defaultCidWidth(): number {
    return this.defaultWidth;
  }

  /** The text a code stands for, as far as the file says. Empty when it does not. */
  unicodeOfCode(code: number, len = 1): string {
    return this.isType0 ? this.cidUnicode(code, len, this.cmap!.toCid(code)) : this.simpleUnicode(code);
  }

  private simpleGlyphName(code: number): string | undefined {
    const diff = this.diffNames.get(code);
    if (diff) return diff;
    const clean = stripSubset(this.baseFont);
    if (clean === 'Symbol' || clean === 'ZapfDingbats') return glyphNameForSymbolCode(clean, code);
    const u = this.encoding?.[code];
    return u ? unicodeToGlyphName(u.codePointAt(0)!) : undefined;
  }

  private simpleWidth(code: number): number {
    const w = this.widths.get(code);
    if (w !== undefined) return w;
    if (this.missingWidth) return this.missingWidth;
    if (this.stdName) {
      const name = this.simpleGlyphName(code);
      if (name) {
        const m = standardWidth(this.stdName, name);
        if (m !== undefined) return m;
      }
    }
    return this.widths.size ? 0 : 500;
  }

  private simpleUnicode(code: number): string {
    const tu = this.toUni?.toUnicode(code);
    if (tu !== undefined) return tu;
    const diff = this.diffNames.get(code);
    if (diff) {
      const u = glyphNameToUnicode(diff);
      if (u) return u;
      // Subsetters often name glyphs after their code: "g65", "C65", "cid65", "G041".
      const m = /^(?:g|G|c|C|cid|glyph|Char|char|index)(\d+)$/.exec(diff) ?? /^[a-zA-Z]{1,2}(\d{2,3})$/.exec(diff);
      if (m) {
        const v = parseInt(m[1], 10);
        if (v >= 32 && v < 0x10000) return String.fromCodePoint(v);
      }
      const hex = /^(?:g|G|x|X)([0-9A-Fa-f]{2,4})$/.exec(diff);
      if (hex) {
        const v = parseInt(hex[1], 16);
        if (v >= 32) return String.fromCodePoint(v);
      }
      return this.encoding?.[code] ?? '';
    }
    return this.encoding?.[code] ?? '';
  }

  private cidUnicode(code: number, len: number, cid: number): string {
    const tu = this.toUni?.toUnicode(code);
    if (tu !== undefined) return tu;
    if (this.identityToUnicode && code > 0) return String.fromCodePoint(code);
    if (this.predefinedDecoder) {
      const s = this.predefinedDecoder(code, len);
      if (s) return s;
    }
    if (this.cidOrdering) {
      const s = loadPredefinedCMap(`Adobe-${this.cidOrdering}-UCS2`)?.toUnicode(cid);
      if (s) return s;
    }
    if (this.program) {
      if (!this.gidToUnicode) this.gidToUnicode = this.program.buildReverseCmap();
      const gid = this.cidToGid ? (this.cidToGid[cid * 2] << 8) | this.cidToGid[cid * 2 + 1] : cid;
      const cp = this.gidToUnicode.get(gid);
      if (cp) return String.fromCodePoint(cp);
    }
    // Non-embedded Windows core fonts written with Identity-H: codes are glyph ids, and in these
    // fonts glyphs 3 to 97 run in ASCII order from the space.
    if (!this.embedded && this.cmap?.isIdentity && code >= 3 && code <= 97 && /Arial|Times|Courier|Verdana|Tahoma|Georgia|Trebuchet/i.test(this.baseFont)) return String.fromCharCode(code + 29);
    return '';
  }

  decode(bytes: Uint8Array): DecodedGlyph[] {
    const out: DecodedGlyph[] = [];
    if (this.isType0) {
      const cmap = this.cmap!;
      let p = 0;
      while (p < bytes.length) {
        const { code, len } = cmap.readCode(bytes, p);
        const cid = cmap.toCid(code);
        const width = this.widths.get(cid) ?? this.defaultWidth;
        out.push({ code, byteLen: len, unicode: this.cidUnicode(code, len, cid), width, isSpace: len === 1 && code === 32 });
        p += len;
      }
      return out;
    }
    // Word processors wrote non-embedded Chinese fonts as simple fonts, with GBK text and GBK font names.
    const gbk = !this.embedded && this.subtype === 'TrueType' && /[\x81-\xfe][\x40-\xfe]/.test(this.baseFont) ? gbkDecoder() : null;
    for (let i = 0; i < bytes.length; i++) {
      const code = bytes[i];
      if (gbk && code >= 0x81 && code <= 0xfe && bytes[i + 1] >= 0x40 && i + 1 < bytes.length) {
        const unicode = gbk.decode(bytes.subarray(i, i + 2));
        out.push({ code: (code << 8) | bytes[i + 1], byteLen: 2, unicode, width: this.simpleWidth(code) + this.simpleWidth(bytes[i + 1]), isSpace: false });
        i++;
        continue;
      }
      out.push({ code, byteLen: 1, unicode: this.simpleUnicode(code), width: this.simpleWidth(code), isSpace: code === 32 });
    }
    return out;
  }

  /** Re-encodes text with this font's existing codes. Null when any character lacks a glyph here. */
  encode(text: string): Uint8Array | null {
    const rev = this.reverseMap();
    const out: number[] = [];
    for (const ch of text) {
      const code = rev.get(ch);
      if (code === undefined) return null;
      const length = this.isType0 ? this.codeLength(code) : code > 255 ? 2 : 1;
      for (let b = length - 1; b >= 0; b--) out.push(Math.floor(code / 256 ** b) & 0xff);
    }
    return Uint8Array.from(out);
  }

  /** How many bytes a code takes in a composite font, which its CMap says. */
  private codeLength(code: number): number {
    const spaces = this.cmap?.codespaces ?? [];
    let best = 0;
    for (const cs of spaces) {
      if (code >= cs.low && code <= cs.high && (!best || cs.bytes < best)) best = cs.bytes;
    }
    return best || 2;
  }

  widthOfCode(code: number): number {
    if (this.isType0) return this.widths.get(this.cmap!.toCid(code)) ?? this.defaultWidth;
    return this.simpleWidth(code);
  }

  private reverseMap(): Map<string, number> {
    if (this.revCache) return this.revCache;
    const rev = new Map<string, number>();
    if (this.isType0) {
      if (this.toUni) {
        for (const [code, s] of this.toUni.unicodeEntries()) {
          if (rev.has(s) || !this.hasGlyph(code, s)) continue;
          rev.set(s, code);
        }
      }
    } else {
      for (let code = 255; code >= 0; code--) {
        // A code without a width entry in a subset font has no glyph to show.
        if (this.embedded && this.isSubset && !this.widths.get(code)) continue;
        const s = this.simpleUnicode(code);
        if (s) rev.set(s, code);
      }
    }
    this.revCache = rev;
    return rev;
  }

  /** A subset keeps only the glyphs it uses, though its map of characters may say more. */
  private hasGlyph(code: number, text: string): boolean {
    if (!this.embedded || !this.isSubset) return true;
    const cid = this.cmap!.toCid(code);
    if (this.widths.size && !this.widths.has(cid)) return false;
    if (!this.program || !text.trim()) return true;
    const gid = this.cidToGid ? (this.cidToGid[cid * 2] << 8) | this.cidToGid[cid * 2 + 1] : cid;
    return !!this.program.glyphBounds(gid);
  }

  /** What a page has this font drawing is there to use again, whatever its maps of characters say. */
  learn(character: string, code: number): void {
    const rev = this.reverseMap();
    if (!rev.has(character)) rev.set(character, code);
  }

  canEncode(text: string): boolean {
    return this.encode(text) !== null;
  }

  widthOfText(text: string): number {
    const b = this.encode(text);
    if (!b) return 0;
    return this.decode(b).reduce((a, g) => a + g.width, 0);
  }

  /** Whether the embedded program can be reused: broken for fonts missing an encoding or subset coverage. */
  get standardEquivalent(): StandardFontName {
    return this.stdName ?? closestStandardFont(this.baseFont, { bold: this.isBold, italic: this.isItalic, serif: this.isSerif, mono: this.isFixedPitch });
  }
}

const fontCaches = new WeakMap<PdfDict, LoadedFont>();

/** Forgets what was read from a font dictionary, once it has been changed. */
export function forgetFont(dict: PdfDict): void {
  fontCaches.delete(dict);
}

export function loadFont(doc: PdfDocument, fontObj: PdfObject | undefined): LoadedFont | null {
  const d = doc.dictOf(fontObj);
  if (!d) return null;
  let f = fontCaches.get(d);
  if (!f) {
    f = new LoadedFont(doc, d);
    fontCaches.set(d, f);
  }
  return f;
}

let gbkCache: TextDecoder | null | undefined;
function gbkDecoder(): TextDecoder | null {
  if (gbkCache === undefined) {
    try {
      gbkCache = new TextDecoder('gbk');
    } catch {
      gbkCache = null;
    }
  }
  return gbkCache;
}
