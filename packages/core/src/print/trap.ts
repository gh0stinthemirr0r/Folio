// Trapping: where two colors meet and share too little ink, the plates slipping on press would show a white line. So the
// lighter color is grown a little into the darker one, overprinting, and the line is closed. Each trap is drawn right after
// the object that needs it, clipped to the color it grows into. The looks follow the settings of a trap preset.
import type { PdfDocument } from '../document';
import { ContentItem, ImageItem, PathItem, ShadingItem, TextRun, analyzePage, ContentScope } from '../content/interpreter';
import { ColorSpaceInfo, rgbToCmyk } from '../content/color';
import { ContentOp } from '../content/parser';
import { Matrix, Rect, apply as applyPoint, invert, mul } from '../geometry';
import { N, PdfDict } from '../objects';
import { pagesOf } from '../pages';
import { PageRewriter } from '../edit/rewrite';
import { PROCESS_INKS, inkAmount } from './plates';

export interface TrapSettings {
  name: string;
  /** Trap width in points. */
  defaultWidth: number;
  /** Trap width in points where one side is black or as dark. */
  blackWidth: number;
  imageTrap: 'Neutral' | 'Normal' | 'Spread' | 'Choke';
  join: 'Miter' | 'Round' | 'Bevel';
  end: 'Miter' | 'Overlap';
  /** How different two colors must be, in percent of an ink, to need a trap. */
  stepLimit: number;
  /** A color with this much black, in percent, counts as black. */
  blackColorLimit: number;
  /** A color this dark counts as black. */
  blackDensityLimit: number;
  slidingTrapLimit: number;
  /** How much of its color a trap keeps, in percent, so that traps between dark colors do not show. */
  trapColorReduction: number;
}

export type InkType = 'Normal' | 'Transparent' | 'Opaque' | 'OpaqueIgnore';

export interface InkSetting {
  /** How dark the ink is, as neutral density. Process inks have figures of their own unless given here. */
  density?: number;
  /** Transparent inks such as varnish, and opaque ones that are to be ignored, do not trap. */
  type?: InkType;
}

const PROCESS_DENSITY: Record<string, number> = { Cyan: 0.61, Magenta: 0.76, Yellow: 0.16, Black: 1.7 };

export interface TrapResult {
  pages: Array<{ page: number; traps: number }>;
  traps: number;
}

interface Painted {
  item: ContentItem;
  index: number;
  /** Boundary in page coordinates: closed loops of points. */
  loops: Array<Array<[number, number]>>;
  evenOdd: boolean;
  /** For a stroke only: half its width on the page. */
  reach: number;
  box: Rect;
  inks: Map<string, number>;
  /** Rectangle-like things with colors of no one value: images and gradients. */
  mixed: boolean;
  opaque: boolean;
  overprints: boolean;
  density: number;
}

const apply = (m: Matrix, x: number, y: number): [number, number] => {
  const p = applyPoint(m, x, y);
  return [p.x, p.y];
};

function flatten(segments: PathItem['segments'], ctm: Matrix): Array<Array<[number, number]>> {
  const loops: Array<Array<[number, number]>> = [];
  let current: Array<[number, number]> = [];
  const at = (x: number, y: number): [number, number] => apply(ctm, x, y);
  for (const s of segments) {
    if (s.type === 'm') {
      if (current.length) loops.push(current);
      current = [at(s.pts[0], s.pts[1])];
    } else if (s.type === 'l') current.push(at(s.pts[0], s.pts[1]));
    else if (s.type === 're') {
      if (current.length) loops.push(current);
      const [x, y, w, h] = s.pts;
      loops.push([at(x, y), at(x + w, y), at(x + w, y + h), at(x, y + h)]);
      current = [];
    } else if (s.type === 'c') {
      const start = current[current.length - 1];
      if (!start) continue;
      const p = [0, 2, 4].map((k) => at(s.pts[k], s.pts[k + 1]));
      for (let k = 1; k <= 12; k++) {
        const t = k / 12;
        const u = 1 - t;
        current.push([
          u * u * u * start[0] + 3 * u * u * t * p[0][0] + 3 * u * t * t * p[1][0] + t * t * t * p[2][0],
          u * u * u * start[1] + 3 * u * u * t * p[0][1] + 3 * u * t * t * p[1][1] + t * t * t * p[2][1],
        ]);
      }
    }
  }
  if (current.length) loops.push(current);
  return loops;
}

function inside(loops: Array<Array<[number, number]>>, evenOdd: boolean, x: number, y: number): boolean {
  let winding = 0;
  let crossings = 0;
  for (const loop of loops) {
    for (let i = 0; i < loop.length; i++) {
      const [ax, ay] = loop[i];
      const [bx, by] = loop[(i + 1) % loop.length];
      if ((ay <= y) !== (by <= y)) {
        const cross = ax + ((y - ay) / (by - ay)) * (bx - ax);
        if (cross > x) {
          crossings++;
          winding += by > ay ? 1 : -1;
        }
      }
    }
  }
  return evenOdd ? crossings % 2 === 1 : winding !== 0;
}

function nearStroke(loops: Array<Array<[number, number]>>, reach: number, x: number, y: number): boolean {
  for (const loop of loops) {
    for (let i = 0; i + 1 < loop.length; i++) {
      const [ax, ay] = loop[i];
      const [bx, by] = loop[i + 1];
      const dx = bx - ax;
      const dy = by - ay;
      const len = dx * dx + dy * dy || 1;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len));
      if (Math.hypot(ax + t * dx - x, ay + t * dy - y) <= reach) return true;
    }
  }
  return false;
}

const covers = (p: Painted, x: number, y: number): boolean => {
  if (x < p.box.x0 || x > p.box.x1 || y < p.box.y0 || y > p.box.y1) return false;
  return p.reach > 0 ? nearStroke(p.loops, p.reach, x, y) : inside(p.loops, p.evenOdd, x, y);
};

const rectLoop = (r: Rect): Array<[number, number]> => [[r.x0, r.y0], [r.x1, r.y0], [r.x1, r.y1], [r.x0, r.y1]];

class InkTable {
  constructor(private settings: Record<string, InkSetting>) {}

  ignored(ink: string): boolean {
    const t = this.settings[ink]?.type;
    return t === 'Transparent' || t === 'OpaqueIgnore';
  }

  density(ink: string, alternate?: [number, number, number]): number {
    const given = this.settings[ink]?.density;
    if (given !== undefined) return given;
    if (PROCESS_DENSITY[ink] !== undefined) return PROCESS_DENSITY[ink];
    if (alternate) {
      const luminance = Math.max(0.001, 0.2126 * alternate[0] + 0.7152 * alternate[1] + 0.0722 * alternate[2]);
      return -1.7 * Math.log10(luminance);
    }
    return 1;
  }

  opaque(ink: string): boolean {
    return this.settings[ink]?.type === 'Opaque';
  }
}

function inksOf(space: ColorSpaceInfo, comps: number[], table: InkTable): { inks: Map<string, number>; density: number } {
  const inks = new Map<string, number>();
  let density = 0;
  const add = (name: string, amount: number, alternate?: [number, number, number]): void => {
    if (amount <= 0 || table.ignored(name)) return;
    inks.set(name, amount);
    density += amount * table.density(name, alternate);
    if (table.opaque(name)) density += 1;
  };
  if (space.family === 'Separation' || space.family === 'DeviceN') {
    (space.colorants ?? []).forEach((name, i) => {
      if (name === 'None') return;
      if (name === 'All') {
        for (const p of PROCESS_INKS) add(p, comps[i] ?? 0);
        return;
      }
      const unit = new Array(space.components).fill(0);
      unit[i] = 1;
      add(name, comps[i] ?? 0, space.toRgb(unit));
    });
  } else {
    for (const p of PROCESS_INKS) add(p, inkAmount(space, comps, p));
  }
  return { inks, density };
}

/** Adds the traps a page needs, and marks the file as trapped. */
export function trapDocument(doc: PdfDocument, settings: TrapSettings, o: { pages?: number[]; inks?: Record<string, InkSetting> } = {}): TrapResult {
  const tree = pagesOf(doc);
  const pages = o.pages ?? tree.list().map((_, i) => i);
  const table = new InkTable(o.inks ?? {});
  const result: TrapResult = { pages: [], traps: 0 };
  for (const pageIndex of pages) {
    const traps = trapPage(doc, pageIndex, settings, table);
    result.pages.push({ page: pageIndex + 1, traps });
    result.traps += traps;
  }
  doc.info.set('Trapped', N('True'));
  return result;
}

function paintedOf(item: ContentItem, index: number, table: InkTable): Painted | null {
  const s = item.state;
  const opaque = (s.blendMode === 'Normal' || s.blendMode === 'Compatible') && !s.softMask && s.fillAlpha >= 1;
  if (item.kind === 'path') {
    const p = item as PathItem;
    if (p.fill && p.fillColor.pattern) return null;
    const loops = flatten(p.segments, s.ctm);
    if (!loops.length) return null;
    const color = p.fill ? p.fillColor : p.strokeColor;
    const { inks, density } = inksOf(color.space, color.comps, table);
    const reach = p.fill ? 0 : p.pageLineWidth / 2;
    return { item, index, loops, evenOdd: p.evenOdd, reach, box: p.fill ? p.bbox : grow(p.bbox, reach), inks, mixed: false, opaque, overprints: p.fill ? s.overprintFill : s.overprintStroke, density };
  }
  if (item.kind === 'text') {
    const t = item as TextRun;
    if (t.renderMode % 4 !== 0 || t.fill.pattern) return null;
    const { inks, density } = inksOf(t.fill.space, t.fill.comps, table);
    // Each glyph's box stands for it when asking what is where.
    const loops = t.glyphs.filter((g) => g.text.trim()).map((g) => rectLoop(g.rect));
    if (!loops.length) return null;
    return { item, index, loops, evenOdd: false, reach: 0, box: t.bbox, inks, mixed: false, opaque, overprints: s.overprintFill, density };
  }
  if (item.kind === 'image') {
    const im = item as ImageItem;
    if (im.isMask) return null;
    return { item, index, loops: [rectLoop(im.bbox)], evenOdd: false, reach: 0, box: im.bbox, inks: new Map(), mixed: true, opaque: opaque && !im.stream?.dict.has('SMask'), overprints: s.overprintFill, density: 0.8 };
  }
  const sh = item as ShadingItem;
  if (!sh.bbox) return null;
  return { item, index, loops: [rectLoop(sh.bbox)], evenOdd: false, reach: 0, box: sh.bbox, inks: new Map(), mixed: true, opaque, overprints: s.overprintFill, density: 0.8 };
}

const grow = (r: Rect, by: number): Rect => ({ x0: r.x0 - by, y0: r.y0 - by, x1: r.x1 + by, y1: r.y1 + by });
const touches = (a: Rect, b: Rect): boolean => a.x0 <= b.x1 && a.x1 >= b.x0 && a.y0 <= b.y1 && a.y1 >= b.y0;

/** Whether a slip of the plates would show the paper between two colors. */
function needsTrap(a: Painted, b: Painted, step: number): boolean {
  if (a.mixed || b.mixed) return true;
  let up = false;
  let down = false;
  for (const ink of new Set([...a.inks.keys(), ...b.inks.keys()])) {
    const d = (a.inks.get(ink) ?? 0) - (b.inks.get(ink) ?? 0);
    if (d >= step) up = true;
    if (-d >= step) down = true;
  }
  return up && down;
}

function pathOpsOf(item: PathItem): ContentOp[] {
  return item.scope.ops.slice(item.startOp, item.opIndex).filter((o) => ['m', 'l', 'c', 'v', 'y', 'h', 're'].includes(o.op));
}

function trapPage(doc: PdfDocument, pageIndex: number, settings: TrapSettings, table: InkTable): number {
  const page = pagesOf(doc).page(pageIndex).dict;
  const content = analyzePage(doc, page);
  const painted: Painted[] = [];
  content.items.forEach((item, index) => {
    const p = paintedOf(item, index, table);
    if (p) painted.push(p);
  });
  const rw = new PageRewriter(doc, page);
  const step = settings.stepLimit / 100;
  let traps = 0;
  // What goes after each object is gathered first, since a text object has to end before anything else can be drawn.
  const after = new Map<ContentScope, Map<number, ContentOp[]>>();
  const place = (scope: ContentScope, index: number, ops: ContentOp[]): void => {
    let m = after.get(scope);
    if (!m) {
      m = new Map();
      after.set(scope, m);
    }
    m.set(index, [...(m.get(index) ?? []), ...ops]);
  };

  for (let k = 1; k < painted.length; k++) {
    const top = painted[k];
    if (!top.opaque || top.overprints) continue;
    const width = Math.max(settings.defaultWidth, settings.blackWidth);
    const nearby = painted.slice(0, k).filter((b) => touches(grow(top.box, width), b.box));
    if (!nearby.length) continue;
    // Who is next to it, found by stepping just outside its edge.
    const neighbors = new Set<Painted>();
    for (const loop of top.loops) {
      const n = loop.length;
      const closed = top.reach === 0;
      for (let i = 0; i < (closed ? n : n - 1); i++) {
        const [ax, ay] = loop[i];
        const [bx, by] = loop[(i + 1) % n];
        const length = Math.hypot(bx - ax, by - ay);
        if (!length) continue;
        const samples = Math.min(60, Math.max(1, Math.ceil(length / 4)));
        const nx = (by - ay) / length;
        const ny = -(bx - ax) / length;
        for (let s = 0; s < samples; s++) {
          const t = (s + 0.5) / samples;
          const x = ax + (bx - ax) * t;
          const y = ay + (by - ay) * t;
          for (const side of [1, -1]) {
            const off = settings.defaultWidth / 2 + top.reach;
            const qx = x + nx * off * side;
            const qy = y + ny * off * side;
            if (top.reach === 0 && covers(top, qx, qy)) continue;
            for (let b = nearby.length - 1; b >= 0; b--) {
              if (covers(nearby[b], qx, qy)) {
                neighbors.add(nearby[b]);
                break;
              }
            }
          }
        }
      }
    }
    for (const under of neighbors) {
      if (!under.opaque) continue;
      if (!needsTrap(top, under, step)) continue;
      const ops = trapOps(doc, top, under, settings);
      if (!ops.length) continue;
      const at = top.item.kind === 'text' ? endOfText(top.item.scope.ops, top.item.opIndex) : top.item.opIndex;
      place(top.item.scope, at, ops);
      traps++;
    }
  }
  for (const [scope, list] of after) for (const [index, ops] of list) rw.insertAfter(scope, index, ops);
  rw.commit();
  return traps;
}

const endOfText = (ops: ContentOp[], from: number): number => {
  let i = from;
  while (i < ops.length && ops[i].op !== 'ET') i++;
  return i;
};

/** The state a trap is drawn in: overprinting, so that it adds its inks and takes none away. */
function trapState(doc: PdfDocument, res: PdfDict): string {
  let states = doc.dictOf(res.get('ExtGState'));
  if (!states) {
    states = new PdfDict();
    res.set('ExtGState', states);
  }
  if (!states.has('FolioTrap')) states.set('FolioTrap', new PdfDict({ Type: N('ExtGState'), OP: true, op: true, OPM: 1, ca: 1, CA: 1, BM: N('Normal'), SMask: N('None') }));
  return 'FolioTrap';
}

/** The inks a trap puts down: those the lighter color has more of. */
function colorOps(doc: PdfDocument, res: PdfDict, light: Painted, dark: Painted, reduction: number): ContentOp[][] {
  const process: number[] = [0, 0, 0, 0];
  const spots: Array<[string, number]> = [];
  for (const [ink, amount] of light.inks) {
    const d = (amount - (dark.inks.get(ink) ?? 0)) * reduction;
    if (d <= 0) continue;
    const at = PROCESS_INKS.indexOf(ink);
    if (at >= 0) process[at] = amount * reduction;
    else spots.push([ink, amount * reduction]);
  }
  const out: ContentOp[][] = [];
  if (process.some((v) => v > 0)) out.push([{ op: 'K', args: process }, { op: 'k', args: process }]);
  for (const [ink, amount] of spots) {
    let spaces = doc.dictOf(res.get('ColorSpace'));
    if (!spaces) {
      spaces = new PdfDict();
      res.set('ColorSpace', spaces);
    }
    const name = `FolioTrap_${ink.replace(/[^\w]/g, '_')}`;
    if (!spaces.has(name)) {
      const look = lookOf(light, ink);
      const fn = new PdfDict({ FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: look, N: 1 });
      spaces.set(name, [N('Separation'), N(ink), N('DeviceCMYK'), doc.alloc(fn)]);
    }
    out.push([{ op: 'CS', args: [N(name)] }, { op: 'cs', args: [N(name)] }, { op: 'SCN', args: [amount] }, { op: 'scn', args: [amount] }]);
  }
  return out;
}

function lookOf(owner: Painted, ink: string): number[] {
  const item = owner.item;
  const color = item.kind === 'path' ? ((item as PathItem).fill ? (item as PathItem).fillColor : (item as PathItem).strokeColor) : (item as TextRun).fill;
  const i = color?.space.colorants?.indexOf(ink) ?? -1;
  if (color && i >= 0) {
    const unit = new Array(color.space.components).fill(0);
    unit[i] = 1;
    const [r, g, b] = color.space.toRgb(unit);
    return rgbToCmyk(r, g, b);
  }
  return [0, 0, 0, 1];
}

const PAGE_TO_USER = (ctm: Matrix): Matrix => invert(ctm) ?? [1, 0, 0, 1, 0, 0];

function transformedPath(ops: ContentOp[], m: Matrix): ContentOp[] {
  const at = (x: number, y: number): number[] => apply(m, x, y);
  return ops.map((o) => {
    const a = o.args as number[];
    if (o.op === 'h') return o;
    if (o.op === 're') {
      // A rectangle may not stay one once transformed, so it goes corner by corner.
      return { op: 'folio-re', args: a };
    }
    const out: number[] = [];
    for (let i = 0; i + 1 < a.length; i += 2) out.push(...at(a[i], a[i + 1]));
    return { op: o.op, args: out };
  }).flatMap((o): ContentOp[] => {
    if (o.op !== 'folio-re') return [o];
    const [x, y, w, h] = o.args as number[];
    const corner = (u: number, v: number, op: string): ContentOp => ({ op, args: at(u, v) });
    return [corner(x, y, 'm'), corner(x + w, y, 'l'), corner(x + w, y + h, 'l'), corner(x, y + h, 'l'), { op: 'h', args: [] }];
  });
}

function outlineOps(p: Painted, space: Matrix): ContentOp[] {
  // Anything can be drawn in page coordinates, by undoing what the place it is drawn in has set up.
  const item = p.item;
  if (item.kind === 'path') {
    const ctm = item.state.ctm;
    const m = mul(ctm, space);
    return transformedPath(pathOpsOf(item as PathItem), m);
  }
  const out: ContentOp[] = [];
  for (const loop of p.loops) {
    loop.forEach(([x, y], i) => {
      const [u, v] = apply(space, x, y);
      out.push({ op: i ? 'l' : 'm', args: [u, v] });
    });
    out.push({ op: 'h', args: [] });
  }
  return out;
}

function trapOps(doc: PdfDocument, top: Painted, under: Painted, settings: TrapSettings): ContentOp[] {
  const res = top.item.scope.resources;
  const toUser = PAGE_TO_USER(top.item.state.ctm);
  const scaleOf = Math.sqrt(Math.abs(top.item.state.ctm[0] * top.item.state.ctm[3] - top.item.state.ctm[1] * top.item.state.ctm[2])) || 1;
  // The lighter color grows into the darker. With an image or a gradient the preset has the say.
  let topIsLight = top.density <= under.density;
  if (top.mixed || under.mixed) {
    if (settings.imageTrap === 'Spread') topIsLight = !top.mixed;
    else if (settings.imageTrap === 'Choke') topIsLight = !!top.mixed;
    else topIsLight = !top.mixed;
    // A picture has no one set of inks to grow with, so what grows is the other side, whichever way the preset leans.
    if (top.mixed && under.mixed) return [];
    if (top.mixed) topIsLight = false;
    if (under.mixed) topIsLight = true;
  }
  const light = topIsLight ? top : under;
  const dark = topIsLight ? under : top;
  const blackAmount = dark.inks.get('Black') ?? 0;
  const black = blackAmount * 100 >= settings.blackColorLimit || dark.density >= settings.blackDensityLimit;
  const width = (black ? settings.blackWidth : settings.defaultWidth) / scaleOf;
  const reduction = Math.max(0, Math.min(1, settings.trapColorReduction / 100));
  const colors = colorOps(doc, res, light, dark, reduction);
  if (!colors.length) return [];
  const clipOwner = topIsLight ? under : top;
  const join = { Miter: 0, Round: 1, Bevel: 2 }[settings.join];
  const gs = trapState(doc, res);
  const out: ContentOp[] = [];
  const line = top.reach > 0;
  for (const color of colors) {
    out.push({ op: 'q', args: [] }, { op: 'gs', args: [N(gs)] });
    // The clip is the side it grows into.
    // A line cannot clip by its own stroke, so a trap into a line lies under the whole of the line's width.
    if (clipOwner.reach === 0) {
      out.push(...outlineOps(clipOwner, toUser));
      out.push({ op: clipOwner.evenOdd ? 'W*' : 'W', args: [] }, { op: 'n', args: [] });
    }
    out.push({ op: 'w', args: [line ? (top.reach * 2) / scaleOf + (topIsLight ? 2 * width : 0) : 2 * width] }, { op: 'j', args: [join] }, { op: 'J', args: [settings.end === 'Overlap' ? 2 : 0] }, { op: 'd', args: [[], 0] }, ...color);
    out.push(...outlineOps(top, toUser));
    out.push({ op: 'S', args: [] }, { op: 'Q', args: [] });
  }
  return out;
}
