import type { PdfDocument } from '../document';
import { LoadedFont, loadFont } from '../fonts/loaded';
import { IDENTITY, Matrix, Rect, apply, mul, rectIntersection, transformRect } from '../geometry';
import { PdfDict, PdfName, PdfObject, PdfRef, PdfStream, PdfString, isArr, isDict, isName, isNum, isRef, isStream } from '../objects';
import { pagesOf } from '../pages';
import { ColorSpaceInfo, DEVICE_SPACES, RGB, initialColor, parseColorSpace } from './color';
import { ContentOp, parseContentStream } from './parser';

export interface PaintColor {
  space: ColorSpaceInfo;
  comps: number[];
  pattern?: string;
  rgb: RGB;
}

const paint = (space: ColorSpaceInfo, comps: number[], pattern?: string): PaintColor => ({ space, comps, pattern, rgb: space.toRgb(comps) });

export interface GraphicsState {
  ctm: Matrix;
  fill: PaintColor;
  stroke: PaintColor;
  lineWidth: number;
  lineCap: number;
  lineJoin: number;
  miterLimit: number;
  dash: { array: number[]; phase: number };
  fillAlpha: number;
  strokeAlpha: number;
  blendMode: string;
  softMask: boolean;
  overprintFill: boolean;
  overprintStroke: boolean;
  renderingIntent: string;
  clip: Rect | null;
  // Text state
  font: LoadedFont | null;
  fontKey: string | null;
  fontSize: number;
  charSpace: number;
  wordSpace: number;
  hScale: number;
  leading: number;
  rise: number;
  renderMode: number;
}

function initialState(ctm: Matrix): GraphicsState {
  return {
    ctm,
    fill: paint(DEVICE_SPACES.gray, [0]),
    stroke: paint(DEVICE_SPACES.gray, [0]),
    lineWidth: 1,
    lineCap: 0,
    lineJoin: 0,
    miterLimit: 10,
    dash: { array: [], phase: 0 },
    fillAlpha: 1,
    strokeAlpha: 1,
    blendMode: 'Normal',
    softMask: false,
    overprintFill: false,
    overprintStroke: false,
    renderingIntent: 'RelativeColorimetric',
    clip: null,
    font: null,
    fontKey: null,
    fontSize: 0,
    charSpace: 0,
    wordSpace: 0,
    hScale: 1,
    leading: 0,
    rise: 0,
    renderMode: 0,
  };
}

/** A content stream being interpreted: the page itself, or a form XObject nested inside it. */
export interface ContentScope {
  id: string;
  kind: 'page' | 'form' | 'pattern' | 'annotation';
  ops: ContentOp[];
  resources: PdfDict;
  /** The form's indirect reference, used to clone it for scoped edits. */
  ref?: PdfRef;
  stream?: PdfStream;
  parent?: ContentScope;
  /** Scope coordinates to page default user space. */
  toPage: Matrix;
  /** Operator index in the parent where this scope is invoked. */
  parentOp?: number;
}

export interface GlyphBox {
  code: number;
  text: string;
  rect: Rect;
  /** Pen origin in page space. */
  x: number;
  y: number;
  /** Advance along the baseline in page units. */
  adv: number;
  /** Index of the string operand inside the TJ array (0 for Tj). */
  stringIndex: number;
  byteOffset: number;
  byteLen: number;
  isSpace: boolean;
}

export interface TextRun {
  kind: 'text';
  scope: ContentScope;
  opIndex: number;
  text: string;
  glyphs: GlyphBox[];
  font: LoadedFont;
  fontKey: string;
  /** Font size in text space, and the size as rendered on the page. */
  fontSize: number;
  renderedSize: number;
  fill: PaintColor;
  stroke: PaintColor;
  renderMode: number;
  /** Text rendering matrix at the first glyph, including CTM. */
  trm: Matrix;
  /** Baseline direction, unit vector in page space. */
  dir: { x: number; y: number };
  bbox: Rect;
  state: GraphicsState;
  mcid?: number;
  tags: string[];
  oc?: string;
  artifact: boolean;
  alpha: number;
}

export interface ImageItem {
  kind: 'image';
  scope: ContentScope;
  opIndex: number;
  name: string | null;
  ref?: PdfRef;
  stream?: PdfStream;
  inline?: ContentOp['inline'];
  ctm: Matrix;
  bbox: Rect;
  pixelWidth: number;
  pixelHeight: number;
  effectivePpi: number;
  state: GraphicsState;
  mcid?: number;
  tags: string[];
  oc?: string;
  artifact: boolean;
  isMask: boolean;
}

export interface PathSegment {
  type: 'm' | 'l' | 'c' | 'h' | 're';
  pts: number[];
}

export interface PathItem {
  kind: 'path';
  scope: ContentScope;
  /** Indices of the construction operators plus the painting operator. */
  startOp: number;
  opIndex: number;
  segments: PathSegment[];
  bbox: Rect;
  fill: boolean;
  stroke: boolean;
  evenOdd: boolean;
  fillColor: PaintColor;
  strokeColor: PaintColor;
  lineWidth: number;
  /** Stroke width on the page, for hairline checks. */
  pageLineWidth: number;
  state: GraphicsState;
  mcid?: number;
  tags: string[];
  oc?: string;
  artifact: boolean;
  isClipOnly: boolean;
}

export interface ShadingItem {
  kind: 'shading';
  scope: ContentScope;
  opIndex: number;
  name: string;
  state: GraphicsState;
  bbox: Rect | null;
  /** The clip this paints through, when it was set by one path just before. */
  clipPath?: PathItem;
  oc?: string;
  artifact: boolean;
}

export interface FormEnter {
  scope: ContentScope;
  name: string;
  ref?: PdfRef;
  dict: PdfDict;
  bbox: Rect;
  opIndex: number;
  hasTransparencyGroup: boolean;
}

export type ContentItem = TextRun | ImageItem | PathItem | ShadingItem;

export interface ContentVisitor {
  text?(run: TextRun): void;
  image?(img: ImageItem): void;
  path?(p: PathItem): void;
  shading?(s: ShadingItem): void;
  /** Return false to skip the form's contents. */
  form?(f: FormEnter): boolean | void;
  gstate?(s: GraphicsState, scope: ContentScope, name: string, dict: PdfDict): void;
  operator?(op: ContentOp, index: number, scope: ContentScope, state: GraphicsState): void;
}

export interface InterpretOptions {
  maxFormDepth?: number;
  /** Stop descending into form XObjects. */
  skipForms?: boolean;
}

const EMPTY_RES = new PdfDict();

export class ContentInterpreter {
  private formStack = new Set<number>();
  private scopeCounter = 0;
  private fontCache = new Map<string, LoadedFont | null>();

  constructor(
    readonly doc: PdfDocument,
    readonly visitor: ContentVisitor,
    readonly opts: InterpretOptions = {},
  ) {}

  /** Interprets a page's content. Returns the root scope so edits can be written back. */
  runPage(page: PdfDict): ContentScope {
    const tree = pagesOf(this.doc);
    const bytes = tree.contentBytes(page);
    const res = this.doc.dictOf(tree.inherited(page, 'Resources')) ?? EMPTY_RES;
    const scope: ContentScope = { id: 'page', kind: 'page', ops: parseContentStream(bytes), resources: res, toPage: IDENTITY };
    this.exec(scope, initialState(IDENTITY), 0);
    return scope;
  }

  /** Interprets an annotation appearance or a pattern as if on a page. */
  runStream(stream: PdfStream, ctm: Matrix = IDENTITY, kind: ContentScope['kind'] = 'annotation'): ContentScope {
    const res = this.doc.dictOf(stream.dict.get('Resources')) ?? EMPTY_RES;
    const scope: ContentScope = { id: `s${this.scopeCounter++}`, kind, ops: parseContentStream(this.doc.streamData(stream)), resources: res, stream, toPage: ctm };
    this.exec(scope, initialState(ctm), 0);
    return scope;
  }

  private fontFor(res: PdfDict, name: string): LoadedFont | null {
    const fontDict = this.doc.dictOf(res.get('Font'));
    const obj = fontDict?.get(name);
    const key = isRef(obj) ? `r${obj.num}` : `${name}@${this.resId(res)}`;
    if (this.fontCache.has(key)) return this.fontCache.get(key)!;
    const f = obj !== undefined ? loadFont(this.doc, obj) : null;
    this.fontCache.set(key, f);
    return f;
  }

  private resIds = new WeakMap<PdfDict, number>();
  private resNext = 1;
  private resId(d: PdfDict): number {
    let id = this.resIds.get(d);
    if (!id) {
      id = this.resNext++;
      this.resIds.set(d, id);
    }
    return id;
  }

  private exec(scope: ContentScope, gs0: GraphicsState, depth: number): void {
    const { doc, visitor } = this;
    const res = scope.resources;
    let gs = gs0;
    const stack: GraphicsState[] = [];
    const push = (): void => {
      stack.push({ ...gs });
    };
    let tm: Matrix = IDENTITY;
    let tlm: Matrix = IDENTITY;
    // Path under construction, in user space at construction time.
    let segments: PathSegment[] = [];
    let curX = 0;
    let curY = 0;
    let pathStart = -1;
    let pendingClip: 'W' | 'W*' | null = null;
    const pathPts: Array<[number, number]> = [];
    const mcStack: Array<{ tag: string; mcid?: number; oc?: string; artifact: boolean }> = [];
    const mcInfo = (): { mcid?: number; tags: string[]; oc?: string; artifact: boolean } => {
      let mcid: number | undefined;
      let oc: string | undefined;
      let artifact = false;
      const tags: string[] = [];
      for (const m of mcStack) {
        tags.push(m.tag);
        if (m.mcid !== undefined) mcid = m.mcid;
        if (m.oc) oc = m.oc;
        if (m.artifact) artifact = true;
      }
      return { mcid, tags, oc, artifact };
    };

    const startPathOp = (i: number): void => {
      if (pathStart < 0) pathStart = i;
    };
    const addPt = (x: number, y: number): void => {
      const p = apply(gs.ctm, x, y);
      pathPts.push([p.x, p.y]);
    };
    const pathBBox = (): Rect => {
      if (!pathPts.length) return { x0: 0, y0: 0, x1: 0, y1: 0 };
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const [x, y] of pathPts) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
      return { x0, y0, x1, y1 };
    };
    const finishPath = (i: number, fill: boolean, stroke: boolean, evenOdd: boolean): void => {
      const box = pathBBox();
      if (pendingClip) {
        gs.clip = gs.clip ? (rectIntersection(gs.clip, box) ?? { x0: 0, y0: 0, x1: 0, y1: 0 }) : box;
        pendingClip = null;
      }
      if (visitor.path && pathStart >= 0) {
        const scaleLW = Math.sqrt(Math.abs(gs.ctm[0] * gs.ctm[3] - gs.ctm[1] * gs.ctm[2]));
        visitor.path({
          kind: 'path',
          scope,
          startOp: pathStart,
          opIndex: i,
          segments,
          bbox: box,
          fill,
          stroke,
          evenOdd,
          fillColor: gs.fill,
          strokeColor: gs.stroke,
          lineWidth: gs.lineWidth,
          pageLineWidth: gs.lineWidth * scaleLW,
          state: { ...gs },
          ...mcInfo(),
          isClipOnly: !fill && !stroke,
        });
      }
      segments = [];
      pathPts.length = 0;
      pathStart = -1;
    };
    const num = (o: PdfObject | undefined): number => (typeof o === 'number' ? o : 0);

    const showText = (o: ContentOp, i: number, items: Array<PdfString | number>): void => {
      const font = gs.font;
      if (!font) {
        // Without a font, positions cannot be computed; skip the text but keep going.
        return;
      }
      const glyphs: GlyphBox[] = [];
      let text = '';
      const fs = gs.fontSize;
      const th = gs.hScale;
      const vertical = font.vertical;
      const asc = (font.ascent || 800) / 1000;
      const desc = (font.descent || -200) / 1000;
      const unit = font.isType3 ? Math.abs(font.fontMatrix[0]) : 0.001;
      let trmStart: Matrix | null = null;
      let stringIndex = -1;
      for (const item of items) {
        if (typeof item === 'number') {
          if (vertical) tm = mul([1, 0, 0, 1, 0, (-item / 1000) * fs], tm);
          else tm = mul([1, 0, 0, 1, (-item / 1000) * fs * th, 0], tm);
          continue;
        }
        stringIndex++;
        const decoded = font.decode(item.bytes);
        let byteOffset = 0;
        for (const g of decoded) {
          const trm = mul(mul([fs * th, 0, 0, fs, 0, gs.rise], tm), gs.ctm);
          if (!trmStart) trmStart = trm;
          const w0 = g.width * unit;
          const adv = vertical
            ? 0
            : (w0 * fs + gs.charSpace + (g.isSpace ? gs.wordSpace : 0)) * th;
          const vAdv = vertical ? -fs + gs.charSpace + (g.isSpace ? gs.wordSpace : 0) : 0;
          const a = apply(trm, 0, desc);
          const b = apply(trm, w0, desc);
          const c = apply(trm, 0, asc);
          const d = apply(trm, w0, asc);
          const rect: Rect = {
            x0: Math.min(a.x, b.x, c.x, d.x),
            y0: Math.min(a.y, b.y, c.y, d.y),
            x1: Math.max(a.x, b.x, c.x, d.x),
            y1: Math.max(a.y, b.y, c.y, d.y),
          };
          glyphs.push({
            code: g.code,
            text: g.unicode,
            rect,
            x: trm[4],
            y: trm[5],
            adv: Math.hypot(b.x - a.x, b.y - a.y),
            stringIndex,
            byteOffset,
            byteLen: g.byteLen,
            isSpace: g.isSpace || g.unicode === ' ',
          });
          text += g.unicode;
          byteOffset += g.byteLen;
          tm = vertical ? mul([1, 0, 0, 1, 0, vAdv], tm) : mul([1, 0, 0, 1, adv, 0], tm);
        }
      }
      if (!glyphs.length || !trmStart) return;
      if (visitor.text) {
        let x0 = Infinity;
        let y0 = Infinity;
        let x1 = -Infinity;
        let y1 = -Infinity;
        for (const g of glyphs) {
          if (g.rect.x0 < x0) x0 = g.rect.x0;
          if (g.rect.y0 < y0) y0 = g.rect.y0;
          if (g.rect.x1 > x1) x1 = g.rect.x1;
          if (g.rect.y1 > y1) y1 = g.rect.y1;
        }
        const dl = Math.hypot(trmStart[0], trmStart[1]) || 1;
        visitor.text({
          kind: 'text',
          scope,
          opIndex: i,
          text,
          glyphs,
          font,
          fontKey: gs.fontKey ?? '',
          fontSize: fs,
          renderedSize: Math.hypot(trmStart[2], trmStart[3]),
          fill: gs.fill,
          stroke: gs.stroke,
          renderMode: gs.renderMode,
          trm: trmStart,
          dir: { x: trmStart[0] / dl, y: trmStart[1] / dl },
          bbox: { x0, y0, x1, y1 },
          state: { ...gs },
          ...mcInfo(),
          alpha: gs.fillAlpha,
        });
      }
    };

    const setColorSpace = (isFill: boolean, o: PdfObject | undefined): void => {
      const cs = parseColorSpace(doc, o, res);
      const c = paint(cs, initialColor(cs));
      if (isFill) gs.fill = c;
      else gs.stroke = c;
    };
    const setColor = (isFill: boolean, args: PdfObject[]): void => {
      const cur = isFill ? gs.fill : gs.stroke;
      const comps = args.filter(isNum);
      const patName = args.find((a) => isName(a)) as PdfName | undefined;
      const updated: PaintColor = patName
        ? { space: cur.space, comps, pattern: patName.name, rgb: cur.space.base ? cur.space.base.toRgb(comps) : [0.5, 0.5, 0.5] }
        : paint(cur.space, comps);
      if (isFill) gs.fill = updated;
      else gs.stroke = updated;
    };

    const ops = scope.ops;
    for (let i = 0; i < ops.length; i++) {
      const o = ops[i];
      const a = o.args;
      visitor.operator?.(o, i, scope, gs);
      switch (o.op) {
        case 'q':
          push();
          break;
        case 'Q':
          if (stack.length) gs = stack.pop()!;
          break;
        case 'cm':
          if (a.length >= 6) gs.ctm = mul(a.slice(0, 6).map(num) as Matrix, gs.ctm);
          break;
        case 'w':
          gs.lineWidth = num(a[0]);
          break;
        case 'J':
          gs.lineCap = num(a[0]);
          break;
        case 'j':
          gs.lineJoin = num(a[0]);
          break;
        case 'M':
          gs.miterLimit = num(a[0]);
          break;
        case 'd':
          gs.dash = { array: isArr(a[0]) ? (a[0] as number[]).filter(isNum) : [], phase: num(a[1]) };
          break;
        case 'ri':
          if (isName(a[0])) gs.renderingIntent = a[0].name;
          break;
        case 'gs': {
          if (!isName(a[0])) break;
          const name = a[0].name;
          const egs = doc.dictOf(doc.dictOf(res.get('ExtGState'))?.get(name));
          if (!egs) break;
          for (const [k, v0] of egs.map) {
            const v = doc.resolve(v0);
            switch (k) {
              case 'LW':
                gs.lineWidth = num(v);
                break;
              case 'LC':
                gs.lineCap = num(v);
                break;
              case 'LJ':
                gs.lineJoin = num(v);
                break;
              case 'ML':
                gs.miterLimit = num(v);
                break;
              case 'D':
                if (isArr(v) && isArr(doc.resolve(v[0]))) {
                  gs.dash = { array: (doc.resolve(v[0]) as PdfObject[]).filter(isNum) as number[], phase: num(doc.resolve(v[1])) };
                }
                break;
              case 'Font':
                if (isArr(v)) {
                  const f = loadFont(doc, v[0]);
                  if (f) {
                    gs.font = f;
                    gs.fontSize = num(doc.resolve(v[1]));
                    gs.fontKey = null;
                  }
                }
                break;
              case 'CA':
                gs.strokeAlpha = num(v);
                break;
              case 'ca':
                gs.fillAlpha = num(v);
                break;
              case 'BM':
                gs.blendMode = isName(v) ? v.name : isArr(v) && isName(doc.resolve(v[0])) ? (doc.resolve(v[0]) as PdfName).name : 'Normal';
                // The older name for the same thing.
                if (gs.blendMode === 'Compatible') gs.blendMode = 'Normal';
                break;
              case 'SMask':
                gs.softMask = !isName(v, 'None');
                break;
              case 'OP':
                gs.overprintStroke = v === true;
                gs.overprintFill = v === true && !egs.has('op') ? true : gs.overprintFill;
                break;
              case 'op':
                gs.overprintFill = v === true;
                break;
            }
          }
          visitor.gstate?.(gs, scope, name, egs);
          break;
        }
        // Path construction
        case 'm':
          startPathOp(i);
          curX = num(a[0]);
          curY = num(a[1]);
          segments.push({ type: 'm', pts: [curX, curY] });
          addPt(curX, curY);
          break;
        case 'l':
          startPathOp(i);
          curX = num(a[0]);
          curY = num(a[1]);
          segments.push({ type: 'l', pts: [curX, curY] });
          addPt(curX, curY);
          break;
        case 'c': {
          startPathOp(i);
          const p = a.map(num);
          segments.push({ type: 'c', pts: p });
          addPt(p[0], p[1]);
          addPt(p[2], p[3]);
          addPt(p[4], p[5]);
          curX = p[4];
          curY = p[5];
          break;
        }
        case 'v': {
          startPathOp(i);
          const p = a.map(num);
          segments.push({ type: 'c', pts: [curX, curY, p[0], p[1], p[2], p[3]] });
          addPt(p[0], p[1]);
          addPt(p[2], p[3]);
          curX = p[2];
          curY = p[3];
          break;
        }
        case 'y': {
          startPathOp(i);
          const p = a.map(num);
          segments.push({ type: 'c', pts: [p[0], p[1], p[2], p[3], p[2], p[3]] });
          addPt(p[0], p[1]);
          addPt(p[2], p[3]);
          curX = p[2];
          curY = p[3];
          break;
        }
        case 'h':
          startPathOp(i);
          segments.push({ type: 'h', pts: [] });
          break;
        case 're': {
          startPathOp(i);
          const [x, y, w, h] = a.map(num);
          segments.push({ type: 're', pts: [x, y, w, h] });
          addPt(x, y);
          addPt(x + w, y);
          addPt(x, y + h);
          addPt(x + w, y + h);
          curX = x;
          curY = y;
          break;
        }
        // Path painting
        case 'S':
          finishPath(i, false, true, false);
          break;
        case 's':
          segments.push({ type: 'h', pts: [] });
          finishPath(i, false, true, false);
          break;
        case 'f':
        case 'F':
          finishPath(i, true, false, false);
          break;
        case 'f*':
          finishPath(i, true, false, true);
          break;
        case 'B':
          finishPath(i, true, true, false);
          break;
        case 'B*':
          finishPath(i, true, true, true);
          break;
        case 'b':
          segments.push({ type: 'h', pts: [] });
          finishPath(i, true, true, false);
          break;
        case 'b*':
          segments.push({ type: 'h', pts: [] });
          finishPath(i, true, true, true);
          break;
        case 'n':
          finishPath(i, false, false, false);
          break;
        case 'W':
          pendingClip = 'W';
          break;
        case 'W*':
          pendingClip = 'W*';
          break;
        // Color
        case 'g':
          gs.fill = paint(DEVICE_SPACES.gray, [num(a[0])]);
          break;
        case 'G':
          gs.stroke = paint(DEVICE_SPACES.gray, [num(a[0])]);
          break;
        case 'rg':
          gs.fill = paint(DEVICE_SPACES.rgb, a.map(num));
          break;
        case 'RG':
          gs.stroke = paint(DEVICE_SPACES.rgb, a.map(num));
          break;
        case 'k':
          gs.fill = paint(DEVICE_SPACES.cmyk, a.map(num));
          break;
        case 'K':
          gs.stroke = paint(DEVICE_SPACES.cmyk, a.map(num));
          break;
        case 'cs':
          setColorSpace(true, a[0]);
          break;
        case 'CS':
          setColorSpace(false, a[0]);
          break;
        case 'sc':
        case 'scn':
          setColor(true, a);
          break;
        case 'SC':
        case 'SCN':
          setColor(false, a);
          break;
        // Text objects
        case 'BT':
          tm = IDENTITY;
          tlm = IDENTITY;
          break;
        case 'ET':
          break;
        case 'Tc':
          gs.charSpace = num(a[0]);
          break;
        case 'Tw':
          gs.wordSpace = num(a[0]);
          break;
        case 'Tz':
          gs.hScale = num(a[0]) / 100;
          break;
        case 'TL':
          gs.leading = num(a[0]);
          break;
        case 'Ts':
          gs.rise = num(a[0]);
          break;
        case 'Tr':
          gs.renderMode = num(a[0]);
          break;
        case 'Tf':
          if (isName(a[0])) {
            gs.fontKey = a[0].name;
            gs.font = this.fontFor(res, a[0].name);
          }
          gs.fontSize = num(a[1]);
          break;
        case 'Td':
          tlm = mul([1, 0, 0, 1, num(a[0]), num(a[1])], tlm);
          tm = tlm;
          break;
        case 'TD':
          gs.leading = -num(a[1]);
          tlm = mul([1, 0, 0, 1, num(a[0]), num(a[1])], tlm);
          tm = tlm;
          break;
        case 'Tm':
          if (a.length >= 6) {
            tlm = a.slice(0, 6).map(num) as Matrix;
            tm = tlm;
          }
          break;
        case 'T*':
          tlm = mul([1, 0, 0, 1, 0, -gs.leading], tlm);
          tm = tlm;
          break;
        case 'Tj':
          if (a[0] instanceof PdfString) showText(o, i, [a[0]]);
          break;
        case 'TJ':
          if (isArr(a[0])) showText(o, i, a[0].filter((x) => x instanceof PdfString || typeof x === 'number') as Array<PdfString | number>);
          break;
        case "'":
          tlm = mul([1, 0, 0, 1, 0, -gs.leading], tlm);
          tm = tlm;
          if (a[0] instanceof PdfString) showText(o, i, [a[0]]);
          break;
        case '"':
          gs.wordSpace = num(a[0]);
          gs.charSpace = num(a[1]);
          tlm = mul([1, 0, 0, 1, 0, -gs.leading], tlm);
          tm = tlm;
          if (a[2] instanceof PdfString) showText(o, i, [a[2]]);
          break;
        // Marked content
        case 'BMC':
          mcStack.push({ tag: isName(a[0]) ? a[0].name : '', artifact: isName(a[0], 'Artifact') });
          break;
        case 'BDC': {
          const tag = isName(a[0]) ? a[0].name : '';
          let props: PdfDict | undefined;
          if (isDict(a[1])) props = a[1];
          else if (isName(a[1])) props = doc.dictOf(doc.dictOf(res.get('Properties'))?.get(a[1].name));
          const mcid = props ? doc.numberOf(props.get('MCID')) : undefined;
          let oc: string | undefined;
          if (tag === 'OC' && isName(a[1])) oc = a[1].name;
          mcStack.push({ tag, mcid, oc, artifact: tag === 'Artifact' });
          break;
        }
        case 'EMC':
          mcStack.pop();
          break;
        // XObjects, images, shadings
        case 'Do': {
          if (!isName(a[0])) break;
          const name = a[0].name;
          const xoRef = doc.dictOf(res.get('XObject'))?.get(name);
          const xo = doc.resolve(xoRef);
          if (!isStream(xo)) break;
          const subtype = doc.nameOf(xo.dict.get('Subtype'));
          if (subtype === 'Image') {
            if (visitor.image) {
              const w = doc.numberOf(xo.dict.get('Width'), 1);
              const h = doc.numberOf(xo.dict.get('Height'), 1);
              visitor.image({
                kind: 'image',
                scope,
                opIndex: i,
                name,
                ref: isRef(xoRef) ? xoRef : undefined,
                stream: xo,
                ctm: gs.ctm,
                bbox: transformRect(gs.ctm, { x0: 0, y0: 0, x1: 1, y1: 1 }),
                pixelWidth: w,
                pixelHeight: h,
                effectivePpi: ppiOf(gs.ctm, w, h),
                state: { ...gs },
                ...mcInfo(),
                isMask: doc.resolve(xo.dict.get('ImageMask')) === true,
              });
            }
          } else if (subtype === 'Form' || !subtype) {
            this.enterForm(xo, isRef(xoRef) ? xoRef : undefined, name, gs, scope, i, depth);
          }
          break;
        }
        case 'BI': {
          if (visitor.image && o.inline) {
            const d = o.inline.dict;
            const w = doc.numberOf(d.get('Width'), 1);
            const h = doc.numberOf(d.get('Height'), 1);
            visitor.image({
              kind: 'image',
              scope,
              opIndex: i,
              name: null,
              inline: o.inline,
              ctm: gs.ctm,
              bbox: transformRect(gs.ctm, { x0: 0, y0: 0, x1: 1, y1: 1 }),
              pixelWidth: w,
              pixelHeight: h,
              effectivePpi: ppiOf(gs.ctm, w, h),
              state: { ...gs },
              ...mcInfo(),
              isMask: d.get('ImageMask') === true,
            });
          }
          break;
        }
        case 'sh':
          if (visitor.shading && isName(a[0])) {
            visitor.shading({ kind: 'shading', scope, opIndex: i, name: a[0].name, state: { ...gs }, bbox: gs.clip, ...{ oc: mcInfo().oc, artifact: mcInfo().artifact } });
          }
          break;
      }
    }
  }

  private enterForm(xo: PdfStream, ref: PdfRef | undefined, name: string, gs: GraphicsState, parent: ContentScope, opIndex: number, depth: number): void {
    const { doc } = this;
    const limit = this.opts.maxFormDepth ?? 24;
    if (depth >= limit) return;
    if (ref) {
      if (this.formStack.has(ref.num)) return;
      this.formStack.add(ref.num);
    }
    try {
      const m = doc.arrayOf(xo.dict.get('Matrix'))?.map((x) => doc.numberOf(x, 0)) as Matrix | undefined;
      const formMatrix: Matrix = m && m.length === 6 ? m : IDENTITY;
      const ctm = mul(formMatrix, gs.ctm);
      const b = doc.arrayOf(xo.dict.get('BBox'))?.map((x) => doc.numberOf(x, 0));
      const bbox: Rect = b && b.length === 4 ? transformRect(ctm, { x0: b[0], y0: b[1], x1: b[2], y1: b[3] }) : { x0: 0, y0: 0, x1: 0, y1: 0 };
      const enter = this.visitor.form?.({
        scope: parent,
        name,
        ref,
        dict: xo.dict,
        bbox,
        opIndex,
        hasTransparencyGroup: !!doc.dictOf(xo.dict.get('Group')),
      });
      if (enter === false || this.opts.skipForms) return;
      const formRes = doc.dictOf(xo.dict.get('Resources')) ?? parent.resources;
      const scope: ContentScope = {
        id: ref ? `f${ref.num}` : `f${this.scopeCounter++}`,
        kind: 'form',
        ops: parseContentStream(doc.streamData(xo)),
        resources: formRes,
        ref,
        stream: xo,
        parent,
        toPage: ctm,
        parentOp: opIndex,
      };
      const inner: GraphicsState = { ...gs, ctm, clip: gs.clip ? (rectIntersection(gs.clip, bbox) ?? bbox) : bbox };
      this.exec(scope, inner, depth + 1);
    } finally {
      if (ref) this.formStack.delete(ref.num);
    }
  }
}

function ppiOf(ctm: Matrix, w: number, h: number): number {
  const wIn = Math.hypot(ctm[0], ctm[1]) / 72;
  const hIn = Math.hypot(ctm[2], ctm[3]) / 72;
  if (wIn === 0 || hIn === 0) return 0;
  return Math.min(w / wIn, h / hIn);
}

export interface PageContent {
  items: ContentItem[];
  texts: TextRun[];
  images: ImageItem[];
  paths: PathItem[];
  root: ContentScope;
  forms: FormEnter[];
}

/** Collects everything painted on a page, in paint order. */
export function analyzePage(doc: PdfDocument, page: PdfDict): PageContent {
  const items: ContentItem[] = [];
  const texts: TextRun[] = [];
  const images: ImageItem[] = [];
  const paths: PathItem[] = [];
  const forms: FormEnter[] = [];
  let lastClip: PathItem | undefined;
  const it = new ContentInterpreter(doc, {
    text(r) {
      items.push(r);
      texts.push(r);
    },
    image(i) {
      items.push(i);
      images.push(i);
    },
    path(p) {
      if (p.isClipOnly) lastClip = p;
      else {
        items.push(p);
        paths.push(p);
      }
    },
    shading(s) {
      const c = lastClip?.state.clip;
      if (lastClip && c && s.bbox && c.x0 === s.bbox.x0 && c.y0 === s.bbox.y0 && c.x1 === s.bbox.x1 && c.y1 === s.bbox.y1) s.clipPath = lastClip;
      items.push(s);
    },
    form(f) {
      forms.push(f);
    },
  });
  const root = it.runPage(page);
  return { items, texts, images, paths, root, forms };
}

