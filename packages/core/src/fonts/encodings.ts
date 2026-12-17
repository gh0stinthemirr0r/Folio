import { Encodings } from '@pdf-lib/standard-fonts';
import { AGL_DATA } from './agl-data';

let aglMap: Map<string, string> | null = null;
let reverseAgl: Map<number, string> | null = null;

function loadAgl(): Map<string, string> {
  if (aglMap) return aglMap;
  aglMap = new Map();
  reverseAgl = new Map();
  for (const entry of AGL_DATA.split(';')) {
    const i = entry.indexOf(':');
    const name = entry.slice(0, i);
    const cps = entry.slice(i + 1).split('+').map((h) => parseInt(h, 16));
    aglMap.set(name, String.fromCodePoint(...cps));
    if (cps.length === 1) {
      const prev = reverseAgl.get(cps[0]);
      // Prefer the canonical short names, which are what AFM metrics use ("space" not "spacehackarabic").
      if (!prev || name.length < prev.length) reverseAgl.set(cps[0], name);
    }
  }
  return aglMap;
}

/** AGL specification mapping: names, uniXXXX, uXXXXXX, suffix stripping, underscore ligatures. */
export function glyphNameToUnicode(name: string): string | undefined {
  const agl = loadAgl();
  const direct = agl.get(name);
  if (direct) return direct;
  const dot = name.indexOf('.');
  if (dot > 0) return glyphNameToUnicode(name.slice(0, dot));
  if (name.includes('_')) {
    const parts = name.split('_').map(glyphNameToUnicode);
    if (parts.every((p) => p !== undefined)) return parts.join('');
  }
  let m = /^uni((?:[0-9A-F]{4})+)$/.exec(name);
  if (m) {
    let s = '';
    for (let i = 0; i < m[1].length; i += 4) s += String.fromCharCode(parseInt(m[1].substr(i, 4), 16));
    return s;
  }
  m = /^u([0-9A-F]{4,6})$/.exec(name);
  if (m) return String.fromCodePoint(parseInt(m[1], 16));
  return undefined;
}

export function unicodeToGlyphName(cp: number): string | undefined {
  loadAgl();
  return reverseAgl!.get(cp);
}

function fromDecoder(label: string): Array<string | undefined> {
  const dec = new TextDecoder(label);
  const t: Array<string | undefined> = new Array(256).fill(undefined);
  for (let i = 0x20; i < 256; i++) {
    const s = dec.decode(Uint8Array.of(i));
    if (s && s !== '�') t[i] = s;
  }
  return t;
}

let winAnsi: Array<string | undefined> | null = null;
let macRoman: Array<string | undefined> | null = null;
let standard: Array<string | undefined> | null = null;

export function winAnsiTable(): Array<string | undefined> {
  if (winAnsi) return winAnsi;
  const t = fromDecoder('windows-1252');
  // ISO 32000 Annex D: unused codes display as bullet; 0xA0 is space and 0xAD a hyphen.
  for (const c of [0x7f, 0x81, 0x8d, 0x8f, 0x90, 0x9d]) t[c] = '•';
  t[0xa0] = ' ';
  t[0xad] = '-';
  winAnsi = t;
  return t;
}

export function macRomanTable(): Array<string | undefined> {
  if (macRoman) return macRoman;
  macRoman = fromDecoder('macintosh');
  return macRoman;
}

const STANDARD_UPPER: Record<number, string> = {
  0x27: 'quoteright', 0x60: 'quoteleft', 0xa1: 'exclamdown', 0xa2: 'cent', 0xa3: 'sterling', 0xa4: 'fraction', 0xa5: 'yen', 0xa6: 'florin',
  0xa7: 'section', 0xa8: 'currency', 0xa9: 'quotesingle', 0xaa: 'quotedblleft', 0xab: 'guillemotleft', 0xac: 'guilsinglleft', 0xad: 'guilsinglright',
  0xae: 'fi', 0xaf: 'fl', 0xb1: 'endash', 0xb2: 'dagger', 0xb3: 'daggerdbl', 0xb4: 'periodcentered', 0xb6: 'paragraph', 0xb7: 'bullet',
  0xb8: 'quotesinglbase', 0xb9: 'quotedblbase', 0xba: 'quotedblright', 0xbb: 'guillemotright', 0xbc: 'ellipsis', 0xbd: 'perthousand', 0xbf: 'questiondown',
  0xc1: 'grave', 0xc2: 'acute', 0xc3: 'circumflex', 0xc4: 'tilde', 0xc5: 'macron', 0xc6: 'breve', 0xc7: 'dotaccent', 0xc8: 'dieresis', 0xca: 'ring',
  0xcb: 'cedilla', 0xcd: 'hungarumlaut', 0xce: 'ogonek', 0xcf: 'caron', 0xd0: 'emdash', 0xe1: 'AE', 0xe3: 'ordfeminine', 0xe8: 'Lslash', 0xe9: 'Oslash',
  0xea: 'OE', 0xeb: 'ordmasculine', 0xf1: 'ae', 0xf5: 'dotlessi', 0xf8: 'lslash', 0xf9: 'oslash', 0xfa: 'oe', 0xfb: 'germandbls',
};

export function standardTable(): Array<string | undefined> {
  if (standard) return standard;
  const t: Array<string | undefined> = new Array(256).fill(undefined);
  for (let i = 0x20; i < 0x7f; i++) t[i] = String.fromCharCode(i);
  for (const [k, v] of Object.entries(STANDARD_UPPER)) t[Number(k)] = glyphNameToUnicode(v);
  standard = t;
  return t;
}

interface MappedEncoding {
  unicodeMappings: Record<number, [number, string]>;
}

function invertStdEncoding(e: unknown): Array<string | undefined> {
  const t: Array<string | undefined> = new Array(256).fill(undefined);
  const m = (e as MappedEncoding).unicodeMappings;
  for (const [u, [code]] of Object.entries(m)) t[code] = String.fromCodePoint(Number(u));
  return t;
}

let symbolT: Array<string | undefined> | null = null;
let zapfT: Array<string | undefined> | null = null;
export function symbolTable(): Array<string | undefined> {
  return (symbolT ??= invertStdEncoding(Encodings.Symbol));
}
export function zapfTable(): Array<string | undefined> {
  return (zapfT ??= invertStdEncoding(Encodings.ZapfDingbats));
}

export function glyphNameForSymbolCode(table: 'Symbol' | 'ZapfDingbats', code: number): string | undefined {
  const m = (Encodings[table] as unknown as MappedEncoding).unicodeMappings;
  for (const [, [c, name]] of Object.entries(m)) if (c === code) return name;
  return undefined;
}

/** Encodes a character for WinAnsi font programs, or returns -1 when it has no code. */
let winAnsiReverse: Map<string, number> | null = null;
export function winAnsiCode(ch: string): number {
  if (!winAnsiReverse) {
    winAnsiReverse = new Map();
    const t = winAnsiTable();
    for (let i = 255; i >= 0x20; i--) {
      if (i === 0x7f || i === 0x81 || i === 0x8d || i === 0x8f || i === 0x90 || i === 0x9d || i === 0xa0 || i === 0xad) continue;
      const s = t[i];
      if (s) winAnsiReverse.set(s, i);
    }
    winAnsiReverse.set(' ', 0x20);
    winAnsiReverse.set('­', 0x2d);
  }
  return winAnsiReverse.get(ch) ?? -1;
}
