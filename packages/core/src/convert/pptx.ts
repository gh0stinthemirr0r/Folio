/**
 * PowerPoint to PDF, drawn from the file's own description of each slide. Most of what a slide looks like
 * is not on the slide: where a title goes, its size and its color come from the layout, the master and the
 * theme, so all of those are read. What this could not bring along, the result says.
 */
import { unzipSync } from 'fflate';
import { PdfDocument } from '../document';
import { N, PdfDict, Str, formatNumber as fmt } from '../objects';
import { pagesOf } from '../pages';
import { XmlNode, localName, xmlChild, xmlChildren, xmlDescend, xmlText } from '../xml';
import { writeBookmarks } from '../nav';
import { alternateBranch, Box, DrawContext, DrawingReader, IDENTITY, Inherited, OfficePackage, Part, Rgb, TextOrigin, Theme, Xform, colorIn, colorOf, geometryOf, pt, readTheme } from './drawingml';
import { drawChart } from './chart';
import { drawChartEx } from './chartex';

const PLACEHOLDER_FAMILY: Record<string, 'title' | 'body' | 'other'> = { ctrTitle: 'title', title: 'title', subTitle: 'body', body: 'body', obj: 'body', chart: 'body', tbl: 'body', dgm: 'body', media: 'body', clipArt: 'body', pic: 'body', dt: 'other', ftr: 'other', sldNum: 'other' };

interface Placeholder {
  type: string;
  idx?: string;
}

interface SlideContext extends DrawContext {
  layout: Part | null;
  master: Part;
  /** Shapes on a layout or master only show where they are not placeholders. */
  onMaster: boolean;
  depth: number;
}

class PptxReader {
  private readonly pkg: OfficePackage;
  private dr!: DrawingReader;
  private defaults: XmlNode | undefined;
  private W = 720;
  private H = 540;
  private readonly themes = new Map<string, Theme>();

  constructor(bytes: Uint8Array) {
    this.pkg = new OfficePackage(unzipSync(bytes));
  }

  private placeholderOf(sp: XmlNode): Placeholder | null {
    const nv = xmlChildren(sp).find((c) => /^nv\w+Pr$/.test(localName(c.name)));
    const nvPr = nv ? xmlChild(nv, 'nvPr') : undefined;
    const ph = nvPr ? xmlChild(nvPr, 'ph') : undefined;
    return ph ? { type: ph.attrs.type ?? 'obj', idx: ph.attrs.idx } : null;
  }

  private findPlaceholder(part: Part | null, ph: Placeholder, byFamilyOnly = false): XmlNode | undefined {
    const tree = part ? xmlDescend(part.root, 'spTree')[0] : undefined;
    if (!tree) return undefined;
    const all: Array<{ node: XmlNode; ph: Placeholder }> = [];
    const walk = (n: XmlNode): void => {
      for (const c of xmlChildren(n)) {
        const name = localName(c.name);
        if (name === 'grpSp') walk(c);
        else if (name === 'sp' || name === 'pic') {
          const p = this.placeholderOf(c);
          if (p) all.push({ node: c, ph: p });
        }
      }
    };
    walk(tree);
    if (!byFamilyOnly) {
      if (ph.idx !== undefined) {
        const byIdx = all.find((x) => x.ph.idx === ph.idx);
        if (byIdx) return byIdx.node;
      }
      const byType = all.find((x) => x.ph.type === ph.type);
      if (byType) return byType.node;
    }
    const family = (t: string): string => (t === 'ctrTitle' ? 'title' : t === 'subTitle' || t === 'obj' ? 'body' : t);
    return all.find((x) => family(x.ph.type) === family(ph.type))?.node ?? (PLACEHOLDER_FAMILY[ph.type] === 'body' ? all.find((x) => x.ph.type === 'body')?.node : undefined);
  }

  /** What a shape on a slide takes from its layout and master, and what any shape takes from the master. */
  private inherited(sp: XmlNode, ctx: SlideContext): Inherited {
    const ph = this.placeholderOf(sp);
    const family = ph ? (PLACEHOLDER_FAMILY[ph.type] ?? 'body') : 'other';
    const onLayout = ph && ctx.part !== ctx.layout && ctx.part !== ctx.master ? this.findPlaceholder(ctx.layout, ph) : undefined;
    const onMaster = ph && ctx.part !== ctx.master ? this.findPlaceholder(ctx.master, ph, true) : undefined;
    const relatives = [onLayout, onMaster].filter((n): n is XmlNode => !!n);
    const styles = xmlChild(ctx.master.root, 'txStyles');
    const masterStyle = styles ? xmlChild(styles, family === 'title' ? 'titleStyle' : family === 'body' ? 'bodyStyle' : 'otherStyle') : undefined;
    const lists: XmlNode[] = [];
    const bodies: XmlNode[] = [];
    for (const r of relatives) {
      const body = xmlChild(r, 'txBody');
      const list = body ? xmlChild(body, 'lstStyle') : undefined;
      if (list) lists.push(list);
      const props = body ? xmlChild(body, 'bodyPr') : undefined;
      if (props) bodies.push(props);
    }
    return {
      spPr: relatives.map((r) => xmlChild(r, 'spPr')).filter((n): n is XmlNode => !!n),
      lists,
      bodies,
      styles: [...(masterStyle ? [masterStyle] : []), ...(this.defaults ? [this.defaults] : [])],
      family,
      style: relatives.map((r) => xmlChild(r, 'style')).find((n) => n),
    };
  }

  private frameBox(frame: XmlNode, ctx: SlideContext): Box | null {
    const g = geometryOf(xmlChild(frame, 'xfrm'), ctx.group);
    return g ? { x: g.x, y: ctx.H - g.y - g.h, w: g.w, h: g.h } : null;
  }

  private drawTable(frame: XmlNode, ctx: SlideContext): string {
    const tbl = xmlDescend(frame, 'tbl')[0];
    const g = geometryOf(xmlChild(frame, 'xfrm'), ctx.group);
    if (!tbl || !g) return '';
    const grid = xmlChild(tbl, 'tblGrid');
    const widths = (grid ? xmlChildren(grid, 'gridCol') : []).map((c) => pt(c.attrs.w) * ctx.group.sx);
    const rows = xmlChildren(tbl, 'tr');
    const props = xmlChild(tbl, 'tblPr');
    const flag = (name: string): boolean => props?.attrs[name] === '1';
    const styleId = props ? xmlText(xmlChild(props, 'tableStyleId')) : '';
    const styles = this.pkg.part('ppt/tableStyles.xml');
    const named = styles && styleId ? xmlChildren(styles.root, 'tblStyle').find((s) => s.attrs.styleId === styleId) : undefined;
    const accent = ctx.theme.colors.get('accent1') ?? [0.3, 0.5, 0.8];
    // Light tints of the accent, in light rather than in numbers, for tables that name no style the file holds.
    const tint = (v: number): Rgb => colorOf({ name: 'a:srgbClr', attrs: { val: accent.map((c) => Math.round(c * 255).toString(16).padStart(2, '0')).join('') }, children: [{ name: 'a:tint', attrs: { val: String(v * 100000) }, children: [] }] }, ctx.theme)!.rgb;
    const light = ctx.theme.colors.get(ctx.theme.map.bg1 ?? 'lt1') ?? [1, 1, 1];
    const dark = ctx.theme.colors.get(ctx.theme.map.tx1 ?? 'dk1') ?? [0, 0, 0];
    interface CellLook {
      fill?: Rgb;
      noFill?: boolean;
      bold?: boolean;
      italic?: boolean;
      color?: Rgb;
      left?: XmlNode;
      right?: XmlNode;
      top?: XmlNode;
      bottom?: XmlNode;
    }
    const styleLook = (ri: number, ci: number, rowCount: number, colCount: number): CellLook => {
      const look: CellLook = {};
      if (!named) {
        // Without a style in the file, the one PowerPoint itself starts tables with.
        const head = flag('firstRow') && ri === 0;
        const band = flag('bandRow') && (ri - (flag('firstRow') ? 1 : 0)) % 2 === 0;
        look.fill = head ? accent : band ? tint(0.4) : tint(0.2);
        if (head) {
          look.bold = true;
          look.color = light;
        } else look.color = dark;
        return look;
      }
      const apply = (name: string, inside: { h: boolean; v: boolean }): void => {
        const part = xmlChild(named, name);
        if (!part) return;
        const tx = xmlChild(part, 'tcTxStyle');
        if (tx) {
          if (tx.attrs.b === 'on') look.bold = true;
          else if (tx.attrs.b === 'off') look.bold = false;
          if (tx.attrs.i === 'on') look.italic = true;
          const c = colorIn(tx, ctx.theme)?.rgb;
          if (c) look.color = c;
        }
        const tc = xmlChild(part, 'tcStyle');
        if (!tc) return;
        const fillHolder = xmlChild(tc, 'fill');
        const solid = fillHolder ? xmlChild(fillHolder, 'solidFill') : undefined;
        const fillRef = xmlChild(tc, 'fillRef');
        if (solid) look.fill = colorIn(solid, ctx.theme)?.rgb;
        else if (fillRef) look.fill = colorIn(fillRef, ctx.theme)?.rgb;
        else if (fillHolder && xmlChild(fillHolder, 'noFill')) look.noFill = true;
        const borders = xmlChild(tc, 'tcBdr');
        if (borders) {
          const edge = (n: string): XmlNode | undefined => {
            const holder = xmlChild(borders, n);
            return holder ? (xmlChild(holder, 'ln') ?? xmlChild(holder, 'lnRef')) : undefined;
          };
          look.left = (ci === 0 ? edge('left') : inside.v ? edge('insideV') : undefined) ?? look.left;
          look.right = (ci === colCount - 1 ? edge('right') : inside.v ? edge('insideV') : undefined) ?? look.right;
          look.top = (ri === 0 ? edge('top') : inside.h ? edge('insideH') : undefined) ?? look.top;
          look.bottom = (ri === rowCount - 1 ? edge('bottom') : inside.h ? edge('insideH') : undefined) ?? look.bottom;
        }
      };
      const both = { h: true, v: true };
      apply('wholeTbl', both);
      const body = ri - (flag('firstRow') ? 1 : 0);
      if (flag('bandRow') && ri >= (flag('firstRow') ? 1 : 0) && !(flag('lastRow') && ri === rowCount - 1)) apply(body % 2 === 0 ? 'band1H' : 'band2H', both);
      const columnBody = ci - (flag('firstCol') ? 1 : 0);
      if (flag('bandCol') && ci >= (flag('firstCol') ? 1 : 0)) apply(columnBody % 2 === 0 ? 'band1V' : 'band2V', both);
      if (flag('lastCol') && ci === colCount - 1) apply('lastCol', { h: true, v: false });
      if (flag('firstCol') && ci === 0) apply('firstCol', { h: true, v: false });
      if (flag('lastRow') && ri === rowCount - 1) apply('lastRow', { h: false, v: true });
      if (flag('firstRow') && ri === 0) apply('firstRow', { h: false, v: true });
      return look;
    };
    const margins = (tcPr: XmlNode | undefined): { l: number; r: number; t: number; b: number } => ({ l: pt(tcPr?.attrs.marL, 7.2), r: pt(tcPr?.attrs.marR, 7.2), t: pt(tcPr?.attrs.marT, 3.6), b: pt(tcPr?.attrs.marB, 3.6) });
    const styleLists = xmlChild(ctx.master.root, 'txStyles');
    const other = styleLists ? xmlChild(styleLists, 'otherStyle') : undefined;
    const rowCount = rows.length;
    const colCount = widths.length || 1;
    const cellText = (tc: XmlNode, look: CellLook, width: number): { paras: ReturnType<DrawingReader['readParagraphs']>; height: number } | null => {
      const body = xmlChild(tc, 'txBody');
      if (!body) return null;
      const own = xmlChild(body, 'lstStyle');
      const origin: TextOrigin = { own: own ? [own] : [], rest: [...(other ? [other] : []), ...(this.defaults ? [this.defaults] : [])], styleColor: look.color, fallbackFamily: ctx.theme.minorFont };
      const paras = this.dr.readParagraphs(body, origin, ctx);
      for (const p of paras) {
        for (const r of [...p.runs, p.blank]) {
          // A table's bold and italic hold unless the run says otherwise.
          if (look.bold) r.bold = true;
          if (look.italic) r.italic = true;
        }
      }
      return { paras, height: this.dr.layoutText(paras, width, true).height };
    };
    // A row is as tall as the file says, or as its text needs.
    const heights = rows.map((tr, ri) => {
      let h = pt(tr.attrs.h) * ctx.group.sy;
      xmlChildren(tr, 'tc').forEach((tc, ci) => {
        if (tc.attrs.hMerge === '1' || tc.attrs.vMerge === '1' || Number(tc.attrs.rowSpan ?? 1) > 1) return;
        const span = Number(tc.attrs.gridSpan ?? 1);
        const w = widths.slice(ci, ci + span).reduce((a, b) => a + b, 0);
        const tcPr = xmlChild(tc, 'tcPr');
        const m = margins(tcPr);
        const text = cellText(tc, styleLook(ri, ci, rowCount, colCount), Math.max(4, w - m.l - m.r));
        if (text) h = Math.max(h, text.height + m.t + m.b);
      });
      return h;
    });
    let fills = '';
    let edges = '';
    let texts = '';
    let rowTop = g.y;
    rows.forEach((tr, ri) => {
      const height = heights[ri];
      let x = g.x;
      xmlChildren(tr, 'tc').forEach((tc, ci) => {
        const colW = widths[ci] ?? 0;
        if (tc.attrs.hMerge === '1' || tc.attrs.vMerge === '1') {
          x += colW;
          return;
        }
        const span = Number(tc.attrs.gridSpan ?? 1);
        const rowSpan = Number(tc.attrs.rowSpan ?? 1);
        const w = widths.slice(ci, ci + span).reduce((a, b) => a + b, 0) || colW;
        const h = heights.slice(ri, ri + rowSpan).reduce((a, b) => a + b, 0);
        const y = ctx.H - rowTop - h;
        const tcPr = xmlChild(tc, 'tcPr');
        const look = styleLook(ri, ci, rowCount, colCount);
        const path = `${fmt(x)} ${fmt(y)} ${fmt(w)} ${fmt(h)} re`;
        const fill = tcPr ? xmlChildren(tcPr).find((c) => /^(solidFill|gradFill|blipFill|pattFill|noFill)$/.test(localName(c.name))) : undefined;
        if (fill && localName(fill.name) !== 'noFill') fills += this.dr.paintFill(fill, ctx, path, { x, y, w, h });
        else if (!fill && look.fill && !look.noFill) fills += `q ${look.fill.map(fmt).join(' ')} rg ${path} f Q\n`;
        const sides: Array<[string, XmlNode | undefined, string]> = [
          ['lnL', look.left, `${fmt(x)} ${fmt(y)} m ${fmt(x)} ${fmt(y + h)} l`],
          ['lnR', look.right, `${fmt(x + w)} ${fmt(y)} m ${fmt(x + w)} ${fmt(y + h)} l`],
          ['lnT', look.top, `${fmt(x)} ${fmt(y + h)} m ${fmt(x + w)} ${fmt(y + h)} l`],
          ['lnB', look.bottom, `${fmt(x)} ${fmt(y)} m ${fmt(x + w)} ${fmt(y)} l`],
        ];
        for (const [name, styled, line] of sides) {
          const own = tcPr ? xmlChild(tcPr, name) : undefined;
          if (own && xmlChild(own, 'noFill')) continue;
          const source = own ?? styled;
          let rgb: Rgb | undefined;
          let width = 1;
          if (source) {
            rgb = (localName(source.name) === 'lnRef' ? colorIn(source, ctx.theme) : colorIn(xmlChild(source, 'solidFill'), ctx.theme))?.rgb;
            if (source.attrs.w) width = pt(source.attrs.w);
            if (localName(source.name) !== 'lnRef' && xmlChild(source, 'noFill')) continue;
          } else if (!named && !fill) rgb = light;
          if (rgb) edges += `q ${rgb.map(fmt).join(' ')} RG ${fmt(width)} w ${line} S Q\n`;
        }
        const m = margins(tcPr);
        const text = cellText(tc, look, Math.max(4, w - m.l - m.r));
        if (text) {
          texts += this.dr.drawBody(text.paras, ctx, { x, y, w, h }, { insets: m, anchor: tcPr?.attrs.anchor ?? 't', center: tcPr?.attrs.anchorCtr === '1', wrap: true, vert: tcPr?.attrs.vert ?? 'horz', columns: 1, columnGap: 0 });
        }
        x += colW;
      });
      rowTop += height;
    });
    return fills + edges + texts;
  }

  private drawFrame(frame: XmlNode, ctx: SlideContext): string {
    const data = xmlDescend(frame, 'graphicData')[0];
    const uri = data?.attrs.uri ?? '';
    if (/\/table$/.test(uri)) return this.drawTable(frame, ctx);
    if (/\/chart$/.test(uri)) {
      const chart = data ? xmlChild(data, 'chart') : undefined;
      const part = this.pkg.byId(ctx.part, chart?.attrs['r:id']);
      const box = this.frameBox(frame, ctx);
      return part && box ? drawChart(this.dr, part, ctx, box) : '';
    }
    if (/\/diagram$/.test(uri)) return this.drawDiagram(frame, data, ctx);
    if (/chartex/.test(uri)) {
      const chart = data ? xmlChild(data, 'chart') : undefined;
      const part = this.pkg.byId(ctx.part, chart?.attrs['r:id']);
      const box = this.frameBox(frame, ctx);
      if (!part) this.dr.notes.add('A chart whose data is missing from the file was left out.');
      return part && box ? drawChartEx(this.dr, part, ctx, box) : '';
    }
    // An embedded object shows the picture it was saved with.
    const pic = data ? xmlDescend(data, 'pic')[0] : undefined;
    if (pic) return this.dr.drawPicture(pic, ctx);
    this.dr.notes.add('Embedded objects were left out.');
    return '';
  }

  /** PowerPoint saves the shapes it worked out for a SmartArt diagram, which are what show. */
  private drawDiagram(frame: XmlNode, data: XmlNode | undefined, ctx: SlideContext): string {
    const relIds = data ? xmlChild(data, 'relIds') : undefined;
    const model = this.pkg.byId(ctx.part, relIds?.attrs['r:dm']);
    const ext = model ? xmlDescend(model.root, 'dataModelExt')[0] : undefined;
    let drawing = ext ? this.pkg.byId(ctx.part, ext.attrs.relId) : null;
    if (!drawing) {
      const candidates = [...ctx.part.rels.values()].filter((r) => r.type === 'diagramDrawing');
      if (candidates.length === 1) drawing = this.pkg.part(candidates[0].target);
    }
    const tree = drawing ? xmlDescend(drawing.root, 'spTree')[0] : undefined;
    const g = geometryOf(xmlChild(frame, 'xfrm'), ctx.group);
    if (!drawing || !tree || !g) return model && g ? this.plainDiagram(model, g, ctx) : '';
    return this.drawTree(tree, { ...ctx, part: drawing, group: { ...ctx.group, dx: g.x, dy: g.y } });
  }

  /** A diagram saved with only its words gets them in plain boxes, since working out its real layout takes PowerPoint. */
  private plainDiagram(model: Part, g: { x: number; y: number; w: number; h: number }, ctx: SlideContext): string {
    const list = xmlDescend(model.root, 'ptLst')[0];
    const words = (list ? xmlChildren(list, 'pt') : []).filter((p) => !p.attrs.type || p.attrs.type === 'node').map((p) => xmlDescend(p, 't').map(xmlText).join('').trim()).filter(Boolean);
    if (!words.length) return '';
    this.dr.notes.add('SmartArt saved without its drawing shows its words in plain boxes.');
    const columns = Math.ceil(Math.sqrt(words.length));
    const rowsNeeded = Math.ceil(words.length / columns);
    const gap = Math.min(g.w, g.h) * 0.03;
    const w = (g.w - gap * (columns - 1)) / columns;
    const h = (g.h - gap * (rowsNeeded - 1)) / rowsNeeded;
    const fill = ctx.theme.colors.get('accent1') ?? [0.3, 0.5, 0.8];
    const white = ctx.theme.colors.get(ctx.theme.map.bg1 ?? 'lt1') ?? [1, 1, 1];
    let out = '';
    words.forEach((text, i) => {
      const box: Box = { x: g.x + (i % columns) * (w + gap), y: ctx.H - g.y - (Math.floor(i / columns) + 1) * h - Math.floor(i / columns) * gap, w, h };
      out += `q ${fill.map(fmt).join(' ')} rg ${fmt(box.x)} ${fmt(box.y)} ${fmt(box.w)} ${fmt(box.h)} re f Q\n`;
      const body: XmlNode = { name: 'a:txBody', attrs: {}, children: [{ name: 'a:p', attrs: {}, children: [{ name: 'a:pPr', attrs: { algn: 'ctr' }, children: [] }, { name: 'a:r', attrs: {}, children: [{ name: 'a:rPr', attrs: { sz: String(Math.round(Math.max(800, Math.min(1800, h * 12)))) }, children: [] }, { name: 'a:t', attrs: {}, children: [text] }] }] }] };
      const paras = this.dr.readParagraphs(body, { own: [], rest: [], fallbackFamily: ctx.theme.minorFont, fallbackColor: white }, ctx);
      out += this.dr.drawBody(paras, ctx, box, { insets: { l: 4, r: 4, t: 2, b: 2 }, anchor: 'ctr', center: false, wrap: true, vert: 'horz', columns: 1, columnGap: 0 });
    });
    return out;
  }

  private drawTree(tree: XmlNode, ctx: SlideContext): string {
    if (ctx.depth > 32) return '';
    let out = '';
    for (const c of xmlChildren(tree)) {
      const name = localName(c.name);
      if (name === 'grpSp') out += this.drawGroup(c, ctx);
      else if (name === 'sp' || name === 'cxnSp') {
        // A placeholder on a layout or master is only a place for the slide to fill.
        if (ctx.onMaster && this.placeholderOf(c)) continue;
        out += this.dr.drawShape(c, ctx, this.inherited(c, ctx));
      } else if (name === 'pic') {
        if (ctx.onMaster && this.placeholderOf(c)) continue;
        out += this.dr.drawPicture(c, ctx, this.inherited(c, ctx));
      } else if (name === 'graphicFrame') out += this.drawFrame(c, ctx);
      else if (name === 'AlternateContent') {
        const branch = alternateBranch(c);
        if (branch) out += this.drawTree(branch, { ...ctx, depth: ctx.depth + 1 });
      }
    }
    return out;
  }

  private drawGroup(group: XmlNode, ctx: SlideContext): string {
    const props = xmlChild(group, 'grpSpPr');
    const x = props ? xmlChild(props, 'xfrm') : undefined;
    const off = x ? xmlChild(x, 'off') : undefined;
    const ext = x ? xmlChild(x, 'ext') : undefined;
    const chOff = x ? xmlChild(x, 'chOff') : undefined;
    const chExt = x ? xmlChild(x, 'chExt') : undefined;
    let inner: Xform = ctx.group;
    let turn = '';
    if (off && ext && chOff && chExt) {
      const sx = pt(ext.attrs.cx) / Math.max(pt(chExt.attrs.cx), 0.001);
      const sy = pt(ext.attrs.cy) / Math.max(pt(chExt.attrs.cy), 0.001);
      const flipH = x!.attrs.flipH === '1';
      const flipV = x!.attrs.flipV === '1';
      inner = {
        sx: ctx.group.sx * sx,
        sy: ctx.group.sy * sy,
        dx: ctx.group.dx + ctx.group.sx * (pt(off.attrs.x) - pt(chOff.attrs.x) * sx),
        dy: ctx.group.dy + ctx.group.sy * (pt(off.attrs.y) - pt(chOff.attrs.y) * sy),
        flipH: !!ctx.group.flipH !== flipH,
        flipV: !!ctx.group.flipV !== flipV,
      };
      const rot = Number(x!.attrs.rot ?? 0) / 60000;
      if (rot || flipH || flipV) {
        const g = geometryOf(x, ctx.group)!;
        const cx = g.x + g.w / 2;
        const cy = ctx.H - g.y - g.h / 2;
        const a = (-rot * Math.PI) / 180;
        const [fx, fy] = [flipH ? -1 : 1, flipV ? -1 : 1];
        const m = [Math.cos(a) * fx, Math.sin(a) * fx, -Math.sin(a) * fy, Math.cos(a) * fy];
        turn = `${fmt(m[0])} ${fmt(m[1])} ${fmt(m[2])} ${fmt(m[3])} ${fmt(cx - m[0] * cx - m[2] * cy)} ${fmt(cy - m[1] * cx - m[3] * cy)} cm\n`;
      }
    }
    const groupFill = props ? xmlChildren(props).find((c) => /^(solidFill|gradFill|blipFill|pattFill)$/.test(localName(c.name))) : undefined;
    const body = this.drawTree(group, { ...ctx, group: inner, groupFill: groupFill ?? ctx.groupFill, depth: ctx.depth + 1 });
    return turn && body ? `q ${turn}${body}Q\n` : body;
  }

  private drawBackground(parts: Array<Part | null>, ctx: Omit<DrawContext, 'part'>): string {
    for (const part of parts) {
      const bg = part ? xmlDescend(part.root, 'bg')[0] : undefined;
      if (!bg || !part) continue;
      const box: Box = { x: 0, y: 0, w: this.W, h: this.H };
      const path = `0 0 ${fmt(this.W)} ${fmt(this.H)} re`;
      const here: DrawContext = { ...ctx, part };
      const pr = xmlChild(bg, 'bgPr');
      if (pr) {
        const fill = xmlChildren(pr).find((c) => /^(solidFill|gradFill|blipFill|pattFill)$/.test(localName(c.name)));
        if (fill) return this.dr.paintFill(fill, here, path, box);
      }
      const ref = xmlChild(bg, 'bgRef');
      if (ref) {
        const paint = colorIn(ref, ctx.theme);
        const idx = Number(ref.attrs.idx ?? 0);
        if (paint && idx > 0) {
          const chosen = idx >= 1001 ? ctx.theme.backgrounds[idx - 1001] : ctx.theme.fills[idx - 1];
          if (chosen) {
            // A theme's picture backgrounds are named through the theme's own relationships.
            const themePart = this.pkg.related(parts[parts.length - 1]!, 'theme');
            return this.dr.paintFill(chosen, themePart ? { ...here, part: themePart } : here, path, box, paint.rgb);
          }
          return `q ${paint.rgb.map(fmt).join(' ')} rg ${path} f Q\n`;
        }
      }
    }
    return '';
  }

  private themeFor(master: Part, overrides?: XmlNode): Theme {
    const map = { ...(xmlChild(master.root, 'clrMap')?.attrs ?? {}) };
    if (overrides) Object.assign(map, overrides.attrs);
    const key = `${master.path}|${overrides ? JSON.stringify(overrides.attrs) : ''}`;
    let theme = this.themes.get(key);
    if (!theme) {
      theme = readTheme(this.pkg.related(master, 'theme'), map);
      this.themes.set(key, theme);
    }
    return theme;
  }

  private addLink(page: PdfDict, box: Box, uri: string): void {
    if (!/^(https?:|mailto:)/i.test(uri)) return;
    const d = new PdfDict({ Type: N('Annot'), Subtype: N('Link'), Rect: [box.x, box.y, box.x + box.w, box.y + box.h], Border: [0, 0, 0], A: new PdfDict({ S: N('URI'), URI: Str(uri) }) });
    const ref = this.dr.doc.alloc(d);
    const annots = this.dr.doc.arrayOf(page.get('Annots'));
    if (annots) annots.push(ref);
    else page.set('Annots', [ref]);
  }

  private titleOf(slide: Part): string {
    const tree = xmlDescend(slide.root, 'spTree')[0];
    for (const sp of tree ? xmlDescend(tree, 'sp') : []) {
      const ph = this.placeholderOf(sp);
      if (ph && PLACEHOLDER_FAMILY[ph.type] === 'title') {
        const text = xmlDescend(sp, 'p').map((p) => xmlDescend(p, 't').map(xmlText).join('')).join(' ').trim();
        if (text) return text;
      }
    }
    return '';
  }

  convert(): { doc: PdfDocument; notes: string[] } {
    const presentation = this.pkg.part('ppt/presentation.xml');
    if (!presentation) throw new Error('Not a PowerPoint presentation');
    const size = xmlChild(presentation.root, 'sldSz');
    this.W = size ? pt(size.attrs.cx, 720) : 720;
    this.H = size ? pt(size.attrs.cy, 540) : 540;
    this.defaults = xmlChild(presentation.root, 'defaultTextStyle');
    const doc = PdfDocument.create();
    this.dr = new DrawingReader(doc, this.pkg);
    const tree = pagesOf(doc);
    const list = xmlChild(presentation.root, 'sldIdLst');
    const bookmarks: Array<{ title: string; pageIndex: number }> = [];
    let number = 0;
    for (const id of list ? xmlChildren(list, 'sldId') : []) {
      const slide = this.pkg.byId(presentation, id.attrs['r:id']);
      if (!slide) continue;
      number++;
      // A hidden slide is left out, as PowerPoint leaves it out of its own PDFs.
      if (slide.root.attrs.show === '0') continue;
      const page = tree.addPage([this.W, this.H]);
      const layout = this.pkg.related(slide, 'slideLayout');
      const master = layout ? this.pkg.related(layout, 'slideMaster') : null;
      if (!master) continue;
      const override = xmlChild(xmlChild(slide.root, 'clrMapOvr') ?? slide.root, 'overrideClrMapping') ?? (layout ? xmlChild(xmlChild(layout.root, 'clrMapOvr') ?? layout.root, 'overrideClrMapping') : undefined);
      const theme = this.themeFor(master, override);
      const base = { theme, page: page.dict, H: this.H, group: IDENTITY, defaultSize: 18, slideNumber: number, layout, master, depth: 0, link: (box: Box, uri: string) => this.addLink(page.dict, box, uri) };
      let content = this.drawBackground([slide, layout, master], base);
      const treeOf = (p: Part): XmlNode | undefined => xmlDescend(p.root, 'spTree')[0];
      const shows = (p: Part): boolean => p.root.attrs.showMasterSp !== '0';
      if (layout && shows(slide) && shows(layout) && treeOf(master)) content += this.drawTree(treeOf(master)!, { ...base, part: master, onMaster: true });
      if (layout && shows(slide) && treeOf(layout)) content += this.drawTree(treeOf(layout)!, { ...base, part: layout, onMaster: true });
      if (treeOf(slide)) content += this.drawTree(treeOf(slide)!, { ...base, part: slide, onMaster: false });
      tree.setContentBytes(page.dict, new TextEncoder().encode(content));
      const title = this.titleOf(slide);
      if (title) bookmarks.push({ title, pageIndex: tree.count - 1 });
    }
    if (!tree.count) tree.addPage([this.W, this.H]);
    if (bookmarks.length) writeBookmarks(doc, bookmarks);
    this.readProperties(doc);
    return { doc, notes: [...this.dr.notes] };
  }

  private readProperties(doc: PdfDocument): void {
    const core = this.pkg.part('docProps/core.xml');
    if (!core) return;
    const put = (key: string, tag: string): void => {
      const v = xmlText(xmlChild(core.root, tag)).trim();
      if (v) doc.info.set(key, Str(v));
    };
    put('Title', 'title');
    put('Author', 'creator');
    put('Subject', 'subject');
  }
}

export function pptxToPdf(bytes: Uint8Array): PdfDocument {
  return new PptxReader(bytes).convert().doc;
}

export function readPptx(bytes: Uint8Array): { doc: PdfDocument; notes: string[] } {
  return new PptxReader(bytes).convert();
}
