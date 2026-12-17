import { EOF, Keyword, Lexer } from '../lexer';
import { PdfName, PdfString } from '../objects';

function strCode(s: PdfString): number {
  let v = 0;
  for (const b of s.bytes) v = v * 256 + b;
  return v;
}

function utf16beToString(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] << 8) | b[i + 1]);
  if (b.length === 1) s += String.fromCharCode(b[0]);
  return s;
}

interface CodeSpace {
  bytes: number;
  low: number;
  high: number;
}

/** CMap resource: code-to-CID and code-to-Unicode (ToUnicode) mappings, §9.7.5 and §9.10.3. */
export class CMap {
  codespaces: CodeSpace[] = [];
  private cidSingles = new Map<number, number>();
  private cidRanges: Array<[number, number, number]> = [];
  private bf = new Map<number, string>();
  private bfRanges: Array<[number, number, number[] | string]> = [];
  wmode = 0;
  isIdentity = false;
  useCMapName: string | null = null;
  /** The CMap this one extends with usecmap. */
  parent: CMap | null = null;
  /** A range of Unicode values may run only within its last byte. Whether one here runs further. */
  rangeRunsOver = false;

  static identity(vertical = false): CMap {
    const c = new CMap();
    c.isIdentity = true;
    c.wmode = vertical ? 1 : 0;
    c.codespaces.push({ bytes: 2, low: 0, high: 0xffff });
    return c;
  }

  static parse(data: Uint8Array): CMap {
    const c = new CMap();
    const lex = new Lexer(data);
    lex.allowRefs = false;
    let prev: unknown = null;
    for (;;) {
      const t = lex.nextToken();
      if (t === EOF) break;
      if (t instanceof Keyword) {
        switch (t.value) {
          case 'begincodespacerange':
            c.readCodespace(lex);
            break;
          case 'begincidrange':
            c.readCidRange(lex);
            break;
          case 'begincidchar':
            c.readCidChar(lex);
            break;
          case 'beginbfchar':
            c.readBfChar(lex);
            break;
          case 'beginbfrange':
            c.readBfRange(lex);
            break;
          case 'usecmap':
            if (prev instanceof PdfName) c.useCMapName = prev.name;
            break;
          case 'def':
            break;
        }
      } else if (t instanceof PdfName && t.name === 'WMode') {
        const v = lex.nextToken();
        if (typeof v === 'number') c.wmode = v;
      }
      prev = t;
    }
    c.cidRanges.sort((a, b) => a[0] - b[0]);
    return c;
  }

  private readCodespace(lex: Lexer): void {
    for (;;) {
      const a = lex.nextToken();
      if (!(a instanceof PdfString)) break;
      const b = lex.nextToken();
      if (!(b instanceof PdfString)) break;
      this.codespaces.push({ bytes: a.bytes.length, low: strCode(a), high: strCode(b) });
    }
  }

  private readCidRange(lex: Lexer): void {
    for (;;) {
      const a = lex.nextToken();
      if (!(a instanceof PdfString)) break;
      const b = lex.nextToken();
      const cid = lex.nextToken();
      if (b instanceof PdfString && typeof cid === 'number') this.cidRanges.push([strCode(a), strCode(b), cid]);
    }
  }

  private readCidChar(lex: Lexer): void {
    for (;;) {
      const a = lex.nextToken();
      if (!(a instanceof PdfString)) break;
      const cid = lex.nextToken();
      if (typeof cid === 'number') this.cidSingles.set(strCode(a), cid);
    }
  }

  private readBfChar(lex: Lexer): void {
    for (;;) {
      const a = lex.nextToken();
      if (!(a instanceof PdfString)) break;
      const v = lex.nextToken();
      if (v instanceof PdfString) this.bf.set(strCode(a), utf16beToString(v.bytes));
      else if (v instanceof PdfName) this.bf.set(strCode(a), v.name);
    }
  }

  private readBfRange(lex: Lexer): void {
    for (;;) {
      const a = lex.nextToken();
      if (!(a instanceof PdfString)) break;
      const b = lex.nextToken();
      if (!(b instanceof PdfString)) break;
      const lo = strCode(a);
      const hi = strCode(b);
      if (lo >> 8 !== hi >> 8) this.rangeRunsOver = true;
      const v = lex.nextToken();
      if (v instanceof PdfString) {
        this.bfRanges.push([lo, hi, utf16beToString(v.bytes)]);
      } else if (v instanceof Keyword && v.value === '[') {
        let i = lo;
        for (;;) {
          const e = lex.nextToken();
          if (e instanceof Keyword && e.value === ']') break;
          if (e === EOF) return;
          if (e instanceof PdfString && i <= hi) this.bf.set(i, utf16beToString(e.bytes));
          i++;
        }
      }
    }
  }

  /** Reads one character code according to the codespace ranges. */
  readCode(b: Uint8Array, pos: number): { code: number; len: number } {
    if (this.codespaces.length === 0) {
      const len = Math.min(2, b.length - pos);
      return { code: len === 2 ? (b[pos] << 8) | b[pos + 1] : b[pos], len: len || 1 };
    }
    let code = 0;
    for (let n = 1; n <= 4 && pos + n <= b.length; n++) {
      code = code * 256 + b[pos + n - 1];
      for (const cs of this.codespaces) {
        if (cs.bytes === n && code >= cs.low && code <= cs.high) return { code, len: n };
      }
    }
    // Invalid code: consume the shortest defined length.
    const min = Math.min(...this.codespaces.map((c) => c.bytes));
    let v = 0;
    const take = Math.min(min, b.length - pos);
    for (let i = 0; i < take; i++) v = v * 256 + b[pos + i];
    return { code: v, len: Math.max(1, take) };
  }

  toCid(code: number): number {
    if (this.isIdentity) return code;
    const s = this.cidSingles.get(code);
    if (s !== undefined) return s;
    let lo = 0;
    let hi = this.cidRanges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const r = this.cidRanges[mid];
      if (code < r[0]) hi = mid - 1;
      else if (code > r[1]) lo = mid + 1;
      else return r[2] + code - r[0];
    }
    if (this.parent) return this.parent.toCid(code);
    return this.hasNoCids() ? this.cidFromBf(code) : 0;
  }

  private hasNoCids(): boolean {
    return !this.cidSingles.size && !this.cidRanges.length;
  }

  /** Some encodings are written with the operators meant for ToUnicode, and viewers go by them all the same. */
  private cidFromBf(code: number): number {
    const one = this.bf.get(code);
    if (one !== undefined) return one.charCodeAt(0) || 0;
    for (const [lo, hi, v] of this.bfRanges) if (code >= lo && code <= hi && typeof v === 'string') return (v.charCodeAt(0) || 0) + code - lo;
    return 0;
  }

  /** Reads the compact binary form of a predefined CMap, as distributed with pdf.js. */
  static fromBinary(data: Uint8Array): CMap {
    const c = new CMap();
    c.wmode = data[0] & 1;
    let pos = 1;
    const number = (): number => {
      let n = 0;
      let b: number;
      do {
        b = data[pos++];
        n = n * 128 + (b & 0x7f);
      } while (b & 0x80);
      return n;
    };
    const signed = (): number => {
      const n = number();
      return n % 2 ? -Math.floor(n / 2) - 1 : n / 2;
    };
    const text = (): string => {
      const n = number();
      let out = '';
      for (let i = 0; i < n; i++) out += String.fromCharCode(number());
      return out;
    };
    const raw = (size: number): number => {
      let v = 0;
      for (let i = 0; i <= size; i++) v = v * 256 + data[pos++];
      return v;
    };
    const units = (v: Uint8Array): string => {
      let out = '';
      for (let i = 0; i + 1 < v.length; i += 2) out += String.fromCharCode((v[i] << 8) | v[i + 1]);
      return out;
    };
    const bytes = (size: number): Uint8Array => {
      const v = data.slice(pos, pos + size + 1);
      pos += size + 1;
      return v;
    };
    const addTo = (v: Uint8Array, delta: number): void => {
      let carry = delta;
      for (let i = v.length - 1; i >= 0 && carry !== 0; i--) {
        const t = v[i] + carry;
        v[i] = ((t % 256) + 256) % 256;
        carry = Math.floor(t / 256);
      }
    };
    while (pos < data.length) {
      const b = data[pos++];
      const type = b >> 5;
      if (type === 7) {
        if ((b & 0x1f) === 0) text();
        else if ((b & 0x1f) === 1) c.useCMapName = text();
        continue;
      }
      const sequence = !!(b & 0x10);
      const size = b & 15;
      const count = number();
      switch (type) {
        case 0: {
          let start = raw(size);
          let end = start + number();
          c.codespaces.push({ bytes: size + 1, low: start, high: end });
          for (let i = 1; i < count; i++) {
            start = end + 1 + number();
            end = start + number();
            c.codespaces.push({ bytes: size + 1, low: start, high: end });
          }
          break;
        }
        case 1: {
          // notdef ranges carry no text mapping.
          let start = raw(size);
          let end = start + number();
          number();
          for (let i = 1; i < count; i++) {
            start = end + 1 + number();
            end = start + number();
            number();
          }
          break;
        }
        case 2: {
          let ch = raw(size);
          let cid = number();
          c.cidSingles.set(ch, cid);
          for (let i = 1; i < count; i++) {
            ch += 1;
            if (!sequence) ch += number();
            cid = signed() + cid + 1;
            c.cidSingles.set(ch, cid);
          }
          break;
        }
        case 3: {
          let start = raw(size);
          let end = start + number();
          let cid = number();
          c.cidRanges.push([start, end, cid]);
          for (let i = 1; i < count; i++) {
            const next = end + 1;
            start = sequence ? next : next + number();
            end = start + number();
            cid = number();
            c.cidRanges.push([start, end, cid]);
          }
          break;
        }
        case 4: {
          let ch = raw(1);
          const dst = bytes(size);
          c.bf.set(ch, units(dst));
          for (let i = 1; i < count; i++) {
            ch += 1;
            if (!sequence) ch += number();
            addTo(dst, 1 + signed());
            c.bf.set(ch, units(dst));
          }
          break;
        }
        case 5: {
          let start = raw(1);
          let end = start + number();
          const expand = (from: number, to: number, dst: Uint8Array): void => {
            const v = dst.slice();
            for (let k = from; k <= to; k++) {
              c.bf.set(k, units(v));
              addTo(v, 1);
            }
          };
          expand(start, end, bytes(size));
          for (let i = 1; i < count; i++) {
            const next = end + 1;
            start = sequence ? next : next + number();
            end = start + number();
            expand(start, end, bytes(size));
          }
          break;
        }
        default:
          throw new Error(`Unknown binary CMap record type ${type}`);
      }
    }
    c.cidRanges.sort((x, y) => x[0] - y[0]);
    return c;
  }

  toUnicode(code: number): string | undefined {
    const s = this.bf.get(code);
    if (s !== undefined) return s;
    if (this.parent && !this.bfRanges.length) return this.parent.toUnicode(code);
    for (const [lo, hi, v] of this.bfRanges) {
      if (code >= lo && code <= hi) {
        if (typeof v !== 'string' || v.length === 0) return undefined;
        const last = v.charCodeAt(v.length - 1) + (code - lo);
        return v.slice(0, -1) + String.fromCharCode(last);
      }
    }
    return undefined;
  }

  get hasUnicode(): boolean {
    return this.bf.size > 0 || this.bfRanges.length > 0;
  }

  /** All (code, text) pairs: lets fonts be re-encoded for editing. */
  *unicodeEntries(): Iterable<[number, string]> {
    yield* this.bf.entries();
    for (const [lo, hi, v] of this.bfRanges) {
      if (typeof v !== 'string' || !v.length) continue;
      for (let c = lo; c <= hi && c - lo < 65536; c++) {
        if (!this.bf.has(c)) yield [c, v.slice(0, -1) + String.fromCharCode(v.charCodeAt(v.length - 1) + c - lo)];
      }
    }
  }
}

type CMapProvider = (name: string) => Uint8Array | null | undefined;
let cmapProvider: CMapProvider | null = null;
const cmapCache = new Map<string, CMap | null>();

/**
 * Supplies predefined CMaps by name, in the compact binary form. The engine ships no CJK tables
 * itself: Node hosts read them from disk, and a browser worker fetches them.
 */
export function setCMapProvider(provider: CMapProvider | null): void {
  cmapProvider = provider;
  cmapCache.clear();
}

export function loadPredefinedCMap(name: string): CMap | null {
  if (!cmapProvider) return null;
  const cached = cmapCache.get(name);
  if (cached !== undefined) return cached;
  let out: CMap | null = null;
  try {
    const data = cmapProvider(name);
    if (data) {
      out = CMap.fromBinary(data);
      if (out.useCMapName) {
        out.parent = loadPredefinedCMap(out.useCMapName);
        if (out.parent && !out.codespaces.length) out.codespaces = out.parent.codespaces;
      }
    }
  } catch {
    out = null;
  }
  cmapCache.set(name, out);
  return out;
}

/** Builds a ToUnicode stream body for identity-encoded (two byte) fonts. */
export function buildToUnicode(map: Map<number, string>, name = 'FolioUnicode'): Uint8Array {
  const entries = [...map.entries()].sort((a, b) => a[0] - b[0]);
  const hex4 = (n: number): string => n.toString(16).toUpperCase().padStart(4, '0');
  const utf16 = (s: string): string => {
    let h = '';
    for (let i = 0; i < s.length; i++) h += hex4(s.charCodeAt(i));
    return h;
  };
  let out = `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /${name} def
/CMapType 2 def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
`;
  for (let i = 0; i < entries.length; i += 100) {
    const group = entries.slice(i, i + 100);
    out += `${group.length} beginbfchar\n`;
    for (const [code, s] of group) out += `<${hex4(code)}> <${utf16(s)}>\n`;
    out += 'endbfchar\n';
  }
  out += 'endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n';
  return new TextEncoder().encode(out);
}

/** Predefined multi-byte CMaps decoded through standard text decoders instead of bundled tables. */
const LEGACY_DECODERS: Array<[RegExp, string]> = [
  [/RKSJ/, 'shift_jis'],
  [/EUC-(?:H|V)$/, 'euc-jp'],
  [/^(?:GB|GBK|GBpc|GBT|GBKp|GBK2K)/, 'gbk'],
  [/^(?:B5|ETen|ETenms|HKscs|CNS)/, 'big5'],
  [/^(?:KSC|KSCms)/, 'euc-kr'],
];

export function predefinedUnicodeDecoder(cmapName: string): ((code: number, len: number) => string | undefined) | null {
  if (/UTF16|UCS2/.test(cmapName)) {
    return (code) => (code ? String.fromCodePoint(code >= 0x10000 ? surrogateCode(code) : code) : undefined);
  }
  for (const [re, label] of LEGACY_DECODERS) {
    if (re.test(cmapName)) {
      let dec: TextDecoder;
      try {
        dec = new TextDecoder(label);
      } catch {
        return null;
      }
      return (code, len) => {
        const b = new Uint8Array(len);
        for (let i = len - 1, v = code; i >= 0; i--, v = Math.floor(v / 256)) b[i] = v & 0xff;
        const s = dec.decode(b);
        return s && !s.includes('�') ? s : undefined;
      };
    }
  }
  return null;
}

function surrogateCode(code: number): number {
  const hi = (code >>> 16) & 0xffff;
  const lo = code & 0xffff;
  return 0x10000 + ((hi - 0xd800) << 10) + (lo - 0xdc00);
}

/** Codespaces for predefined CMaps we cannot load from a stream. */
export function predefinedCodespaces(name: string): CodeSpace[] {
  if (/RKSJ/.test(name)) {
    return [
      { bytes: 1, low: 0, high: 0x80 },
      { bytes: 1, low: 0xa0, high: 0xdf },
      { bytes: 2, low: 0x8140, high: 0x9ffc },
      { bytes: 2, low: 0xe040, high: 0xfcfc },
    ];
  }
  if (/UTF16/.test(name)) {
    return [
      { bytes: 2, low: 0, high: 0xd7ff },
      { bytes: 4, low: 0xd800dc00, high: 0xdbffdfff },
      { bytes: 2, low: 0xe000, high: 0xffff },
    ];
  }
  if (/UCS2|Identity/.test(name)) return [{ bytes: 2, low: 0, high: 0xffff }];
  if (/EUC|GB|B5|ETen|KSC|HKscs|CNS/.test(name)) {
    return [
      { bytes: 1, low: 0, high: 0x80 },
      { bytes: 2, low: 0x8140, high: 0xfefe },
    ];
  }
  return [{ bytes: 2, low: 0, high: 0xffff }];
}
