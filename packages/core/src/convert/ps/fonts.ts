// Fonts, from what a PostScript program defines to what a PDF holds. Each program's outlines go in once, whatever encodings the
// program shows them through, since a PDF font's codes are its own to assign.
import type { PdfDocument } from '../../document';
import { N, PdfDict, PdfObject, PdfRef, PdfStream, Str, latin1Bytes, formatNumber as fmt } from '../../objects';
import { newStream, setStreamData } from '../../filters';
import { FontHandle, fontsOf, getStandardFontProvider } from '../../fonts/embed';
import { StandardFontName, closestStandardFont, standardWidth, STANDARD_FONT_NAMES } from '../../fonts/standard14';
import { glyphNameToUnicode, standardTable, unicodeToGlyphName } from '../../fonts/encodings';
import { CffProgram, OutlineOp, Type1Program } from '../../fonts/programs';
import { TrueTypeFont } from '../../fonts/truetype';
import { contoursToOutline } from '../../fonts/loaded';
import { buildToUnicode } from '../../fonts/cmap';
import type { Resources } from './canvas';
import { Mat, PsArray, PsDict, PsName, PsOperator, PsReal, PsString, PsValue } from './values';

export interface OutGlyph {
  /** The resource it is shown through. */
  font: string;
  ref: PdfRef;
  /** Its code in that font, in hex. */
  hex: string;
  /** How far it moves the pen, in the font's own units, before the font's matrix. */
  wx: number;
  wy: number;
  /** The same in the text space of the PDF font, along its first axis. */
  advance: number;
  /** What the name of the glyph is, for finding its outline. */
  name?: string;
  code?: number;
  /** It cannot be held in a font, and is drawn wherever it is shown. */
  direct?: boolean;
  /** In writing down the page, where its origin is from the pen, in the same units as its width. */
  vx?: number;
  vy?: number;
}

/** What the fonts need from the interpreter. */
export interface FontHost {
  /** Runs a Type 3 font's procedure for a character, for the content it draws. */
  captureType3(font: PsDict, code: number, res: Resources): { content: string; wx: number; wy: number; direct: boolean };
  warn(message: string): void;
  /** What the job's settings say about a font. */
  fontPolicy(name: string): { embed: boolean; subset: boolean; maxSubsetPercent: number };
  /** A font the program asks for and nobody has. */
  missingFont(name: string, standIn: string): void;
}

function decryptCs(data: Uint8Array, lenIV: number): Uint8Array {
  if (lenIV < 0) return data;
  let r = 4330;
  const out = new Uint8Array(Math.max(0, data.length - lenIV));
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    const p = c ^ (r >> 8);
    r = ((c + r) * 52845 + 22719) & 0xffff;
    if (i >= lenIV) out[i - lenIV] = p;
  }
  return out;
}

/** The width in a charstring, and the two glyphs an accented character is made of. */
function charstringFacts(cs: Uint8Array): { wx: number; wy: number; seac: [number, number] | null } {
  const stack: number[] = [];
  let wx = 0;
  let wy = 0;
  let seen = false;
  for (let i = 0; i < cs.length; ) {
    const b = cs[i++];
    if (b >= 32) {
      if (b <= 246) stack.push(b - 139);
      else if (b <= 250) stack.push((b - 247) * 256 + cs[i++] + 108);
      else if (b <= 254) stack.push(-(b - 251) * 256 - cs[i++] - 108);
      else {
        stack.push((cs[i] << 24) | (cs[i + 1] << 16) | (cs[i + 2] << 8) | cs[i + 3]);
        i += 4;
      }
      continue;
    }
    if (b === 12) {
      const e = cs[i++];
      if (e === 12) {
        const d = stack.pop() ?? 1;
        const n = stack.pop() ?? 0;
        stack.push(n / d);
      } else if (e === 7) {
        wx = stack[2] ?? 0;
        wy = stack[3] ?? 0;
        seen = true;
        stack.length = 0;
      } else if (e === 6) {
        // Its last two numbers say which glyphs: the base and the accent.
        const n = stack.length;
        return { wx, wy, seac: [stack[n - 2] ?? 0, stack[n - 1] ?? 0] };
      } else if (e === 16) {
        const count = stack.pop() ?? 0;
        stack.pop();
        stack.length = Math.max(0, stack.length - Math.abs(count));
      } else if (e === 17) {
        stack.push(0);
      } else if (e !== 33) stack.length = 0;
      continue;
    }
    if (b === 13) {
      wx = stack[1] ?? 0;
      seen = true;
      stack.length = 0;
      continue;
    }
    // A width comes first, so anything else here means the part that matters has passed, unless a subroutine holds it.
    if (seen) {
      if (b === 14) break;
      if (b !== 10 && b !== 11) stack.length = 0;
      else if (b === 10) stack.pop();
      continue;
    }
    if (b === 10) stack.pop();
    else if (b !== 11) stack.length = 0;
  }
  return { wx, wy, seac: null };
}

const pad = (n: number, width: number): string => n.toString(16).toUpperCase().padStart(width, '0');

/** Six capital letters, the same for the same input, as a subset's name begins. */
function subsetTag(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += String.fromCharCode(65 + h % 26);
    h = Math.floor(h / 26) + 7;
  }
  return out;
}

const pdfName = (s: string): string => s.replace(/[^\x21-\x7e]|[#()<>[\]{}/%]/g, '');

/** Writes a value back as PostScript text, for what a font keeps in its private part. */
export function psText(v: PsValue): string {
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : fmt(v);
  if (v instanceof PsReal) return `${v.value}.0`;
  if (typeof v === 'boolean') return String(v);
  if (v === null) return 'null';
  if (v instanceof PsName) return v.exec ? v.name : `/${v.name}`;
  if (v instanceof PsOperator) return v.name;
  if (v instanceof PsString) return `<${[...v.bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}>`;
  if (v instanceof PsArray) {
    const inner = v.items().map(psText).join(' ');
    return v.exec ? `{${inner}}` : `[${inner}]`;
  }
  if (v instanceof PsDict) {
    const parts: string[] = [];
    for (const [k, x] of v.map) if (typeof k === 'string') parts.push(`/${k} ${psText(x)}`);
    return `<<${parts.join(' ')}>>`;
  }
  return 'null';
}

interface PdfSet {
  ref: PdfRef;
  dict: PdfDict;
  res: string;
  names: Array<string | undefined>;
  nextFree: number;
  /** For glyphs with names that say nothing. */
  unicode: Map<number, string>;
}

/** A code for a new glyph in one of a font's sets: its own code if that is free, or else another. */
function placeCode(sets: PdfSet[], preferred: number, make: () => PdfSet): { set: PdfSet; code: number } {
  for (const s of sets) if (s.names[preferred] === undefined) return { set: s, code: preferred };
  if (!sets.length) return { set: make(), code: preferred };
  const set = sets[sets.length - 1];
  while (set.nextFree < 256 && set.names[set.nextFree] !== undefined) set.nextFree++;
  // Once a font has used all its codes, another one takes over.
  if (set.nextFree >= 256) return { set: make(), code: preferred };
  return { set, code: set.nextFree };
}

export interface GlyphSource {
  /** Encrypted as the font keeps it. */
  charString(name: string): Uint8Array | undefined;
  lenIV: number;
  names(): string[];
}

/** A Type 1 program. Its outlines stay as they are, which keeps their hints. */
class Type1Out {
  private sets: PdfSet[] = [];
  private byName = new Map<string, { set: PdfSet; code: number; wx: number; wy: number }>();
  private facts = new Map<string, { wx: number; wy: number; seac: [number, number] | null }>();
  private program: Type1Program | null = null;
  readonly base: Mat;

  constructor(
    private readonly doc: PdfDocument,
    private readonly root: PsDict,
    private readonly priv: PsDict,
    private readonly source: GlyphSource,
    private readonly host: FontHost,
    private readonly unicodeOf?: (name: string) => string | undefined,
  ) {
    this.base = matrixOf(root.get('FontMatrix')) ?? [0.001, 0, 0, 0.001, 0, 0];
  }

  private newSet(): PdfSet {
    const dict = new PdfDict({ Type: N('Font'), Subtype: N('Type1') });
    const ref = this.doc.alloc(dict);
    const set: PdfSet = { ref, dict, res: `T1F${ref.num}`, names: new Array(256).fill(undefined), nextFree: 33, unicode: new Map() };
    this.sets.push(set);
    return set;
  }

  private factsOf(name: string): { wx: number; wy: number; seac: [number, number] | null } {
    let f = this.facts.get(name);
    if (!f) {
      const raw = this.source.charString(name);
      f = raw ? charstringFacts(decryptCs(raw, this.source.lenIV)) : { wx: 0, wy: 0, seac: null };
      this.facts.set(name, f);
    }
    return f;
  }

  glyph(name: string, preferred: number): OutGlyph {
    const known = this.source.charString(name) ? name : '.notdef';
    let at = this.byName.get(known);
    if (!at) {
      const f = this.factsOf(known);
      const { set, code } = placeCode(this.sets, preferred, () => this.newSet());
      set.names[code] = known;
      at = { set, code, wx: f.wx, wy: f.wy };
      this.byName.set(known, at);
      const u = this.unicodeOf?.(known);
      if (u) set.unicode.set(code, u);
    }
    return { font: at.set.res, ref: at.set.ref, hex: pad(at.code, 2), wx: at.wx, wy: at.wy, advance: at.wx * this.base[0], name: known, code: at.code };
  }

  outline(name: string): OutlineOp[] | null {
    if (!this.program) {
      try {
        this.program = new Type1Program(this.fontFile(this.source.names()).bytes);
      } catch {
        return null;
      }
    }
    return this.program.outline(name);
  }

  /** The font as a file, with just the glyphs given. */
  private fontFile(names: string[]): { bytes: Uint8Array; length1: number; length2: number; length3: number } {
    const fontName = (this.root.get('FontName') as PsName | undefined)?.name ?? 'Font';
    const clear: string[] = [`%!PS-AdobeFont-1.0: ${fontName}`, '12 dict begin'];
    for (const [k, v] of this.root.map) {
      if (typeof k !== 'string' || ['FID', 'CharStrings', 'Private', 'Encoding', 'FontName', 'FontMatrix', 'FontBBox', 'UniqueID', 'XUID', 'FolioGlyphs', 'Metrics', 'Metrics2', 'CDevProc'].includes(k)) continue;
      if (v instanceof PsDict && k !== 'FontInfo') continue;
      clear.push(`/${k} ${k === 'FontInfo' ? fontInfoText(v as PsDict) : psText(v)} def`);
    }
    clear.push(`/FontName /${pdfName(fontName)} def`);
    clear.push(`/FontMatrix [${this.base.map(fmt).join(' ')}] def`);
    clear.push('/Encoding StandardEncoding def');
    const bbox = numbersOf(this.root.get('FontBBox')) ?? [0, 0, 0, 0];
    clear.push(`/FontBBox {${bbox.map(fmt).join(' ')}} readonly def`);
    clear.push('currentdict end', 'currentfile eexec', '');
    const head = latin1Bytes(clear.join('\n'));

    const body: Uint8Array[] = [new Uint8Array(4)];
    const text = (s: string): void => {
      body.push(latin1Bytes(s));
    };
    text('dup /Private 32 dict dup begin\n/RD {string currentfile exch readstring pop} executeonly def\n/ND {noaccess def} executeonly def\n/NP {noaccess put} executeonly def\n');
    for (const [k, v] of this.priv.map) {
      if (typeof k !== 'string' || ['Subrs', 'RD', 'ND', 'NP', '-|', '|-', '|', 'FolioGlyphs'].includes(k)) continue;
      if (v instanceof PsArray && v.exec) continue;
      text(`/${k} ${psText(v)} def\n`);
    }
    const lenIV = this.source.lenIV;
    if (!this.priv.has('lenIV') && lenIV !== 4) text(`/lenIV ${lenIV} def\n`);
    const other = this.priv.get('OtherSubrs');
    if (!other) text('/OtherSubrs [{}{}{}{}] def\n');
    const subrs = this.priv.get('Subrs');
    if (subrs instanceof PsArray) {
      text(`/Subrs ${subrs.length} array\n`);
      for (let i = 0; i < subrs.length; i++) {
        const s = subrs.store[subrs.start + i];
        if (s instanceof PsString) {
          text(`dup ${i} ${s.bytes.length} RD `);
          body.push(s.bytes);
          text(' NP\n');
        }
      }
      text('ND\n');
    }
    text(`2 index /CharStrings ${names.length} dict dup begin\n`);
    for (const name of names) {
      const cs = this.source.charString(name);
      if (!cs) continue;
      text(`/${name} ${cs.length} RD `);
      body.push(cs);
      text(' ND\n');
    }
    text('end\nend\nreadonly put\nnoaccess put\ndup /FontName get exch definefont pop\nmark currentfile closefile\n');
    let total = 0;
    for (const b of body) total += b.length;
    const plain = new Uint8Array(total);
    let at = 0;
    for (const b of body) {
      plain.set(b, at);
      at += b.length;
    }
    let r = 55665;
    const cipher = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
      const c = plain[i] ^ (r >> 8);
      cipher[i] = c;
      r = ((c + r) * 52845 + 22719) & 0xffff;
    }
    const tail = latin1Bytes(`\n${`${'0'.repeat(64)}\n`.repeat(8)}cleartomark\n`);
    const bytes = new Uint8Array(head.length + cipher.length + tail.length);
    bytes.set(head);
    bytes.set(cipher, head.length);
    bytes.set(tail, head.length + cipher.length);
    return { bytes, length1: head.length, length2: cipher.length, length3: tail.length };
  }

  finish(): void {
    if (!this.sets.length) return;
    const used = new Set<string>(['.notdef']);
    const add = (name: string, depth: number): void => {
      if (used.has(name) && depth > 0) return;
      used.add(name);
      const seac = this.factsOf(name).seac;
      if (seac && depth < 4) {
        const table = standardTable();
        for (const code of seac) {
          const ch = table[code];
          const part = ch ? unicodeToGlyphName(ch.codePointAt(0)!) : undefined;
          if (part) add(part, depth + 1);
        }
      }
    };
    for (const name of this.byName.keys()) add(name, 0);
    const names = [...used].filter((n) => this.source.charString(n));
    const fontName = pdfName((this.root.get('FontName') as PsName | undefined)?.name ?? 'Font');
    const policy = this.host.fontPolicy(fontName);
    const everything = this.source.names();
    const subset = policy.subset && (names.length * 100) / Math.max(1, everything.length) <= policy.maxSubsetPercent;
    let fileRef: PdfRef | null = null;
    if (policy.embed) {
      const file = this.fontFile(subset ? names : everything);
      const stream = new PdfStream(new PdfDict({ Length1: file.length1, Length2: file.length2, Length3: file.length3 }), new Uint8Array(0));
      setStreamData(stream, file.bytes);
      fileRef = this.doc.alloc(stream);
    }
    const bbox = numbersOf(this.root.get('FontBBox')) ?? [0, 0, 1000, 1000];
    this.sets.forEach((set, n) => {
      const tagged = policy.embed && subset ? `${subsetTag(`${fontName}${names.join()}${n}`)}+${fontName}` : fontName;
      const first = set.names.findIndex((x) => x !== undefined);
      let last = 255;
      while (last > first && set.names[last] === undefined) last--;
      const widths: number[] = [];
      const differences: Array<number | ReturnType<typeof N>> = [];
      let gap = true;
      let symbolic = false;
      for (let c = first; c <= last; c++) {
        const name = set.names[c];
        if (name === undefined) {
          widths.push(0);
          gap = true;
          continue;
        }
        const f = this.factsOf(name);
        widths.push(f.wx * this.base[0] * 1000);
        if (gap) differences.push(c);
        differences.push(N(name));
        gap = false;
        if (!glyphNameToUnicode(name) && name !== '.notdef') symbolic = true;
      }
      const stemV = numbersOf(this.priv.get('StdVW'))?.[0] ?? 80;
      const descriptor = new PdfDict({ Type: N('FontDescriptor'), FontName: N(tagged), Flags: symbolic ? 4 : 34, FontBBox: bbox, ItalicAngle: Number(this.fontInfo('ItalicAngle') ?? 0), Ascent: bbox[3] || 800, Descent: bbox[1] || -200, CapHeight: bbox[3] || 700, StemV: stemV });
      if (fileRef) descriptor.set('FontFile', fileRef);
      const d = set.dict;
      d.set('BaseFont', N(tagged));
      d.set('FirstChar', first);
      d.set('LastChar', last);
      d.set('Widths', widths);
      d.set('FontDescriptor', this.doc.alloc(descriptor));
      d.set('Encoding', new PdfDict({ Type: N('Encoding'), Differences: differences as never }));
      if (set.unicode.size) d.set('ToUnicode', this.doc.alloc(newStream(simpleToUnicode(set.unicode))));
    });
  }

  private fontInfo(key: string): PsValue | undefined {
    const info = this.root.get('FontInfo');
    return info instanceof PsDict ? info.get(key) : undefined;
  }
}

function fontInfoText(info: PsDict): string {
  const parts: string[] = [];
  for (const [k, v] of info.map) if (typeof k === 'string' && !(v instanceof PsDict)) parts.push(`/${k} ${psText(v)} def`);
  return `${parts.length + 2} dict dup begin ${parts.join(' ')} end readonly`;
}

/** A ToUnicode stream for fonts of one-byte codes. */
function simpleToUnicode(map: Map<number, string>): Uint8Array {
  const chars: string[] = [];
  for (const [code, text] of map) {
    let hex = '';
    for (let i = 0; i < text.length; i++) hex += pad(text.charCodeAt(i), 4);
    chars.push(`<${pad(code, 2)}> <${hex}>`);
  }
  const blocks: string[] = [];
  for (let i = 0; i < chars.length; i += 100) {
    const part = chars.slice(i, i + 100);
    blocks.push(`${part.length} beginbfchar\n${part.join('\n')}\nendbfchar`);
  }
  return latin1Bytes(`/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /FolioUnicode def\n/CMapType 2 def\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n${blocks.join('\n')}\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n`);
}

export function matrixOf(v: PsValue | undefined): Mat | null {
  if (!(v instanceof PsArray) || v.length < 6) return null;
  return v.numbers().slice(0, 6) as Mat;
}

function numbersOf(v: PsValue | undefined): number[] | null {
  return v instanceof PsArray ? v.numbers() : null;
}

/** One of the fonts every PostScript device has, which a program names and does not supply. */
class ResidentOut {
  private sets: PdfSet[] = [];
  private byName = new Map<string, { set: PdfSet; code: number; wx: number }>();
  readonly base: Mat = [0.001, 0, 0, 0.001, 0, 0];
  private readonly standard: StandardFontName;
  private readonly handle: FontHandle | null;
  private program: TrueTypeFont | Type1Program | null | undefined;

  constructor(private readonly doc: PdfDocument, requested: string, host: FontHost) {
    const exact = (STANDARD_FONT_NAMES as readonly string[]).includes(requested);
    this.standard = (exact ? requested : closestStandardFont(aliasOfResident(requested), {})) as StandardFontName;
    let found: FontHandle | null = null;
    if (!exact) {
      const handle = fontsOf(doc).forFamily(requested, 'A');
      if (handle.embedded) found = handle;
      else host.missingFont(requested, this.standard);
    }
    this.handle = found;
  }

  private newSet(): PdfSet {
    const dict = new PdfDict({ Type: N('Font'), Subtype: N('Type1'), BaseFont: N(this.standard) });
    const ref = this.doc.alloc(dict);
    const set: PdfSet = { ref, dict, res: `RF${ref.num}`, names: new Array(256).fill(undefined), nextFree: 33, unicode: new Map() };
    this.sets.push(set);
    return set;
  }

  glyph(name: string, preferred: number): OutGlyph {
    if (this.handle) {
      const u = glyphNameToUnicode(name) ?? '?';
      const wx = this.handle.widthOf(u, 1000);
      const bytes = this.handle.encode(u);
      return { font: `RH${this.handle.ref.num}`, ref: this.handle.ref, hex: [...bytes].map((b) => pad(b, 2)).join(''), wx, wy: 0, advance: wx * 0.001, name };
    }
    let at = this.byName.get(name);
    if (!at) {
      // A glyph the font does not have shows as its .notdef, which in these fonts is as wide as a space.
      const wx = (name === '.notdef' ? undefined : standardWidth(this.standard, name)) ?? standardWidth(this.standard, 'space') ?? 250;
      const { set, code } = placeCode(this.sets, preferred, () => this.newSet());
      set.names[code] = name;
      at = { set, code, wx };
      this.byName.set(name, at);
    }
    return { font: at.set.res, ref: at.set.ref, hex: pad(at.code, 2), wx: at.wx, wy: 0, advance: at.wx * 0.001, name, code: at.code };
  }

  outline(name: string): OutlineOp[] | null {
    if (this.program === undefined) {
      this.program = null;
      const bytes = getStandardFontProvider()?.(this.standard);
      if (bytes) {
        try {
          this.program = new TrueTypeFont(bytes);
        } catch {
          try {
            this.program = new Type1Program(bytes);
          } catch {
            this.program = null;
          }
        }
      }
    }
    if (this.program instanceof Type1Program) return this.program.outline(name);
    if (this.program instanceof TrueTypeFont) {
      const u = glyphNameToUnicode(name);
      if (!u) return null;
      return contoursToOutline(this.program, this.program.glyphForCodePoint(u.codePointAt(0)!));
    }
    return null;
  }

  finish(): void {
    for (const set of this.sets) {
      const first = set.names.findIndex((x) => x !== undefined);
      let last = 255;
      while (last > first && set.names[last] === undefined) last--;
      const widths: number[] = [];
      const differences: Array<number | ReturnType<typeof N>> = [];
      let gap = true;
      for (let c = first; c <= last; c++) {
        const name = set.names[c];
        if (name === undefined) {
          widths.push(0);
          gap = true;
          continue;
        }
        widths.push(this.byName.get(name)?.wx ?? 0);
        if (gap) differences.push(c);
        differences.push(N(name));
        gap = false;
      }
      set.dict.set('FirstChar', first);
      set.dict.set('LastChar', last);
      set.dict.set('Widths', widths);
      set.dict.set('Encoding', new PdfDict({ Type: N('Encoding'), Differences: differences as never }));
    }
  }
}

/** What the PostScript fonts that are not among the PDF ones come closest to. */
function aliasOfResident(name: string): string {
  const n = name.toLowerCase();
  const bold = /bold|demi|black|heavy/.test(n);
  const italic = /italic|oblique/.test(n);
  const suffix = (bold ? 'Bold' : '') + (italic ? 'Italic' : '');
  if (/^(avantgarde|helveticanarrow|arial|verdana|tahoma|helvetica)/.test(n)) return `Helvetica${suffix ? `-${suffix}` : ''}`;
  if (/^(bookman|newcentury|palatino|garamond|times|georgia)/.test(n)) return `Times${suffix ? `-${suffix}` : '-Roman'}`;
  if (/^(courier|consolas|lucida-?console)/.test(n)) return `Courier${suffix ? `-${suffix}` : ''}`;
  return name;
}

/** A TrueType program in a PostScript wrapper. As a CID font, its glyphs need no names, and it can hold them all. */
class TrueTypeOut {
  readonly base: Mat = [1, 0, 0, 1, 0, 0];
  private readonly program: TrueTypeFont;
  private readonly dict: PdfDict;
  readonly ref: PdfRef;
  readonly res: string;
  private used = new Map<number, number>();
  private unicode = new Map<number, string>();

  constructor(private readonly doc: PdfDocument, private readonly name: string, readonly bytes: Uint8Array, private readonly cidToGid?: Uint8Array | null) {
    this.program = new TrueTypeFont(bytes);
    this.dict = new PdfDict({ Type: N('Font'), Subtype: N('Type0'), Encoding: N('Identity-H') });
    this.ref = doc.alloc(this.dict);
    this.res = `TTF${this.ref.num}`;
  }

  private gidOf(cid: number): number {
    if (!this.cidToGid) return cid;
    return (this.cidToGid[cid * 2] << 8) | this.cidToGid[cid * 2 + 1];
  }

  glyph(cid: number, unicode?: string): OutGlyph {
    let wx = this.used.get(cid);
    if (wx === undefined) {
      wx = this.program.advance(this.gidOf(cid)) / (this.program.unitsPerEm || 1000);
      this.used.set(cid, wx);
      if (unicode) this.unicode.set(cid, unicode);
    }
    return { font: this.res, ref: this.ref, hex: pad(cid, 4), wx, wy: 0, advance: wx, code: cid };
  }

  outline(cid: number): OutlineOp[] {
    return contoursToOutline(this.program, this.gidOf(cid));
  }

  finish(): void {
    if (!this.used.size) return;
    const tag = subsetTag(this.name);
    const base = `${tag}+${pdfName(this.name)}`;
    const stream = new PdfStream(new PdfDict({ Length1: this.bytes.length }), new Uint8Array(0));
    setStreamData(stream, this.bytes);
    const descriptor = new PdfDict({ Type: N('FontDescriptor'), FontName: N(base), Flags: 4, FontBBox: [-200, -300, 1200, 1000], ItalicAngle: 0, Ascent: 800, Descent: -200, CapHeight: 700, StemV: 80, FontFile2: this.doc.alloc(stream) });
    const widths: PdfObject[] = [];
    for (const [cid, wx] of [...this.used].sort((a, b) => a[0] - b[0])) widths.push(cid, [wx * 1000]);
    const cid = new PdfDict({
      Type: N('Font'),
      Subtype: N('CIDFontType2'),
      BaseFont: N(base),
      CIDSystemInfo: new PdfDict({ Registry: Str('Adobe'), Ordering: Str('Identity'), Supplement: 0 }),
      FontDescriptor: this.doc.alloc(descriptor),
      W: widths,
      CIDToGIDMap: this.cidToGid ? this.doc.alloc(newStream(this.cidToGid)) : N('Identity'),
    });
    this.dict.set('BaseFont', N(base));
    this.dict.set('DescendantFonts', [this.doc.alloc(cid)]);
    if (this.unicode.size) this.dict.set('ToUnicode', this.doc.alloc(newStream(buildToUnicode(this.unicode))));
  }
}

/** A font built by a program. Each character is drawn once, into the PDF's own kind of such a font. */
class Type3Out {
  readonly base: Mat;
  readonly dict: PdfDict;
  readonly ref: PdfRef;
  readonly res: string;
  readonly resources: Resources;
  private glyphs = new Map<number, OutGlyph>();
  private procs = new PdfDict();
  private widths = new Map<number, number>();
  private names = new Map<number, string>();

  constructor(private readonly doc: PdfDocument, private readonly font: PsDict, resources: Resources, private readonly host: FontHost) {
    this.base = matrixOf(font.get('FontMatrix')) ?? [0.001, 0, 0, 0.001, 0, 0];
    this.dict = new PdfDict({ Type: N('Font'), Subtype: N('Type3') });
    this.ref = doc.alloc(this.dict);
    this.res = `T3F${this.ref.num}`;
    this.resources = resources;
  }

  glyph(code: number, name: string | undefined): OutGlyph {
    let g = this.glyphs.get(code);
    if (!g) {
      const made = this.host.captureType3(this.font, code, this.resources);
      if (made.direct) {
        g = { font: this.res, ref: this.ref, hex: pad(code, 2), wx: made.wx, wy: made.wy, advance: made.wx * this.base[0], code, direct: true };
        this.glyphs.set(code, g);
        return g;
      }
      const glyphName = name && name !== '.notdef' ? name : `g${code}`;
      const stream = newStream(latin1Bytes(made.content));
      this.procs.set(pdfName(glyphName) || `g${code}`, this.doc.alloc(stream));
      this.names.set(code, pdfName(glyphName) || `g${code}`);
      this.widths.set(code, made.wx);
      g = { font: this.res, ref: this.ref, hex: pad(code, 2), wx: made.wx, wy: made.wy, advance: made.wx * this.base[0], name: glyphName, code };
      this.glyphs.set(code, g);
    }
    return g;
  }

  finish(): void {
    const codes = [...this.glyphs.keys()].filter((c) => !this.glyphs.get(c)!.direct).sort((a, b) => a - b);
    if (!codes.length) return;
    const first = codes[0];
    const last = codes[codes.length - 1];
    const widths: number[] = [];
    const differences: Array<number | ReturnType<typeof N>> = [];
    let gap = true;
    for (let c = first; c <= last; c++) {
      const name = this.names.get(c);
      widths.push(this.widths.get(c) ?? 0);
      if (name === undefined) {
        gap = true;
        continue;
      }
      if (gap) differences.push(c);
      differences.push(N(name));
      gap = false;
    }
    const d = this.dict;
    d.set('FontBBox', numbersOf(this.font.get('FontBBox')) ?? [0, 0, 0, 0]);
    d.set('FontMatrix', [...this.base]);
    d.set('CharProcs', this.doc.alloc(this.procs));
    d.set('Encoding', new PdfDict({ Type: N('Encoding'), Differences: differences as never }));
    d.set('FirstChar', first);
    d.set('LastChar', last);
    d.set('Widths', widths);
    d.set('Resources', this.doc.alloc(this.resources.toDict()));
  }
}

/** A program in Compact Font Format. It goes into the PDF as it came. */
class CffOut {
  readonly base: Mat;
  private readonly program: CffProgram;
  private sets: PdfSet[] = [];
  private byName = new Map<string, { set: PdfSet; code: number; wx: number }>();
  private readonly gidOfName = new Map<string, number>();

  constructor(private readonly doc: PdfDocument, private readonly fontName: string, private readonly bytes: Uint8Array) {
    this.program = new CffProgram(bytes);
    this.program.glyphNames.forEach((n, i) => this.gidOfName.set(n, i));
    this.base = [0.001, 0, 0, 0.001, 0, 0];
  }

  private newSet(): PdfSet {
    const dict = new PdfDict({ Type: N('Font'), Subtype: N('Type1') });
    const ref = this.doc.alloc(dict);
    const set: PdfSet = { ref, dict, res: `CF${ref.num}`, names: new Array(256).fill(undefined), nextFree: 33, unicode: new Map() };
    this.sets.push(set);
    return set;
  }

  has(name: string): boolean {
    return this.gidOfName.has(name);
  }

  glyph(name: string, preferred: number): OutGlyph {
    const known = this.gidOfName.has(name) ? name : '.notdef';
    let at = this.byName.get(known);
    if (!at) {
      const wx = this.program.widthOfGid(this.gidOfName.get(known) ?? 0) ?? 0;
      const { set, code } = placeCode(this.sets, preferred, () => this.newSet());
      set.names[code] = known;
      at = { set, code, wx };
      this.byName.set(known, at);
    }
    return { font: at.set.res, ref: at.set.ref, hex: pad(at.code, 2), wx: at.wx, wy: 0, advance: at.wx * this.base[0], name: known, code: at.code };
  }

  outline(name: string): OutlineOp[] | null {
    const gid = this.gidOfName.get(name);
    return gid === undefined ? null : this.program.outline(gid);
  }

  finish(): void {
    if (!this.sets.length) return;
    const stream = new PdfStream(new PdfDict({ Subtype: N('Type1C') }), new Uint8Array(0));
    setStreamData(stream, this.bytes);
    const file = this.doc.alloc(stream);
    const base = `${subsetTag(this.fontName)}+${pdfName(this.fontName)}`;
    for (const set of this.sets) {
      const first = set.names.findIndex((x) => x !== undefined);
      let last = 255;
      while (last > first && set.names[last] === undefined) last--;
      const widths: number[] = [];
      const differences: Array<number | ReturnType<typeof N>> = [];
      let gap = true;
      for (let c = first; c <= last; c++) {
        const name = set.names[c];
        if (name === undefined) {
          widths.push(0);
          gap = true;
          continue;
        }
        widths.push(this.byName.get(name)?.wx ?? 0);
        if (gap) differences.push(c);
        differences.push(N(name));
        gap = false;
      }
      const descriptor = new PdfDict({ Type: N('FontDescriptor'), FontName: N(base), Flags: 34, FontBBox: [-200, -300, 1200, 1000], ItalicAngle: 0, Ascent: 800, Descent: -200, CapHeight: 700, StemV: 80, FontFile3: file });
      set.dict.set('BaseFont', N(base));
      set.dict.set('FirstChar', first);
      set.dict.set('LastChar', last);
      set.dict.set('Widths', widths);
      set.dict.set('FontDescriptor', this.doc.alloc(descriptor));
      set.dict.set('Encoding', new PdfDict({ Type: N('Encoding'), Differences: differences as never }));
    }
  }
}

/** A CID font the program names and does not supply. A reader of the PDF finds something for it, as a reader of the program did. */
class NamedCidOut {
  readonly dict: PdfDict;
  readonly ref: PdfRef;
  readonly res: string;
  readonly base: Mat = [0.001, 0, 0, 0.001, 0, 0];

  constructor(doc: PdfDocument, name: string, cmapName: string, registry: string, ordering: string, supplement: number) {
    const descriptor = new PdfDict({ Type: N('FontDescriptor'), FontName: N(pdfName(name)), Flags: 4, FontBBox: [-200, -300, 1200, 1000], ItalicAngle: 0, Ascent: 800, Descent: -200, CapHeight: 700, StemV: 80 });
    const cid = new PdfDict({
      Type: N('Font'),
      Subtype: N('CIDFontType0'),
      BaseFont: N(pdfName(name)),
      CIDSystemInfo: new PdfDict({ Registry: Str(registry), Ordering: Str(ordering), Supplement: supplement }),
      FontDescriptor: doc.alloc(descriptor),
      DW: 1000,
    });
    this.dict = new PdfDict({ Type: N('Font'), Subtype: N('Type0'), BaseFont: N(pdfName(name)), Encoding: N(cmapName), DescendantFonts: [doc.alloc(cid)] });
    this.ref = doc.alloc(this.dict);
    this.res = `NC${this.ref.num}`;
  }
}

export type AnyOut = Type1Out | ResidentOut | TrueTypeOut | Type3Out | CffOut | NamedCidOut;
export { Type1Out, ResidentOut, TrueTypeOut, Type3Out, CffOut, NamedCidOut };
