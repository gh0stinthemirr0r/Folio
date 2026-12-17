// WordPerfect documents, in the format WordPerfect 6.1 and every later version reads and writes (.wpd).
//
// A file is a 16-byte header, an index of prefix packets (fonts, the initial font, and the text of headers, footers and
// footnotes), the packets, then the document's text. Text is ASCII where it can be, with spaces as WordPerfect's soft
// space code and other characters by their WordPerfect character set and number; formatting is in groups of codes:
// fixed-length ones to turn attributes on and off, and variable-length ones, each with its own length at both ends,
// for fonts, colors, paragraph and page settings, tables, headers, footers and notes. Measurements are in WordPerfect
// units, 1200 to the inch. The layout here follows the reading of the format in libwpd, the library LibreOffice reads
// WordPerfect with; nothing of it is copied, and what is written is checked by LibreOffice reading it back.
import { wordPerfectCharacter } from './wpd-charsets';

/** WordPerfect units to the point. */
const WPU = 1200 / 72;

export interface WpRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  superscript?: boolean;
  subscript?: boolean;
  font?: string;
  /** Points. */
  size?: number;
  /** As RRGGBB. */
  color?: string;
  /** A footnote whose mark goes after this run's text. */
  footnote?: WpParagraph[];
}

export interface WpParagraph {
  kind?: 'paragraph';
  runs: WpRun[];
  align?: 'left' | 'full' | 'center' | 'right';
  /** Points, from the page's left margin. */
  left?: number;
  right?: number;
  /** Points, added to the first line's start; less than zero hangs it out. */
  firstLine?: number;
  /** Space after, in points. */
  after?: number;
  /** As a multiple of single spacing. */
  lineSpacing?: number;
}

export interface WpTable {
  kind: 'table';
  /** Column widths, in points. */
  widths: number[];
  /** Row, then cell, then the cell's runs. */
  rows: WpRun[][][];
  /** Rows at the top that repeat as a header. */
  headerRows?: number;
}

export type WpBlock = WpParagraph | WpTable | { kind: 'pageBreak' };

export interface WpDocument {
  /** Page size in points. */
  width: number;
  height: number;
  /** Top, right, bottom, left, in points. */
  margins: [number, number, number, number];
  font: { name: string; size: number };
  blocks: WpBlock[];
  header?: WpParagraph[];
  footer?: WpParagraph[];
  pageNumbers?: 'none' | 'top-left' | 'top-center' | 'top-right' | 'bottom-left' | 'bottom-center' | 'bottom-right';
}

const u16 = (v: number): number[] => {
  const n = Math.max(0, Math.min(0xffff, Math.round(v)));
  return [n & 0xff, n >> 8];
};
const s16 = (v: number): number[] => u16((Math.round(v) + 0x10000) & 0xffff);
const u32 = (v: number): number[] => {
  const n = Math.max(0, Math.round(v)) >>> 0;
  return [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, n >>> 24];
};
/** A 16.16 fixed-point number, as WordPerfect gives spacing. */
const fixed = (v: number): number[] => {
  const whole = Math.floor(v);
  return u32(((whole & 0xffff) << 16) + Math.round((v - whole) * 0xffff));
};
const wpu = (pt: number): number => Math.round(pt * WPU);
/** Font sizes go in fiftieths of a point, 3600 to the inch. */
const points = (pt: number): number => Math.round(pt * 50);

/** A variable-length group: its code, subgroup and length at both ends, any prefix packets it names, then its data. */
function group(code: number, sub: number, data: number[], prefixIds: number[] = []): number[] {
  const prefix = prefixIds.length ? [prefixIds.length, ...prefixIds.flatMap(u16)] : [];
  const size = 1 + 1 + 2 + 1 + prefix.length + 2 + data.length + 2 + 1;
  return [code, sub, ...u16(size), prefixIds.length ? 0x80 : 0, ...prefix, ...u16(data.length), ...data, ...u16(size), code];
}

const ATTRIBUTE = { bold: 12, italic: 8, underline: 14, superscript: 5, subscript: 6 } as const;
type Attribute = keyof typeof ATTRIBUTE;
const JUSTIFY = { left: 0, full: 1, center: 2, right: 3 } as const;
const PAGE_NUMBER = { none: 0, 'top-left': 1, 'top-center': 2, 'top-right': 3, 'bottom-left': 5, 'bottom-center': 6, 'bottom-right': 7 } as const;

/** Text as WordPerfect codes: ASCII as itself, spaces as soft spaces, the rest by character set, or a question mark. */
function textCodes(text: string, missing: Set<string>): number[] {
  const out: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (ch === ' ' || ch === '\t') out.push(0x80);
    else if (cp === 0xa0) out.push(0x81);
    else if (cp === 0xad) out.push(0x82);
    else if (cp >= 0x21 && cp <= 0x7e) out.push(cp);
    else if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) continue;
    else {
      const wp = wordPerfectCharacter(cp);
      if (wp) out.push(0xf0, wp[1], wp[0], 0xf0);
      else {
        missing.add(ch);
        out.push(0x3f);
      }
    }
  }
  return out;
}

interface Packet {
  type: number;
  data: number[];
  flags: number;
}

/** Writes a document as WordPerfect 6.1 and later read it. Characters WordPerfect has no place for become "?", and are listed. */
export function writeWordPerfect(d: WpDocument): { bytes: Uint8Array; missing: string[] } {
  const packets: Packet[] = [];
  const missing = new Set<string>();
  const fonts = new Map<string, number>();
  const fontPid = (name: string): number => {
    let pid = fonts.get(name);
    if (pid !== undefined) return pid;
    // A font descriptor: metrics left for WordPerfect to find, then the name, a character set and number to each letter.
    const nameWords: number[] = [];
    for (const ch of name) {
      const cp = ch.codePointAt(0)!;
      const wp = cp >= 0x20 && cp <= 0x7e ? [0, cp] : wordPerfectCharacter(cp);
      if (wp) nameWords.push(...u16((wp[0] << 8) | wp[1]));
    }
    nameWords.push(0, 0);
    packets.push({ type: 0x55, flags: 0x08, data: [...Array(10).fill(0), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...u16(nameWords.length), ...nameWords] });
    pid = packets.length;
    fonts.set(name, pid);
    return pid;
  };
  const basePid = fontPid(d.font.name);
  packets.push({ type: 0x25, flags: 0x0a, data: [...u16(1), ...u16(basePid), ...u16(points(d.font.size))] });
  const textPacket = (codes: number[]): number => {
    packets.push({ type: 0x08, flags: 0x08, data: [...u16(1), 0, 0, 0, 0, ...u32(codes.length), ...codes] });
    return packets.length;
  };

  /** Codes for runs of text, turning attributes and fonts on and off as they change, and back at the end. */
  const runCodes = (runs: WpRun[], base: { font: string; size: number }): number[] => {
    const out: number[] = [];
    const on = new Set<Attribute>();
    let font = base.font;
    let size = base.size;
    let color = '000000';
    for (const r of runs) {
      for (const a of Object.keys(ATTRIBUTE) as Attribute[]) {
        const want = !!r[a];
        if (want && !on.has(a)) {
          out.push(0xf2, ATTRIBUTE[a], 0xf2);
          on.add(a);
        } else if (!want && on.has(a)) {
          out.push(0xf3, ATTRIBUTE[a], 0xf3);
          on.delete(a);
        }
      }
      const f = r.font ?? base.font;
      const s = r.size ?? base.size;
      if (f !== font) {
        const size16 = points(s);
        out.push(...group(0xd4, 0x1a, [...u16(size16), 0, 0, 0, 0, ...u16(size16)], [fontPid(f)]));
        font = f;
        size = s;
      } else if (Math.abs(s - size) > 0.01) {
        out.push(...group(0xd4, 0x1b, u16(points(s)), [fontPid(f)]));
        size = s;
      }
      const c = (r.color ?? '000000').toUpperCase();
      if (c !== color) {
        out.push(...group(0xd4, 0x18, [parseInt(c.slice(0, 2), 16), parseInt(c.slice(2, 4), 16), parseInt(c.slice(4, 6), 16), 0]));
        color = c;
      }
      out.push(...textCodes(r.text, missing));
      if (r.footnote?.length) {
        const note = textPacket(paragraphsCodes(r.footnote, base, false));
        out.push(...group(0xd7, 0x00, [], [note]), ...group(0xd7, 0x01, []));
      }
    }
    for (const a of on) out.push(0xf3, ATTRIBUTE[a], 0xf3);
    if (font !== base.font) out.push(...group(0xd4, 0x1a, [...u16(points(base.size)), 0, 0, 0, 0, ...u16(points(base.size))], [fontPid(base.font)]));
    else if (Math.abs(size - base.size) > 0.01) out.push(...group(0xd4, 0x1b, u16(points(base.size)), [fontPid(base.font)]));
    if (color !== '000000') out.push(...group(0xd4, 0x18, [0, 0, 0, 0]));
    return out;
  };

  /** The settings a paragraph has, ahead of its text, put back to plain after it ends. */
  let state = { align: 'left', left: 0, right: 0, firstLine: 0, after: 0, lineSpacing: 1 };
  const paragraphCodes = (p: WpParagraph, base: { font: string; size: number }, last: boolean): number[] => {
    const out: number[] = [];
    const want = { align: p.align ?? 'left', left: p.left ?? 0, right: p.right ?? 0, firstLine: p.firstLine ?? 0, after: p.after ?? 0, lineSpacing: p.lineSpacing ?? 1 };
    if (want.align !== state.align) out.push(...group(0xd3, 0x05, [JUSTIFY[want.align]]));
    if (Math.abs(want.lineSpacing - state.lineSpacing) > 0.01) out.push(...group(0xd3, 0x01, fixed(want.lineSpacing)));
    if (Math.abs(want.left - state.left) > 0.5) out.push(...group(0xd3, 0x0c, s16(wpu(want.left))));
    if (Math.abs(want.right - state.right) > 0.5) out.push(...group(0xd3, 0x0d, s16(wpu(want.right))));
    if (Math.abs(want.firstLine - state.firstLine) > 0.5) out.push(...group(0xd3, 0x0b, s16(wpu(want.firstLine))));
    if (Math.abs(want.after - state.after) > 0.5) {
      // Space after as a multiple of a line, and in WordPerfect units, which a reader takes first.
      out.push(...group(0xd3, 0x0a, [...fixed(1 + want.after / Math.max(1, base.size * 1.2)), ...u16(wpu(want.after))]));
    }
    state = want;
    out.push(...runCodes(p.runs, base));
    if (!last) out.push(0xcc);
    return out;
  };
  const paragraphsCodes = (ps: WpParagraph[], base: { font: string; size: number }, keepState: boolean): number[] => {
    const saved = state;
    if (!keepState) state = { align: 'left', left: 0, right: 0, firstLine: 0, after: 0, lineSpacing: 1 };
    const out = ps.flatMap((p, i) => paragraphCodes(p, base, i === ps.length - 1));
    state = saved;
    return out;
  };

  const base = { font: d.font.name, size: d.font.size };
  const body: number[] = [];
  // The page: its size, margins and where page numbers go.
  const [top, right, bottom, left] = d.margins;
  body.push(...group(0xd1, 0x11, [0, 0, 0, ...u16(wpu(d.height)), ...u16(wpu(d.width)), 0, d.width > d.height ? 1 : 0]));
  body.push(...group(0xd1, 0x00, u16(wpu(top))), ...group(0xd1, 0x01, u16(wpu(bottom))));
  body.push(...group(0xd2, 0x00, u16(wpu(left))), ...group(0xd2, 0x01, u16(wpu(right))));
  if (d.header?.length) body.push(...group(0xd6, 0x00, [0x03], [textPacket(paragraphsCodes(d.header, base, false))]));
  if (d.footer?.length) body.push(...group(0xd6, 0x02, [0x03], [textPacket(paragraphsCodes(d.footer, base, false))]));
  if (d.pageNumbers && d.pageNumbers !== 'none') {
    const at = PAGE_NUMBER[d.pageNumbers];
    body.push(...group(0xd1, 0x03, [...u16(0), 0, ...u16(0), ...u16(points(base.size)), at, ...u16(0), ...u16(points(base.size)), ...u16(0), ...u16(0), 0, 0, 0, 0, ...u16(0), at]));
  }
  d.blocks.forEach((b, i) => {
    const last = i === d.blocks.length - 1;
    if (b.kind === 'pageBreak') body.push(0xc7);
    else if (b.kind === 'table') {
      const cols = Math.max(1, ...b.rows.map((r) => r.length), b.widths.length);
      body.push(...group(0xd4, 0x2a, [0, 0, ...u16(0)]));
      for (let c = 0; c < cols; c++) {
        const w = b.widths[c] ?? b.widths[b.widths.length - 1] ?? 72;
        body.push(...group(0xd4, 0x2c, [0, ...u16(wpu(w)), ...u16(wpu(4)), ...u16(wpu(4)), ...u32(0), 0, ...u16(0), ...u16(0), 0]));
      }
      body.push(...group(0xd4, 0x2b, []));
      b.rows.forEach((row, ri) => {
        for (let c = 0; c < cols; c++) {
          // A row's first cell starts the row: a header row says so, in the row's own information.
          const header = ri < (b.headerRows ?? 0);
          const info = c === 0 && header ? [0x80, 0x04, 0, 0, 0] : [];
          body.push(...group(0xd0, c === 0 ? 0x0b : 0x0a, [...u16(0), ...info]));
          body.push(...runCodes(row[c] ?? [], base));
        }
      });
      body.push(...group(0xd0, 0x11, u16(0)));
      if (!last) body.push(0xcc);
    } else body.push(...paragraphCodes(b, base, last));
  });

  // The file: header, index, packets, text.
  const indexAt = 16;
  const packetsAt = indexAt + 14 * (1 + packets.length);
  const offsets: number[] = [];
  let at = packetsAt;
  for (const p of packets) {
    offsets.push(at);
    at += p.data.length;
  }
  const docAt = at;
  const total = docAt + body.length;
  const out = new Uint8Array(total);
  const head = [0xff, 0x57, 0x50, 0x43, ...u32(docAt), 1, 10, 2, 1, ...u16(0), ...u16(indexAt)];
  out.set(head, 0);
  // Index header: its flags, how many entries, the file's size where WordPerfect 6.1 keeps it, and reserved bytes.
  out.set([2, 0, ...u16(1 + packets.length), ...u32(total), 0, 0, 0, 0, 0, 0], indexAt);
  packets.forEach((p, i) => out.set([p.flags, p.type, ...u16(1), ...u16(0), ...u32(p.data.length), ...u32(offsets[i])], indexAt + 14 * (i + 1)));
  packets.forEach((p, i) => out.set(p.data, offsets[i]));
  out.set(body, docAt);
  return { bytes: out, missing: [...missing] };
}
