/** TrueType / OpenType reader and glyf subsetter. */
import { MathTable } from './math-table';
import { rebuildSfnt } from './programs';

interface TableRec {
  offset: number;
  length: number;
}

/** The standard Macintosh glyph order, which the post table counts from. */
export const MAC_GLYPH_NAMES: readonly string[] = (
  '.notdef .null nonmarkingreturn space exclam quotedbl numbersign dollar percent ampersand quotesingle parenleft parenright asterisk plus comma hyphen period slash zero one two three four five six seven eight nine colon semicolon less equal greater question at ' +
  'A B C D E F G H I J K L M N O P Q R S T U V W X Y Z bracketleft backslash bracketright asciicircum underscore grave a b c d e f g h i j k l m n o p q r s t u v w x y z braceleft bar braceright asciitilde ' +
  'Adieresis Aring Ccedilla Eacute Ntilde Odieresis Udieresis aacute agrave acircumflex adieresis atilde aring ccedilla eacute egrave ecircumflex edieresis iacute igrave icircumflex idieresis ntilde oacute ograve ocircumflex odieresis otilde uacute ugrave ucircumflex udieresis ' +
  'dagger degree cent sterling section bullet paragraph germandbls registered copyright trademark acute dieresis notequal AE Oslash infinity plusminus lessequal greaterequal yen mu partialdiff summation product pi integral ordfeminine ordmasculine Omega ae oslash questiondown exclamdown logicalnot radical florin approxequal Delta guillemotleft guillemotright ellipsis nonbreakingspace ' +
  'Agrave Atilde Otilde OE oe endash emdash quotedblleft quotedblright quoteleft quoteright divide lozenge ydieresis Ydieresis fraction currency guilsinglleft guilsinglright fi fl daggerdbl periodcentered quotesinglbase quotedblbase perthousand ' +
  'Acircumflex Ecircumflex Aacute Edieresis Egrave Iacute Icircumflex Idieresis Igrave Oacute Ocircumflex apple Ograve Uacute Ucircumflex Ugrave dotlessi circumflex tilde macron breve dotaccent ring cedilla hungarumlaut ogonek caron ' +
  'Lslash lslash Scaron scaron Zcaron zcaron brokenbar Eth eth Yacute yacute Thorn thorn minus multiply onesuperior twosuperior threesuperior onehalf onequarter threequarters franc Gbreve gbreve Idotaccent Scedilla scedilla Cacute cacute Ccaron ccaron dcroat'
).split(' ');

const encTag = (s: string): number => (s.charCodeAt(0) << 24) | (s.charCodeAt(1) << 16) | (s.charCodeAt(2) << 8) | s.charCodeAt(3);

export class TrueTypeFont {
  readonly view: DataView;
  readonly tables = new Map<string, TableRec>();
  readonly isCff: boolean;
  unitsPerEm = 1000;
  numGlyphs = 0;
  numHMetrics = 0;
  ascent = 800;
  lineGap = 0;
  /** A line as Windows programs set it: above and below the baseline, and any further space between lines. */
  lineAscent = 800;
  lineDescent = 200;
  lineExternal = 0;
  descent = -200;
  capHeight = 700;
  xHeight = 500;
  bbox: [number, number, number, number] = [0, -200, 1000, 800];
  italicAngle = 0;
  weightClass = 400;
  isFixedPitch = false;
  isSerif = false;
  postScriptName = 'Font';
  familyName = '';
  fullName = '';
  styleName = '';
  private locaLong = false;
  private cmap: ((cp: number) => number) | null = null;
  private postNames: Map<string, number> | null = null;
  /** Fonts with restricted embedding rights report it; we honour that in the UI. */
  fsType = 0;

  constructor(readonly data: Uint8Array, collectionIndex = 0) {
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let base = 0;
    const tag0 = this.view.getUint32(0);
    if (tag0 === encTag('ttcf')) base = this.view.getUint32(12 + collectionIndex * 4);
    const numTables = this.view.getUint16(base + 4);
    const sfnt = this.view.getUint32(base);
    this.isCff = sfnt === encTag('OTTO');
    for (let i = 0; i < numTables; i++) {
      const p = base + 12 + i * 16;
      const tag = String.fromCharCode(data[p], data[p + 1], data[p + 2], data[p + 3]);
      this.tables.set(tag, { offset: this.view.getUint32(p + 8), length: this.view.getUint32(p + 12) });
    }
    this.readMeta();
  }

  /** One font out of a collection, as a font file of its own: the one named, or else the first. */
  static singleFromCollection(data: Uint8Array, wanted: string): Uint8Array {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const count = view.getUint32(8);
    const clean = (s: string): string => s.replace(/[\s,_-]/g, '').toLowerCase();
    let chosen = 0;
    for (let i = 0; i < count; i++) {
      const f = new TrueTypeFont(data, i);
      if (clean(f.postScriptName) === clean(wanted) || clean(f.fullName) === clean(wanted)) {
        chosen = i;
        break;
      }
    }
    return TrueTypeFont.singleByIndex(data, chosen);
  }

  /** One font out of a collection, by its place there, as a font file of its own. */
  static singleByIndex(data: Uint8Array, index: number): Uint8Array {
    const f = new TrueTypeFont(data, index);
    const tags = [...f.tables.keys()].sort();
    const head = 12 + tags.length * 16;
    const size = tags.reduce((a, t) => a + ((f.tables.get(t)!.length + 3) & ~3), head);
    const out = new Uint8Array(size);
    const w = new DataView(out.buffer);
    w.setUint32(0, 0x00010000);
    w.setUint16(4, tags.length);
    let at = head;
    tags.forEach((tag, i) => {
      const rec = f.tables.get(tag)!;
      const p = 12 + i * 16;
      for (let k = 0; k < 4; k++) out[p + k] = tag.charCodeAt(k);
      out.set(data.subarray(rec.offset, rec.offset + rec.length), at);
      w.setUint32(p + 8, at);
      w.setUint32(p + 12, rec.length);
      at += (rec.length + 3) & ~3;
    });
    return out;
  }

  private kernPairs: ((left: number, right: number) => number) | undefined;

  /** How much closer or further apart a pair of glyphs sits than their widths say, in font units. */
  kerning(left: number, right: number): number {
    this.kernPairs ??= this.readKerning();
    return this.kernPairs(left, right);
  }

  private readKerning(): (left: number, right: number) => number {
    const gpos = this.tables.get('GPOS');
    if (gpos) {
      try {
        const found = this.readGposKerning(gpos.offset);
        if (found) return found;
      } catch {
        // A table this cannot follow means no kerning from it.
      }
    }
    const kern = this.tables.get('kern');
    if (kern) {
      try {
        const v = this.view;
        const pairs = new Map<number, number>();
        const tables = v.getUint16(kern.offset + 2);
        let at = kern.offset + 4;
        for (let t = 0; t < tables && t < 8; t++) {
          const length = v.getUint16(at + 2);
          const coverage = v.getUint16(at + 4);
          if (coverage >> 8 === 0 && coverage & 1) {
            const count = v.getUint16(at + 6);
            for (let i = 0; i < count; i++) {
              const p = at + 14 + i * 6;
              pairs.set(v.getUint16(p) * 65536 + v.getUint16(p + 2), v.getInt16(p + 4));
            }
          }
          at += length;
        }
        if (pairs.size) return (l, r) => pairs.get(l * 65536 + r) ?? 0;
      } catch {
        // As above.
      }
    }
    return () => 0;
  }

  private readGposKerning(base: number): ((left: number, right: number) => number) | null {
    const v = this.view;
    const u16 = (o: number): number => v.getUint16(o);
    const tagAt = (r: number): string => String.fromCharCode(v.getUint8(r), v.getUint8(r + 1), v.getUint8(r + 2), v.getUint8(r + 3));
    const scripts = base + u16(base + 4);
    const features = base + u16(base + 6);
    const lookups = base + u16(base + 8);
    const scriptCount = u16(scripts);
    let scriptAt = 0;
    for (const wanted of ['latn', 'DFLT']) {
      for (let i = 0; i < scriptCount && !scriptAt; i++) {
        const r = scripts + 2 + i * 6;
        if (tagAt(r) === wanted) scriptAt = scripts + u16(r + 4);
      }
      if (scriptAt) break;
    }
    if (!scriptAt) return null;
    const defaultLang = u16(scriptAt);
    if (!defaultLang) return null;
    const lang = scriptAt + defaultLang;
    const chosen = new Set<number>();
    const featureCount = u16(lang + 4);
    for (let i = 0; i < featureCount; i++) {
      const index = u16(lang + 6 + i * 2);
      const r = features + 2 + index * 6;
      if (tagAt(r) !== 'kern') continue;
      const table = features + u16(r + 4);
      const count = u16(table + 2);
      for (let k = 0; k < count; k++) chosen.add(u16(table + 4 + k * 2));
    }
    if (!chosen.size) return null;
    type Sub = (left: number, right: number) => number | null;
    const coverage = (at: number): Map<number, number> => {
      const map = new Map<number, number>();
      const format = u16(at);
      const count = u16(at + 2);
      if (format === 1) for (let i = 0; i < count; i++) map.set(u16(at + 4 + i * 2), i);
      else if (format === 2) {
        for (let i = 0; i < count; i++) {
          const r = at + 4 + i * 6;
          const [first, last, start] = [u16(r), u16(r + 2), u16(r + 4)];
          for (let g = first; g <= last; g++) map.set(g, start + g - first);
        }
      }
      return map;
    };
    const classes = (at: number): Map<number, number> => {
      const map = new Map<number, number>();
      const format = u16(at);
      if (format === 1) {
        const first = u16(at + 2);
        const count = u16(at + 4);
        for (let i = 0; i < count; i++) map.set(first + i, u16(at + 6 + i * 2));
      } else if (format === 2) {
        const count = u16(at + 2);
        for (let i = 0; i < count; i++) {
          const r = at + 4 + i * 6;
          const [first, last, value] = [u16(r), u16(r + 2), u16(r + 4)];
          for (let g = first; g <= last; g++) map.set(g, value);
        }
      }
      return map;
    };
    const bits = (x: number): number => {
      let n = 0;
      for (let f = x; f; f &= f - 1) n++;
      return n;
    };
    const advance = (at: number, format: number): number => {
      // X advance comes after X and Y placement, for those that have them.
      if (!(format & 4)) return 0;
      return v.getInt16(at + bits(format & 3) * 2);
    };
    const pairSubtable = (at: number): Sub | null => {
      const format = u16(at);
      const covered = coverage(at + u16(at + 2));
      const [valueA, valueB] = [u16(at + 4), u16(at + 6)];
      const sizeA = bits(valueA) * 2;
      const sizeB = bits(valueB) * 2;
      if (format === 1) {
        return (l, r) => {
          const i = covered.get(l);
          if (i === undefined) return null;
          const set = at + u16(at + 10 + i * 2);
          let low = 0;
          let high = u16(set) - 1;
          const record = 2 + sizeA + sizeB;
          while (low <= high) {
            const mid = (low + high) >> 1;
            const p = set + 2 + mid * record;
            const g = u16(p);
            if (g === r) return advance(p + 2, valueA);
            if (g < r) low = mid + 1;
            else high = mid - 1;
          }
          return null;
        };
      }
      if (format === 2) {
        const class1 = classes(at + u16(at + 8));
        const class2 = classes(at + u16(at + 10));
        const [count1, count2] = [u16(at + 12), u16(at + 14)];
        return (l, r) => {
          if (!covered.has(l)) return null;
          const c1 = class1.get(l) ?? 0;
          const c2 = class2.get(r) ?? 0;
          if (c1 >= count1 || c2 >= count2) return 0;
          return advance(at + 16 + (c1 * count2 + c2) * (sizeA + sizeB), valueA);
        };
      }
      return null;
    };
    const chains: Sub[][] = [];
    for (const index of [...chosen].sort((a, b) => a - b)) {
      const at = lookups + u16(lookups + 2 + index * 2);
      const declared = u16(at);
      const count = u16(at + 4);
      const subs: Sub[] = [];
      for (let i = 0; i < count; i++) {
        let table = at + u16(at + 6 + i * 2);
        let type = declared;
        if (type === 9) {
          type = u16(table + 2);
          table += v.getUint32(table + 4);
        }
        if (type !== 2) continue;
        const sub = pairSubtable(table);
        if (sub) subs.push(sub);
      }
      if (subs.length) chains.push(subs);
    }
    if (!chains.length) return null;
    const seen = new Map<number, number>();
    return (l, r) => {
      const key = l * 65536 + r;
      let value = seen.get(key);
      if (value === undefined) {
        value = 0;
        for (const subs of chains) {
          for (const sub of subs) {
            const got = sub(l, r);
            if (got !== null) {
              value += got;
              break;
            }
          }
        }
        seen.set(key, value);
      }
      return value;
    };
  }

  private t(tag: string): TableRec {
    const r = this.tables.get(tag);
    if (!r) throw new Error(`Font is missing required table '${tag}'`);
    return r;
  }

  private readMeta(): void {
    const v = this.view;
    const head = this.t('head').offset;
    this.unitsPerEm = v.getUint16(head + 18) || 1000;
    this.bbox = [v.getInt16(head + 36), v.getInt16(head + 38), v.getInt16(head + 40), v.getInt16(head + 42)];
    this.locaLong = v.getInt16(head + 50) === 1;
    const hhea = this.t('hhea').offset;
    this.ascent = v.getInt16(hhea + 4);
    this.descent = v.getInt16(hhea + 6);
    this.lineGap = v.getInt16(hhea + 8);
    this.lineAscent = this.ascent;
    this.lineDescent = -this.descent;
    this.lineExternal = Math.max(0, this.lineGap);
    this.numHMetrics = v.getUint16(hhea + 34);
    this.numGlyphs = v.getUint16(this.t('maxp').offset + 4);
    const os2 = this.tables.get('OS/2');
    if (os2) {
      this.weightClass = v.getUint16(os2.offset + 4);
      this.fsType = v.getUint16(os2.offset + 8);
      const ver = v.getUint16(os2.offset);
      if (os2.length >= 78) {
        const typographic = !!(v.getUint16(os2.offset + 62) & 0x80);
        if (typographic) {
          this.lineAscent = v.getInt16(os2.offset + 68);
          this.lineDescent = -v.getInt16(os2.offset + 70);
          this.lineExternal = Math.max(0, v.getInt16(os2.offset + 72));
        } else {
          const [winAscent, winDescent] = [v.getUint16(os2.offset + 74), v.getUint16(os2.offset + 76)];
          if (winAscent + winDescent > 0) {
            this.lineExternal = Math.max(0, this.lineGap - (winAscent + winDescent - (this.ascent - this.descent)));
            this.lineAscent = winAscent;
            this.lineDescent = winDescent;
          }
        }
      }
      if (os2.length >= 72) {
        const typoAsc = v.getInt16(os2.offset + 68);
        const typoDesc = v.getInt16(os2.offset + 70);
        if (typoAsc) this.ascent = Math.max(this.ascent, typoAsc);
        if (typoDesc) this.descent = Math.min(this.descent, typoDesc);
      }
      if (ver >= 2 && os2.length >= 90) {
        this.xHeight = v.getInt16(os2.offset + 86);
        this.capHeight = v.getInt16(os2.offset + 88);
      } else {
        this.capHeight = this.ascent;
        this.xHeight = Math.round(this.ascent * 0.7);
      }
      const panose0 = this.data[os2.offset + 32];
      const serifStyle = this.data[os2.offset + 33];
      this.isSerif = panose0 === 2 && serifStyle >= 2 && serifStyle <= 10;
    }
    const post = this.tables.get('post');
    if (post) {
      this.italicAngle = v.getInt32(post.offset + 4) / 65536;
      this.isFixedPitch = v.getUint32(post.offset + 12) !== 0;
    }
    this.readNames();
  }

  private readNames(): void {
    const n = this.tables.get('name');
    if (!n) return;
    const v = this.view;
    const count = v.getUint16(n.offset + 2);
    const strOff = n.offset + v.getUint16(n.offset + 4);
    const found: Record<number, string> = {};
    for (let i = 0; i < count; i++) {
      const p = n.offset + 6 + i * 12;
      const platform = v.getUint16(p);
      const lang = v.getUint16(p + 4);
      const id = v.getUint16(p + 6);
      const len = v.getUint16(p + 8);
      const off = strOff + v.getUint16(p + 10);
      if (id !== 1 && id !== 2 && id !== 4 && id !== 6) continue;
      if (off + len > this.data.length) continue;
      let s = '';
      if (platform === 3 || platform === 0) {
        if (platform === 3 && lang !== 0x409 && found[id]) continue;
        for (let j = 0; j + 1 < len; j += 2) s += String.fromCharCode(v.getUint16(off + j));
      } else if (!found[id]) {
        for (let j = 0; j < len; j++) s += String.fromCharCode(this.data[off + j]);
      } else continue;
      found[id] = s;
    }
    this.familyName = found[1] ?? '';
    this.styleName = found[2] ?? '';
    this.fullName = found[4] ?? this.familyName;
    this.postScriptName = (found[6] ?? this.fullName ?? 'Font').replace(/[^A-Za-z0-9\-_+]/g, '');
  }

  scale(v: number): number {
    return (v * 1000) / this.unitsPerEm;
  }

  /** Advance width in font units. */
  advance(gid: number): number {
    const hmtx = this.t('hmtx').offset;
    const i = Math.min(gid, this.numHMetrics - 1);
    return this.view.getUint16(hmtx + i * 4);
  }

  /** Unicode code point to glyph id; 0 when unmapped. */
  glyphForCodePoint(cp: number): number {
    if (!this.cmap) this.cmap = this.buildCmap();
    return this.cmap(cp);
  }

  /** Reverse Unicode map: used to recover text when a PDF font has no /ToUnicode. */
  buildReverseCmap(): Map<number, number> {
    const rev = new Map<number, number>();
    for (let cp = 0x20; cp < 0xfffe; cp++) {
      const g = this.glyphForCodePoint(cp);
      if (g && !rev.has(g)) rev.set(g, cp);
    }
    return rev;
  }

  private buildCmap(): (cp: number) => number {
    const rec = this.tables.get('cmap');
    if (!rec) return () => 0;
    const v = this.view;
    const n = v.getUint16(rec.offset + 2);
    let best = -1;
    let bestScore = -1;
    for (let i = 0; i < n; i++) {
      const p = rec.offset + 4 + i * 8;
      const plat = v.getUint16(p);
      const enc = v.getUint16(p + 2);
      const off = rec.offset + v.getUint32(p + 4);
      const fmt = v.getUint16(off);
      let score = 0;
      if (plat === 3 && enc === 10 && fmt === 12) score = 6;
      else if (plat === 0 && fmt === 12) score = 5;
      else if (plat === 3 && enc === 1 && fmt === 4) score = 4;
      else if (plat === 0 && fmt === 4) score = 3;
      else if (plat === 3 && enc === 0 && fmt === 4) score = 2;
      else if (plat === 1 && fmt === 0) score = 1;
      if (score > bestScore) {
        bestScore = score;
        best = off;
      }
    }
    if (best < 0) return () => 0;
    return this.lookupAt(best, bestScore === 2);
  }

  /** One particular cmap subtable, for fonts that must be read by the rules for symbolic fonts. Null when absent. */
  cmapTable(platform: number, encoding: number): ((code: number) => number) | null {
    const rec = this.tables.get('cmap');
    if (!rec || rec.offset + 4 > this.data.length) return null;
    const v = this.view;
    const n = v.getUint16(rec.offset + 2);
    for (let i = 0; i < n; i++) {
      const p = rec.offset + 4 + i * 8;
      if (p + 8 > this.data.length) return null;
      if (v.getUint16(p) === platform && v.getUint16(p + 2) === encoding) {
        const off = rec.offset + v.getUint32(p + 4);
        return off + 2 <= this.data.length ? this.lookupAt(off, false) : null;
      }
    }
    return null;
  }

  /** A glyph by the name in the post table, for files that name their glyphs. Undefined when not named there. */
  glyphByName(name: string): number | undefined {
    if (!this.postNames) {
      this.postNames = new Map();
      const rec = this.tables.get('post');
      if (rec && rec.offset + 34 <= this.data.length) {
        const v = this.view;
        const format = v.getUint32(rec.offset);
        if (format === 0x00010000) MAC_GLYPH_NAMES.forEach((n, g) => this.postNames!.set(n, g));
        else if (format === 0x00020000) {
          const n = v.getUint16(rec.offset + 32);
          const end = Math.min(rec.offset + rec.length, this.data.length);
          const strings: string[] = [];
          let q = rec.offset + 34 + n * 2;
          while (q < end) {
            const len = this.data[q++];
            let t = '';
            for (let i = 0; i < len && q + i < end; i++) t += String.fromCharCode(this.data[q + i]);
            strings.push(t);
            q += len;
          }
          for (let g = 0; g < n && rec.offset + 36 + g * 2 <= end; g++) {
            const index = v.getUint16(rec.offset + 34 + g * 2);
            const glyphName = index < 258 ? MAC_GLYPH_NAMES[index] : strings[index - 258];
            if (glyphName && !this.postNames.has(glyphName)) this.postNames.set(glyphName, g);
          }
        }
      }
    }
    return this.postNames.get(name);
  }

  /** How many encodings the cmap table holds. */
  get cmapCount(): number {
    const rec = this.tables.get('cmap');
    return rec && rec.offset + 4 <= this.data.length ? this.view.getUint16(rec.offset + 2) : 0;
  }

  private lookupAt(best: number, symbolic0: boolean): (cp: number) => number {
    const v = this.view;
    const fmt = v.getUint16(best);
    if (fmt === 6) {
      const first = v.getUint16(best + 6);
      const count = v.getUint16(best + 8);
      return (cp) => (cp >= first && cp < first + count && best + 10 + (cp - first) * 2 + 2 <= this.data.length ? v.getUint16(best + 10 + (cp - first) * 2) : 0);
    }
    if (fmt === 12) {
      const nGroups = v.getUint32(best + 12);
      return (cp) => {
        let lo = 0;
        let hi = nGroups - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const p = best + 16 + mid * 12;
          const start = v.getUint32(p);
          const end = v.getUint32(p + 4);
          if (cp < start) hi = mid - 1;
          else if (cp > end) lo = mid + 1;
          else return v.getUint32(p + 8) + cp - start;
        }
        return 0;
      };
    }
    if (fmt === 4) {
      const segX2 = v.getUint16(best + 6);
      const endO = best + 14;
      const startO = endO + segX2 + 2;
      const deltaO = startO + segX2;
      const rangeO = deltaO + segX2;
      const symbolic = symbolic0;
      return (cp0) => {
        let cp = cp0;
        if (symbolic && cp < 0x100) cp += 0xf000;
        if (cp > 0xffff) return 0;
        let lo = 0;
        let hi = segX2 / 2 - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const end = v.getUint16(endO + mid * 2);
          const start = v.getUint16(startO + mid * 2);
          if (cp > end) lo = mid + 1;
          else if (cp < start) hi = mid - 1;
          else {
            const ro = v.getUint16(rangeO + mid * 2);
            const delta = v.getInt16(deltaO + mid * 2);
            if (ro === 0) return (cp + delta) & 0xffff;
            const gp = rangeO + mid * 2 + ro + (cp - start) * 2;
            if (gp + 2 > this.data.length) return 0;
            const g = v.getUint16(gp);
            return g ? (g + delta) & 0xffff : 0;
          }
        }
        return 0;
      };
    }
    if (fmt === 0) {
      return (cp) => (cp < 256 ? this.data[best + 6 + cp] : 0);
    }
    return () => 0;
  }

  private glyphRange(gid: number): [number, number] {
    const loca = this.t('loca').offset;
    const glyf = this.t('glyf').offset;
    if (this.locaLong) {
      return [glyf + this.view.getUint32(loca + gid * 4), glyf + this.view.getUint32(loca + (gid + 1) * 4)];
    }
    return [glyf + this.view.getUint16(loca + gid * 2) * 2, glyf + this.view.getUint16(loca + (gid + 1) * 2) * 2];
  }

  /** A table's bytes as they stand in the file, for those read elsewhere. */
  tableBytes(tag: string): Uint8Array | null {
    const rec = this.tables.get(tag);
    return rec ? this.data.subarray(rec.offset, rec.offset + rec.length) : null;
  }

  private math: MathTable | null | undefined;

  /** What the font says about setting formulas. Null when it says nothing. */
  mathTable(): MathTable | null {
    if (this.math === undefined) {
      const bytes = this.tableBytes('MATH');
      try {
        this.math = bytes ? new MathTable(bytes) : null;
      } catch {
        this.math = null;
      }
    }
    return this.math;
  }

  /** A glyph's extent as its outline gives it, in font units, or null for an empty one or one this cannot read. */
  glyphBounds(gid: number): [number, number, number, number] | null {
    if (this.isCff || gid < 0 || gid >= this.numGlyphs) return null;
    try {
      const [s, e] = this.glyphRange(gid);
      if (e <= s) return null;
      return [this.view.getInt16(s + 2), this.view.getInt16(s + 4), this.view.getInt16(s + 6), this.view.getInt16(s + 8)];
    } catch {
      return null;
    }
  }

  /** A glyph's contours in font units, as points with whether each is on the curve. Composite glyphs come out whole. */
  glyphContours(gid: number, depth = 0): Array<Array<{ x: number; y: number; on: boolean }>> {
    if (this.isCff || gid < 0 || gid >= this.numGlyphs || depth > 6) return [];
    const [s, e] = this.glyphRange(gid);
    if (e <= s) return [];
    const v = this.view;
    const count = v.getInt16(s);
    if (count < 0) {
      const out: Array<Array<{ x: number; y: number; on: boolean }>> = [];
      let p = s + 10;
      for (;;) {
        const flags = v.getUint16(p);
        const child = v.getUint16(p + 2);
        p += 4;
        let dx = 0;
        let dy = 0;
        if (flags & 1) {
          dx = v.getInt16(p);
          dy = v.getInt16(p + 2);
          p += 4;
        } else {
          dx = v.getInt8(p);
          dy = v.getInt8(p + 1);
          p += 2;
        }
        if (!(flags & 2)) {
          dx = 0;
          dy = 0;
        }
        let a = 1;
        let b = 0;
        let c = 0;
        let d = 1;
        if (flags & 8) {
          a = d = v.getInt16(p) / 16384;
          p += 2;
        } else if (flags & 0x40) {
          a = v.getInt16(p) / 16384;
          d = v.getInt16(p + 2) / 16384;
          p += 4;
        } else if (flags & 0x80) {
          a = v.getInt16(p) / 16384;
          b = v.getInt16(p + 2) / 16384;
          c = v.getInt16(p + 4) / 16384;
          d = v.getInt16(p + 6) / 16384;
          p += 8;
        }
        for (const contour of this.glyphContours(child, depth + 1)) {
          out.push(contour.map((pt) => ({ x: a * pt.x + c * pt.y + dx, y: b * pt.x + d * pt.y + dy, on: pt.on })));
        }
        if (!(flags & 0x20)) break;
      }
      return out;
    }
    const ends: number[] = [];
    let p = s + 10;
    for (let i = 0; i < count; i++, p += 2) ends.push(v.getUint16(p));
    p += 2 + v.getUint16(p);
    const total = count ? ends[count - 1] + 1 : 0;
    const flags: number[] = [];
    while (flags.length < total) {
      const f = v.getUint8(p++);
      flags.push(f);
      if (f & 8) {
        const n = v.getUint8(p++);
        for (let k = 0; k < n && flags.length < total; k++) flags.push(f);
      }
    }
    const xs: number[] = [];
    let at = 0;
    for (const f of flags) {
      if (f & 2) {
        const d = v.getUint8(p++);
        at += f & 16 ? d : -d;
      } else if (!(f & 16)) {
        at += v.getInt16(p);
        p += 2;
      }
      xs.push(at);
    }
    const ys: number[] = [];
    at = 0;
    for (const f of flags) {
      if (f & 4) {
        const d = v.getUint8(p++);
        at += f & 32 ? d : -d;
      } else if (!(f & 32)) {
        at += v.getInt16(p);
        p += 2;
      }
      ys.push(at);
    }
    const out: Array<Array<{ x: number; y: number; on: boolean }>> = [];
    let start = 0;
    for (const end of ends) {
      const contour: Array<{ x: number; y: number; on: boolean }> = [];
      for (let i = start; i <= end; i++) contour.push({ x: xs[i], y: ys[i], on: !!(flags[i] & 1) });
      out.push(contour);
      start = end + 1;
    }
    return out;
  }

  /** Whether a glyph has an outline. A glyph can exist and be empty, as a space is. */
  glyphHasOutline(gid: number): boolean {
    if (this.isCff || gid < 0 || gid >= this.numGlyphs) return false;
    try {
      const [s, e] = this.glyphRange(gid);
      return e > s;
    } catch {
      return false;
    }
  }

  /** Empties every glyph not named, keeping glyph ids, so tables that refer to them stay right. */
  withOnlyGlyphs(keep: Set<number>): Uint8Array {
    const all = new Set(keep);
    for (const g of [...all]) for (const c of this.components(g)) all.add(c);
    all.add(0);
    const chunks: Uint8Array[] = [];
    const offsets: number[] = [];
    let at = 0;
    for (let g = 0; g < this.numGlyphs; g++) {
      offsets.push(at);
      if (!all.has(g)) continue;
      const [s, e] = this.glyphRange(g);
      if (e <= s || e > this.data.length) continue;
      const pad = (4 - ((e - s) % 4)) % 4;
      const b = new Uint8Array(e - s + pad);
      b.set(this.data.subarray(s, e));
      chunks.push(b);
      at += b.length;
    }
    offsets.push(at);
    const glyf = new Uint8Array(at);
    let p = 0;
    for (const c of chunks) {
      glyf.set(c, p);
      p += c.length;
    }
    const loca = new Uint8Array(offsets.length * (this.locaLong ? 4 : 2));
    const lv = new DataView(loca.buffer);
    offsets.forEach((o, i) => (this.locaLong ? lv.setUint32(i * 4, o) : lv.setUint16(i * 2, o / 2)));
    return rebuildSfnt(this.data, new Map([['glyf', glyf], ['loca', loca]]));
  }

  /** Component glyph ids of a composite glyph (empty for simple glyphs). */
  components(gid: number): number[] {
    if (this.isCff || gid >= this.numGlyphs) return [];
    const [s, e] = this.glyphRange(gid);
    if (e <= s) return [];
    if (this.view.getInt16(s) >= 0) return [];
    const out: number[] = [];
    let p = s + 10;
    for (;;) {
      const flags = this.view.getUint16(p);
      out.push(this.view.getUint16(p + 2));
      p += 4 + (flags & 1 ? 4 : 2);
      if (flags & 8) p += 2;
      else if (flags & 0x40) p += 4;
      else if (flags & 0x80) p += 8;
      if (!(flags & 0x20)) break;
    }
    return out;
  }

  /** Builds a subset font. `order[i]` is the original glyph for new glyph id i; order[0] should be .notdef. */
  subset(order: number[]): Uint8Array {
    const newId = new Map<number, number>();
    order.forEach((g, i) => newId.set(g, i));
    const glyphData: Uint8Array[] = [];
    let glyfLen = 0;
    const offsets: number[] = [];
    for (const g of order) {
      offsets.push(glyfLen);
      let bytes = new Uint8Array(0);
      if (g < this.numGlyphs) {
        const [s, e] = this.glyphRange(g);
        if (e > s && e <= this.data.length) bytes = this.data.slice(s, e);
      }
      if (bytes.length >= 10 && ((bytes[0] << 8) | bytes[1]) >= 0x8000) this.remapComposite(bytes, newId);
      const pad = (4 - (bytes.length % 4)) % 4;
      const padded = new Uint8Array(bytes.length + pad);
      padded.set(bytes);
      glyphData.push(padded);
      glyfLen += padded.length;
    }
    offsets.push(glyfLen);
    const glyf = new Uint8Array(glyfLen);
    let gp = 0;
    for (const d of glyphData) {
      glyf.set(d, gp);
      gp += d.length;
    }
    const loca = new Uint8Array(offsets.length * 4);
    const lv = new DataView(loca.buffer);
    offsets.forEach((o, i) => lv.setUint32(i * 4, o));
    const hmtx = new Uint8Array(order.length * 4);
    const hv = new DataView(hmtx.buffer);
    const hmtxBase = this.t('hmtx').offset;
    order.forEach((g, i) => {
      const adv = this.advance(g);
      let lsb = 0;
      if (g < this.numHMetrics) lsb = this.view.getInt16(hmtxBase + g * 4 + 2);
      else {
        const p = hmtxBase + this.numHMetrics * 4 + (g - this.numHMetrics) * 2;
        if (p + 2 <= this.data.length) lsb = this.view.getInt16(p);
      }
      hv.setUint16(i * 4, adv);
      hv.setInt16(i * 4 + 2, lsb);
    });
    const raw = (tag: string): Uint8Array | null => {
      const r = this.tables.get(tag);
      return r ? this.data.slice(r.offset, r.offset + r.length) : null;
    };
    const head = raw('head')!;
    new DataView(head.buffer).setInt16(50, 1); // Long loca offsets.
    new DataView(head.buffer).setUint32(8, 0); // checkSumAdjustment, fixed below.
    const hhea = raw('hhea')!;
    new DataView(hhea.buffer).setUint16(34, order.length);
    const maxp = raw('maxp')!;
    new DataView(maxp.buffer).setUint16(4, order.length);
    const tables: Array<[string, Uint8Array]> = [
      ['glyf', glyf],
      ['head', head],
      ['hhea', hhea],
      ['hmtx', hmtx],
      ['loca', loca],
      ['maxp', maxp],
    ];
    for (const tag of ['cvt ', 'fpgm', 'prep']) {
      const r = raw(tag);
      if (r) tables.push([tag, r]);
    }
    return assembleSfnt(tables);
  }

  private remapComposite(bytes: Uint8Array, newId: Map<number, number>): void {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let p = 10;
    for (;;) {
      const flags = v.getUint16(p);
      const old = v.getUint16(p + 2);
      v.setUint16(p + 2, newId.get(old) ?? 0);
      p += 4 + (flags & 1 ? 4 : 2);
      if (flags & 8) p += 2;
      else if (flags & 0x40) p += 4;
      else if (flags & 0x80) p += 8;
      if (!(flags & 0x20)) break;
    }
  }
}

function tableChecksum(d: Uint8Array): number {
  let sum = 0;
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const n = d.length & ~3;
  for (let i = 0; i < n; i += 4) sum = (sum + v.getUint32(i)) >>> 0;
  if (d.length > n) {
    let last = 0;
    for (let i = n; i < d.length; i++) last |= d[i] << (24 - (i - n) * 8);
    sum = (sum + (last >>> 0)) >>> 0;
  }
  return sum;
}

function assembleSfnt(tables: Array<[string, Uint8Array]>): Uint8Array {
  const sorted = [...tables].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const n = sorted.length;
  let total = 12 + n * 16;
  for (const [, d] of sorted) total += (d.length + 3) & ~3;
  const out = new Uint8Array(total);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x00010000);
  v.setUint16(4, n);
  const es = Math.floor(Math.log2(n));
  v.setUint16(6, (1 << es) * 16);
  v.setUint16(8, es);
  v.setUint16(10, n * 16 - (1 << es) * 16);
  let off = 12 + n * 16;
  let headOffset = -1;
  sorted.forEach(([tag, d], i) => {
    const p = 12 + i * 16;
    for (let j = 0; j < 4; j++) out[p + j] = tag.charCodeAt(j);
    v.setUint32(p + 4, tableChecksum(d));
    v.setUint32(p + 8, off);
    v.setUint32(p + 12, d.length);
    out.set(d, off);
    if (tag === 'head') headOffset = off;
    off += (d.length + 3) & ~3;
  });
  if (headOffset >= 0) v.setUint32(headOffset + 8, (0xb1b0afba - tableChecksum(out)) >>> 0);
  return out;
}
