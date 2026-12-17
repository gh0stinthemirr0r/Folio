// Flattening transparency while keeping what can be kept. An object that lies over nothing turns into the solid color it
// shows as. Where transparent things overlap, a small picture of just that area takes their place, in the inks of the page.
// Everything else stays as paths and text, and transparent text stays findable though it no longer draws.
import type { PdfDocument } from '../document';
import { ContentItem, ImageItem, PageContent, PathItem, TextRun, analyzePage, ContentScope } from '../content/interpreter';
import { ContentOp, parseContentStream, serializeContent } from '../content/parser';
import { ColorSpaceInfo, parseColorSpace, rgbToCmyk } from '../content/color';
import { deflate } from '../filters';
import { Matrix, Rect, invert, mul, rectsIntersect, rectUnion, rectIntersection } from '../geometry';
import { N, PdfDict, PdfObject, PdfRef, PdfStream, isName, isStream } from '../objects';
import { pagesOf } from '../pages';
import { PageRewriter } from '../edit/rewrite';

export interface FlattenCluster {
  /** The area the picture covers. */
  rect: Rect;
  items: ContentItem[];
  /** The operator of the page after which the picture goes. */
  cut: number;
}

export interface FlattenPlan {
  pageIndex: number;
  /** Lying over nothing, these become solid colors. */
  solid: PathItem[];
  /** Clipped away to nothing, these simply go. */
  unseen: ContentItem[];
  clusters: FlattenCluster[];
  /** Whether the page prints in CMYK or spot inks, so that its pictures should too. */
  printColors: boolean;
}

const isNormal = (mode: string): boolean => mode === 'Normal' || mode === 'Compatible';

function isTransparent(item: ContentItem): boolean {
  const s = item.state;
  const shared = !isNormal(s.blendMode) || s.softMask;
  if (item.kind === 'text') {
    const base = (item as TextRun).renderMode % 4;
    if (base === 3) return false;
    return shared || ((base === 0 || base === 2) && s.fillAlpha < 1) || ((base === 1 || base === 2) && s.strokeAlpha < 1);
  }
  if (item.kind === 'path') {
    const p = item as PathItem;
    return shared || (p.fill && s.fillAlpha < 1) || (p.stroke && s.strokeAlpha < 1);
  }
  if (item.kind === 'image') {
    const image = item as ImageItem;
    return shared || s.fillAlpha < 1 || !!image.stream?.dict.has('SMask');
  }
  return shared || s.fillAlpha < 1;
}

const areaOf = (item: ContentItem): Rect | null => {
  const box = item.kind === 'shading' ? item.bbox : (item as { bbox: Rect }).bbox;
  if (!box) return null;
  const clip = item.state.clip;
  return clip ? rectIntersection(box, clip) : box;
};

const isPrintSpace = (s: ColorSpaceInfo): boolean => s.family === 'DeviceCMYK' || s.family === 'Separation' || s.family === 'DeviceN' || (s.family === 'ICCBased' && s.components === 4) || (s.family === 'Indexed' && !!s.base && isPrintSpace(s.base));

function usesPrintColors(content: PageContent, doc: PdfDocument): boolean {
  for (const t of content.texts) if (isPrintSpace(t.fill.space) || isPrintSpace(t.stroke.space)) return true;
  for (const p of content.paths) if ((p.fill && isPrintSpace(p.fillColor.space)) || (p.stroke && isPrintSpace(p.strokeColor.space))) return true;
  for (const im of content.images) {
    const v = im.stream?.dict.get('ColorSpace');
    if (v !== undefined && isPrintSpace(parseColorSpace(doc, v, im.scope.resources))) return true;
  }
  return false;
}

/** Works out what a page's flattening takes. A page with no transparency has an empty plan. */
export function planFlatten(doc: PdfDocument, pageIndex: number): FlattenPlan {
  const page = pagesOf(doc).page(pageIndex).dict;
  const content = analyzePage(doc, page);
  const plan: FlattenPlan = { pageIndex, solid: [], unseen: [], clusters: [], printColors: usesPrintColors(content, doc) };
  const root = content.root;
  const rootOp = (item: ContentItem): number => {
    let op = item.opIndex;
    let scope: ContentScope = item.scope;
    while (scope.parent) {
      op = scope.parentOp ?? op;
      scope = scope.parent;
    }
    return op;
  };
  // Transparent things that touch go together.
  const groups: Array<{ rect: Rect; items: ContentItem[] }> = [];
  for (const item of content.items) {
    if (!isTransparent(item)) continue;
    const area = areaOf(item);
    if (!area || area.x1 <= area.x0 || area.y1 <= area.y0) {
      plan.unseen.push(item);
      continue;
    }
    let rect = area;
    const items = [item];
    for (let i = groups.length - 1; i >= 0; i--) {
      if (rectsIntersect(groups[i].rect, rect)) {
        rect = rectUnion(groups[i].rect, rect);
        items.unshift(...groups[i].items);
        groups.splice(i, 1);
      }
    }
    groups.push({ rect, items });
  }
  // Joining two can bring them up against a third.
  for (let changed = true; changed; ) {
    changed = false;
    outer: for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        if (rectsIntersect(groups[i].rect, groups[j].rect)) {
          groups[i] = { rect: rectUnion(groups[i].rect, groups[j].rect), items: [...groups[i].items, ...groups[j].items] };
          groups.splice(j, 1);
          changed = true;
          break outer;
        }
      }
    }
  }
  const order = new Map(content.items.map((it, i) => [it, i]));
  for (const group of groups) {
    const [only] = group.items;
    if (group.items.length === 1 && only.kind === 'path' && canTurnSolid(only as PathItem, content.items.slice(0, order.get(only) ?? 0), group.rect)) {
      plan.solid.push(only as PathItem);
      continue;
    }
    // The picture goes where nothing is open, after the last of them.
    const last = Math.max(...group.items.map(rootOp));
    plan.clusters.push({ rect: group.rect, items: group.items, cut: placeAfter(root.ops, last) });
  }
  return plan;
}

function canTurnSolid(path: PathItem, before: ContentItem[], rect: Rect): boolean {
  const s = path.state;
  if (s.softMask || path.stroke || !path.fill || path.fillColor.pattern) return false;
  if (!['Normal', 'Compatible', 'Multiply', 'Darken'].includes(s.blendMode)) return false;
  for (const other of before) {
    const area = areaOf(other);
    if (area && rectsIntersect(area, rect)) return false;
  }
  return true;
}

/** The first operator at or after one where no q, text object or marked content opened since is still open at the top. */
function placeAfter(ops: ContentOp[], from: number): number {
  let depth = 0;
  let inText = false;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i].op;
    if (op === 'q') depth++;
    else if (op === 'Q') depth--;
    else if (op === 'BT') inText = true;
    else if (op === 'ET') inText = false;
    if (i >= from && depth <= 0 && !inText) return i;
  }
  return ops.length - 1;
}

/** The transform and open marks at the end of a page's operators, up to one of them. */
function stateAt(ops: ContentOp[], upTo: number): { ctm: Matrix; marks: number } {
  let ctm: Matrix = [1, 0, 0, 1, 0, 0];
  const stack: Matrix[] = [];
  let marks = 0;
  for (let i = 0; i <= upTo && i < ops.length; i++) {
    const o = ops[i];
    if (o.op === 'q') stack.push(ctm);
    else if (o.op === 'Q') ctm = stack.pop() ?? ctm;
    else if (o.op === 'cm') ctm = mul(o.args as unknown as Matrix, ctm);
    else if (o.op === 'BDC' || o.op === 'BMC') marks++;
    else if (o.op === 'EMC') marks--;
  }
  return { ctm, marks };
}

/** Adds a page showing a page as it stands after one of its operators, for a renderer to draw. It is upright and just its crop. */
export function addCutPage(doc: PdfDocument, pageIndex: number, cut: number): number {
  const tree = pagesOf(doc);
  const page = tree.page(pageIndex).dict;
  const ops = parseContentStream(tree.contentBytes(page));
  const { marks } = stateAt(ops, cut);
  const crop = tree.cropBox(page);
  const made = tree.addPage([crop.x1 - crop.x0, crop.y1 - crop.y0]);
  made.dict.set('MediaBox', [crop.x0, crop.y0, crop.x1, crop.y1]);
  made.dict.set('CropBox', [crop.x0, crop.y0, crop.x1, crop.y1]);
  made.dict.set('Rotate', 0);
  const resources = tree.inherited(page, 'Resources');
  if (resources !== undefined) made.dict.set('Resources', resources);
  const group = page.get('Group');
  if (group !== undefined) made.dict.set('Group', group);
  const part = ops.slice(0, cut + 1);
  for (let i = 0; i < marks; i++) part.push({ op: 'EMC', args: [] });
  tree.setContentBytes(made.dict, serializeContent(part));
  return tree.count - 1;
}

function opaqueState(doc: PdfDocument, res: PdfDict): string {
  let states = doc.dictOf(res.get('ExtGState'));
  if (!states) {
    states = new PdfDict();
    res.set('ExtGState', states);
  }
  if (!states.has('FolioOpaque')) states.set('FolioOpaque', new PdfDict({ Type: N('ExtGState'), ca: 1, CA: 1, BM: N('Normal'), SMask: N('None') }));
  return 'FolioOpaque';
}

function solidColor(path: PathItem): ContentOp {
  const { fillColor: c, state } = path;
  const a = state.fillAlpha;
  const family = c.space.family;
  if (family === 'DeviceCMYK' || (family === 'ICCBased' && c.space.components === 4)) return { op: 'k', args: c.comps.map((v) => v * a) };
  if (family === 'DeviceGray' || family === 'CalGray' || (family === 'ICCBased' && c.space.components === 1)) return { op: 'g', args: [1 - a * (1 - (c.comps[0] ?? 0))] };
  if (family === 'Separation' || family === 'DeviceN') return { op: 'scn', args: c.comps.map((v) => v * a) };
  const rgb = c.rgb;
  return { op: 'rg', args: rgb.map((v) => 1 - a * (1 - v)) };
}

export interface FlattenTile {
  image: PdfRef;
  /** Where the picture goes, on its pixel edges. */
  rect: Rect;
}

/** Carries out a plan, with a picture for each cluster of it. */
export function applyFlatten(doc: PdfDocument, plan: FlattenPlan, tiles: FlattenTile[]): void {
  const tree = pagesOf(doc);
  const page = tree.page(plan.pageIndex).dict;
  const content = analyzePage(doc, page);
  const rw = new PageRewriter(doc, page);
  // The plan was made from an analysis of its own, so things are found again by where they are.
  const same = (a: ContentItem, b: ContentItem): boolean => a.kind === b.kind && a.opIndex === b.opIndex && a.scope.id === b.scope.id && a.scope.parentOp === b.scope.parentOp;
  const here = (item: ContentItem): ContentItem => content.items.find((x) => same(x, item)) ?? item;
  for (const planned of plan.solid) {
    const path = here(planned) as PathItem;
    const ops = path.scope.ops;
    const gs = opaqueState(doc, path.scope.resources);
    // A tint of a named color space keeps the space that is already set.
    rw.replaceOp(path.scope, path.startOp, [{ op: 'q', args: [] }, { op: 'gs', args: [N(gs)] }, solidColor(path), ops[path.startOp]]);
    rw.replaceOp(path.scope, path.opIndex, [ops[path.opIndex], { op: 'Q', args: [] }]);
  }
  const root = content.root;
  const takeAway = (planned: ContentItem): void => {
    const item = here(planned);
    const ops = item.scope.ops;
    if (item.kind === 'path') rw.replaceOp(item.scope, item.opIndex, [{ op: 'n', args: [] }]);
    else if (item.kind === 'text') {
      const run = item as TextRun;
      rw.replaceOp(run.scope, run.opIndex, [{ op: 'Tr', args: [3] }, ops[run.opIndex], { op: 'Tr', args: [run.renderMode] }]);
    } else rw.removeOp(item.scope, item.opIndex);
  };
  for (const planned of plan.unseen) takeAway(planned);
  plan.clusters.forEach((cluster, n) => {
    for (const planned of cluster.items) takeAway(planned);
    const tile = tiles[n];
    if (!tile) return;
    const name = `FolioFlat${tree.count}_${n}_${plan.pageIndex}`;
    let xobjects = doc.dictOf(root.resources.get('XObject'));
    if (!xobjects) {
      xobjects = new PdfDict();
      root.resources.set('XObject', xobjects);
    }
    xobjects.set(name, tile.image);
    const gs = opaqueState(doc, root.resources);
    const { ctm } = stateAt(root.ops, cluster.cut);
    const inverse = invert(ctm) ?? [1, 0, 0, 1, 0, 0];
    const r = tile.rect;
    rw.insertAfter(root, cluster.cut, [
      { op: 'q', args: [] },
      { op: 'cm', args: [...inverse] },
      { op: 'gs', args: [N(gs)] },
      { op: 'cm', args: [r.x1 - r.x0, 0, 0, r.y1 - r.y0, r.x0, r.y0] },
      { op: 'Do', args: [N(name)] },
      { op: 'Q', args: [] },
    ]);
  });
  rw.commit();
  page.delete('Group');
}

/**
 * Once every page is flattened nothing drawn depends on transparency, but the settings for it can still lie in the
 * resources of pages and forms, where a standard that forbids them finds them. What is inside patterns and Type 3 fonts
 * was not part of any plan and may still be showing, so those keep theirs, on their own copy where a state is shared.
 */
export function clearTransparencySettings(doc: PdfDocument): void {
  const tree = pagesOf(doc);
  const drawnFrom = new Map<PdfDict, Set<string>>();
  const seen = new Set<PdfStream>();
  const visit = (res: PdfDict | undefined, content: () => Uint8Array): void => {
    if (!res) return;
    const drawn = drawnFrom.get(res) ?? new Set<string>();
    drawnFrom.set(res, drawn);
    try {
      for (const o of parseContentStream(content())) {
        const name = o.args[0];
        if (o.op === 'Do' && isName(name)) drawn.add(name.name);
      }
    } catch {
      // What cannot be read draws nothing.
    }
    const xobjects = doc.dictOf(res.get('XObject'));
    for (const k of xobjects?.keys() ?? []) {
      const s = doc.resolve(xobjects!.get(k));
      if (!isStream(s) || seen.has(s) || doc.nameOf(s.dict.get('Subtype')) !== 'Form') continue;
      seen.add(s);
      // A group does nothing without transparency inside it.
      s.dict.delete('Group');
      visit(doc.dictOf(s.dict.get('Resources')) ?? res, () => doc.streamData(s));
    }
  };
  for (const p of tree.list()) visit(doc.dictOf(tree.inherited(p.dict, 'Resources')), () => tree.contentBytes(p.dict));
  for (const [res, drawn] of drawnFrom) {
    const states = doc.dictOf(res.get('ExtGState'));
    for (const k of states?.keys() ?? []) {
      const g = doc.dictOf(states!.get(k));
      if (!g || !['BM', 'ca', 'CA', 'SMask'].some((key) => g.has(key))) continue;
      const plain = g.clone();
      for (const key of ['BM', 'ca', 'CA']) plain.delete(key);
      if (plain.has('SMask')) plain.set('SMask', N('None'));
      states!.set(k, plain);
    }
    const xobjects = doc.dictOf(res.get('XObject'));
    for (const k of xobjects?.keys() ?? []) {
      const s = doc.resolve(xobjects!.get(k));
      if (!isStream(s) || !s.dict.has('SMask')) continue;
      // A mask on a form means nothing, and a masked picture that is not drawn any more has no reason to stay.
      if (doc.nameOf(s.dict.get('Subtype')) === 'Form') s.dict.delete('SMask');
      else if (!drawn.has(k)) xobjects!.delete(k);
    }
  }
}

export interface TileInks {
  width: number;
  height: number;
  /** One byte a pixel for each ink, from none at 0 to full at 255. */
  plates: Array<{ name: string; kind: 'process' | 'spot'; alternate?: [number, number, number]; data: Uint8Array }>;
}

/** A picture in the inks of a page: CMYK, with its spot inks alongside when it has any. */
export function tileFromPlates(doc: PdfDocument, t: TileInks): PdfRef {
  const process = ['Cyan', 'Magenta', 'Yellow', 'Black'];
  const spots = t.plates.filter((p) => !process.includes(p.name));
  const n = 4 + spots.length;
  const data = new Uint8Array(t.width * t.height * n);
  process.forEach((name, k) => {
    const plate = t.plates.find((p) => p.name === name);
    if (plate) for (let i = 0; i < t.width * t.height; i++) data[i * n + k] = plate.data[i];
  });
  spots.forEach((plate, s) => {
    for (let i = 0; i < t.width * t.height; i++) data[i * n + 4 + s] = plate.data[i];
  });
  let space: PdfObject = N('DeviceCMYK');
  if (spots.length) {
    // What the spot inks look like in process colors, for what cannot print them.
    const looks = spots.map((s) => {
      const [r, g, b] = s.alternate ?? [0.5, 0.5, 0.5];
      return rgbToCmyk(r, g, b);
    });
    let program = '{ ';
    for (let k = 0; k < 4; k++) {
      program += `${n - 1 + k} index `;
      looks.forEach((look, s) => {
        program += `${n - 1 - (4 + s) + k + 1} index ${look[k].toFixed(4)} mul add `;
      });
      program += 'dup 1 gt { pop 1 } if ';
    }
    program += `${n + 4} 4 roll ${new Array(n).fill('pop').join(' ')} }`;
    const fn = new PdfStream(new PdfDict({ FunctionType: 4, Domain: new Array(n).fill([0, 1]).flat(), Range: [0, 1, 0, 1, 0, 1, 0, 1] }), new TextEncoder().encode(program));
    const names = [...process, ...spots.map((s) => s.name)].map((s) => N(s));
    space = [N('DeviceN'), names, N('DeviceCMYK'), doc.alloc(fn)];
  }
  return doc.alloc(new PdfStream(new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: t.width, Height: t.height, BitsPerComponent: 8, ColorSpace: space, Filter: N('FlateDecode') }), deflate(data)));
}

/** A picture in plain RGB, for a page with nothing to keep from a press. */
export function tileFromRgb(doc: PdfDocument, width: number, height: number, rgb: Uint8Array): PdfRef {
  return doc.alloc(new PdfStream(new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: width, Height: height, BitsPerComponent: 8, ColorSpace: N('DeviceRGB'), Filter: N('FlateDecode') }), deflate(rgb)));
}
