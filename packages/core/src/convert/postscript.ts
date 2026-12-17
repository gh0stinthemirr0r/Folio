// PostScript and EPS, both directions. What reads them is in ./ps: this writes pictures of pages as PostScript, and takes font files apart.
import { formatNumber as fmt, latin1Bytes, latin1String } from '../objects';
import { decodeAsciiHex, deflate, encodeAscii85 } from '../filters';
import { standardTable, unicodeToGlyphName } from '../fonts/encodings';
import { PostScriptOptions, PostScriptResult, runPostScript } from './ps/interpreter';

export type { PostScriptOptions, PostScriptResult };

// ------------------------------------------------------------------ output

export interface PsRasterPage {
  width: number;
  height: number;
  /** RGBA, top row first. */
  data: Uint8Array | Uint8ClampedArray;
  widthPt: number;
  heightPt: number;
}

function imageOperators(p: PsRasterPage): { head: string; data: Uint8Array } {
  const rgb = new Uint8Array(p.width * p.height * 3);
  for (let i = 0, j = 0; i < p.width * p.height; i++, j += 3) {
    const k = i * 4;
    const a = p.data[k + 3] / 255;
    rgb[j] = p.data[k] * a + 255 * (1 - a);
    rgb[j + 1] = p.data[k + 1] * a + 255 * (1 - a);
    rgb[j + 2] = p.data[k + 2] * a + 255 * (1 - a);
  }
  const data = encodeAscii85(deflate(rgb, 9));
  const head = `gsave ${fmt(p.widthPt)} ${fmt(p.heightPt)} scale /DeviceRGB setcolorspace\n<< /ImageType 1 /Width ${p.width} /Height ${p.height} /BitsPerComponent 8 /Decode [0 1 0 1 0 1]\n/ImageMatrix [${p.width} 0 0 -${p.height} 0 ${p.height}]\n/DataSource currentfile /ASCII85Decode filter /FlateDecode filter >> image\n`;
  return { head, data };
}

/** Writes pages as PostScript Language Level 3. Page content is raster, at whatever resolution was rendered. */
export function rasterPagesToPostScript(pages: PsRasterPage[], o: { title?: string; creator?: string } = {}): Uint8Array {
  const chunks: Uint8Array[] = [];
  const maxW = Math.max(...pages.map((p) => p.widthPt));
  const maxH = Math.max(...pages.map((p) => p.heightPt));
  chunks.push(latin1Bytes(`%!PS-Adobe-3.0\n%%Creator: ${o.creator ?? 'Folio'}\n%%Title: (${o.title ?? 'Document'})\n%%LanguageLevel: 3\n%%Pages: ${pages.length}\n%%BoundingBox: 0 0 ${Math.ceil(maxW)} ${Math.ceil(maxH)}\n%%EndComments\n`));
  pages.forEach((p, i) => {
    const { head, data } = imageOperators(p);
    chunks.push(latin1Bytes(`%%Page: ${i + 1} ${i + 1}\n%%PageBoundingBox: 0 0 ${Math.ceil(p.widthPt)} ${Math.ceil(p.heightPt)}\n<< /PageSize [${fmt(p.widthPt)} ${fmt(p.heightPt)}] >> setpagedevice\n${head}`), data, latin1Bytes('\ngrestore showpage\n'));
  });
  chunks.push(latin1Bytes(`%%Trailer\n%%EOF\n`));
  return concat(chunks);
}

/** Writes one page as Encapsulated PostScript. */
export function rasterPageToEps(p: PsRasterPage, o: { title?: string; creator?: string } = {}): Uint8Array {
  const { head, data } = imageOperators(p);
  return concat([latin1Bytes(`%!PS-Adobe-3.0 EPSF-3.0\n%%Creator: ${o.creator ?? 'Folio'}\n%%Title: (${o.title ?? 'Page'})\n%%LanguageLevel: 3\n%%BoundingBox: 0 0 ${Math.ceil(p.widthPt)} ${Math.ceil(p.heightPt)}\n%%HiResBoundingBox: 0 0 ${fmt(p.widthPt)} ${fmt(p.heightPt)}\n%%EndComments\n${head}`), data, latin1Bytes('\ngrestore\n%%EOF\n')]);
}

const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

// ------------------------------------------------------------------ fonts

const namesOf = (table: Array<string | undefined>): string[] => {
  const out: string[] = [];
  for (let c = 0; c < 256; c++) {
    const ch = table[c];
    out.push(ch ? (unicodeToGlyphName(ch.codePointAt(0)!) ?? '.notdef') : '.notdef');
  }
  return out;
};

interface Type1Program {
  name: string;
  file: Uint8Array;
  length1: number;
  length2: number;
  length3: number;
  encoding: Map<number, string>;
  widths: Map<string, number>;
}

/** Decrypts Type 1 eexec or charstring data. */
function t1Decrypt(data: Uint8Array, key: number, skip: number): Uint8Array {
  let r = key;
  const out = new Uint8Array(Math.max(0, data.length - skip));
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    const p = c ^ (r >> 8);
    r = ((c + r) * 52845 + 22719) & 0xffff;
    if (i >= skip) out[i - skip] = p;
  }
  return out;
}

/** Splits a PFA/PFB font program, finds its name, encoding, and advance widths. */
export function parseType1Program(source: Uint8Array): Type1Program | null {
  let bytes = source;
  // A PFB wraps segments in 6-byte headers.
  if (bytes[0] === 0x80) {
    const parts: Uint8Array[] = [];
    let p = 0;
    while (p + 6 <= bytes.length && bytes[p] === 0x80 && bytes[p + 1] !== 3) {
      const n = bytes[p + 2] | (bytes[p + 3] << 8) | (bytes[p + 4] << 16) | (bytes[p + 5] << 24);
      parts.push(bytes.subarray(p + 6, p + 6 + n));
      p += 6 + n;
    }
    bytes = concat(parts);
  }
  const text = latin1String(bytes, 0, bytes.length);
  const eexecAt = text.indexOf('eexec');
  if (eexecAt < 0) return null;
  let start = eexecAt + 5;
  while (start < bytes.length && (bytes[start] === 32 || bytes[start] === 10 || bytes[start] === 13 || bytes[start] === 9)) start++;
  const clear = bytes.subarray(0, start);
  const zerosAt = (() => {
    const m = /0{64}/.exec(text.slice(start));
    return m ? start + m.index : bytes.length;
  })();
  let cipher = bytes.subarray(start, zerosAt);
  const looksHex = /^[0-9a-fA-F\s]{16}/.test(latin1String(cipher, 0, Math.min(16, cipher.length)));
  if (looksHex) cipher = decodeAsciiHex(latin1Bytes(latin1String(cipher, 0, cipher.length) + '>'));
  const trailer = bytes.subarray(zerosAt);
  const plain = t1Decrypt(cipher, 55665, 4);
  const priv = latin1String(plain, 0, plain.length);
  const nameMatch = /\/FontName\s*\/([^\s/{}[\]()<>]+)/.exec(text);
  const encoding = new Map<number, string>();
  if (/\/Encoding\s+StandardEncoding/.test(text)) namesOf(standardTable()).forEach((n, i) => n !== '.notdef' && encoding.set(i, n));
  else for (const m of text.matchAll(/dup\s+(\d+)\s*\/([^\s/]+)\s+put/g)) encoding.set(Number(m[1]), m[2]);
  const lenIV = Number(/\/lenIV\s+(-?\d+)/.exec(priv)?.[1] ?? 4);
  const widths = new Map<string, number>();
  const csStart = priv.indexOf('/CharStrings');
  const re = /\/([^\s/]+)\s+(\d+)\s+(?:RD|-\||\S+)\s/g;
  re.lastIndex = csStart < 0 ? priv.length : csStart + 12;
  let m: RegExpExecArray | null;
  while ((m = re.exec(priv))) {
    const n = Number(m[2]);
    const at = m.index + m[0].length;
    const raw = plain.subarray(at, at + n);
    const cs = lenIV >= 0 ? t1Decrypt(raw, 4330, lenIV) : raw;
    const width = charstringWidth(cs);
    if (width !== null) widths.set(m[1], width);
    re.lastIndex = at + n;
  }
  return { name: nameMatch?.[1] ?? 'Type1Font', file: concat([clear, cipher, trailer]), length1: clear.length, length2: cipher.length, length3: trailer.length, encoding, widths };
}

/** Reads the advance width from a charstring's opening hsbw or sbw. */
function charstringWidth(cs: Uint8Array): number | null {
  const stack: number[] = [];
  for (let i = 0; i < cs.length && stack.length < 8; ) {
    const b = cs[i++];
    if (b >= 32) {
      if (b <= 246) stack.push(b - 139);
      else if (b <= 250) stack.push((b - 247) * 256 + cs[i++] + 108);
      else if (b <= 254) stack.push(-(b - 251) * 256 - cs[i++] - 108);
      else {
        stack.push((cs[i] << 24) | (cs[i + 1] << 16) | (cs[i + 2] << 8) | cs[i + 3]);
        i += 4;
      }
    } else if (b === 13) return stack[1] ?? null;
    else if (b === 12) {
      const e = cs[i++];
      if (e === 7) return stack[2] ?? null;
      if (e === 12) {
        const d = stack.pop() ?? 1;
        const n = stack.pop() ?? 0;
        stack.push(n / d);
      }
    } else return null;
  }
  return null;
}

/** Interprets a PostScript or EPS program, producing a PDF with one page per showpage. */
export function postScriptToPdf(source: Uint8Array, o: PostScriptOptions = {}): PostScriptResult {
  return runPostScript(source, o);
}
