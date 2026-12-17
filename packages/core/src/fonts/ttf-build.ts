// A TrueType font made from glyph outlines alone, for formats that must carry real font files, such as XPS, where a PDF
// font may be Type 1, CFF, a subset with tables missing, or not embedded at all. Cubic curves become quadratic ones within
// a small tolerance, so the shapes stay those of the original. Glyphs are found by index, and each is also listed in
// the private use area of the character map, so that every consumer sees a complete, valid font.
import type { OutlineOp } from './programs';

export interface BuiltGlyph {
  /** The outline in thousandths of an em, y up, as LoadedFont.outlineOf gives it. */
  ops: OutlineOp[];
  /** Advance width in thousandths of an em. */
  advance: number;
}

export interface TrueTypeBuildOptions {
  family: string;
  bold?: boolean;
  italic?: boolean;
  /** OS/2 fsType: 4 allows the font to travel with a document for printing and preview only. */
  fsType?: number;
}

const UPEM = 2048;
const K = UPEM / 1000;
/** How far a quadratic may stray from the cubic it replaces, in font units of a 2048 em. */
const TOLERANCE = 0.6;

type Pt = [number, number];

function cubicToQuads(p0: Pt, p1: Pt, p2: Pt, p3: Pt, out: Array<{ on: boolean; p: Pt }>): void {
  // The error of one quadratic is about (sqrt 3 / 36) |p3 - 3 p2 + 3 p1 - p0|, and falls with the cube of the pieces.
  const dx = p3[0] - 3 * p2[0] + 3 * p1[0] - p0[0];
  const dy = p3[1] - 3 * p2[1] + 3 * p1[1] - p0[1];
  const err = (Math.sqrt(3) / 36) * Math.hypot(dx, dy);
  const n = Math.max(1, Math.min(64, Math.ceil(Math.cbrt(err / TOLERANCE))));
  const at = (t: number): Pt => {
    const u = 1 - t;
    return [u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0], u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1]];
  };
  const tangent = (t: number): Pt => {
    const u = 1 - t;
    return [3 * u * u * (p1[0] - p0[0]) + 6 * u * t * (p2[0] - p1[0]) + 3 * t * t * (p3[0] - p2[0]), 3 * u * u * (p1[1] - p0[1]) + 6 * u * t * (p2[1] - p1[1]) + 3 * t * t * (p3[1] - p2[1])];
  };
  for (let i = 0; i < n; i++) {
    const t0 = i / n;
    const t1 = (i + 1) / n;
    const a = at(t0);
    const b = at(t1);
    const ta = tangent(t0);
    const tb = tangent(t1);
    const h = (t1 - t0) / 3;
    // The piece as a cubic of its own, then the quadratic control point that best matches it.
    const c1: Pt = [a[0] + ta[0] * h, a[1] + ta[1] * h];
    const c2: Pt = [b[0] - tb[0] * h, b[1] - tb[1] * h];
    const q: Pt = [(3 * (c1[0] + c2[0]) - (a[0] + b[0])) / 4, (3 * (c1[1] + c2[1]) - (a[1] + b[1])) / 4];
    out.push({ on: false, p: q }, { on: true, p: b });
  }
}

interface GlyphData {
  bytes: Uint8Array;
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
  points: number;
  contours: number;
}

function encodeGlyph(ops: OutlineOp[]): GlyphData | null {
  const contours: Array<Array<{ on: boolean; p: Pt }>> = [];
  let cur: Array<{ on: boolean; p: Pt }> | null = null;
  let pen: Pt = [0, 0];
  let start: Pt = [0, 0];
  const close = (): void => {
    if (cur && cur.length > 1) {
      // A closing point that repeats the first is dropped: TrueType closes contours by itself.
      const last = cur[cur.length - 1];
      if (last.on && Math.round(last.p[0]) === Math.round(cur[0].p[0]) && Math.round(last.p[1]) === Math.round(cur[0].p[1])) cur.pop();
      if (cur.length > 1) contours.push(cur);
    }
    cur = null;
  };
  for (const op of ops) {
    if (op[0] === 'm') {
      close();
      pen = [op[1] * K, op[2] * K];
      start = pen;
      cur = [{ on: true, p: pen }];
    } else if (op[0] === 'l') {
      if (!cur) cur = [{ on: true, p: pen }];
      pen = [op[1] * K, op[2] * K];
      cur.push({ on: true, p: pen });
    } else if (op[0] === 'c') {
      if (!cur) cur = [{ on: true, p: pen }];
      const p1: Pt = [op[1] * K, op[2] * K];
      const p2: Pt = [op[3] * K, op[4] * K];
      const p3: Pt = [op[5] * K, op[6] * K];
      cubicToQuads(pen, p1, p2, p3, cur);
      pen = p3;
    } else {
      close();
      pen = start;
    }
  }
  close();
  if (!contours.length) return null;
  const flags: number[] = [];
  const xs: number[] = [];
  const ys: number[] = [];
  const ends: number[] = [];
  let xMin = Infinity;
  let yMin = Infinity;
  let xMax = -Infinity;
  let yMax = -Infinity;
  let lastX = 0;
  let lastY = 0;
  for (const c of contours) {
    for (const { on, p } of c) {
      const x = Math.max(-32768, Math.min(32767, Math.round(p[0])));
      const y = Math.max(-32768, Math.min(32767, Math.round(p[1])));
      xMin = Math.min(xMin, x);
      yMin = Math.min(yMin, y);
      xMax = Math.max(xMax, x);
      yMax = Math.max(yMax, y);
      flags.push(on ? 1 : 0);
      xs.push(x - lastX);
      ys.push(y - lastY);
      lastX = x;
      lastY = y;
    }
    ends.push(flags.length - 1);
  }
  // Deltas are written whole, two bytes each: larger than need be, and simple to get right.
  const size = 10 + ends.length * 2 + 2 + flags.length + xs.length * 2 + ys.length * 2;
  const out = new Uint8Array(size + ((4 - (size % 4)) % 4));
  const v = new DataView(out.buffer);
  v.setInt16(0, contours.length);
  v.setInt16(2, xMin);
  v.setInt16(4, yMin);
  v.setInt16(6, xMax);
  v.setInt16(8, yMax);
  let o = 10;
  for (const e of ends) {
    v.setUint16(o, e);
    o += 2;
  }
  v.setUint16(o, 0);
  o += 2;
  for (const f of flags) out[o++] = f;
  for (const x of xs) {
    v.setInt16(o, Math.max(-32768, Math.min(32767, x)));
    o += 2;
  }
  for (const y of ys) {
    v.setInt16(o, Math.max(-32768, Math.min(32767, y)));
    o += 2;
  }
  return { bytes: out, xMin, yMin, xMax, yMax, points: flags.length, contours: contours.length };
}

function utf16be(s: string): Uint8Array {
  const out = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) {
    out[i * 2] = s.charCodeAt(i) >> 8;
    out[i * 2 + 1] = s.charCodeAt(i) & 0xff;
  }
  return out;
}

function checksum(b: Uint8Array): number {
  let sum = 0;
  const padded = b.length % 4 ? new Uint8Array(b.length + 4 - (b.length % 4)) : b;
  if (padded !== b) padded.set(b);
  const v = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  for (let i = 0; i < padded.length; i += 4) sum = (sum + v.getUint32(i)) >>> 0;
  return sum;
}

/** The first code of the private use area that glyphs are listed under: glyph n is U+E000 + n. */
export const PRIVATE_BASE = 0xe000;

/** Builds a TrueType file whose glyph n is glyphs[n - 1]; glyph 0 is an empty .notdef. */
export function buildTrueType(glyphs: BuiltGlyph[], o: TrueTypeBuildOptions): Uint8Array {
  const all: BuiltGlyph[] = [{ ops: [], advance: 500 }, ...glyphs];
  const encoded = all.map((g) => encodeGlyph(g.ops));
  const numGlyphs = all.length;
  let xMin = 0;
  let yMin = 0;
  let xMax = 0;
  let yMax = 0;
  let maxPoints = 0;
  let maxContours = 0;
  let any = false;
  for (const e of encoded) {
    if (!e) continue;
    if (!any) {
      xMin = e.xMin;
      yMin = e.yMin;
      xMax = e.xMax;
      yMax = e.yMax;
      any = true;
    }
    xMin = Math.min(xMin, e.xMin);
    yMin = Math.min(yMin, e.yMin);
    xMax = Math.max(xMax, e.xMax);
    yMax = Math.max(yMax, e.yMax);
    maxPoints = Math.max(maxPoints, e.points);
    maxContours = Math.max(maxContours, e.contours);
  }
  if (!any) {
    yMin = -400;
    yMax = 1600;
    xMax = 1000;
  }
  const advances = all.map((g) => Math.max(0, Math.min(65535, Math.round(g.advance * K))));

  // glyf and loca
  let glyfLen = 0;
  for (const e of encoded) glyfLen += e ? e.bytes.length : 0;
  const glyf = new Uint8Array(Math.max(4, glyfLen));
  const loca = new Uint8Array((numGlyphs + 1) * 4);
  const lv = new DataView(loca.buffer);
  let at = 0;
  encoded.forEach((e, i) => {
    lv.setUint32(i * 4, at);
    if (e) {
      glyf.set(e.bytes, at);
      at += e.bytes.length;
    }
  });
  lv.setUint32(numGlyphs * 4, at);

  // head
  const head = new Uint8Array(54);
  const hv = new DataView(head.buffer);
  hv.setUint32(0, 0x00010000);
  hv.setUint32(4, 0x00010000);
  hv.setUint32(8, 0); // checkSumAdjustment, set last
  hv.setUint32(12, 0x5f0f3cf5);
  hv.setUint16(16, 0x000b);
  hv.setUint16(18, UPEM);
  // Created and modified, seconds since 1904: a fixed date, so that the same glyphs make the same bytes.
  hv.setUint32(24, 0xe2d0_0000);
  hv.setUint32(32, 0xe2d0_0000);
  hv.setInt16(36, xMin);
  hv.setInt16(38, yMin);
  hv.setInt16(40, xMax);
  hv.setInt16(42, yMax);
  hv.setUint16(44, (o.bold ? 1 : 0) | (o.italic ? 2 : 0));
  hv.setUint16(46, 8);
  hv.setInt16(48, 2);
  hv.setInt16(50, 1); // long loca
  hv.setInt16(52, 0);

  // hhea
  const ascender = Math.max(yMax, Math.round(0.8 * UPEM));
  const descender = Math.min(yMin, -Math.round(0.2 * UPEM));
  const hhea = new Uint8Array(36);
  const hh = new DataView(hhea.buffer);
  hh.setUint32(0, 0x00010000);
  hh.setInt16(4, ascender);
  hh.setInt16(6, descender);
  hh.setInt16(8, 0);
  hh.setUint16(10, Math.max(...advances));
  hh.setInt16(12, xMin);
  hh.setInt16(14, 0);
  hh.setInt16(16, xMax);
  hh.setInt16(18, 1);
  hh.setInt16(20, 0);
  hh.setUint16(34, numGlyphs);

  // hmtx: every glyph with its own advance, and its left side bearing from its box.
  const hmtx = new Uint8Array(numGlyphs * 4);
  const hm = new DataView(hmtx.buffer);
  all.forEach((_, i) => {
    hm.setUint16(i * 4, advances[i]);
    hm.setInt16(i * 4 + 2, encoded[i]?.xMin ?? 0);
  });

  // maxp, version 1.0 as TrueType outlines need
  const maxp = new Uint8Array(32);
  const mp = new DataView(maxp.buffer);
  mp.setUint32(0, 0x00010000);
  mp.setUint16(4, numGlyphs);
  mp.setUint16(6, maxPoints);
  mp.setUint16(8, maxContours);
  mp.setUint16(14, 2);

  // OS/2, version 4
  const os2 = new Uint8Array(96);
  const ov = new DataView(os2.buffer);
  ov.setUint16(0, 4);
  const avg = Math.round(advances.slice(1).reduce((a, b) => a + b, 0) / Math.max(1, numGlyphs - 1)) || 1000;
  ov.setInt16(2, avg);
  ov.setUint16(4, o.bold ? 700 : 400);
  ov.setUint16(6, 5);
  ov.setUint16(8, o.fsType ?? 4);
  ov.setInt16(10, Math.round(0.65 * UPEM));
  ov.setInt16(12, Math.round(0.6 * UPEM));
  ov.setInt16(16, Math.round(0.075 * UPEM));
  ov.setInt16(18, Math.round(0.65 * UPEM));
  ov.setInt16(20, Math.round(0.6 * UPEM));
  ov.setInt16(24, Math.round(0.35 * UPEM));
  ov.setInt16(26, Math.round(0.05 * UPEM));
  ov.setInt16(28, Math.round(0.25 * UPEM));
  // ulUnicodeRange: bit 60, the private use area, in the second word.
  ov.setUint32(46, 1 << (60 - 32));
  os2.set([0x46, 0x4f, 0x4c, 0x49], 58); // vendor "FOLI"
  ov.setUint16(62, (o.italic ? 0x01 : 0) | (o.bold ? 0x20 : 0) | (!o.bold && !o.italic ? 0x40 : 0));
  ov.setUint16(64, PRIVATE_BASE + 1);
  ov.setUint16(66, Math.min(0xffff, PRIVATE_BASE + numGlyphs - 1));
  ov.setInt16(68, ascender);
  ov.setInt16(70, descender);
  ov.setInt16(72, 0);
  ov.setUint16(74, Math.max(0, ascender));
  ov.setUint16(76, Math.max(0, -descender));
  ov.setUint32(78, 1); // Latin 1 code page
  ov.setInt16(86, Math.round(0.5 * UPEM));
  ov.setInt16(88, Math.round(0.7 * UPEM));
  ov.setUint16(90, 0);
  ov.setUint16(92, 32);
  ov.setUint16(94, 1);

  // cmap: format 4, glyph n at U+E000 + n.
  const lastCode = Math.min(0xfffe, PRIVATE_BASE + numGlyphs - 1);
  const segs = numGlyphs > 1 ? 2 : 1;
  const sub = new Uint8Array(16 + segs * 8);
  const sv = new DataView(sub.buffer);
  sv.setUint16(0, 4);
  sv.setUint16(2, sub.length);
  sv.setUint16(6, segs * 2);
  const searchRange = 2 * 2 ** Math.floor(Math.log2(segs));
  sv.setUint16(8, searchRange);
  sv.setUint16(10, Math.log2(searchRange / 2));
  sv.setUint16(12, segs * 2 - searchRange);
  let p = 14;
  if (segs === 2) sv.setUint16(p, lastCode);
  sv.setUint16(p + (segs - 1) * 2, 0xffff);
  p += segs * 2 + 2; // reservedPad
  if (segs === 2) sv.setUint16(p, PRIVATE_BASE + 1);
  sv.setUint16(p + (segs - 1) * 2, 0xffff);
  p += segs * 2;
  if (segs === 2) sv.setInt16(p, (1 - (PRIVATE_BASE + 1)) << 16 >> 16);
  sv.setInt16(p + (segs - 1) * 2, 1);
  const cmap = new Uint8Array(4 + 8 + sub.length);
  const cv = new DataView(cmap.buffer);
  cv.setUint16(2, 1);
  cv.setUint16(4, 3);
  cv.setUint16(6, 1);
  cv.setUint32(8, 12);
  cmap.set(sub, 12);

  // name
  const style = o.bold && o.italic ? 'Bold Italic' : o.bold ? 'Bold' : o.italic ? 'Italic' : 'Regular';
  const family = o.family.replace(/[^\x20-\x7e]/g, '').slice(0, 60) || 'Folio';
  const ps = family.replace(/[^A-Za-z0-9-]/g, '').slice(0, 60) || 'Folio';
  const names: Array<[number, string]> = [
    [1, family],
    [2, style],
    [3, `Folio:${ps}-${style}`],
    [4, `${family} ${style}`],
    [5, 'Version 1.0'],
    [6, `${ps}-${style.replace(' ', '')}`],
  ];
  const strings = names.map(([, s]) => utf16be(s));
  const nameLen = 6 + names.length * 12 + strings.reduce((a, s) => a + s.length, 0);
  const name = new Uint8Array(nameLen);
  const nv = new DataView(name.buffer);
  nv.setUint16(2, names.length);
  nv.setUint16(4, 6 + names.length * 12);
  let off = 0;
  names.forEach(([id], i) => {
    const r = 6 + i * 12;
    nv.setUint16(r, 3);
    nv.setUint16(r + 2, 1);
    nv.setUint16(r + 4, 0x409);
    nv.setUint16(r + 6, id);
    nv.setUint16(r + 8, strings[i].length);
    nv.setUint16(r + 10, off);
    name.set(strings[i], 6 + names.length * 12 + off);
    off += strings[i].length;
  });

  // post, version 3: no glyph names.
  const post = new Uint8Array(32);
  const pv = new DataView(post.buffer);
  pv.setUint32(0, 0x00030000);
  pv.setInt16(8, -Math.round(0.1 * UPEM));
  pv.setInt16(10, Math.round(0.05 * UPEM));

  const tables: Array<[string, Uint8Array]> = [
    ['OS/2', os2],
    ['cmap', cmap],
    ['glyf', glyf],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
    ['name', name],
    ['post', post],
  ];
  const count = tables.length;
  let size = 12 + count * 16;
  const offsets: number[] = [];
  for (const [, t] of tables) {
    offsets.push(size);
    size += t.length + ((4 - (t.length % 4)) % 4);
  }
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000);
  dv.setUint16(4, count);
  const sr = 16 * 2 ** Math.floor(Math.log2(count));
  dv.setUint16(6, sr);
  dv.setUint16(8, Math.floor(Math.log2(count)));
  dv.setUint16(10, count * 16 - sr);
  tables.forEach(([tag, t], i) => {
    const r = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[r + k] = tag.charCodeAt(k);
    dv.setUint32(r + 4, checksum(t));
    dv.setUint32(r + 8, offsets[i]);
    dv.setUint32(r + 12, t.length);
    out.set(t, offsets[i]);
  });
  const headAt = offsets[tables.findIndex(([tag]) => tag === 'head')];
  dv.setUint32(headAt + 8, (0xb1b0afba - checksum(out)) >>> 0);
  return out;
}
