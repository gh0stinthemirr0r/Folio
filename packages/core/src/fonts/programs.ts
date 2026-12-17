/**
 * Reads just enough of Type 1 and CFF font programs to know which glyphs they hold and how wide each
 * is. Standards such as PDF/A require a font's dictionary to agree with its program, so this has to
 * read the program itself. It never draws anything.
 */

// ------------------------------------------------------------------ Type 1

const decrypt = (data: Uint8Array, key: number, skip: number): Uint8Array => {
  let r = key;
  const out = new Uint8Array(Math.max(0, data.length - skip));
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    const p = c ^ (r >> 8);
    r = ((c + r) * 52845 + 22719) & 0xffff;
    if (i >= skip) out[i - skip] = p;
  }
  return out;
};

const latin1 = (b: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
};

const isHex = (c: number): boolean => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
const isSpace = (c: number): boolean => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0;

/** PFB wraps a font in segments, which PDF files rarely keep but sometimes do. */
export function stripPfb(data: Uint8Array): Uint8Array {
  if (data[0] !== 0x80) return data;
  const parts: Uint8Array[] = [];
  let p = 0;
  while (p + 6 <= data.length && data[p] === 0x80 && data[p + 1] !== 3) {
    const len = data[p + 2] | (data[p + 3] << 8) | (data[p + 4] << 16) | (data[p + 5] * 0x1000000);
    parts.push(data.subarray(p + 6, p + 6 + len));
    p += 6 + len;
  }
  const out = new Uint8Array(parts.reduce((a, x) => a + x.length, 0));
  let q = 0;
  for (const x of parts) {
    out.set(x, q);
    q += x.length;
  }
  return out;
}

function indexOfBytes(hay: Uint8Array, text: string, from = 0): number {
  const c0 = text.charCodeAt(0);
  outer: for (let i = from; i <= hay.length - text.length; i++) {
    if (hay[i] !== c0) continue;
    for (let j = 1; j < text.length; j++) if (hay[i + j] !== text.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
}

/** A drawing instruction, in the units of the font's own glyph space. */
export type OutlineOp = ['m', number, number] | ['l', number, number] | ['c', number, number, number, number, number, number] | ['h'];

export class Type1Program {
  /** Glyph name to width, in thousandths of an em. */
  readonly widths = new Map<string, number>();
  readonly charStrings = new Map<string, Uint8Array>();
  readonly subrs: Uint8Array[] = [];
  /** The font's own encoding, by code. Empty when it says StandardEncoding. */
  readonly encoding = new Map<number, string>();
  usesStandardEncoding = false;
  private scale = 1;

  constructor(raw: Uint8Array) {
    const data = stripPfb(raw);
    const at = indexOfBytes(data, 'eexec');
    if (at < 0) throw new Error('Not a Type 1 font: no eexec section');
    this.readClearText(latin1(data.subarray(0, at)));
    let p = at + 5;
    while (p < data.length && isSpace(data[p])) p++;
    let body = data.subarray(p);
    if (body.length >= 4 && isHex(body[0]) && isHex(body[1]) && isHex(body[2]) && isHex(body[3])) {
      const bin: number[] = [];
      let hi = -1;
      for (const c of body) {
        if (!isHex(c)) {
          if (isSpace(c)) continue;
          break;
        }
        const v = c <= 0x39 ? c - 0x30 : (c | 0x20) - 0x57;
        if (hi < 0) hi = v;
        else {
          bin.push(hi * 16 + v);
          hi = -1;
        }
      }
      body = Uint8Array.from(bin);
    }
    this.readPrivate(decrypt(body, 55665, 4));
    if (!this.widths.size) throw new Error('Type 1 font has no readable glyphs');
  }

  private readClearText(text: string): void {
    const m = /\/FontMatrix\s*\[\s*([-+.\deE]+)/.exec(text);
    if (m) {
      const a = parseFloat(m[1]);
      if (a > 0) this.scale = a * 1000;
    }
    if (/\/Encoding\s+StandardEncoding/.test(text)) this.usesStandardEncoding = true;
    else for (const e of text.matchAll(/dup\s+(\d+)\s*\/(\S+)\s+put/g)) this.encoding.set(Number(e[1]), e[2]);
  }

  private readPrivate(priv: Uint8Array): void {
    let lenIV = 4;
    const li = indexOfBytes(priv, '/lenIV');
    if (li >= 0) {
      const m = /^\/lenIV\s+(-?\d+)/.exec(latin1(priv.subarray(li, li + 24)));
      if (m) lenIV = Number(m[1]);
    }
    const subrAt = indexOfBytes(priv, '/Subrs');
    let p = indexOfBytes(priv, '/CharStrings');
    if (p < 0) return;
    if (subrAt >= 0 && subrAt < p) this.readSubrs(priv, subrAt + 6, p, lenIV);
    p += 12;
    while (p < priv.length) {
      while (p < priv.length && priv[p] !== 0x2f) {
        // "end" closes the dictionary. Some fonts have a second one, for synthetic styles, which is ignored.
        if (priv[p] === 0x65 && priv[p + 1] === 0x6e && priv[p + 2] === 0x64 && this.widths.size) return;
        p++;
      }
      if (p >= priv.length) return;
      let q = ++p;
      while (q < priv.length && !isSpace(priv[q])) q++;
      const name = latin1(priv.subarray(p, q));
      while (q < priv.length && isSpace(priv[q])) q++;
      let len = 0;
      let digits = 0;
      while (q < priv.length && priv[q] >= 0x30 && priv[q] <= 0x39) {
        len = len * 10 + priv[q++] - 0x30;
        digits++;
      }
      if (!digits) {
        p = q;
        continue;
      }
      while (q < priv.length && isSpace(priv[q])) q++;
      while (q < priv.length && !isSpace(priv[q])) q++; // RD, -| or the like
      q++;
      const code = priv.subarray(q, q + len);
      const plain = lenIV >= 0 ? decrypt(code, 4330, lenIV) : code;
      const w = type1Width(plain);
      if (w !== undefined && !this.widths.has(name)) this.widths.set(name, w * this.scale);
      if (!this.charStrings.has(name)) this.charStrings.set(name, plain);
      p = q + len;
    }
  }

  private readSubrs(priv: Uint8Array, from: number, to: number, lenIV: number): void {
    let p = from;
    while (p < to) {
      const dup = indexOfBytes(priv, 'dup', p);
      if (dup < 0 || dup >= to) return;
      let q = dup + 3;
      const number = (): number => {
        while (q < to && isSpace(priv[q])) q++;
        let v = 0;
        let digits = 0;
        while (q < to && priv[q] >= 0x30 && priv[q] <= 0x39) {
          v = v * 10 + priv[q++] - 0x30;
          digits++;
        }
        return digits ? v : -1;
      };
      const index = number();
      const len = number();
      if (index < 0 || len < 0) {
        p = dup + 3;
        continue;
      }
      while (q < to && isSpace(priv[q])) q++;
      while (q < to && !isSpace(priv[q])) q++;
      q++;
      const code = priv.subarray(q, q + len);
      this.subrs[index] = lenIV >= 0 ? decrypt(code, 4330, lenIV) : code;
      p = q + len;
    }
  }

  /** The path of a glyph, in thousandths of an em. */
  outline(name: string): OutlineOp[] | null {
    const code = this.charStrings.get(name);
    if (!code) return null;
    const out: OutlineOp[] = [];
    const k = this.scale;
    let x = 0;
    let y = 0;
    const stack: number[] = [];
    const ps: number[] = [];
    let flexing = false;
    const flex: number[] = [];
    let open = false;
    const moveTo = (dx: number, dy: number): void => {
      x += dx;
      y += dy;
      if (flexing) flex.push(x, y);
      else {
        if (open) out.push(['h']);
        open = true;
        out.push(['m', x * k, y * k]);
      }
    };
    const lineTo = (dx: number, dy: number): void => {
      x += dx;
      y += dy;
      out.push(['l', x * k, y * k]);
    };
    const curve = (a: number, b: number, c: number, d: number, e: number, f: number): void => {
      const x1 = x + a;
      const y1 = y + b;
      const x2 = x1 + c;
      const y2 = y1 + d;
      x = x2 + e;
      y = y2 + f;
      out.push(['c', x1 * k, y1 * k, x2 * k, y2 * k, x * k, y * k]);
    };
    const run = (cs: Uint8Array, depth: number): boolean => {
      let i = 0;
      while (i < cs.length) {
        const v = cs[i++];
        if (v >= 32) {
          if (v <= 246) stack.push(v - 139);
          else if (v <= 250) stack.push((v - 247) * 256 + cs[i++] + 108);
          else if (v <= 254) stack.push(-(v - 251) * 256 - cs[i++] - 108);
          else {
            stack.push((cs[i] << 24) | (cs[i + 1] << 16) | (cs[i + 2] << 8) | cs[i + 3]);
            i += 4;
          }
          continue;
        }
        switch (v) {
          case 1:
          case 3:
            stack.length = 0;
            break;
          case 4:
            moveTo(0, stack[0] ?? 0);
            stack.length = 0;
            break;
          case 5:
            lineTo(stack[0] ?? 0, stack[1] ?? 0);
            stack.length = 0;
            break;
          case 6:
            lineTo(stack[0] ?? 0, 0);
            stack.length = 0;
            break;
          case 7:
            lineTo(0, stack[0] ?? 0);
            stack.length = 0;
            break;
          case 8:
            curve(stack[0], stack[1], stack[2], stack[3], stack[4], stack[5]);
            stack.length = 0;
            break;
          case 9:
            if (open) out.push(['h']);
            open = false;
            stack.length = 0;
            break;
          case 10: {
            const sub = this.subrs[stack.pop() ?? -1];
            if (sub && depth < 12 && run(sub, depth + 1)) return true;
            break;
          }
          case 11:
            return false;
          case 13:
            x = stack[0] ?? 0;
            y = 0;
            stack.length = 0;
            break;
          case 14:
            if (open) out.push(['h']);
            open = false;
            return true;
          case 21:
            moveTo(stack[0] ?? 0, stack[1] ?? 0);
            stack.length = 0;
            break;
          case 22:
            moveTo(stack[0] ?? 0, 0);
            stack.length = 0;
            break;
          case 30:
            curve(0, stack[0], stack[1], stack[2], stack[3], 0);
            stack.length = 0;
            break;
          case 31:
            curve(stack[0], 0, stack[1], stack[2], 0, stack[3]);
            stack.length = 0;
            break;
          case 12: {
            const w = cs[i++];
            if (w === 12) {
              const b = stack.pop()!;
              const a = stack.pop()!;
              stack.push(a / b);
            } else if (w === 7) {
              x = stack[0] ?? 0;
              y = stack[1] ?? 0;
              stack.length = 0;
            } else if (w === 6) {
              // An accented character: two others in the same font, one moved over the other.
              const [asb, adx, ady, bchar, achar] = stack;
              stack.length = 0;
              const sbx = x;
              const base = this.outline(STANDARD_NAME(bchar));
              const accent = this.outline(STANDARD_NAME(achar));
              if (base) out.push(...base);
              if (accent) {
                const ox = (sbx - asb + adx) * k;
                const oy = ady * k;
                for (const op of accent) out.push(shiftOp(op, ox, oy));
              }
              return true;
            } else if (w === 16) {
              const other = stack.pop() ?? 0;
              const n = stack.pop() ?? 0;
              const args = stack.splice(stack.length - n, n);
              if (other === 1) {
                flexing = true;
                flex.length = 0;
              } else if (other === 2) {
                /* A point of the flex is already in the list. */
              } else if (other === 0) {
                flexing = false;
                if (flex.length >= 14) {
                  out.push(['c', flex[2] * k, flex[3] * k, flex[4] * k, flex[5] * k, flex[6] * k, flex[7] * k]);
                  out.push(['c', flex[8] * k, flex[9] * k, flex[10] * k, flex[11] * k, flex[12] * k, flex[13] * k]);
                }
                ps.push(y, x);
              } else if (other === 3) {
                ps.push(3);
              } else {
                for (let a = args.length - 1; a >= 0; a--) ps.push(args[a]);
              }
            } else if (w === 17) {
              stack.push(ps.pop() ?? 0);
            } else if (w === 33) {
              stack.length = 0;
            } else {
              stack.length = 0;
            }
            break;
          }
          default:
            stack.length = 0;
        }
      }
      return false;
    };
    run(code, 0);
    if (open) out.push(['h']);
    return out;
  }

  get glyphNames(): string[] {
    return [...this.widths.keys()];
  }
}

const shiftOp = (op: OutlineOp, dx: number, dy: number): OutlineOp => {
  if (op[0] === 'h') return op;
  if (op[0] === 'c') return ['c', op[1] + dx, op[2] + dy, op[3] + dx, op[4] + dy, op[5] + dx, op[6] + dy];
  return [op[0], op[1] + dx, op[2] + dy];
};

const STANDARD_NAME = (code: number): string => {
  for (const [c, sid] of CFF_STANDARD_ENCODING) if (c === code) return CFF_STANDARD_STRINGS[sid];
  return '.notdef';
};

function type1Width(cs: Uint8Array): number | undefined {
  const stack: number[] = [];
  let i = 0;
  while (i < cs.length) {
    const v = cs[i++];
    if (v >= 32) {
      if (v <= 246) stack.push(v - 139);
      else if (v <= 250) stack.push((v - 247) * 256 + cs[i++] + 108);
      else if (v <= 254) stack.push(-(v - 251) * 256 - cs[i++] - 108);
      else {
        stack.push((cs[i] << 24) | (cs[i + 1] << 16) | (cs[i + 2] << 8) | cs[i + 3]);
        i += 4;
      }
      continue;
    }
    if (v === 13) return stack[1];
    if (v === 12) {
      const w = cs[i++];
      if (w === 7) return stack[2];
      if (w === 12) {
        const b = stack.pop()!;
        const a = stack.pop()!;
        stack.push(a / b);
        continue;
      }
    }
    return undefined;
  }
  return undefined;
}

// ------------------------------------------------------------------ CFF

/** Adobe Technical Note 5176, Appendix A. */
export const CFF_STANDARD_STRINGS: readonly string[] = (
  '.notdef space exclam quotedbl numbersign dollar percent ampersand quoteright parenleft parenright asterisk plus comma hyphen period slash zero one two three four five six seven eight nine colon semicolon less equal greater question at ' +
  'A B C D E F G H I J K L M N O P Q R S T U V W X Y Z bracketleft backslash bracketright asciicircum underscore quoteleft a b c d e f g h i j k l m n o p q r s t u v w x y z braceleft bar braceright asciitilde ' +
  'exclamdown cent sterling fraction yen florin section currency quotesingle quotedblleft guillemotleft guilsinglleft guilsinglright fi fl endash dagger daggerdbl periodcentered paragraph bullet quotesinglbase quotedblbase quotedblright guillemotright ellipsis perthousand questiondown grave acute circumflex tilde macron breve dotaccent dieresis ring cedilla hungarumlaut ogonek caron emdash AE ordfeminine Lslash Oslash OE ordmasculine ae dotlessi lslash oslash oe germandbls ' +
  'onesuperior logicalnot mu trademark Eth onehalf plusminus Thorn onequarter divide brokenbar degree thorn threequarters twosuperior registered minus eth multiply threesuperior copyright ' +
  'Aacute Acircumflex Adieresis Agrave Aring Atilde Ccedilla Eacute Ecircumflex Edieresis Egrave Iacute Icircumflex Idieresis Igrave Ntilde Oacute Ocircumflex Odieresis Ograve Otilde Scaron Uacute Ucircumflex Udieresis Ugrave Yacute Ydieresis Zcaron ' +
  'aacute acircumflex adieresis agrave aring atilde ccedilla eacute ecircumflex edieresis egrave iacute icircumflex idieresis igrave ntilde oacute ocircumflex odieresis ograve otilde scaron uacute ucircumflex udieresis ugrave yacute ydieresis zcaron ' +
  'exclamsmall Hungarumlautsmall dollaroldstyle dollarsuperior ampersandsmall Acutesmall parenleftsuperior parenrightsuperior twodotenleader onedotenleader zerooldstyle oneoldstyle twooldstyle threeoldstyle fouroldstyle fiveoldstyle sixoldstyle sevenoldstyle eightoldstyle nineoldstyle commasuperior threequartersemdash periodsuperior questionsmall asuperior bsuperior centsuperior dsuperior esuperior isuperior lsuperior msuperior nsuperior osuperior rsuperior ssuperior tsuperior ff ffi ffl parenleftinferior parenrightinferior Circumflexsmall hyphensuperior Gravesmall ' +
  'Asmall Bsmall Csmall Dsmall Esmall Fsmall Gsmall Hsmall Ismall Jsmall Ksmall Lsmall Msmall Nsmall Osmall Psmall Qsmall Rsmall Ssmall Tsmall Usmall Vsmall Wsmall Xsmall Ysmall Zsmall ' +
  'colonmonetary onefitted rupiah Tildesmall exclamdownsmall centoldstyle Lslashsmall Scaronsmall Zcaronsmall Dieresissmall Brevesmall Caronsmall Dotaccentsmall Macronsmall figuredash hypheninferior Ogoneksmall Ringsmall Cedillasmall questiondownsmall oneeighth threeeighths fiveeighths seveneighths onethird twothirds zerosuperior foursuperior fivesuperior sixsuperior sevensuperior eightsuperior ninesuperior zeroinferior oneinferior twoinferior threeinferior fourinferior fiveinferior sixinferior seveninferior eightinferior nineinferior centinferior dollarinferior periodinferior commainferior ' +
  'Agravesmall Aacutesmall Acircumflexsmall Atildesmall Adieresissmall Aringsmall AEsmall Ccedillasmall Egravesmall Eacutesmall Ecircumflexsmall Edieresissmall Igravesmall Iacutesmall Icircumflexsmall Idieresissmall Ethsmall Ntildesmall Ogravesmall Oacutesmall Ocircumflexsmall Otildesmall Odieresissmall OEsmall Oslashsmall Ugravesmall Uacutesmall Ucircumflexsmall Udieresissmall Yacutesmall Thornsmall Ydieresissmall ' +
  '001.000 001.001 001.002 001.003 Black Bold Book Light Medium Regular Roman Semibold'
).split(' ');

/** The standard encoding, by code, as SIDs: codes 32 to 126 and 161 onward (Adobe Technical Note 5176, Appendix B). */
const CFF_STANDARD_ENCODING: Array<[number, number]> = [
  ...Array.from({ length: 95 }, (_, i): [number, number] => [32 + i, 1 + i]),
  ...Array.from({ length: 15 }, (_, i): [number, number] => [161 + i, 96 + i]),
  [177, 111], [178, 112], [179, 113], [180, 114], [182, 115], [183, 116], [184, 117], [185, 118], [186, 119], [187, 120], [188, 121], [189, 122], [191, 123],
  [193, 124], [194, 125], [195, 126], [196, 127], [197, 128], [198, 129], [199, 130], [200, 131], [202, 132], [203, 133], [205, 134], [206, 135], [207, 136], [208, 137],
  [225, 138], [227, 139], [232, 140], [233, 141], [234, 142], [235, 143], [241, 144], [245, 145], [248, 146], [249, 147], [250, 148], [251, 149],
];

interface CffIndex {
  count: number;
  item(i: number): Uint8Array;
  end: number;
}

interface CffPrivate {
  defaultWidth: number;
  nominalWidth: number;
  subrs: CffIndex | null;
}

export class CffProgram {
  isCid = false;
  numGlyphs = 0;
  /** Glyph id to name, for fonts keyed by name. */
  glyphNames: string[] = [];
  /** Glyph id to CID, for fonts keyed by CID. */
  private cids: number[] = [];
  private cidToGid = new Map<number, number>();
  private nameToGid = new Map<string, number>();
  /** The font's own encoding: code to glyph id. */
  readonly encoding = new Map<number, number>();
  private charStrings!: CffIndex;
  private globalSubrs!: CffIndex;
  private strings!: CffIndex;
  private privates: CffPrivate[] = [];
  private fdSelect: ((gid: number) => number) | null = null;
  private scales: number[] = [1];

  constructor(private readonly d: Uint8Array) {
    const hdrSize = d[2];
    const names = this.readIndex(hdrSize);
    const tops = this.readIndex(names.end);
    this.strings = this.readIndex(tops.end);
    this.globalSubrs = this.readIndex(this.strings.end);
    if (!tops.count) throw new Error('CFF font has no top dictionary');
    const top = this.readDict(tops.item(0));
    const csOffset = top.get(17)?.[0];
    if (!csOffset) throw new Error('CFF font has no charstrings');
    this.charStrings = this.readIndex(csOffset);
    this.numGlyphs = this.charStrings.count;
    this.isCid = top.has(1230);
    const topMatrix = top.get(1207);
    if (this.isCid) {
      const fdArray = this.readIndex(top.get(1236)?.[0] ?? 0);
      this.scales = [];
      for (let i = 0; i < fdArray.count; i++) {
        const fd = this.readDict(fdArray.item(i));
        this.privates.push(this.readPrivate(fd));
        const m = fd.get(1207);
        // The two matrices multiply. Either alone holds the usual 0.001.
        const a = m && topMatrix ? m[0] * topMatrix[0] : (m?.[0] ?? topMatrix?.[0] ?? 0.001);
        this.scales.push(a > 0 ? a * 1000 : 1);
      }
      this.readFdSelect(top.get(1237)?.[0] ?? 0);
    } else {
      this.privates.push(this.readPrivate(top));
      this.scales = [topMatrix && topMatrix[0] > 0 ? topMatrix[0] * 1000 : 1];
    }
    this.readCharset(top.get(15)?.[0] ?? 0);
    if (!this.isCid) this.readEncoding(top.get(16)?.[0] ?? 0);
  }

  private u16(p: number): number {
    return (this.d[p] << 8) | this.d[p + 1];
  }

  private readIndex(at: number): CffIndex {
    const d = this.d;
    const count = this.u16(at);
    if (!count) return { count: 0, item: () => new Uint8Array(0), end: at + 2 };
    const offSize = d[at + 2];
    if (offSize < 1 || offSize > 4) throw new Error('Bad CFF index');
    const base = at + 3;
    const data = base + (count + 1) * offSize - 1;
    const off = (i: number): number => {
      let v = 0;
      for (let k = 0; k < offSize; k++) v = v * 256 + d[base + i * offSize + k];
      return v;
    };
    return { count, item: (i) => d.subarray(data + off(i), data + off(i + 1)), end: data + off(count) };
  }

  /** Dictionary operators: 12 x is written as 1200 + x. */
  private readDict(b: Uint8Array): Map<number, number[]> {
    const out = new Map<number, number[]>();
    let args: number[] = [];
    let i = 0;
    while (i < b.length) {
      const v = b[i++];
      if (v <= 21) {
        const op = v === 12 ? 1200 + b[i++] : v;
        out.set(op, args);
        args = [];
      } else if (v === 28) {
        args.push(((b[i] << 24) | (b[i + 1] << 16)) >> 16);
        i += 2;
      } else if (v === 29) {
        args.push((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]);
        i += 4;
      } else if (v === 30) {
        let s = '';
        for (let done = false; !done && i < b.length; ) {
          const x = b[i++];
          for (const n of [x >> 4, x & 15]) {
            if (n === 15) {
              done = true;
              break;
            }
            s += '0123456789.EE -'[n] + (n === 12 ? '-' : '');
          }
        }
        args.push(parseFloat(s.replace(/\s/g, '')));
      } else if (v >= 32 && v <= 246) args.push(v - 139);
      else if (v >= 247 && v <= 250) args.push((v - 247) * 256 + b[i++] + 108);
      else if (v >= 251 && v <= 254) args.push(-(v - 251) * 256 - b[i++] - 108);
    }
    return out;
  }

  private readPrivate(dict: Map<number, number[]>): CffPrivate {
    const p = dict.get(18);
    if (!p || p.length < 2) return { defaultWidth: 0, nominalWidth: 0, subrs: null };
    const [size, offset] = p;
    const priv = this.readDict(this.d.subarray(offset, offset + size));
    const subrOff = priv.get(19)?.[0];
    return { defaultWidth: priv.get(20)?.[0] ?? 0, nominalWidth: priv.get(21)?.[0] ?? 0, subrs: subrOff ? this.readIndex(offset + subrOff) : null };
  }

  private readFdSelect(at: number): void {
    const d = this.d;
    if (d[at] === 0) {
      this.fdSelect = (gid) => d[at + 1 + gid] ?? 0;
    } else if (d[at] === 3) {
      const n = this.u16(at + 1);
      const ranges: Array<[number, number]> = [];
      for (let i = 0; i < n; i++) ranges.push([this.u16(at + 3 + i * 3), d[at + 5 + i * 3]]);
      this.fdSelect = (gid) => {
        let fd = 0;
        for (const [first, f] of ranges) {
          if (first > gid) break;
          fd = f;
        }
        return fd;
      };
    }
  }

  private sidName(sid: number): string {
    if (sid < CFF_STANDARD_STRINGS.length) return CFF_STANDARD_STRINGS[sid];
    const i = sid - CFF_STANDARD_STRINGS.length;
    return i < this.strings.count ? latin1(this.strings.item(i)) : `sid${sid}`;
  }

  private readCharset(at: number): void {
    const n = this.numGlyphs;
    const sids: number[] = [0];
    if (at <= 2) {
      // The predefined sets number their glyphs in standard string order. Only ISOAdobe is at all common.
      for (let g = 1; g < n; g++) sids.push(g);
    } else {
      const d = this.d;
      const format = d[at];
      let p = at + 1;
      if (format === 0) {
        while (sids.length < n && p + 1 < d.length) {
          sids.push(this.u16(p));
          p += 2;
        }
      } else {
        while (sids.length < n && p + 2 < d.length) {
          const first = this.u16(p);
          p += 2;
          let left: number;
          if (format === 1) left = d[p++];
          else {
            left = this.u16(p);
            p += 2;
          }
          for (let k = 0; k <= left && sids.length < n; k++) sids.push(first + k);
        }
      }
    }
    if (this.isCid) {
      this.cids = sids;
      sids.forEach((cid, gid) => this.cidToGid.set(cid, gid));
    } else {
      this.glyphNames = sids.map((s) => this.sidName(s));
      this.glyphNames.forEach((name, gid) => {
        if (!this.nameToGid.has(name)) this.nameToGid.set(name, gid);
      });
    }
  }

  private readEncoding(at: number): void {
    if (at === 0) {
      for (const [code, sid] of CFF_STANDARD_ENCODING) {
        const gid = this.nameToGid.get(CFF_STANDARD_STRINGS[sid]);
        if (gid !== undefined) this.encoding.set(code, gid);
      }
      return;
    }
    if (at === 1) return;
    const d = this.d;
    const format = d[at] & 0x7f;
    let p = at + 2;
    if (format === 0) {
      const n = d[at + 1];
      for (let i = 0; i < n; i++) this.encoding.set(d[p++], i + 1);
    } else {
      const n = d[at + 1];
      let gid = 1;
      for (let i = 0; i < n; i++) {
        const first = d[p++];
        const left = d[p++];
        for (let k = 0; k <= left; k++) this.encoding.set(first + k, gid++);
      }
    }
    if (d[at] & 0x80) {
      const n = d[p++];
      for (let i = 0; i < n; i++) {
        const gid = this.nameToGid.get(this.sidName(this.u16(p + 1)));
        if (gid !== undefined) this.encoding.set(d[p], gid);
        p += 3;
      }
    }
  }

  gidOfName(name: string): number | undefined {
    return this.nameToGid.get(name);
  }

  gidOfCid(cid: number): number | undefined {
    return this.isCid ? this.cidToGid.get(cid) : cid < this.numGlyphs ? cid : undefined;
  }

  get allCids(): number[] {
    return this.isCid ? this.cids : Array.from({ length: this.numGlyphs }, (_, i) => i);
  }

  /** In thousandths of an em. */
  widthOfGid(gid: number): number | undefined {
    if (gid < 0 || gid >= this.numGlyphs) return undefined;
    const fd = this.fdSelect ? this.fdSelect(gid) : 0;
    const priv = this.privates[fd] ?? this.privates[0];
    if (!priv) return undefined;
    const delta = this.firstArgIfWidth(this.charStrings.item(gid), priv);
    const w = delta === null ? priv.defaultWidth : priv.nominalWidth + delta;
    return w * (this.scales[fd] ?? this.scales[0] ?? 1);
  }

  /** The path of a glyph, in thousandths of an em. */
  outline(gid: number, depth = 0): OutlineOp[] {
    if (gid < 0 || gid >= this.numGlyphs) return [];
    const fd = this.fdSelect ? this.fdSelect(gid) : 0;
    const priv = this.privates[fd] ?? this.privates[0];
    const k = this.scales[fd] ?? this.scales[0] ?? 1;
    const out: OutlineOp[] = [];
    const stack: number[] = [];
    let x = 0;
    let y = 0;
    let open = false;
    let stems = 0;
    let widthRead = false;
    const bias = (n: number): number => (n < 1240 ? 107 : n < 33900 ? 1131 : 32768);
    const takeWidth = (odd: boolean): void => {
      if (!widthRead && odd) stack.shift();
      widthRead = true;
    };
    const moveTo = (dx: number, dy: number): void => {
      if (open) out.push(['h']);
      open = true;
      x += dx;
      y += dy;
      out.push(['m', x * k, y * k]);
    };
    const lineTo = (dx: number, dy: number): void => {
      x += dx;
      y += dy;
      out.push(['l', x * k, y * k]);
    };
    const curve = (a: number, b: number, c: number, d: number, e: number, f: number): void => {
      const x1 = x + a;
      const y1 = y + b;
      const x2 = x1 + c;
      const y2 = y1 + d;
      x = x2 + e;
      y = y2 + f;
      out.push(['c', x1 * k, y1 * k, x2 * k, y2 * k, x * k, y * k]);
    };
    const run = (code: Uint8Array, level: number): boolean => {
      let i = 0;
      while (i < code.length) {
        const v = code[i++];
        if (v >= 32 || v === 28) {
          if (v === 28) {
            stack.push(((code[i] << 24) | (code[i + 1] << 16)) >> 16);
            i += 2;
          } else if (v <= 246) stack.push(v - 139);
          else if (v <= 250) stack.push((v - 247) * 256 + code[i++] + 108);
          else if (v <= 254) stack.push(-(v - 251) * 256 - code[i++] - 108);
          else {
            stack.push(((code[i] << 24) | (code[i + 1] << 16) | (code[i + 2] << 8) | code[i + 3]) / 65536);
            i += 4;
          }
          continue;
        }
        switch (v) {
          case 1:
          case 3:
          case 18:
          case 23:
            takeWidth(stack.length % 2 === 1);
            stems += stack.length >> 1;
            stack.length = 0;
            break;
          case 19:
          case 20:
            takeWidth(stack.length % 2 === 1);
            stems += stack.length >> 1;
            stack.length = 0;
            i += (stems + 7) >> 3;
            break;
          case 21:
            takeWidth(stack.length > 2);
            moveTo(stack[0] ?? 0, stack[1] ?? 0);
            stack.length = 0;
            break;
          case 22:
            takeWidth(stack.length > 1);
            moveTo(stack[0] ?? 0, 0);
            stack.length = 0;
            break;
          case 4:
            takeWidth(stack.length > 1);
            moveTo(0, stack[0] ?? 0);
            stack.length = 0;
            break;
          case 5:
            for (let a = 0; a + 1 < stack.length; a += 2) lineTo(stack[a], stack[a + 1]);
            stack.length = 0;
            break;
          case 6:
          case 7: {
            let horizontal = v === 6;
            for (const d of stack) {
              if (horizontal) lineTo(d, 0);
              else lineTo(0, d);
              horizontal = !horizontal;
            }
            stack.length = 0;
            break;
          }
          case 8:
            for (let a = 0; a + 5 < stack.length; a += 6) curve(stack[a], stack[a + 1], stack[a + 2], stack[a + 3], stack[a + 4], stack[a + 5]);
            stack.length = 0;
            break;
          case 24: {
            let a = 0;
            for (; a + 7 < stack.length; a += 6) curve(stack[a], stack[a + 1], stack[a + 2], stack[a + 3], stack[a + 4], stack[a + 5]);
            lineTo(stack[a], stack[a + 1]);
            stack.length = 0;
            break;
          }
          case 25: {
            let a = 0;
            for (; a + 7 < stack.length; a += 2) lineTo(stack[a], stack[a + 1]);
            curve(stack[a], stack[a + 1], stack[a + 2], stack[a + 3], stack[a + 4], stack[a + 5]);
            stack.length = 0;
            break;
          }
          case 26: {
            let a = stack.length % 4 ? 1 : 0;
            let dx1 = a ? stack[0] : 0;
            for (; a + 3 < stack.length; a += 4) {
              curve(dx1, stack[a], stack[a + 1], stack[a + 2], 0, stack[a + 3]);
              dx1 = 0;
            }
            stack.length = 0;
            break;
          }
          case 27: {
            let a = stack.length % 4 ? 1 : 0;
            let dy1 = a ? stack[0] : 0;
            for (; a + 3 < stack.length; a += 4) {
              curve(stack[a], dy1, stack[a + 1], stack[a + 2], stack[a + 3], 0);
              dy1 = 0;
            }
            stack.length = 0;
            break;
          }
          case 30:
          case 31: {
            let horizontal = v === 31;
            let a = 0;
            while (a + 3 < stack.length) {
              const last = stack.length - a === 5 ? stack[a + 4] : 0;
              if (horizontal) curve(stack[a], 0, stack[a + 1], stack[a + 2], last, stack[a + 3]);
              else curve(0, stack[a], stack[a + 1], stack[a + 2], stack[a + 3], last);
              horizontal = !horizontal;
              a += 4;
            }
            stack.length = 0;
            break;
          }
          case 10:
          case 29: {
            const index = v === 10 ? priv?.subrs : this.globalSubrs;
            const n = stack.pop();
            if (index && n !== undefined && level < 12 && run(index.item(n + bias(index.count)), level + 1)) return true;
            break;
          }
          case 11:
            return false;
          case 14: {
            takeWidth(stack.length === 1 || stack.length === 5);
            if (stack.length >= 4 && depth < 2) {
              // An accented character, from the standard names.
              const [adx, ady, bchar, achar] = stack.slice(-4);
              const base = this.gidOfName(STANDARD_NAME(bchar));
              const accent = this.gidOfName(STANDARD_NAME(achar));
              if (open) out.push(['h']);
              open = false;
              if (base !== undefined) out.push(...this.outline(base, depth + 1));
              if (accent !== undefined) for (const op of this.outline(accent, depth + 1)) out.push(shiftOp(op, adx * k, ady * k));
            }
            if (open) out.push(['h']);
            open = false;
            return true;
          }
          case 12: {
            const w = code[i++];
            if (w === 35) {
              curve(stack[0], stack[1], stack[2], stack[3], stack[4], stack[5]);
              curve(stack[6], stack[7], stack[8], stack[9], stack[10], stack[11]);
            } else if (w === 34) {
              curve(stack[0], 0, stack[1], stack[2], stack[3], 0);
              curve(stack[4], 0, stack[5], -stack[2], stack[6], 0);
            } else if (w === 36) {
              curve(stack[0], stack[1], stack[2], stack[3], stack[4], 0);
              curve(stack[5], 0, stack[6], stack[7], stack[8], -(stack[1] + stack[3] + stack[7]));
            } else if (w === 37) {
              const dx = stack[0] + stack[2] + stack[4] + stack[6] + stack[8];
              const dy = stack[1] + stack[3] + stack[5] + stack[7] + stack[9];
              curve(stack[0], stack[1], stack[2], stack[3], stack[4], stack[5]);
              if (Math.abs(dx) > Math.abs(dy)) curve(stack[6], stack[7], stack[8], stack[9], stack[10], -dy);
              else curve(stack[6], stack[7], stack[8], stack[9], -dx, stack[10]);
            }
            stack.length = 0;
            break;
          }
          default:
            stack.length = 0;
        }
      }
      return false;
    };
    run(this.charStrings.item(gid), 0);
    if (open) out.push(['h']);
    return out;
  }

  /** Runs a charstring up to its first drawing or hint operator, which is where a width would be. */
  private firstArgIfWidth(cs: Uint8Array, priv: CffPrivate): number | null {
    const stack: number[] = [];
    const bias = (n: number): number => (n < 1240 ? 107 : n < 33900 ? 1131 : 32768);
    const run = (code: Uint8Array, depth: number): number | null | undefined => {
      let i = 0;
      while (i < code.length) {
        const v = code[i++];
        if (v >= 32 || v === 28) {
          if (v === 28) {
            stack.push(((code[i] << 24) | (code[i + 1] << 16)) >> 16);
            i += 2;
          } else if (v <= 246) stack.push(v - 139);
          else if (v <= 250) stack.push((v - 247) * 256 + code[i++] + 108);
          else if (v <= 254) stack.push(-(v - 251) * 256 - code[i++] - 108);
          else {
            stack.push(((code[i] << 24) | (code[i + 1] << 16) | (code[i + 2] << 8) | code[i + 3]) / 65536);
            i += 4;
          }
          continue;
        }
        if (v === 10 || v === 29) {
          const index = v === 10 ? priv.subrs : this.globalSubrs;
          const n = stack.pop();
          if (!index || n === undefined || depth > 10) return null;
          const r = run(index.item(n + bias(index.count)), depth + 1);
          if (r !== undefined) return r;
          continue;
        }
        if (v === 11) return undefined;
        switch (v) {
          case 1:
          case 3:
          case 18:
          case 23:
          case 19:
          case 20:
            return stack.length % 2 === 1 ? stack[0] : null;
          case 21:
            return stack.length > 2 ? stack[0] : null;
          case 4:
          case 22:
            return stack.length > 1 ? stack[0] : null;
          case 14:
            return stack.length === 1 || stack.length === 5 ? stack[0] : null;
          default:
            return null;
        }
      }
      return undefined;
    };
    return run(cs, 0) ?? null;
  }
}

/** The CFF table inside an OpenType wrapper, or the bytes as they are. */
export function cffBytesOf(data: Uint8Array): Uint8Array {
  if (data[0] !== 0x4f || data[1] !== 0x54 || data[2] !== 0x54 || data[3] !== 0x4f) return data;
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const n = v.getUint16(4);
  for (let i = 0; i < n; i++) {
    const p = 12 + i * 16;
    if (data[p] === 0x43 && data[p + 1] === 0x46 && data[p + 2] === 0x46 && data[p + 3] === 0x20) return data.subarray(v.getUint32(p + 8), v.getUint32(p + 8) + v.getUint32(p + 12));
  }
  throw new Error('OpenType font has no CFF table');
}

/** Whether a TrueType font's advance widths agree on all glyphs: used to replace an sfnt's table. */
export function rebuildSfnt(data: Uint8Array, replace: Map<string, Uint8Array>): Uint8Array {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const n = v.getUint16(4);
  const tables: Array<{ tag: string; bytes: Uint8Array }> = [];
  for (let i = 0; i < n; i++) {
    const p = 12 + i * 16;
    const tag = String.fromCharCode(data[p], data[p + 1], data[p + 2], data[p + 3]);
    const off = v.getUint32(p + 8);
    const len = v.getUint32(p + 12);
    tables.push({ tag, bytes: replace.get(tag) ?? data.subarray(off, off + len) });
  }
  tables.sort((a, b) => (a.tag < b.tag ? -1 : 1));
  const head = 12 + n * 16;
  const size = tables.reduce((a, t) => a + ((t.bytes.length + 3) & ~3), head);
  const out = new Uint8Array(size);
  const w = new DataView(out.buffer);
  out.set(data.subarray(0, 12));
  let at = head;
  tables.forEach((t, i) => {
    const p = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[p + k] = t.tag.charCodeAt(k);
    out.set(t.bytes, at);
    let sum = 0;
    const padded = (t.bytes.length + 3) & ~3;
    const dv = new DataView(out.buffer, at, padded);
    for (let k = 0; k + 4 <= padded; k += 4) sum = (sum + dv.getUint32(k)) >>> 0;
    w.setUint32(p + 4, sum);
    w.setUint32(p + 8, at);
    w.setUint32(p + 12, t.bytes.length);
    at += padded;
  });
  return out;
}

/** The three lengths a Type 1 font's stream has to state: clear text, encrypted part, and the zeros after. */
export function type1Lengths(data: Uint8Array): { length1: number; length2: number; length3: number } {
  const at = indexOfBytes(data, 'eexec');
  let start = at + 5;
  while (start < data.length && isSpace(data[start])) start++;
  // The trailer is 512 zeros and cleartomark, when it is there.
  let end = data.length;
  const trailer = indexOfBytes(data, 'cleartomark', Math.max(0, data.length - 1024));
  if (trailer > 0) {
    let q = trailer;
    let zeros = 0;
    while (q > 0 && (data[q - 1] === 0x30 || isSpace(data[q - 1]))) {
      q--;
      if (data[q] === 0x30) zeros++;
    }
    if (zeros >= 256) end = q;
  }
  return { length1: start, length2: end - start, length3: data.length - end };
}

/**
 * Wraps a bare JPEG 2000 codestream in the JP2 file format, which is what PDF/A requires. The
 * codestream itself is untouched. Null when it cannot be read, or has a number of channels that
 * the format has no color space for.
 */
export function wrapJpeg2000(code: Uint8Array): Uint8Array | null {
  if (code[0] !== 0xff || code[1] !== 0x4f || code[2] !== 0xff || code[3] !== 0x51) return null;
  const v = new DataView(code.buffer, code.byteOffset, code.byteLength);
  const u32 = (o: number): number => v.getUint32(o);
  const width = u32(8) - u32(16);
  const height = u32(12) - u32(20);
  const comps = v.getUint16(40);
  if (comps !== 1 && comps !== 3) return null;
  const depths = new Set<number>();
  for (let i = 0; i < comps; i++) depths.add(code[42 + i * 3]);
  if (depths.size !== 1) return null;
  const bpc = [...depths][0];
  const box = (type: string, body: Uint8Array): Uint8Array => {
    const out = new Uint8Array(8 + body.length);
    new DataView(out.buffer).setUint32(0, out.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(body, 8);
    return out;
  };
  const concat = (...parts: Uint8Array[]): Uint8Array => {
    const out = new Uint8Array(parts.reduce((a, x) => a + x.length, 0));
    let p = 0;
    for (const x of parts) {
      out.set(x, p);
      p += x.length;
    }
    return out;
  };
  const ihdr = new Uint8Array(14);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, height);
  iv.setUint32(4, width);
  iv.setUint16(8, comps);
  ihdr[10] = bpc;
  ihdr[11] = 7;
  const colr = new Uint8Array(7);
  colr[0] = 1;
  new DataView(colr.buffer).setUint32(3, comps === 1 ? 17 : 16);
  const ftypBody = new Uint8Array(12);
  ftypBody.set([0x6a, 0x70, 0x32, 0x20]);
  ftypBody.set([0x6a, 0x70, 0x32, 0x20], 8);
  return concat(box('jP  ', Uint8Array.of(0x0d, 0x0a, 0x87, 0x0a)), box('ftyp', ftypBody), box('jp2h', concat(box('ihdr', ihdr), box('colr', colr))), box('jp2c', code));
}

/** What a JP2 file says about itself. Null when it is not one. */
export function readJp2Header(data: Uint8Array): { channels: number; bitDepth: number; sameDepths: boolean; colorSpecs: number; jab: boolean } | null {
  if (data.length < 12 || data[4] !== 0x6a || data[5] !== 0x50) return null;
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let p = 0;
  while (p + 8 <= data.length) {
    let len = v.getUint32(p);
    const type = String.fromCharCode(data[p + 4], data[p + 5], data[p + 6], data[p + 7]);
    let head = 8;
    if (len === 1) {
      len = v.getUint32(p + 12);
      head = 16;
    } else if (len === 0) len = data.length - p;
    if (len < head) return null;
    if (type === 'jp2h') {
      let q = p + head;
      const end = p + len;
      let channels = 0;
      let bitDepth = 0;
      let same = true;
      let colorSpecs = 0;
      let jab = false;
      while (q + 8 <= end) {
        const l = v.getUint32(q);
        const t = String.fromCharCode(data[q + 4], data[q + 5], data[q + 6], data[q + 7]);
        if (l < 8) break;
        if (t === 'ihdr') {
          channels = v.getUint16(q + 16);
          bitDepth = data[q + 18] === 255 ? 0 : (data[q + 18] & 0x7f) + 1;
        } else if (t === 'bpcc') {
          const first = data[q + 8];
          bitDepth = (first & 0x7f) + 1;
          for (let i = 1; i < l - 8; i++) if (data[q + 8 + i] !== first) same = false;
        } else if (t === 'colr') {
          colorSpecs++;
          if (data[q + 8] === 1 && v.getUint32(q + 11) === 19) jab = true;
        }
        q += l;
      }
      return { channels, bitDepth, sameDepths: same, colorSpecs, jab };
    }
    p += len;
  }
  return null;
}
