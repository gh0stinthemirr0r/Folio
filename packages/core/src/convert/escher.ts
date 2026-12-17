/**
 * Office's old drawing format, shared by Word, Excel and PowerPoint files from before 2007. Each shape here
 * becomes the DrawingML it would be today, so that the drawing code for the newer files draws both.
 */

const u16 = (b: Uint8Array, at: number): number => b[at] | (b[at + 1] << 8);
const i16 = (b: Uint8Array, at: number): number => (u16(b, at) << 16) >> 16;
const u32 = (b: Uint8Array, at: number): number => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
const i32 = (b: Uint8Array, at: number): number => b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24);

export interface EscherRecord {
  type: number;
  inst: number;
  at: number;
  len: number;
  container: boolean;
}

export function escherChildren(b: Uint8Array, start: number, end: number): EscherRecord[] {
  const out: EscherRecord[] = [];
  let i = start;
  let guard = 0;
  while (i + 8 <= end && guard++ < 200000) {
    const head = u16(b, i);
    const len = u32(b, i + 4);
    const container = (head & 15) === 15;
    const size = Math.min(len, end - i - 8);
    out.push({ type: u16(b, i + 2), inst: head >> 4, at: i + 8, len: size, container });
    i += 8 + size;
  }
  return out;
}

export interface EscherProps {
  values: Map<number, number>;
  complex: Map<number, Uint8Array>;
}

/** A property table: id and value pairs, then the data of those whose value is held apart. */
export function readProps(b: Uint8Array, r: EscherRecord): EscherProps {
  const values = new Map<number, number>();
  const complex = new Map<number, Uint8Array>();
  const count = r.inst;
  let tail = r.at + count * 6;
  for (let i = 0; i < count && r.at + i * 6 + 6 <= r.at + r.len; i++) {
    const q = r.at + i * 6;
    const raw = u16(b, q);
    const id = raw & 0x3fff;
    const value = u32(b, q + 2);
    if (raw & 0x8000) {
      if (value && tail + value <= r.at + r.len) complex.set(id, b.subarray(tail, tail + value));
      tail += value;
    } else values.set(id, value);
  }
  return { values, complex };
}

export interface EscherShape {
  type: number;
  id: number;
  flags: number;
  props: EscherProps;
  /** Secondary and tertiary tables, which hold what newer versions added. */
  extra: EscherProps[];
  anchor?: Uint8Array;
  childAnchor?: [number, number, number, number];
  /** What the host keeps about this shape, in its own records. */
  clientData?: EscherRecord;
  clientText?: EscherRecord;
  children?: EscherShape[];
  /** A group's own coordinates. */
  groupRect?: [number, number, number, number];
}

export const shapeHidden = (s: EscherShape): boolean => {
  const group = s.props.values.get(0x3bf) ?? 0;
  // The hidden flag only counts where its "use" twin says so.
  return !!(group & 0x20000 ? group & 2 : 0);
};

/** Reads a shape or group container, with what it holds. */
export function readShapeTree(b: Uint8Array, r: EscherRecord, depth = 0): EscherShape | null {
  if (depth > 24) return null;
  const kids = escherChildren(b, r.at, r.at + r.len);
  if (r.type === 0xf003) {
    // A group: its first child describes it, and the others are its members.
    const first = kids.find((k) => k.type === 0xf004);
    const head = first ? readShapeTree(b, first, depth + 1) : null;
    if (!head) return null;
    head.children = [];
    let seenHead = false;
    for (const k of kids) {
      if (k.type !== 0xf003 && k.type !== 0xf004) continue;
      if (k === first && !seenHead) {
        seenHead = true;
        continue;
      }
      const child = readShapeTree(b, k, depth + 1);
      if (child) head.children.push(child);
    }
    return head;
  }
  const out: EscherShape = { type: 0, id: 0, flags: 0, props: { values: new Map(), complex: new Map() }, extra: [] };
  for (const k of kids) {
    switch (k.type) {
      case 0xf009:
        out.groupRect = [i32(b, k.at), i32(b, k.at + 4), i32(b, k.at + 8), i32(b, k.at + 12)];
        break;
      case 0xf00a:
        out.type = k.inst;
        out.id = u32(b, k.at);
        out.flags = u32(b, k.at + 4);
        break;
      case 0xf00b:
        out.props = readProps(b, k);
        break;
      case 0xf121:
      case 0xf122:
        out.extra.push(readProps(b, k));
        break;
      case 0xf00f:
        out.childAnchor = [i32(b, k.at), i32(b, k.at + 4), i32(b, k.at + 8), i32(b, k.at + 12)];
        break;
      case 0xf010:
        out.anchor = b.subarray(k.at, k.at + k.len);
        break;
      case 0xf011:
        out.clientData = k;
        break;
      case 0xf00d:
        out.clientText = k;
        break;
      default:
        break;
    }
  }
  return out;
}

/** All top-level shapes of a drawing, in the order they stack. */
export function readDrawing(b: Uint8Array, dg: EscherRecord): { shapes: EscherShape[]; background?: EscherShape } {
  const shapes: EscherShape[] = [];
  let background: EscherShape | undefined;
  for (const k of escherChildren(b, dg.at, dg.at + dg.len)) {
    if (k.type === 0xf003) {
      const tree = readShapeTree(b, k);
      if (tree?.children) shapes.push(...tree.children);
    } else if (k.type === 0xf004) {
      const one = readShapeTree(b, k);
      if (one && one.flags & 0x400) background = one;
      else if (one) shapes.push(one);
    }
  }
  return { shapes, background };
}

/** Pictures by their number in the drawing group's store, as files, with EMF and WMF unpacked by the caller's rule. */
export interface BlipStore {
  entries: Array<{ type: number; at: number; size: number; offset: number; blipAt?: number }>;
}

export function readBlipStore(b: Uint8Array, dggStart: number, dggEnd: number): BlipStore {
  const entries: BlipStore['entries'] = [];
  for (const r of escherChildren(b, dggStart, dggEnd)) {
    if (r.type !== 0xf001) continue;
    for (const e of escherChildren(b, r.at, r.at + r.len)) {
      if (e.type !== 0xf007) {
        entries.push({ type: e.type, at: e.at - 8, size: e.len, offset: 0, blipAt: e.at - 8 });
        continue;
      }
      // The entry says how large the picture is and where it lives. A short name may follow, and then perhaps the picture.
      const nameLength = b[e.at + 33];
      const size = u32(b, e.at + 20);
      const offset = u32(b, e.at + 28);
      const inlineAt = e.at + 36 + nameLength;
      const inside = e.len > 36 + nameLength + 8;
      entries.push({ type: b[e.at], at: e.at, size, offset, blipAt: inside ? inlineAt : undefined });
    }
  }
  return { entries };
}

// ------------------------------------------------------------------ to DrawingML

/** The old shape numbers, for those with a preset of the same outline. */
const PRESETS: Record<number, string> = {
  1: 'rect', 2: 'roundRect', 3: 'ellipse', 4: 'diamond', 5: 'triangle', 6: 'rtTriangle', 7: 'parallelogram', 8: 'trapezoid', 9: 'hexagon', 10: 'octagon', 11: 'plus', 12: 'star5', 13: 'rightArrow',
  15: 'homePlate', 16: 'cube', 19: 'ellipse', 20: 'line', 21: 'plaque', 22: 'can', 23: 'donut', 32: 'straightConnector1', 33: 'bentConnector2', 34: 'bentConnector3', 35: 'bentConnector4', 36: 'bentConnector5',
  37: 'curvedConnector2', 38: 'curvedConnector3', 39: 'curvedConnector4', 40: 'curvedConnector5', 41: 'callout1', 42: 'callout2', 43: 'callout3', 44: 'accentCallout1', 45: 'accentCallout2', 46: 'accentCallout3',
  47: 'borderCallout1', 48: 'borderCallout2', 49: 'borderCallout3', 50: 'accentBorderCallout1', 51: 'accentBorderCallout2', 52: 'accentBorderCallout3', 53: 'ribbon2', 54: 'ribbon', 55: 'chevron', 56: 'pentagon',
  57: 'noSmoking', 58: 'star8', 59: 'star16', 60: 'star32', 61: 'wedgeRectCallout', 62: 'wedgeRoundRectCallout', 63: 'wedgeEllipseCallout', 64: 'wave', 65: 'foldedCorner', 66: 'leftArrow', 67: 'downArrow', 68: 'upArrow',
  69: 'leftRightArrow', 70: 'upDownArrow', 71: 'irregularSeal1', 72: 'irregularSeal2', 73: 'lightningBolt', 74: 'heart', 75: 'rect', 76: 'quadArrow', 77: 'leftArrowCallout', 78: 'rightArrowCallout', 79: 'upArrowCallout',
  80: 'downArrowCallout', 81: 'leftRightArrowCallout', 82: 'upDownArrowCallout', 83: 'quadArrowCallout', 84: 'bevel', 85: 'leftBracket', 86: 'rightBracket', 87: 'leftBrace', 88: 'rightBrace', 89: 'leftUpArrow',
  90: 'bentUpArrow', 91: 'bentArrow', 92: 'star24', 93: 'stripedRightArrow', 94: 'notchedRightArrow', 95: 'blockArc', 96: 'smileyFace', 97: 'verticalScroll', 98: 'horizontalScroll', 99: 'circularArrow',
  101: 'uturnArrow', 102: 'curvedRightArrow', 103: 'curvedLeftArrow', 104: 'curvedUpArrow', 105: 'curvedDownArrow', 106: 'cloudCallout', 107: 'ellipseRibbon', 108: 'ellipseRibbon2', 109: 'flowChartProcess',
  110: 'flowChartDecision', 111: 'flowChartInputOutput', 112: 'flowChartPredefinedProcess', 113: 'flowChartInternalStorage', 114: 'flowChartDocument', 115: 'flowChartMultidocument', 116: 'flowChartTerminator',
  117: 'flowChartPreparation', 118: 'flowChartManualInput', 119: 'flowChartManualOperation', 120: 'flowChartConnector', 121: 'flowChartPunchedCard', 122: 'flowChartPunchedTape', 123: 'flowChartSummingJunction',
  124: 'flowChartOr', 125: 'flowChartCollate', 126: 'flowChartSort', 127: 'flowChartExtract', 128: 'flowChartMerge', 130: 'flowChartOnlineStorage', 131: 'flowChartDelay', 132: 'flowChartMagneticTape',
  133: 'flowChartMagneticDisk', 134: 'flowChartMagneticDrum', 135: 'flowChartDisplay', 136: 'rect', 183: 'sun', 184: 'moon', 185: 'bracketPair', 186: 'bracePair', 187: 'star4', 188: 'doubleWave',
  189: 'actionButtonBlank', 190: 'actionButtonHome', 191: 'actionButtonHelp', 192: 'actionButtonInformation', 193: 'actionButtonForwardNext', 194: 'actionButtonBackPrevious', 195: 'actionButtonEnd', 196: 'actionButtonBeginning',
  197: 'actionButtonReturn', 198: 'actionButtonDocument', 199: 'actionButtonSound', 200: 'actionButtonMovie', 201: 'rect', 202: 'rect',
};

export interface EscherColorContext {
  /** The eight colors of a slide's scheme, in file order, for colors given by their place in it. */
  scheme?: Array<[number, number, number]>;
  /** The old 256 palette, for those given by number there. */
  palette?: (index: number) => [number, number, number] | undefined;
}

const hex = (c: [number, number, number]): string => c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase();

/** A color value as it is stored: red, green, blue and flags. Null when it says to use what is behind it. */
export function escherColor(v: number, ctx: EscherColorContext): [number, number, number] | null {
  const [r, g, b, flags] = [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];
  if (flags & 8 && ctx.scheme) return ctx.scheme[r & 7] ?? [r, g, b];
  if (flags & 1 && ctx.palette) return ctx.palette(r | (g << 8)) ?? [r, g, b];
  if (flags & 2) return [r, g, b];
  if (flags & 0x10) {
    // A system color. These are the usual ones on Windows.
    const system: Record<number, [number, number, number]> = { 0: [212, 208, 200], 5: [255, 255, 255], 8: [0, 0, 0], 13: [10, 36, 106], 14: [255, 255, 255], 15: [212, 208, 200], 16: [128, 128, 128], 17: [128, 128, 128], 18: [0, 0, 0] };
    return system[r] ?? [0, 0, 0];
  }
  return [r, g, b];
}

const propOf = (s: EscherShape, id: number): number | undefined => {
  if (s.props.values.has(id)) return s.props.values.get(id);
  for (const t of s.extra) if (t.values.has(id)) return t.values.get(id);
  return undefined;
};

/** Reads a boolean from a table of them, by its bit and its "use" twin sixteen places up. */
const flagOf = (s: EscherShape, id: number, bit: number, fallback: boolean): boolean => {
  const v = propOf(s, id);
  if (v === undefined) return fallback;
  if (v & (bit << 16)) return !!(v & bit);
  // Older writers set the value without the twin.
  return !!(v & bit) || fallback;
};

function verticesOf(s: EscherShape): string | null {
  const vertices = s.props.complex.get(0x145);
  const segments = s.props.complex.get(0x146);
  if (!vertices || vertices.length < 6) return null;
  const count = u16(vertices, 0);
  const cb = u16(vertices, 4);
  const size = cb === 0xfff0 ? 4 : cb === 8 ? 8 : cb === 4 ? 4 : cb === 2 ? 2 : 4;
  const points: Array<[number, number]> = [];
  for (let i = 0; i < count; i++) {
    const q = 6 + i * size;
    if (q + size > vertices.length) break;
    if (size === 8) points.push([i32(vertices, q), i32(vertices, q + 4)]);
    else if (size === 2) points.push([vertices[q], vertices[q + 1]]);
    else points.push([i16(vertices, q), i16(vertices, q + 2)]);
  }
  if (!points.length) return null;
  const left = propOf(s, 0x140) ?? 0;
  const top = propOf(s, 0x141) ?? 0;
  const right = propOf(s, 0x142) ?? 21600;
  const bottom = propOf(s, 0x143) ?? 21600;
  const [w, h] = [Math.max(1, right - left), Math.max(1, bottom - top)];
  const xy = (p: [number, number]): string => `<a:pt x="${Math.round(p[0] - left)}" y="${Math.round(p[1] - top)}"/>`;
  let out = `<a:path w="${w}" h="${h}">`;
  let n = 0;
  const line = (): void => {
    if (n < points.length) out += `<a:lnTo>${xy(points[n++])}</a:lnTo>`;
  };
  if (segments && segments.length > 6) {
    const entries = u16(segments, 0);
    const entrySize = u16(segments, 4) === 0xfff0 ? 2 : u16(segments, 4) || 2;
    for (let i = 0; i < entries; i++) {
      const q = 6 + i * entrySize;
      if (q + 2 > segments.length) break;
      const v = u16(segments, q);
      const kind = v >> 13;
      const reps = v & 0x1fff;
      if (kind === 0) for (let k = 0; k < Math.max(1, reps); k++) line();
      else if (kind === 1) {
        for (let k = 0; k < Math.max(1, reps); k++) {
          if (n + 2 < points.length) {
            out += `<a:cubicBezTo>${xy(points[n])}${xy(points[n + 1])}${xy(points[n + 2])}</a:cubicBezTo>`;
            n += 3;
          }
        }
      } else if (kind === 2) {
        if (n < points.length) out += `<a:moveTo>${xy(points[n++])}</a:moveTo>`;
      } else if (kind === 3) out += '<a:close/>';
      else if (kind === 4) break;
    }
  } else {
    out += `<a:moveTo>${xy(points[n++])}</a:moveTo>`;
    while (n < points.length) line();
    out += '<a:close/>';
  }
  return `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/><a:pathLst>${out}</a:path></a:pathLst></a:custGeom>`;
}

/** Old adjustments count in 21600ths of the shape, and new ones in 100000ths. */
function geometryOf(s: EscherShape): string {
  const custom = verticesOf(s);
  if (custom) return custom;
  const name = PRESETS[s.type] ?? 'rect';
  const adjusts: string[] = [];
  for (let i = 0; i < 8; i++) {
    const v = propOf(s, 0x147 + i);
    if (v === undefined) continue;
    const signed = v | 0;
    const scaled = name === 'roundRect' || name === 'plaque' ? Math.round((signed / 21600) * 100000) : Math.round((signed / 21600) * 100000);
    adjusts.push(`<a:gd name="adj${i === 0 ? (name === 'roundRect' ? '' : '1') : i + 1}" fmla="val ${scaled}"/>`);
  }
  return `<a:prstGeom prst="${name}"><a:avLst>${adjusts.join('')}</a:avLst></a:prstGeom>`;
}

const alphaOf = (fixed: number | undefined): string => (fixed === undefined || fixed >= 65536 ? '' : `<a:alpha val="${Math.round((fixed / 65536) * 100000)}"/>`);

export interface EscherHost extends EscherColorContext {
  /** A relationship id for a picture by its store number, or null if it cannot be read. */
  picture?: (pib: number) => string | null;
}

/** Fill and line as DrawingML, to go in a shape's properties. */
export function fillAndLine(s: EscherShape, host: EscherHost, o: { fillDefault?: boolean; lineDefault?: boolean } = {}): string {
  let out = '';
  const filled = flagOf(s, 0x1bf, 0x10, o.fillDefault ?? true);
  const fillType = propOf(s, 0x180) ?? 0;
  const color = propOf(s, 0x181);
  const back = propOf(s, 0x183);
  const rgb = color !== undefined ? escherColor(color, host) : [255, 255, 255] as [number, number, number];
  const opacity = alphaOf(propOf(s, 0x182));
  const pib = propOf(s, 0x186);
  if (!filled) out += '<a:noFill/>';
  else if ((fillType === 2 || fillType === 3) && pib && host.picture?.(pib)) {
    const id = host.picture(pib)!;
    out += fillType === 2 ? `<a:blipFill><a:blip r:embed="${id}"/><a:tile/></a:blipFill>` : `<a:blipFill><a:blip r:embed="${id}"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>`;
  } else if (fillType >= 4 && fillType <= 7 && rgb) {
    const other = back !== undefined ? escherColor(back, host) : [255, 255, 255] as [number, number, number];
    const angle = (((propOf(s, 0x18b) ?? 0) | 0) / 65536 + 3600) % 360;
    const focus = (propOf(s, 0x18c) ?? 0) | 0;
    // A focus of a hundred runs from the first color to the second, and fifty goes there and back.
    const [from, to] = Math.abs(focus) === 100 || focus === 0 ? (focus === 0 ? [rgb, other ?? rgb] : [other ?? rgb, rgb]) : [other ?? rgb, rgb];
    const middle = Math.abs(focus) === 50 ? `<a:gs pos="50000"><a:srgbClr val="${hex(rgb)}"/></a:gs>` : '';
    out += `<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="${hex(from as [number, number, number])}"/></a:gs>${middle}<a:gs pos="100000"><a:srgbClr val="${hex(middle ? (from as [number, number, number]) : (to as [number, number, number]))}"/></a:gs></a:gsLst><a:lin ang="${Math.round(((angle + 90) % 360) * 60000)}" scaled="0"/></a:gradFill>`;
  } else if (fillType === 1 && rgb) {
    // A pattern reads at this size as the mix of its two colors.
    const other = back !== undefined ? escherColor(back, host) : [255, 255, 255] as [number, number, number];
    const mix = other ? (rgb.map((c, i) => (c + other[i]) / 2) as [number, number, number]) : rgb;
    out += `<a:solidFill><a:srgbClr val="${hex(mix)}">${opacity}</a:srgbClr></a:solidFill>`;
  } else if (rgb) out += `<a:solidFill><a:srgbClr val="${hex(rgb)}">${opacity}</a:srgbClr></a:solidFill>`;
  else out += '<a:noFill/>';

  const lined = flagOf(s, 0x1ff, 0x08, o.lineDefault ?? true);
  if (!lined) out += '<a:ln><a:noFill/></a:ln>';
  else {
    const lineColor = propOf(s, 0x1c0);
    const lineRgb = lineColor !== undefined ? escherColor(lineColor, host) : [0, 0, 0] as [number, number, number];
    const width = propOf(s, 0x1cb) ?? 9525;
    const dash = propOf(s, 0x1ce) ?? 0;
    const DASHES: Record<number, string> = { 0: 'solid', 1: 'sysDash', 2: 'sysDot', 3: 'sysDash', 4: 'sysDashDotDot', 5: 'dot', 6: 'dash', 7: 'lgDash', 8: 'dashDot', 9: 'lgDashDot', 10: 'lgDashDotDot' };
    const ends: Record<number, string> = { 1: 'triangle', 2: 'stealth', 3: 'diamond', 4: 'oval', 5: 'arrow' };
    const head = ends[propOf(s, 0x1d0) ?? 0];
    const tail = ends[propOf(s, 0x1d1) ?? 0];
    const fill = lineRgb ? `<a:solidFill><a:srgbClr val="${hex(lineRgb)}">${alphaOf(propOf(s, 0x1c1))}</a:srgbClr></a:solidFill>` : '<a:noFill/>';
    out += `<a:ln w="${width}">${fill}<a:prstDash val="${DASHES[dash] ?? 'solid'}"/>${head ? `<a:headEnd type="${head}"/>` : ''}${tail ? `<a:tailEnd type="${tail}"/>` : ''}</a:ln>`;
  }
  if (flagOf(s, 0x23f, 0x02, false)) {
    const shadowColor = propOf(s, 0x201);
    const shadowRgb = shadowColor !== undefined ? escherColor(shadowColor, host) : [128, 128, 128] as [number, number, number];
    const [dx, dy] = [(propOf(s, 0x205) ?? 25400) | 0, (propOf(s, 0x206) ?? 25400) | 0];
    const dist = Math.round(Math.hypot(dx, dy));
    const dir = Math.round((((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360) * 60000);
    if (shadowRgb) out += `<a:effectLst><a:outerShdw dist="${dist}" dir="${dir}" algn="tl" rotWithShape="0"><a:srgbClr val="${hex(shadowRgb)}">${alphaOf(propOf(s, 0x204))}</a:srgbClr></a:outerShdw></a:effectLst>`;
  }
  return out;
}

export function shapeProperties(s: EscherShape, host: EscherHost, box: { x: number; y: number; w: number; h: number }, opts: { fillDefault?: boolean; lineDefault?: boolean; extraTransform?: { flipH?: boolean; flipV?: boolean } } = {}): string {
  const rotation = ((propOf(s, 4) ?? 0) | 0) / 65536;
  const flipH = !!(s.flags & 0x40);
  const flipV = !!(s.flags & 0x80);
  const attrs = [rotation ? `rot="${Math.round(((rotation + 360) % 360) * 60000)}"` : '', flipH ? 'flipH="1"' : '', flipV ? 'flipV="1"' : ''].filter(Boolean).join(' ');
  return `<a:xfrm ${attrs}><a:off x="${Math.round(box.x)}" y="${Math.round(box.y)}"/><a:ext cx="${Math.round(box.w)}" cy="${Math.round(box.h)}"/></a:xfrm>${geometryOf(s)}${fillAndLine(s, host, opts)}`;
}

/** A picture this shape shows, by store number, if it is one. */
export function pictureOf(s: EscherShape): number | undefined {
  return propOf(s, 0x104) || undefined;
}

export const escherProp = propOf;
export const escherFlag = flagOf;

export const isConnectorLike = (s: EscherShape): boolean => s.type === 20 || (s.type >= 32 && s.type <= 40);

/** Text insets in a shape, as body properties. */
export function textInsets(s: EscherShape): string {
  const v = (id: number, d: number): number => propOf(s, id) ?? d;
  return `lIns="${v(0x81, 91440)}" tIns="${v(0x82, 45720)}" rIns="${v(0x83, 91440)}" bIns="${v(0x84, 45720)}"`;
}

export const anchorRect16 = (a: Uint8Array): [number, number, number, number] => [i16(a, 0), i16(a, 2), i16(a, 4), i16(a, 6)];
export const anchorRect32 = (a: Uint8Array): [number, number, number, number] => [i32(a, 0), i32(a, 4), i32(a, 8), i32(a, 12)];
