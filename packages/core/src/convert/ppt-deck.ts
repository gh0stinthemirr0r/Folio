/**
 * PowerPoint 97 to 2003 as a new-style presentation in memory, which the same code as for .pptx files then draws.
 * Masters, backgrounds, drawn shapes, pictures and text with its resolved looks all carry across.
 */
import { zipSync } from 'fflate';
import { sniffImage } from '../images/codecs';
import { officeMetafileBlip, sniffMetafile } from './metafile';
import { BlipStore, EscherHost, EscherRecord, EscherShape, anchorRect16, anchorRect32, escherChildren, escherColor, escherFlag, escherProp, isConnectorLike, pictureOf, readBlipStore, readDrawing, shapeHidden, shapeProperties, textInsets } from './escher';

const u16 = (b: Uint8Array, at: number): number => b[at] | (b[at + 1] << 8);
const i16 = (b: Uint8Array, at: number): number => (u16(b, at) << 16) >> 16;
const u32 = (b: Uint8Array, at: number): number => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
const utf16 = (b: Uint8Array): string => new TextDecoder('utf-16le').decode(b);
const latin1 = (b: Uint8Array): string => new TextDecoder('windows-1252').decode(b);
const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const clean = (s: string): string => s.replace(/[\x00-\x08\x0c\x0e-\x1f]/g, '');
const EMU_PER_UNIT = 1587.5;

type Rgb = [number, number, number];
const hex = (c: Rgb): string => c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase();

type Rec = EscherRecord;

interface ParaLook {
  level?: number;
  align?: number;
  bullet?: boolean;
  /** Whether the bullet goes by its own font, color and size, or by the text's. */
  bulletHasFont?: boolean;
  bulletHasColor?: boolean;
  bulletHasSize?: boolean;
  bulletChar?: number;
  bulletFont?: number;
  bulletSize?: number;
  bulletColor?: ColorValue;
  left?: number;
  indent?: number;
  before?: number;
  after?: number;
  line?: number;
}

interface CharLook {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  shadow?: boolean;
  size?: number;
  font?: number;
  color?: ColorValue;
  position?: number;
}

type ColorValue = { rgb: Rgb } | { scheme: number };

function colorValue(b: Uint8Array, at: number): ColorValue {
  if (b[at + 3] === 0xfe) return { rgb: [b[at], b[at + 1], b[at + 2]] };
  if (b[at + 3] < 8) return { scheme: b[at + 3] };
  return { rgb: [b[at], b[at + 1], b[at + 2]] };
}

function paraException(b: Uint8Array, start: number, out: ParaLook): number {
  let i = start;
  const mask = u32(b, i);
  i += 4;
  if (mask & 0xf) {
    const flags = u16(b, i);
    i += 2;
    if (mask & 1) out.bullet = (flags & 1) !== 0;
    if (mask & 2) out.bulletHasFont = (flags & 2) !== 0;
    if (mask & 4) out.bulletHasColor = (flags & 4) !== 0;
    if (mask & 8) out.bulletHasSize = (flags & 8) !== 0;
  }
  if (mask & 0x80) {
    out.bulletChar = u16(b, i);
    i += 2;
  }
  if (mask & 0x10) {
    out.bulletFont = u16(b, i);
    i += 2;
  }
  if (mask & 0x40) {
    out.bulletSize = i16(b, i);
    i += 2;
  }
  if (mask & 0x20) {
    out.bulletColor = colorValue(b, i);
    i += 4;
  }
  if (mask & 0x800) {
    out.align = u16(b, i);
    i += 2;
  }
  if (mask & 0x1000) {
    out.line = i16(b, i);
    i += 2;
  }
  if (mask & 0x2000) {
    out.before = i16(b, i);
    i += 2;
  }
  if (mask & 0x4000) {
    out.after = i16(b, i);
    i += 2;
  }
  if (mask & 0x100) {
    out.left = i16(b, i);
    i += 2;
  }
  if (mask & 0x400) {
    out.indent = i16(b, i);
    i += 2;
  }
  if (mask & 0x8000) i += 2;
  if (mask & 0x100000) i += 2 + u16(b, i) * 4;
  if (mask & 0x10000) i += 2;
  if (mask & 0xe0000) i += 2;
  if (mask & 0x200000) i += 2;
  return i;
}

function charException(b: Uint8Array, start: number, out: CharLook): number {
  let i = start;
  const mask = u32(b, i);
  i += 4;
  if (mask & 0xffff) {
    const style = u16(b, i);
    i += 2;
    if (mask & 1) out.bold = (style & 1) !== 0;
    if (mask & 2) out.italic = (style & 2) !== 0;
    if (mask & 4) out.underline = (style & 4) !== 0;
    if (mask & 0x10) out.shadow = (style & 0x10) !== 0;
  }
  if (mask & 0x10000) {
    out.font = u16(b, i);
    i += 2;
  }
  if (mask & 0x200000) i += 2;
  if (mask & 0x400000) i += 2;
  if (mask & 0x800000) i += 2;
  if (mask & 0x20000) {
    out.size = u16(b, i);
    i += 2;
  }
  if (mask & 0x40000) {
    out.color = colorValue(b, i);
    i += 4;
  }
  if (mask & 0x80000) {
    out.position = i16(b, i);
    i += 2;
  }
  return i;
}

interface TextBlock {
  type: number;
  text: string;
  paras: Array<{ count: number; look: ParaLook }>;
  chars: Array<{ count: number; look: CharLook }>;
  slideNumbers: number[];
}

function styleRuns(b: Uint8Array, start: number, end: number, length: number): Pick<TextBlock, 'paras' | 'chars'> {
  const paras: TextBlock['paras'] = [];
  const chars: TextBlock['chars'] = [];
  let i = start;
  for (let seen = 0; seen <= length && i + 10 <= end; ) {
    const count = u32(b, i);
    const look: ParaLook = { level: u16(b, i + 4) };
    i = paraException(b, i + 6, look);
    paras.push({ count, look });
    if (!count) break;
    seen += count;
  }
  for (let seen = 0; seen <= length && i + 8 <= end; ) {
    const count = u32(b, i);
    const look: CharLook = {};
    i = charException(b, i + 4, look);
    chars.push({ count, look });
    if (!count) break;
    seen += count;
  }
  return { paras, chars };
}

function children(b: Uint8Array, start: number, end: number): Rec[] {
  return escherChildren(b, start, end);
}

function textBlocks(b: Uint8Array, records: Rec[], onBlock: (t: TextBlock) => void, onSeparator?: (r: Rec) => void): void {
  let current: TextBlock | null = null;
  const finish = (): void => {
    if (current) onBlock(current);
    current = null;
  };
  for (const r of records) {
    switch (r.type) {
      case 0x0f9f:
        finish();
        current = { type: u32(b, r.at), text: '', paras: [], chars: [], slideNumbers: [] };
        break;
      case 0x0fa0:
        current ??= { type: 4, text: '', paras: [], chars: [], slideNumbers: [] };
        current.text = utf16(b.subarray(r.at, r.at + r.len));
        break;
      case 0x0fa8:
        current ??= { type: 4, text: '', paras: [], chars: [], slideNumbers: [] };
        current.text = latin1(b.subarray(r.at, r.at + r.len));
        break;
      case 0x0fa1:
        if (current) Object.assign(current, styleRuns(b, r.at, r.at + r.len, current.text.length));
        break;
      case 0x0fd8:
        if (current && r.len >= 4) current.slideNumbers.push(u32(b, r.at));
        break;
      default:
        if (onSeparator && r.type === 0x03f3) {
          finish();
          onSeparator(r);
        }
    }
  }
  finish();
}

type MasterLevels = Map<number, Array<{ para: ParaLook; char: CharLook }>>;

function masterLevels(b: Uint8Array, master: Rec): MasterLevels {
  const out: MasterLevels = new Map();
  for (const r of children(b, master.at, master.at + master.len)) {
    if (r.type !== 0x0fa3 || r.inst > 8) continue;
    const end = r.at + r.len;
    let i = r.at;
    const count = u16(b, i);
    i += 2;
    const levels: Array<{ para: ParaLook; char: CharLook }> = [];
    for (let n = 0; n < count && n < 5 && i + 4 <= end; n++) {
      if (r.inst >= 5) i += 2;
      // Each level says only how it differs from the one above it.
      const para: ParaLook = { ...levels[n - 1]?.para };
      const char: CharLook = { ...levels[n - 1]?.char };
      i = paraException(b, i, para);
      i = charException(b, i, char);
      levels.push({ para, char });
    }
    out.set(r.inst, levels);
  }
  return out;
}

const FALLBACK_TYPE: Record<number, number> = { 5: 1, 6: 0, 7: 1, 8: 1 };
const DEFAULT_SIZE: Record<number, number[]> = { 0: [44], 6: [44], 1: [32, 28, 24, 20, 20], 5: [32, 28, 24, 20, 20], 7: [28, 24, 20, 18, 18], 8: [24, 20, 18, 16, 16] };

interface SlideEntry {
  record: Rec;
  outline: TextBlock[];
  id: number;
}

export interface PptSource {
  bytes: Uint8Array;
  pictures?: Uint8Array;
  /** What each saved object's number points at. */
  persist: Map<number, number>;
  document: Rec;
}

interface Bundle {
  files: Record<string, Uint8Array>;
  notes: string[];
}

class DeckWriter {
  private readonly b: Uint8Array;
  private readonly files: Record<string, Uint8Array> = {};
  private readonly media = new Map<number, string>();
  private mediaCount = 0;
  private readonly fonts: string[] = [];
  private store: BlipStore = { entries: [] };
  private readonly notes = new Set<string>();

  constructor(private readonly src: PptSource) {
    this.b = src.bytes;
  }

  private recordAt(offset: number | undefined): Rec | null {
    if (offset === undefined || offset + 8 > this.b.length) return null;
    const head = u16(this.b, offset);
    return { type: u16(this.b, offset + 2), inst: head >> 4, at: offset + 8, len: u32(this.b, offset + 4), container: (head & 15) === 15 };
  }

  /** The picture file for a store number, added to the media folder. */
  private pictureFile(pib: number): string | null {
    const known = this.media.get(pib);
    if (known !== undefined) return known || null;
    const entry = this.store.entries[pib - 1];
    let bytes: Uint8Array | null = null;
    if (entry) {
      if (entry.blipAt !== undefined) bytes = this.blipAt(this.b, entry.blipAt);
      else if (this.src.pictures && entry.offset < this.src.pictures.length) bytes = this.blipAt(this.src.pictures, entry.offset);
    }
    if (!bytes) {
      this.media.set(pib, '');
      this.notes.add('Some pictures are in a form this cannot read, and were left out.');
      return null;
    }
    const kind = sniffMetafile(bytes) ?? sniffImage(bytes);
    const name = `image${++this.mediaCount}.${kind === 'unknown' ? 'bin' : kind}`;
    this.files[`ppt/media/${name}`] = bytes;
    this.media.set(pib, name);
    return name;
  }

  private blipAt(source: Uint8Array, at: number): Uint8Array | null {
    if (at + 8 > source.length) return null;
    const inst = u16(source, at) >> 4;
    const type = u16(source, at + 2);
    const len = u32(source, at + 4);
    const body = at + 8;
    const end = Math.min(source.length, body + len);
    if (type === 0xf01a || type === 0xf01b) {
      const unpacked = officeMetafileBlip(source.subarray(body + 16 * (inst & 1 ? 2 : 1), end));
      return unpacked && sniffMetafile(unpacked.bytes) ? unpacked.bytes : null;
    }
    const skip = 16 * (inst & 1 ? 2 : 1) + 1;
    const data = source.subarray(body + skip, end);
    if (type === 0xf01d || type === 0xf02a || type === 0xf01e || type === 0xf029) return sniffImage(data) === 'unknown' ? null : data;
    if (type === 0xf01f && data.length > 40) {
      // A device-independent bitmap is a BMP file without its first 14 bytes.
      const header = u32(data, 0);
      const bits = u16(data, 14);
      const colors = u32(data, 32) || (bits <= 8 ? 1 << bits : 0);
      const masks = u32(data, 16) === 3 && header === 40 ? 12 : 0;
      const out = new Uint8Array(14 + data.length);
      out[0] = 0x42;
      out[1] = 0x4d;
      new DataView(out.buffer).setUint32(2, out.length, true);
      new DataView(out.buffer).setUint32(10, 14 + header + masks + colors * 4, true);
      out.set(data, 14);
      return out;
    }
    return null;
  }

  private schemeOf(owner: Rec): Rgb[] | undefined {
    const atom = children(this.b, owner.at, owner.at + owner.len).find((r) => r.type === 0x07f0 && r.inst === 1);
    if (!atom || atom.len < 32) return undefined;
    const out: Rgb[] = [];
    for (let i = 0; i < 8; i++) out.push([this.b[atom.at + i * 4], this.b[atom.at + i * 4 + 1], this.b[atom.at + i * 4 + 2]]);
    return out;
  }

  private colorOf(c: ColorValue | undefined, scheme: Rgb[] | undefined): Rgb | undefined {
    if (!c) return undefined;
    if ('rgb' in c) return c.rgb;
    return scheme?.[c.scheme];
  }

  private parasXml(block: TextBlock, levels: MasterLevels, scheme: Rgb[] | undefined, slideNumber: number): string {
    let out = '';
    let paraIndex = 0;
    let paraLeft = block.paras[0]?.count ?? Infinity;
    let charIndex = 0;
    let charLeft = block.chars[0]?.count ?? Infinity;
    const lines = block.text.split('\r');
    let offset = 0;
    const master = (type: number, level: number): { para: ParaLook; char: CharLook } => {
      const pick = (t: number): { para: ParaLook; char: CharLook } | undefined => {
        const l = levels.get(t);
        return l?.[Math.min(level, l.length - 1)];
      };
      const base = pick(FALLBACK_TYPE[type] ?? type);
      const own = pick(type);
      return { para: { ...base?.para, ...own?.para }, char: { ...base?.char, ...own?.char } };
    };
    lines.forEach((line, lineIndex) => {
      const look = block.paras[paraIndex]?.look ?? {};
      const level = look.level ?? 0;
      const m = master(block.type, level);
      const para = { ...m.para, ...look };
      const fallbackSize = DEFAULT_SIZE[block.type]?.[Math.min(level, 4)] ?? 18;
      let runs = '';
      let firstSize = 0;
      let pending = '';
      let pendingLook: CharLook = {};
      const flush = (): void => {
        if (!pending) return;
        const c = pendingLook;
        const size = c.size ?? fallbackSize;
        if (!firstSize) firstSize = size;
        const color = this.colorOf(c.color, scheme) ?? scheme?.[1];
        const font = c.font !== undefined ? this.fonts[c.font] : undefined;
        const attrs = [`lang="en-US"`, `sz="${Math.round(size * 100)}"`, c.bold ? 'b="1"' : 'b="0"', c.italic ? 'i="1"' : 'i="0"', c.underline ? 'u="sng"' : '', c.position ? `baseline="${c.position * 1000}"` : ''].filter(Boolean).join(' ');
        const inner = `${color ? `<a:solidFill><a:srgbClr val="${hex(color)}"/></a:solidFill>` : ''}${font ? `<a:latin typeface="${esc(font)}"/><a:cs typeface="${esc(font)}"/>` : ''}`;
        const rPr = `<a:rPr ${attrs}>${inner}</a:rPr>`;
        const pieces = pending.split('\x0b');
        pieces.forEach((piece, i) => {
          if (i) runs += `<a:br>${rPr}</a:br>`;
          if (piece) {
            const fields = piece.split('\u0001');
            fields.forEach((f, k) => {
              if (k) runs += `<a:fld id="{00000000-0000-0000-0000-000000000000}" type="slidenum">${rPr}<a:t>${slideNumber}</a:t></a:fld>`;
              if (f) runs += `<a:r>${rPr}<a:t>${esc(clean(f))}</a:t></a:r>`;
            });
          }
        });
        pending = '';
      };
      const lookAt = (): CharLook => ({ ...m.char, ...(block.chars[charIndex]?.look ?? {}) });
      pendingLook = lookAt();
      for (let i = 0; i <= line.length; i++) {
        if (i < line.length) pending += block.slideNumbers.includes(offset + i) ? '\u0001' : line[i];
        const advanced = --charLeft <= 0;
        if (advanced || i === line.length) flush();
        if (advanced) {
          charIndex++;
          charLeft = block.chars[charIndex]?.count ?? Infinity;
          pendingLook = lookAt();
        }
      }
      offset += line.length + 1;
      paraLeft -= line.length + 1;
      while (paraLeft <= 0 && paraIndex < block.paras.length - 1) {
        paraIndex++;
        paraLeft += block.paras[paraIndex].count;
      }
      if (lineIndex === lines.length - 1 && !line && lines.length > 1) return;
      const size = firstSize || fallbackSize;
      const ALIGN: Record<number, string> = { 0: 'l', 1: 'ctr', 2: 'r', 3: 'just', 4: 'dist' };
      const attrs: string[] = [`algn="${ALIGN[para.align ?? 0] ?? 'l'}"`];
      const left = para.left ?? 0;
      const indent = para.indent ?? 0;
      attrs.push(`marL="${Math.round(left * EMU_PER_UNIT)}"`, `indent="${Math.round((indent - left) * EMU_PER_UNIT)}"`);
      const spacing = (v: number | undefined, tag: string): string => {
        if (v === undefined) return '';
        return v >= 0 ? `<a:${tag}><a:spcPct val="${v * 1000}"/></a:${tag}>` : `<a:${tag}><a:spcPts val="${Math.round((-v / 8) * 100)}"/></a:${tag}>`;
      };
      let bullet = '<a:buNone/>';
      if (para.bullet && line.trim()) {
        const color = para.bulletHasColor ? this.colorOf(para.bulletColor, scheme) : undefined;
        const font = para.bulletHasFont && para.bulletFont !== undefined ? this.fonts[para.bulletFont] : undefined;
        const char = para.bulletChar ?? 0x2022;
        const scale = para.bulletHasSize && para.bulletSize && para.bulletSize > 0 ? `<a:buSzPct val="${para.bulletSize * 1000}"/>` : '';
        bullet = `${color ? `<a:buClr><a:srgbClr val="${hex(color)}"/></a:buClr>` : ''}${scale}${font ? `<a:buFont typeface="${esc(font)}"/>` : ''}<a:buChar char="${esc(String.fromCharCode(char))}"/>`;
      }
      const empty = !runs ? `<a:endParaRPr lang="en-US" sz="${Math.round(size * 100)}"/>` : '';
      out += `<a:p><a:pPr ${attrs.join(' ')}>${spacing(para.line, 'lnSpc')}${spacing(para.before, 'spcBef')}${spacing(para.after, 'spcAft')}${bullet}</a:pPr>${runs}${empty}</a:p>`;
    });
    return out || '<a:p><a:endParaRPr lang="en-US"/></a:p>';
  }

  /** Where a shape lies, in master units, from its own anchor or its group's. */
  private boxOf(s: EscherShape, map: (x: number, y: number) => [number, number]): [number, number, number, number] | null {
    if (s.anchor) {
      if (s.anchor.length >= 16) {
        const [t, l, r, bottom] = anchorRect32(s.anchor);
        return [l, t, r, bottom];
      }
      if (s.anchor.length >= 8) {
        const [t, l, r, bottom] = anchorRect16(s.anchor);
        return [l, t, r, bottom];
      }
    }
    if (s.childAnchor) {
      const [x0, y0] = map(s.childAnchor[0], s.childAnchor[1]);
      const [x1, y1] = map(s.childAnchor[2], s.childAnchor[3]);
      return [x0, y0, x1, y1];
    }
    return null;
  }

  private shapesXml(shapes: EscherShape[], o: { levels: MasterLevels; scheme: Rgb[] | undefined; outline: TextBlock[]; onMaster: boolean; rels: Map<string, string>; slideNumber: number; map: (x: number, y: number) => [number, number]; next: { id: number } }): string {
    let out = '';
    const host: EscherHost = {
      scheme: o.scheme,
      picture: (pib) => {
        const file = this.pictureFile(pib);
        if (!file) return null;
        let id = [...o.rels.entries()].find(([, v]) => v === file)?.[0];
        if (!id) {
          id = `rId${o.rels.size + 10}`;
          o.rels.set(id, file);
        }
        return id;
      },
    };
    for (const s of shapes) {
      if (s.flags & 8 || shapeHidden(s)) continue;
      if (s.children?.length) {
        const outer = this.boxOf(s, o.map);
        const g = s.groupRect;
        let map = o.map;
        if (outer && g) {
          const sx = (outer[2] - outer[0]) / (g[2] - g[0] || 1);
          const sy = (outer[3] - outer[1]) / (g[3] - g[1] || 1);
          map = (x, y) => [outer[0] + (x - g[0]) * sx, outer[1] + (y - g[1]) * sy];
        }
        out += this.shapesXml(s.children, { ...o, map });
        continue;
      }
      const where = this.boxOf(s, o.map);
      if (!where) continue;
      const box = { x: Math.min(where[0], where[2]) * EMU_PER_UNIT, y: Math.min(where[1], where[3]) * EMU_PER_UNIT, w: Math.abs(where[2] - where[0]) * EMU_PER_UNIT, h: Math.abs(where[3] - where[1]) * EMU_PER_UNIT };
      const id = o.next.id++;
      // What the host keeps with a shape says if it holds a place for text that comes from elsewhere.
      let placeholder = -1;
      let textBlock: TextBlock | undefined;
      if (s.clientData) {
        const atom = children(this.b, s.clientData.at, s.clientData.at + s.clientData.len).find((r) => r.type === 0x0bc3);
        if (atom) placeholder = this.b[atom.at + 4];
      }
      if (s.clientText) {
        const inner = children(this.b, s.clientText.at, s.clientText.at + s.clientText.len);
        const ref = inner.find((r) => r.type === 0x0f9e);
        if (ref) textBlock = o.outline[u32(this.b, ref.at)];
        else textBlocks(this.b, inner, (t) => {
          textBlock ??= t;
        });
      }
      // A master's placeholders only say how slides are to look, and do not show.
      if (o.onMaster && placeholder >= 0 && placeholder !== 0) {
        continue;
      }
      const pib = pictureOf(s);
      if (pib) {
        const rid = host.picture!(pib);
        if (rid) {
          const crop = (pidOf: number): number => ((escherProp(s, pidOf) ?? 0) | 0) / 65536;
          const rect = [crop(0x102), crop(0x100), crop(0x103), crop(0x101)];
          const src = rect.some((v) => v) ? `<a:srcRect l="${Math.round(rect[0] * 100000)}" t="${Math.round(rect[1] * 100000)}" r="${Math.round(rect[2] * 100000)}" b="${Math.round(rect[3] * 100000)}"/>` : '';
          const props = shapeProperties({ ...s, props: { values: new Map([...s.props.values].filter(([k]) => k < 0x180 || k >= 0x1c0)), complex: s.props.complex } }, host, box, { fillDefault: false, lineDefault: false });
          out += `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="Picture ${id}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${rid}"/>${src}<a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${props.replace(/<a:noFill\/>/, '')}</p:spPr></p:pic>`;
        }
      }
      const hasText = !!textBlock && textBlock.text.replace(/[\r\x0b\s]/g, '') !== '';
      // Text boxes and held places show no ground or outline unless they say so.
      const bare = s.type === 202 || s.type === 0 || placeholder >= 0;
      const drawn = isConnectorLike(s) ? true : escherFlag(s, 0x1bf, 0x10, !bare) || escherFlag(s, 0x1ff, 0x08, !bare);
      if (!drawn && !hasText) continue;
      if (pib && !hasText) continue;
      const anchorMap: Record<number, string> = { 0: 't', 1: 'ctr', 2: 'b', 3: 't', 4: 'ctr', 5: 'b', 6: 't', 7: 'ctr', 8: 'b' };
      const anchor = escherProp(s, 0x87);
      const centered = anchor !== undefined && anchor >= 3 && anchor <= 5;
      const defaultAnchor = textBlock && (textBlock.type === 0 || textBlock.type === 6) ? 'ctr' : 't';
      const wrap = escherProp(s, 0x85) === 2 ? 'none' : 'square';
      const body = hasText
        ? `<p:txBody><a:bodyPr ${textInsets(s)} wrap="${wrap}" anchor="${anchor !== undefined ? anchorMap[anchor] ?? 't' : defaultAnchor}"${centered ? ' anchorCtr="1"' : ''}><a:noAutofit/></a:bodyPr><a:lstStyle/>${this.parasXml(textBlock!, o.levels, o.scheme, o.slideNumber)}</p:txBody>`
        : '';
      const props = shapeProperties(s, host, box, { fillDefault: !bare, lineDefault: !bare });
      out += `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Shape ${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${props}</p:spPr>${body}</p:sp>`;
    }
    return out;
  }

  private backgroundXml(owner: Rec, scheme: Rgb[] | undefined, rels: Map<string, string>): string | null {
    const drawing = children(this.b, owner.at, owner.at + owner.len).find((r) => r.type === 0x040c);
    const dg = drawing ? children(this.b, drawing.at, drawing.at + drawing.len).find((r) => r.type === 0xf002) : undefined;
    if (!dg) return null;
    const { background } = readDrawing(this.b, dg);
    if (!background) return null;
    const host: EscherHost = {
      scheme,
      picture: (pib) => {
        const file = this.pictureFile(pib);
        if (!file) return null;
        const id = `rId${rels.size + 10}`;
        rels.set(id, file);
        return id;
      },
    };
    const props = shapeProperties(background, host, { x: 0, y: 0, w: 1, h: 1 }, { lineDefault: false });
    const fill = /<a:(solidFill|gradFill|blipFill)[\s\S]*?<\/a:\1>/.exec(props)?.[0];
    return fill ?? (scheme ? `<a:solidFill><a:srgbClr val="${hex(scheme[0])}"/></a:solidFill>` : null);
  }

  build(): Bundle {
    const b = this.b;
    const kids = children(b, this.src.document.at, this.src.document.at + this.src.document.len);
    const atom = kids.find((r) => r.type === 0x03e9);
    const [W, H] = atom ? [Math.max(576, u32(b, atom.at)), Math.max(576, u32(b, atom.at + 4))] : [5760, 4320];

    const env = kids.find((r) => r.type === 0x03f2);
    const collection = env ? children(b, env.at, env.at + env.len).find((r) => r.type === 0x07d5) : undefined;
    if (collection) {
      for (const f of children(b, collection.at, collection.at + collection.len)) {
        if (f.type === 0x0fb7) this.fonts[f.inst] = utf16(b.subarray(f.at, f.at + 64)).split('\0')[0];
      }
    }
    const group = kids.find((r) => r.type === 0x040b);
    const dgg = group ? children(b, group.at, group.at + group.len).find((r) => r.type === 0xf000) : undefined;
    if (dgg) this.store = readBlipStore(b, dgg.at, dgg.at + dgg.len);

    const masters = new Map<number, Rec>();
    const masterList = kids.find((r) => r.type === 0x0ff0 && r.inst === 1);
    if (masterList) {
      for (const r of children(b, masterList.at, masterList.at + masterList.len)) {
        if (r.type !== 0x03f3) continue;
        const rec = this.recordAt(this.src.persist.get(u32(b, r.at)));
        if (rec && (rec.type === 0x03f8 || rec.type === 0x03ee)) masters.set(u32(b, r.at + 12), rec);
      }
    }
    const firstMaster = [...masters.values()].find((m) => m.type === 0x03f8);

    const slides: SlideEntry[] = [];
    const list = kids.find((r) => r.type === 0x0ff0 && r.inst === 0);
    if (list) {
      let entry: SlideEntry | null = null;
      textBlocks(b, children(b, list.at, list.at + list.len), (t) => entry?.outline.push(t), (r) => {
        const rec = this.recordAt(this.src.persist.get(u32(b, r.at)));
        entry = { record: rec?.type === 0x03ee ? rec : { type: 0, inst: 0, at: 0, len: 0, container: true }, outline: [], id: u32(b, r.at + 12) };
        slides.push(entry);
      });
    }

    const slideIds: string[] = [];
    const presentationRels: string[] = [];
    let slideNumber = 0;
    slides.forEach((slide) => {
      slideNumber++;
      if (slide.record.type !== 0x03ee) return;
      const parts = children(b, slide.record.at, slide.record.at + slide.record.len);
      const slideAtom = parts.find((r) => r.type === 0x03ef);
      const info = parts.find((r) => r.type === 0x03f9);
      if (info && info.len >= 8 && u16(b, info.at + 12) & 4) return;
      const flags = slideAtom ? u16(b, slideAtom.at + 20) : 7;
      const masterId = slideAtom ? u32(b, slideAtom.at + 12) : 0;
      const master = masters.get(masterId) ?? firstMaster;
      const scheme = flags & 2 ? (master ? this.schemeOf(master) : undefined) : this.schemeOf(slide.record) ?? (master ? this.schemeOf(master) : undefined);
      const levels = firstMaster ? masterLevels(b, firstMaster) : new Map();
      const rels = new Map<string, string>();
      const next = { id: 2 };
      let shapes = '';
      if (master && flags & 1 && master.type === 0x03f8) {
        const drawing = children(b, master.at, master.at + master.len).find((r) => r.type === 0x040c);
        const dg = drawing ? children(b, drawing.at, drawing.at + drawing.len).find((r) => r.type === 0xf002) : undefined;
        if (dg) shapes += this.shapesXml(readDrawing(b, dg).shapes, { levels, scheme, outline: [], onMaster: true, rels, slideNumber, map: (x, y) => [x, y], next });
      }
      const drawing = parts.find((r) => r.type === 0x040c);
      const dg = drawing ? children(b, drawing.at, drawing.at + drawing.len).find((r) => r.type === 0xf002) : undefined;
      if (dg) shapes += this.shapesXml(readDrawing(b, dg).shapes, { levels, scheme, outline: slide.outline, onMaster: false, rels, slideNumber, map: (x, y) => [x, y], next });
      let fill = flags & 4 ? null : this.backgroundXml(slide.record, scheme, rels);
      if (!fill && master) fill = this.backgroundXml(master, scheme, rels);
      const bg = fill ? `<p:bg><p:bgPr>${fill}<a:effectLst/></p:bgPr></p:bg>` : '';
      const n = slideIds.length + 1;
      const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld>${bg}<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shapes}</p:spTree></p:cSld></p:sld>`;
      this.files[`ppt/slides/slide${n}.xml`] = encode(xml);
      const relXml = [...rels].map(([id, file]) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${file}"/>`).join('');
      this.files[`ppt/slides/_rels/slide${n}.xml.rels`] = encode(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>${relXml}</Relationships>`);
      slideIds.push(`<p:sldId id="${255 + n}" r:id="rId${n + 1}"/>`);
      presentationRels.push(`<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${n}.xml"/>`);
    });

    const rel = (body: string): Uint8Array => encode(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${body}</Relationships>`);
    this.files['[Content_Types].xml'] = encode('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>');
    this.files['_rels/.rels'] = rel('<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>');
    this.files['ppt/presentation.xml'] = encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slideIds.join('')}</p:sldIdLst><p:sldSz cx="${Math.round(W * EMU_PER_UNIT)}" cy="${Math.round(H * EMU_PER_UNIT)}"/></p:presentation>`);
    this.files['ppt/_rels/presentation.xml.rels'] = rel(`<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>${presentationRels.join('')}`);
    this.files['ppt/slideMasters/slideMaster1.xml'] = encode('<?xml version="1.0" encoding="UTF-8"?><p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sldMaster>');
    this.files['ppt/slideLayouts/slideLayout1.xml'] = encode('<?xml version="1.0" encoding="UTF-8"?><p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sldLayout>');
    this.files['ppt/slideLayouts/_rels/slideLayout1.xml.rels'] = rel('<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>');
    return { files: this.files, notes: [...this.notes] };
  }
}

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);

/** A .ppt file's slides as a .pptx file's bytes. */
export function pptAsPptx(src: PptSource): { bytes: Uint8Array; notes: string[] } {
  const { files, notes } = new DeckWriter(src).build();
  return { bytes: zipSync(files, { level: 0 }), notes };
}

void escherColor;
