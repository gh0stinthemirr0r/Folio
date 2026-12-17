/**
 * The newer kinds of Office chart, which keep their settings in a language of their own: waterfall, funnel,
 * treemap, sunburst, histogram, Pareto, and box and whisker. Their data can live in the file or only in the
 * workbook's cells, and the look comes partly from a chart style part kept beside them.
 */
import { formatNumber as fmt } from '../objects';
import { XmlNode, localName, xmlChild, xmlChildren, xmlDescend, xmlText } from '../xml';
import { fontsOf } from '../fonts/embed';
import { addFontResource } from '../edit/stamping';
import { hexString } from '../annots/appearance';
import { Box, DrawContext, DrawingReader, Part, Rgb, colorIn, fromHsl, pt, toHsl } from './drawingml';
import { formatCellValue } from './numfmt';
import { PathCommand, arcTo } from './shapes';

export interface ChartExOptions {
  /** A sheet's cells for a reference, in rows, for data the chart does not keep itself. */
  grid?: (ref: string) => Array<Array<string | number | null>>;
  /** With no chart style part to say, whether the chart has a ground and a border. */
  framed?: boolean;
}

interface DataSet {
  /** Category names, leaf level first, each as long as the data. */
  levels: string[][];
  values: Array<number | null>;
  format?: string;
}

interface TextLook {
  size: number;
  color: Rgb;
  bold: boolean;
  italic: boolean;
}

interface FillLook {
  fill: Rgb | null;
  alpha: number;
  line: Rgb | null;
  width: number;
}

const lumMod = (c: Rgb, mod: number, off = 0): Rgb => {
  const [h, s, l] = toHsl(c);
  return fromHsl(h, s, Math.min(1, l * mod + off));
};

function readDataSets(space: XmlNode, options: ChartExOptions): Map<string, DataSet> {
  const out = new Map<string, DataSet>();
  const holder = xmlChild(space, 'chartData');
  for (const data of holder ? xmlChildren(holder, 'data') : []) {
    const set: DataSet = { levels: [], values: [] };
    for (const dim of xmlChildren(data)) {
      const kind = localName(dim.name);
      if (kind !== 'strDim' && kind !== 'numDim') continue;
      const type = dim.attrs.type ?? (kind === 'strDim' ? 'cat' : 'val');
      const cached = xmlChildren(dim, 'lvl');
      const ref = xmlText(xmlChild(dim, 'f')).trim();
      let table: string[][] = [];
      let numbers: Array<number | null> = [];
      if (cached.length) {
        table = cached.map((lvl) => {
          const count = Number(lvl.attrs.ptCount ?? 0);
          const row: string[] = new Array(count).fill('');
          for (const q of xmlChildren(lvl, 'pt')) row[Number(q.attrs.idx ?? 0)] = xmlText(q);
          return row;
        });
        if (kind === 'numDim') {
          const lvl = cached[0];
          numbers = table[0].map((v) => (v === '' ? null : Number(v)));
          if (lvl.attrs.formatCode) set.format = lvl.attrs.formatCode;
        }
      } else if (ref && options.grid) {
        const rows = options.grid(ref);
        const width = Math.max(0, ...rows.map((r) => r.length));
        // Columns run from the outermost level in to the leaf.
        for (let c = width - 1; c >= 0; c--) table.push(rows.map((r) => (r[c] === null || r[c] === undefined ? '' : String(r[c]))));
        if (kind === 'numDim') numbers = rows.map((r) => (typeof r[width - 1] === 'number' ? (r[width - 1] as number) : r[width - 1] === null || r[width - 1] === undefined || r[width - 1] === '' ? null : Number(r[width - 1])));
      }
      if (type === 'cat' || type === 'colorStr') {
        // A parent's name is written once, and holds for the rows below it.
        for (const row of table.slice(1)) for (let i = 1; i < row.length; i++) if (!row[i]) row[i] = row[i - 1];
        set.levels = table;
      } else if (type === 'val' || kind === 'numDim') {
        set.values = numbers;
      }
    }
    out.set(data.attrs.id ?? String(out.size), set);
  }
  return out;
}

interface Scale {
  min: number;
  max: number;
  major: number;
}

function niceScale(low: number, high: number, length: number, fontSize: number, scaling: XmlNode | undefined): Scale {
  const fixed = (name: string): number | undefined => {
    const v = scaling?.attrs[name];
    return v === undefined || v === 'auto' ? undefined : Number(v);
  };
  const [fixedMin, fixedMax, fixedMajor] = [fixed('min'), fixed('max'), fixed('majorUnit')];
  let min = low;
  let max = high;
  if (min === max) {
    if (max === 0) max = 1;
    else if (max > 0) min = 0;
    else max = 0;
  }
  if (min > 0 && (max - min) / max > 1 / 6) min = 0;
  if (max < 0 && (min - max) / min > 1 / 6) max = 0;
  const span = max - min;
  const room = Math.max(2, Math.floor(length / (fontSize * 2.6)));
  const rough = span / room;
  const power = 10 ** Math.floor(Math.log10(rough));
  const nice = [1, 2, 5, 10].map((m) => m * power).find((m) => m >= rough) ?? 10 * power;
  const major = fixedMajor ?? nice;
  const upper = fixedMax ?? (high > 0 ? Math.ceil((max + span * 0.05) / major - 1e-9) * major : max);
  const lower = fixedMin ?? (min === 0 ? 0 : Math.floor((min - (min < 0 ? span * 0.05 : 0)) / major + 1e-9) * major);
  return { min: lower, max: upper <= lower ? lower + major : upper, major };
}

const short = (v: number): string => {
  const r = Number(v.toPrecision(10));
  return String(r);
};

class ExPainter {
  out = '';
  private readonly tx1: Rgb;
  private readonly muted: Rgb;
  private readonly hairline: Rgb;
  private readonly family: string;
  private readonly styleSizes = new Map<string, number>();

  constructor(
    private readonly dr: DrawingReader,
    private readonly ctx: DrawContext,
    private readonly space: XmlNode,
    private readonly stylePart: Part | null,
  ) {
    const theme = ctx.theme;
    this.tx1 = theme.colors.get(theme.map.tx1 ?? 'dk1') ?? [0, 0, 0];
    this.muted = lumMod(this.tx1, 0.65, 0.35);
    this.hairline = lumMod(this.tx1, 0.15, 0.85);
    this.family = theme.minorFont;
    if (stylePart) {
      for (const c of xmlChildren(stylePart.root)) {
        const def = xmlChild(c, 'defRPr');
        if (def?.attrs.sz) this.styleSizes.set(localName(c.name), Number(def.attrs.sz) / 100);
      }
    }
  }

  accent(i: number): Rgb {
    const theme = this.ctx.theme;
    const round = Math.floor(i / 6);
    const c = theme.colors.get(`accent${(i % 6) + 1}`) ?? [0.5, 0.5, 0.5];
    return round ? lumMod(c, Math.max(0.4, 1 - 0.2 * round)) : c;
  }

  sizeFor(element: string, fallback: number): number {
    return this.styleSizes.get(element) ?? fallback;
  }

  look(node: XmlNode | undefined, element: string, fallback: number, color?: Rgb): TextLook {
    const tx = node ? xmlChild(node, 'txPr') : undefined;
    const def = tx ? (xmlDescend(tx, 'rPr')[0] ?? xmlDescend(tx, 'defRPr')[0]) : undefined;
    return {
      size: def?.attrs.sz ? Number(def.attrs.sz) / 100 : this.sizeFor(element, fallback),
      color: (def ? colorIn(xmlChild(def, 'solidFill'), this.ctx.theme)?.rgb : undefined) ?? color ?? this.muted,
      bold: def?.attrs.b === '1',
      italic: def?.attrs.i === '1',
    };
  }

  width(text: string, l: TextLook): number {
    return fontsOf(this.dr.doc).forFamily(this.family, text || ' ', { bold: l.bold, italic: l.italic }).widthOf(text, l.size);
  }

  /** One line of text, with y its baseline. Align: 0 at its left, 0.5 in its middle, 1 at its right. */
  text(s: string, x: number, y: number, l: TextLook, align = 0, angle = 0): void {
    if (!s) return;
    const font = fontsOf(this.dr.doc).forFamily(this.family, s, { bold: l.bold, italic: l.italic });
    const res = addFontResource(this.dr.doc, this.ctx.page, font);
    const shift = -align * font.widthOf(s, l.size);
    const color = l.color.map(fmt).join(' ');
    if (angle) {
      const a = (angle * Math.PI) / 180;
      const [c, n] = [Math.cos(a), Math.sin(a)];
      this.out += `BT ${color} rg /${res} ${fmt(l.size)} Tf ${fmt(c)} ${fmt(n)} ${fmt(-n)} ${fmt(c)} ${fmt(x + shift * c)} ${fmt(y + shift * n)} Tm ${hexString(font.encodeString(s))} Tj ET\n`;
    } else this.out += `BT ${color} rg /${res} ${fmt(l.size)} Tf ${fmt(x + shift)} ${fmt(y)} Td ${hexString(font.encodeString(s))} Tj ET\n`;
  }

  rect(x: number, y: number, w: number, h: number, f: FillLook): void {
    const parts: string[] = [];
    if (f.alpha < 1) parts.push(this.dr.alphaOp(f.alpha, this.ctx.page).trim());
    if (f.fill) parts.push(`${f.fill.map(fmt).join(' ')} rg`);
    if (f.line) parts.push(`${f.line.map(fmt).join(' ')} RG ${fmt(f.width)} w`);
    const op = f.fill && f.line ? 'B' : f.fill ? 'f' : f.line ? 'S' : 'n';
    this.out += `q ${parts.join(' ')} ${fmt(x)} ${fmt(y)} ${fmt(w)} ${fmt(h)} re ${op} Q\n`;
  }

  line(x0: number, y0: number, x1: number, y1: number, color: Rgb, width: number): void {
    this.out += `q ${color.map(fmt).join(' ')} RG ${fmt(width)} w ${fmt(x0)} ${fmt(y0)} m ${fmt(x1)} ${fmt(y1)} l S Q\n`;
  }

  path(path: PathCommand[], f: FillLook): void {
    let ops = '';
    for (const c of path) {
      if (c[0] === 'M') ops += `${fmt(c[1])} ${fmt(c[2])} m `;
      else if (c[0] === 'L') ops += `${fmt(c[1])} ${fmt(c[2])} l `;
      else if (c[0] === 'C') ops += `${fmt(c[1])} ${fmt(c[2])} ${fmt(c[3])} ${fmt(c[4])} ${fmt(c[5])} ${fmt(c[6])} c `;
      else ops += 'h ';
    }
    const parts: string[] = [];
    if (f.fill) parts.push(`${f.fill.map(fmt).join(' ')} rg`);
    if (f.line) parts.push(`${f.line.map(fmt).join(' ')} RG ${fmt(f.width)} w`);
    const op = f.fill && f.line ? 'B' : f.fill ? 'f' : f.line ? 'S' : 'n';
    this.out += `q ${parts.join(' ')} ${ops}${op} Q\n`;
  }

  /** How a series or a point is painted, as far as its properties say. */
  paintOf(pr: XmlNode | undefined, fallback: Rgb, line: Rgb | null = null, width = 0.75): FillLook {
    const look: FillLook = { fill: fallback, alpha: 1, line, width };
    if (!pr) return look;
    if (xmlChild(pr, 'noFill')) look.fill = null;
    const solid = xmlChild(pr, 'solidFill');
    const paint = solid ? colorIn(solid, this.ctx.theme) : null;
    if (paint) {
      look.fill = paint.rgb;
      look.alpha = paint.alpha;
    }
    const ln = xmlChild(pr, 'ln');
    if (ln) {
      if (ln.attrs.w) look.width = pt(ln.attrs.w);
      if (xmlChild(ln, 'noFill')) look.line = null;
      else {
        const color = colorIn(xmlChild(ln, 'solidFill'), this.ctx.theme)?.rgb;
        if (color) look.line = color;
      }
    }
    return look;
  }

  get mutedColor(): Rgb {
    return this.muted;
  }

  get gridColor(): Rgb {
    return this.hairline;
  }

  get darkColor(): Rgb {
    return this.tx1;
  }

  /** The chart's ground, from its own properties or from the style part. */
  ground(box: Box, framed: boolean): void {
    const own = xmlChild(this.space, 'spPr');
    const styled = this.stylePart ? xmlChild(xmlChild(this.stylePart.root, 'chartArea') ?? this.stylePart.root, 'spPr') : undefined;
    const white = this.ctx.theme.colors.get(this.ctx.theme.map.bg1 ?? 'lt1') ?? [1, 1, 1];
    const base = styled ? this.paintOf(styled, white, null) : framed ? { fill: white, alpha: 1, line: this.hairline, width: 0.75 } : { fill: null, alpha: 1, line: null, width: 0.75 };
    if (styled && xmlChild(styled, 'noFill')) base.fill = null;
    const look = own ? this.paintOf(own, base.fill ?? white, base.line, base.width) : base;
    if (own && !xmlChild(own, 'solidFill') && !xmlChild(own, 'noFill')) look.fill = base.fill;
    if (look.fill || look.line) this.rect(box.x, box.y, box.w, box.h, look);
  }

  /** The title, taking its height off the top of the box. */
  title(chart: XmlNode, box: { top: number; left: number; right: number; bottom: number }): void {
    const node = xmlChild(chart, 'title');
    if (!node) return;
    const tx = xmlChild(node, 'tx');
    const data = tx ? xmlChild(tx, 'txData') : undefined;
    const rich = tx ? xmlChild(tx, 'rich') : undefined;
    const text = (data ? xmlText(xmlChild(data, 'v')) : '') || (rich ? xmlDescend(rich, 't').map(xmlText).join('') : '') || 'Chart Title';
    const richRun = rich ? (xmlDescend(rich, 'rPr')[0] ?? xmlDescend(rich, 'defRPr')[0]) : undefined;
    const l = this.look(node, 'title', 14);
    if (richRun?.attrs.sz) l.size = Number(richRun.attrs.sz) / 100;
    const color = richRun ? colorIn(xmlChild(richRun, 'solidFill'), this.ctx.theme)?.rgb : undefined;
    if (color) l.color = color;
    if (richRun?.attrs.b === '1') l.bold = true;
    const align = node.attrs.align === 'l' ? 0 : node.attrs.align === 'r' ? 1 : 0.5;
    const x = align === 0 ? box.left : align === 1 ? box.right : (box.left + box.right) / 2;
    const overlay = node.attrs.overlay === '1';
    this.text(text, x, box.top - l.size * 0.84, l, align);
    if (!overlay) box.top -= l.size * 1.55;
  }

  /** A row or column of colored squares with names, taking its room from the side it is on. */
  legend(chart: XmlNode, entries: Array<{ name: string; color: Rgb }>, box: { top: number; left: number; right: number; bottom: number }): void {
    const node = xmlChild(chart, 'legend');
    if (!node || !entries.length) return;
    const l = this.look(node, 'legend', 9);
    const pos = node.attrs.pos ?? 'r';
    const swatch = l.size * 0.66;
    const gap = l.size * 0.45;
    const between = l.size * 1.03;
    const widths = entries.map((e) => swatch + gap + this.width(e.name, l));
    const line = l.size * 1.35;
    const overlay = node.attrs.overlay === '1';
    if (pos === 't' || pos === 'b') {
      const total = widths.reduce((a, b) => a + b, 0) + between * (entries.length - 1);
      let x = (box.left + box.right - total) / 2;
      const y = pos === 't' ? box.top - l.size * 1.46 : box.bottom + line * 0.3;
      entries.forEach((e, i) => {
        this.rect(x, y + l.size * 0.05, swatch, swatch, { fill: e.color, alpha: 1, line: null, width: 0 });
        this.text(e.name, x + swatch + gap, y, l);
        x += widths[i] + between;
      });
      if (!overlay) {
        if (pos === 't') box.top -= l.size * 3;
        else box.bottom += l.size * 3;
      }
    } else {
      const widest = Math.max(...widths);
      const x = pos === 'l' ? box.left + 2 : box.right - widest - 2;
      let y = (box.top + box.bottom + line * entries.length) / 2 - line;
      entries.forEach((e) => {
        this.rect(x, y + l.size * 0.05, swatch, swatch, { fill: e.color, alpha: 1, line: null, width: 0 });
        this.text(e.name, x + swatch + gap, y, l);
        y -= line;
      });
      if (!overlay) {
        if (pos === 'l') box.left += widest + 8;
        else box.right -= widest + 8;
      }
    }
  }
}

interface Plot {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

function axisOf(area: XmlNode, id: string | undefined, kind: 'catScaling' | 'valScaling'): XmlNode | undefined {
  const axes = xmlChildren(area, 'axis');
  if (id !== undefined) {
    const found = axes.find((a) => a.attrs.id === id && xmlChild(a, kind));
    if (found) return found;
  }
  return axes.find((a) => xmlChild(a, kind));
}

function axisFormat(axis: XmlNode | undefined, sample: string | undefined): (v: number) => string {
  const code = axis ? xmlChild(axis, 'numFmt')?.attrs.formatCode : undefined;
  const use = code && !/^general$/i.test(code) ? code : sample && !/^general$/i.test(sample) ? sample : undefined;
  return (v) => (use ? formatCellValue(v, use).text : short(v));
}

/** A value axis at the left or right of a plot, with its gridlines. */
function drawValueAxis(p: ExPainter, axis: XmlNode | undefined, scale: Scale, plot: Plot, side: 'left' | 'right', format: (v: number) => string, grid: boolean, look: TextLook): void {
  const at = (v: number): number => plot.bottom + ((v - scale.min) / (scale.max - scale.min || 1)) * (plot.top - plot.bottom);
  const hidden = axis?.attrs.hidden === '1';
  const steps = Math.round((scale.max - scale.min) / scale.major);
  for (let i = 0; i <= steps; i++) {
    const v = scale.min + i * scale.major;
    const y = at(v);
    if (grid && axis && xmlChild(axis, 'majorGridlines')) {
      const pr = xmlChild(xmlChild(axis, 'majorGridlines')!, 'spPr');
      const paint = p.paintOf(pr, p.gridColor, p.gridColor);
      p.line(plot.left, y, plot.right, y, paint.line ?? p.gridColor, paint.width);
    }
    if (!hidden && axis && xmlChild(axis, 'tickLabels')) {
      if (side === 'left') p.text(format(v), plot.left - look.size * 0.73, y - look.size * 0.33, look, 1);
      else p.text(format(v), plot.right + look.size * 0.8, y - look.size * 0.33, look, 0);
    }
  }
}

function widestLabel(p: ExPainter, scale: Scale, format: (v: number) => string, look: TextLook): number {
  let widest = 0;
  const steps = Math.round((scale.max - scale.min) / scale.major);
  for (let i = 0; i <= steps; i++) widest = Math.max(widest, p.width(format(scale.min + i * scale.major), look));
  return widest;
}

/** Category names under the plot, turned if they would run into each other. */
function drawCategoryLabels(p: ExPainter, axis: XmlNode | undefined, names: string[], plot: Plot, look: TextLook, slot: number): void {
  if (axis?.attrs.hidden === '1' || (axis && !xmlChild(axis, 'tickLabels'))) return;
  const turned = names.some((n) => p.width(n, look) > slot * 0.98);
  names.forEach((name, i) => {
    const x = plot.left + slot * (i + 0.5);
    if (turned) p.text(name, x + look.size * 0.3, plot.bottom - look.size * 0.6, look, 1, 45);
    else p.text(name, x, plot.bottom - look.size * 1.68, look, 0.5);
  });
}

function dataLabelsOf(series: XmlNode): { show: boolean; value: boolean; category: boolean; name: boolean; separator: string; format?: string; node?: XmlNode } {
  const node = xmlChild(series, 'dataLabels');
  if (!node) return { show: false, value: false, category: false, name: false, separator: ', ' };
  const vis = xmlChild(node, 'visibility');
  const on = (k: string, d: boolean): boolean => (vis?.attrs[k] === undefined ? d : vis.attrs[k] === '1');
  return {
    show: true,
    value: on('value', true),
    category: on('categoryName', false),
    name: on('seriesName', false),
    separator: xmlText(xmlChild(node, 'separator')) || ', ',
    format: xmlChild(node, 'numFmt')?.attrs.formatCode,
    node,
  };
}

function pointPaints(series: XmlNode): Map<number, XmlNode | undefined> {
  const out = new Map<number, XmlNode | undefined>();
  for (const d of xmlChildren(series, 'dataPt')) out.set(Number(d.attrs.idx ?? 0), xmlChild(d, 'spPr'));
  return out;
}

function seriesName(series: XmlNode): string {
  const tx = xmlChild(series, 'tx');
  const data = tx ? xmlChild(tx, 'txData') : undefined;
  return data ? xmlText(xmlChild(data, 'v')) : '';
}

function drawWaterfall(p: ExPainter, chart: XmlNode, area: XmlNode, series: XmlNode, data: DataSet, plot: Plot): void {
  const names = data.levels[0] ?? [];
  const values = data.values;
  const layout = xmlChild(series, 'layoutPr');
  const subtotals = new Set((layout ? xmlDescend(layout, 'idx') : []).map((n) => Number(n.attrs.val)));
  const vis = layout ? xmlChild(layout, 'visibility') : undefined;
  const connectors = vis?.attrs.connectorLines !== '0';
  const seriesPr = xmlChild(series, 'spPr');
  const points = pointPaints(series);
  const labels = dataLabelsOf(series);
  const colors = { up: p.paintOf(seriesPr, p.accent(0)).fill ?? p.accent(0), down: p.accent(1), total: p.accent(2) };
  p.legend(chart, [{ name: 'Increase', color: colors.up }, { name: 'Decrease', color: colors.down }, { name: 'Total', color: colors.total }], plot);
  const bars: Array<{ from: number; to: number; kind: 'up' | 'down' | 'total'; value: number }> = [];
  let running = 0;
  values.forEach((raw, i) => {
    const v = raw ?? 0;
    if (subtotals.has(i)) {
      bars.push({ from: 0, to: v, kind: 'total', value: v });
      running = v;
    } else {
      bars.push({ from: running, to: running + v, kind: v >= 0 ? 'up' : 'down', value: v });
      running += v;
    }
  });
  const axisCat = axisOf(area, undefined, 'catScaling');
  const axisVal = axisOf(area, undefined, 'valScaling');
  const catLook = p.look(axisCat, 'categoryAxis', 9);
  const valLook = p.look(axisVal, 'valueAxis', 9);
  const low = Math.min(0, ...bars.flatMap((b) => [b.from, b.to]));
  const high = Math.max(0, ...bars.flatMap((b) => [b.from, b.to]));
  plot.bottom += catLook.size * 1.79;
  plot.top -= valLook.size * 0.52;
  const scale = niceScale(low, high, plot.top - plot.bottom, valLook.size, axisVal ? xmlChild(axisVal, 'valScaling') : undefined);
  const format = axisFormat(axisVal, data.format);
  plot.left += axisVal && xmlChild(axisVal, 'tickLabels') ? widestLabel(p, scale, format, valLook) + valLook.size * 0.73 - 1.1 : 0;
  drawValueAxis(p, axisVal, scale, plot, 'left', format, true, valLook);
  const at = (v: number): number => plot.bottom + ((v - scale.min) / (scale.max - scale.min || 1)) * (plot.top - plot.bottom);
  const slot = (plot.right - plot.left) / Math.max(1, bars.length);
  const gap = Number(xmlChild(axisCat ?? area, 'catScaling')?.attrs.gapWidth ?? 0.5);
  const barWidth = slot / (1 + (Number.isFinite(gap) ? gap : 0.5));
  p.line(plot.left, at(Math.max(0, scale.min)), plot.right, at(Math.max(0, scale.min)), p.gridColor, 0.75);
  const lineColor = p.gridColor;
  bars.forEach((b, i) => {
    const x = plot.left + slot * (i + 0.5) - barWidth / 2;
    const [y0, y1] = [at(Math.min(b.from, b.to)), at(Math.max(b.from, b.to))];
    const paint = p.paintOf(points.get(i) ?? undefined, colors[b.kind]);
    p.rect(x, y0, barWidth, Math.max(0.25, y1 - y0), paint);
    if (connectors && i + 1 < bars.length) {
      const y = at(b.to);
      p.line(x + barWidth, y, x + slot, y, lineColor, 0.75);
    }
    if (labels.show) {
      const text = labels.format ? formatCellValue(b.value, labels.format).text : formatCellValue(b.value, data.format).text;
      const look = p.look(labels.node, 'dataLabel', 9);
      if (b.value >= 0) p.text(text, x + barWidth / 2, y1 + look.size * 0.25, look, 0.5);
      else p.text(text, x + barWidth / 2, y0 - look.size * 1.05, look, 0.5);
    }
  });
  drawCategoryLabels(p, axisCat, names, plot, catLook, slot);
}

function drawFunnel(p: ExPainter, area: XmlNode, series: XmlNode, data: DataSet, plot: Plot): void {
  const names = data.levels[0] ?? [];
  const values = data.values.map((v) => v ?? 0);
  const axis = axisOf(area, undefined, 'catScaling');
  const look = p.look(axis, 'categoryAxis', 9);
  const gap = Number(xmlChild(axis ?? area, 'catScaling')?.attrs.gapWidth ?? 0.06);
  const widest = axis && xmlChild(axis, 'tickLabels') ? Math.max(0, ...names.map((n) => p.width(n, look))) + look.size * 0.55 : 0;
  plot.left += widest;
  const slot = (plot.top - plot.bottom) / Math.max(1, values.length);
  const height = slot / (1 + gap);
  const most = Math.max(1e-9, ...values.map(Math.abs));
  const mid = (plot.left + plot.right) / 2;
  const span = plot.right - plot.left;
  const pr = xmlChild(series, 'spPr');
  const points = pointPaints(series);
  const base = p.paintOf(pr, p.accent(0));
  const labels = dataLabelsOf(series);
  if (widest) p.line(plot.left, plot.bottom, plot.left, plot.top, p.gridColor, 0.75);
  values.forEach((v, i) => {
    const w = (Math.abs(v) / most) * span;
    const y = plot.top - slot * (i + 1) + (slot - height) / 2;
    p.rect(mid - w / 2, y, w, height, p.paintOf(points.get(i) ?? undefined, base.fill ?? p.accent(0)));
    if (widest) p.text(names[i] ?? '', plot.left - look.size * 0.4, y + height / 2 - look.size * 0.33, look, 1);
    if (labels.show && labels.value) {
      const l = p.look(labels.node, 'dataLabel', 9, [1, 1, 1]);
      p.text(labels.format ? formatCellValue(v, labels.format).text : formatCellValue(v, data.format).text, mid, y + height / 2 - l.size * 0.33, l, 0.5);
    }
  });
}

/** A tree of categories, with values summed up the branches. */
interface TreeNode {
  name: string;
  value: number;
  children: TreeNode[];
  index: number;
}

function buildTree(data: DataSet): TreeNode {
  const root: TreeNode = { name: '', value: 0, children: [], index: -1 };
  const depth = data.levels.length;
  data.values.forEach((raw, i) => {
    const v = raw ?? 0;
    if (v <= 0) return;
    let node = root;
    node.value += v;
    // Outermost level last in the file, and the first to divide things up.
    for (let d = depth - 1; d >= 0; d--) {
      const name = data.levels[d]?.[i] ?? '';
      if (!name && d > 0) continue;
      let child = node.children.find((c) => c.name === name);
      if (!child) {
        child = { name, value: 0, children: [], index: i };
        node.children.push(child);
      }
      child.value += v;
      node = child;
    }
  });
  const sort = (n: TreeNode): void => {
    n.children.sort((a, b) => b.value - a.value);
    n.children.forEach(sort);
  };
  sort(root);
  return root;
}

/** Excel's treemap: each largest piece in turn takes a slice across the shorter way of what is left. */
function sliceTree(nodes: TreeNode[], box: { x: number; y: number; w: number; h: number }): Array<{ node: TreeNode; x: number; y: number; w: number; h: number }> {
  const out: Array<{ node: TreeNode; x: number; y: number; w: number; h: number }> = [];
  let total = nodes.reduce((a, n) => a + n.value, 0);
  let { x, y, w, h } = box;
  for (const node of nodes) {
    const share = total > 0 ? node.value / total : 0;
    if (w >= h) {
      const cut = w * share;
      out.push({ node, x, y, w: cut, h });
      x += cut;
      w -= cut;
    } else {
      const cut = h * share;
      out.push({ node, x, y: y + h - cut, w, h: cut });
      h -= cut;
    }
    total -= node.value;
  }
  return out;
}

function drawTreemap(p: ExPainter, chart: XmlNode, series: XmlNode, data: DataSet, plot: Plot): void {
  const tree = buildTree(data);
  const white = p.paintOf(undefined, [1, 1, 1]).fill!;
  const hierarchical = tree.children.some((c) => c.children.length > 0);
  const colorOf = new Map(tree.children.map((c, i) => [c, p.accent(i)] as const));
  p.legend(chart, tree.children.map((c) => ({ name: c.name, color: colorOf.get(c)! })), plot);
  const box = { x: plot.left, y: plot.bottom, w: plot.right - plot.left, h: plot.top - plot.bottom };
  const labels = dataLabelsOf(series);
  const layout = xmlChild(series, 'layoutPr');
  const banner = xmlChild(layout ?? series, 'parentLabelLayout')?.attrs.val === 'banner';
  const points = pointPaints(series);
  const labelOf = (n: TreeNode): string => {
    const parts: string[] = [];
    if (labels.category) parts.push(n.name);
    if (labels.value) parts.push(labels.format ? formatCellValue(n.value, labels.format).text : formatCellValue(n.value, data.format).text);
    return parts.join(labels.separator);
  };
  const tile = (n: TreeNode, r: { x: number; y: number; w: number; h: number }, color: Rgb): void => {
    const paint = p.paintOf(points.get(n.index) ?? undefined, color, white, 0.75);
    p.rect(r.x, r.y, r.w, r.h, paint);
    if (labels.show) {
      const look = p.look(labels.node, 'dataLabel', 9, [1, 1, 1]);
      const text = labelOf(n);
      if (text && p.width(text, look) < r.w - 4 && r.h > look.size * 1.4) p.text(text, r.x + 3, r.y + r.h - look.size * 1.15, look);
    }
  };
  const fill = (nodes: TreeNode[], r: { x: number; y: number; w: number; h: number }, color: Rgb): void => {
    for (const piece of sliceTree(nodes, r)) {
      if (piece.node.children.length) fill(piece.node.children, piece, color);
      else tile(piece.node, piece, color);
    }
  };
  for (const piece of sliceTree(tree.children, box)) {
    const color = colorOf.get(piece.node)!;
    if (!piece.node.children.length || (piece.node.children.length === 1 && !piece.node.children[0].children.length && piece.node.children[0].name === piece.node.name)) {
      tile(piece.node, piece, color);
      continue;
    }
    if (banner && hierarchical) {
      const look = p.look(labels.node, 'dataLabel', 9, [1, 1, 1]);
      const strip = Math.min(piece.h * 0.3, look.size * 1.5);
      p.rect(piece.x, piece.y + piece.h - strip, piece.w, strip, { fill: color, alpha: 1, line: white, width: 0.75 });
      p.text(piece.node.name, piece.x + 3, piece.y + piece.h - strip + (strip - look.size) / 2 + look.size * 0.2, look);
      fill(piece.node.children, { x: piece.x, y: piece.y, w: piece.w, h: piece.h - strip }, color);
    } else fill(piece.node.children, piece, color);
  }
}

function drawSunburst(p: ExPainter, series: XmlNode, data: DataSet, plot: Plot): void {
  const tree = buildTree(data);
  let depth = 1;
  const measure = (n: TreeNode, d: number): void => {
    depth = Math.max(depth, d);
    n.children.forEach((c) => measure(c, d + 1));
  };
  tree.children.forEach((c) => measure(c, 1));
  const R = Math.min(plot.right - plot.left, plot.top - plot.bottom) / 2;
  const [cx, cy] = [(plot.left + plot.right) / 2, (plot.top + plot.bottom) / 2];
  const ring = R / (depth + 1);
  const labels = dataLabelsOf(series);
  const points = pointPaints(series);
  const white: Rgb = [1, 1, 1];
  // Clockwise from twelve o'clock. With y up on the page, angles here run the other way from those arcs are given in.
  const sector = (r0: number, r1: number, a0: number, a1: number): PathCommand[] => {
    const toPage = (path: PathCommand[]): PathCommand[] =>
      path.map((c): PathCommand => {
        if (c[0] === 'Z') return c;
        if (c[0] === 'C') return ['C', c[1], 2 * cy - c[2], c[3], 2 * cy - c[4], c[5], 2 * cy - c[6]];
        return [c[0], c[1], 2 * cy - c[2]];
      });
    const point = (r: number, a: number): [number, number] => [cx + r * Math.cos(((a - 90) * Math.PI) / 180), cy + r * Math.sin(((a - 90) * Math.PI) / 180)];
    const outerStart = point(r1, a0);
    const innerEnd = point(r0, a1);
    return toPage([['M', outerStart[0], outerStart[1]], ...arcTo(cx, cy, r1, r1, a0 - 90, a1 - a0), ['L', innerEnd[0], innerEnd[1]], ...arcTo(cx, cy, r0, r0, a1 - 90, a0 - a1), ['Z']]);
  };
  const walk = (nodes: TreeNode[], from: number, span: number, level: number, base: Rgb | null, total: number): void => {
    let at = from;
    nodes.forEach((n, i) => {
      const sweep = total > 0 ? (n.value / total) * span : 0;
      const color = base ?? p.accent(i);
      const shade = level > 1 ? lumMod(color, Math.max(0.55, 1 - 0.12 * (level - 1)), 0.05 * (level - 1)) : color;
      const [r0, r1] = [ring * level, ring * (level + 1)];
      const paint = p.paintOf(points.get(n.index) ?? undefined, shade, white, 0.75);
      p.path(sector(r0, r1, at, at + sweep), paint);
      if (labels.show && labels.category && sweep > 8) {
        const look = p.look(labels.node, 'dataLabel', 9, [1, 1, 1]);
        const mid = (((at + sweep / 2 - 90) * Math.PI) / 180);
        const r = (r0 + r1) / 2;
        p.text(n.name, cx + r * Math.cos(mid), 2 * cy - (cy + r * Math.sin(mid)) - look.size * 0.33, look, 0.5);
      }
      if (n.children.length) walk(n.children, at, sweep, level + 1, color, n.value);
      at += sweep;
    });
  };
  walk(tree.children, 0, 360, 1, null, tree.value);
}

interface Bin {
  label: string;
  count: number;
}

function binsOf(values: number[], binning: XmlNode): Bin[] {
  if (!values.length) return [];
  const sorted = [...values].sort((a, b) => a - b);
  const low = sorted[0];
  const high = sorted[sorted.length - 1];
  const rightClosed = binning.attrs.intervalClosed !== 'l';
  const under = binning.attrs.underflow && binning.attrs.underflow !== 'auto' ? Number(binning.attrs.underflow) : undefined;
  const over = binning.attrs.overflow && binning.attrs.overflow !== 'auto' ? Number(binning.attrs.overflow) : undefined;
  const sizeNode = xmlChild(binning, 'binSize');
  const countNode = xmlChild(binning, 'binCount');
  const start = under ?? low;
  const end = over ?? high;
  let width: number;
  if (sizeNode?.attrs.val) width = Number(sizeNode.attrs.val);
  else if (countNode?.attrs.val) width = (end - start) / Math.max(1, Number(countNode.attrs.val));
  else {
    // By the spread of the data, as Scott's rule has it, and up to a round figure.
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    const deviation = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, values.length - 1));
    const ideal = (3.5 * deviation) / Math.cbrt(values.length) || 1;
    const power = 10 ** Math.floor(Math.log10(ideal));
    width = ideal >= 1 ? Math.ceil(ideal) : Math.ceil(ideal / power) * power;
  }
  if (!(width > 0)) width = 1;
  const count = Math.max(1, Math.ceil((end - start) / width - 1e-9));
  const edges = Array.from({ length: count + 1 }, (_, i) => Number((start + i * width).toPrecision(12)));
  const name = (a: number, b: number, first: boolean): string => {
    const openLeft = rightClosed && !first;
    const openRight = !rightClosed && b < end;
    return `${openLeft ? '(' : '['}${short(a)}, ${short(b)}${openRight ? ')' : ']'}`;
  };
  const out: Bin[] = [];
  if (under !== undefined) out.push({ label: `≤${short(under)}`, count: values.filter((v) => v <= under).length });
  for (let i = 0; i < count; i++) {
    const [a, b] = [edges[i], edges[i + 1]];
    const inside = values.filter((v) => {
      if (rightClosed) return (v > a || (i === 0 && under === undefined && v === a)) && v <= b;
      return v >= a && (v < b || (i === count - 1 && over === undefined && v === b));
    }).length;
    out.push({ label: name(a, b, i === 0 && under === undefined), count: inside });
  }
  if (over !== undefined) out.push({ label: `>${short(over)}`, count: values.filter((v) => v > over).length });
  return out;
}

function drawColumns(p: ExPainter, area: XmlNode, seriesList: XmlNode[], data: Map<string, DataSet>, plot: Plot): void {
  const series = seriesList[0];
  const set = data.get(xmlChild(series, 'dataId')?.attrs.val ?? '0');
  if (!set) return;
  const layout = xmlChild(series, 'layoutPr');
  const binning = layout ? xmlChild(layout, 'binning') : undefined;
  const pareto = seriesList.some((s) => s.attrs.layoutId === 'paretoLine');
  let names: string[];
  let heights: number[];
  if (binning) {
    const bins = binsOf(set.values.filter((v): v is number => v !== null), binning);
    names = bins.map((b) => b.label);
    heights = bins.map((b) => b.count);
  } else {
    // Rows with one name go together, and a Pareto chart puts the largest first.
    const totals = new Map<string, number>();
    (set.levels[0] ?? []).forEach((n, i) => totals.set(n, (totals.get(n) ?? 0) + (set.values[i] ?? 0)));
    let rows = [...totals.entries()];
    if (pareto) rows = rows.sort((a, b) => b[1] - a[1]);
    names = rows.map((r) => r[0]);
    heights = rows.map((r) => r[1]);
  }
  const catAxis = axisOf(area, undefined, 'catScaling');
  const valAxis = axisOf(area, xmlChild(series, 'axisId')?.attrs.val, 'valScaling');
  const percentAxis = pareto ? axisOf(area, seriesList.find((s) => s.attrs.layoutId === 'paretoLine') ? xmlChild(seriesList.find((s) => s.attrs.layoutId === 'paretoLine')!, 'axisId')?.attrs.val : undefined, 'valScaling') : undefined;
  const catLook = p.look(catAxis, 'categoryAxis', 9);
  const valLook = p.look(valAxis, 'valueAxis', 9);
  plot.bottom += catLook.size * 1.79;
  plot.top -= valLook.size * 0.52;
  const scale = niceScale(Math.min(0, ...heights), Math.max(0, ...heights), plot.top - plot.bottom, valLook.size, valAxis ? xmlChild(valAxis, 'valScaling') : undefined);
  const format = axisFormat(valAxis, set.format);
  plot.left += valAxis && xmlChild(valAxis, 'tickLabels') ? widestLabel(p, scale, format, valLook) + valLook.size * 0.73 - 1.1 : 0;
  const percentScale: Scale = { min: 0, max: 1, major: 0.1 };
  const percentFormat = (v: number): string => `${Math.round(v * 100)}%`;
  if (percentAxis) plot.right -= p.width('100%', valLook) + valLook.size * 0.8 + 4.5;
  drawValueAxis(p, valAxis, scale, plot, 'left', format, true, valLook);
  if (percentAxis) drawValueAxis(p, percentAxis, percentScale, plot, 'right', percentFormat, false, valLook);
  const at = (v: number): number => plot.bottom + ((v - scale.min) / (scale.max - scale.min || 1)) * (plot.top - plot.bottom);
  const slot = (plot.right - plot.left) / Math.max(1, heights.length);
  const gap = Number(xmlChild(catAxis ?? area, 'catScaling')?.attrs.gapWidth ?? 0);
  const barWidth = slot / (1 + (Number.isFinite(gap) ? gap : 0));
  const pr = xmlChild(series, 'spPr');
  const paint = p.paintOf(pr, p.accent(0), lumMod(p.accent(0), 0.8, 0.2), 0.25);
  const points = pointPaints(series);
  const labels = dataLabelsOf(series);
  p.line(plot.left, at(0), plot.right, at(0), p.gridColor, 0.75);
  heights.forEach((h, i) => {
    const x = plot.left + slot * (i + 0.5) - barWidth / 2;
    const [y0, y1] = [at(Math.min(0, h)), at(Math.max(0, h))];
    p.rect(x, y0, barWidth, y1 - y0, p.paintOf(points.get(i) ?? undefined, paint.fill ?? p.accent(0), paint.line, paint.width));
    if (labels.show && labels.value) {
      const l = p.look(labels.node, 'dataLabel', 9);
      p.text(labels.format ? formatCellValue(h, labels.format).text : short(h), x + barWidth / 2, y1 + l.size * 0.25, l, 0.5);
    }
  });
  drawCategoryLabels(p, catAxis, names, plot, catLook, slot);
  if (pareto) {
    const total = heights.reduce((a, b) => a + b, 0) || 1;
    let running = 0;
    const lineSeries = seriesList.find((s) => s.attrs.layoutId === 'paretoLine')!;
    const look = p.paintOf(xmlChild(lineSeries, 'spPr'), p.accent(1), p.accent(1), 2.25);
    let ops = '';
    heights.forEach((h, i) => {
      running += h;
      const x = plot.left + slot * (i + 0.5);
      const y = plot.bottom + (running / total) * (plot.top - plot.bottom);
      ops += `${fmt(x)} ${fmt(y)} ${i ? 'l' : 'm'} `;
    });
    p.out += `q ${(look.line ?? p.accent(1)).map(fmt).join(' ')} RG ${fmt(look.width)} w 1 J 1 j ${ops}S Q\n`;
  }
}

function quartile(sorted: number[], q: number, inclusive: boolean): number {
  const n = sorted.length;
  if (n === 1) return sorted[0];
  const pos = inclusive ? q * (n - 1) : q * (n + 1) - 1;
  const clamped = Math.max(0, Math.min(n - 1, pos));
  const low = Math.floor(clamped);
  const high = Math.min(n - 1, low + 1);
  return sorted[low] + (sorted[high] - sorted[low]) * (clamped - low);
}

function drawBoxes(p: ExPainter, chart: XmlNode, area: XmlNode, seriesList: XmlNode[], data: Map<string, DataSet>, plot: Plot): void {
  const groups: string[] = [];
  for (const s of seriesList) for (const n of data.get(xmlChild(s, 'dataId')?.attrs.val ?? '0')?.levels[0] ?? ['']) if (!groups.includes(n)) groups.push(n);
  if (!groups.length) groups.push('');
  p.legend(chart, seriesList.length > 1 ? seriesList.map((s, i) => ({ name: seriesName(s), color: p.paintOf(xmlChild(s, 'spPr'), p.accent(i)).fill ?? p.accent(i) })) : [], plot);
  const catAxis = axisOf(area, undefined, 'catScaling');
  const valAxis = axisOf(area, undefined, 'valScaling');
  const catLook = p.look(catAxis, 'categoryAxis', 9);
  const valLook = p.look(valAxis, 'valueAxis', 9);
  plot.bottom += catLook.size * 1.79;
  plot.top -= valLook.size * 0.52;
  const every = seriesList.flatMap((s) => (data.get(xmlChild(s, 'dataId')?.attrs.val ?? '0')?.values ?? []).filter((v): v is number => v !== null));
  const scale = niceScale(Math.min(0, ...every), Math.max(0, ...every), plot.top - plot.bottom, valLook.size, valAxis ? xmlChild(valAxis, 'valScaling') : undefined);
  const format = axisFormat(valAxis, seriesList.length ? data.get(xmlChild(seriesList[0], 'dataId')?.attrs.val ?? '0')?.format : undefined);
  plot.left += valAxis && xmlChild(valAxis, 'tickLabels') ? widestLabel(p, scale, format, valLook) + valLook.size * 0.73 - 1.1 : 0;
  drawValueAxis(p, valAxis, scale, plot, 'left', format, true, valLook);
  const at = (v: number): number => plot.bottom + ((v - scale.min) / (scale.max - scale.min || 1)) * (plot.top - plot.bottom);
  const slot = (plot.right - plot.left) / groups.length;
  const gap = Number(xmlChild(catAxis ?? area, 'catScaling')?.attrs.gapWidth ?? 1);
  const span = slot / (1 + (Number.isFinite(gap) ? gap : 1));
  const each = span / Math.max(1, seriesList.length);
  p.line(plot.left, at(Math.max(0, scale.min)), plot.right, at(Math.max(0, scale.min)), p.gridColor, 0.75);
  seriesList.forEach((series, si) => {
    const set = data.get(xmlChild(series, 'dataId')?.attrs.val ?? '0');
    if (!set) return;
    const layout = xmlChild(series, 'layoutPr');
    const stats = layout ? xmlChild(layout, 'statistics') : undefined;
    const vis = layout ? xmlChild(layout, 'visibility') : undefined;
    const show = (name: string, d: boolean): boolean => (vis?.attrs[name] === undefined ? d : vis.attrs[name] === '1');
    const inclusive = stats?.attrs.quartileMethod === 'inclusive';
    const base = p.paintOf(xmlChild(series, 'spPr'), p.accent(si)).fill ?? p.accent(si);
    const lineColor = lumMod(base, 0.75);
    groups.forEach((group, gi) => {
      const names = set.levels[0];
      const values = set.values.filter((v, i): v is number => v !== null && (!names || (names[i] ?? '') === group)).sort((a, b) => a - b);
      if (!values.length) return;
      const [q1, q2, q3] = [quartile(values, 0.25, inclusive), quartile(values, 0.5, inclusive), quartile(values, 0.75, inclusive)];
      const iqr = q3 - q1;
      const inside = values.filter((v) => v >= q1 - 1.5 * iqr && v <= q3 + 1.5 * iqr);
      const [lowWhisker, highWhisker] = [inside[0] ?? q1, inside[inside.length - 1] ?? q3];
      const center = plot.left + slot * (gi + 0.5) - span / 2 + each * (si + 0.5);
      const half = each * 0.5;
      const cap = half * 0.3;
      p.line(center, at(lowWhisker), center, at(q1), lineColor, 0.75);
      p.line(center, at(q3), center, at(highWhisker), lineColor, 0.75);
      p.line(center - cap, at(lowWhisker), center + cap, at(lowWhisker), lineColor, 0.75);
      p.line(center - cap, at(highWhisker), center + cap, at(highWhisker), lineColor, 0.75);
      p.rect(center - half, at(q1), half * 2, at(q3) - at(q1), { fill: base, alpha: 1, line: lineColor, width: 0.75 });
      p.line(center - half, at(q2), center + half, at(q2), lineColor, 0.75);
      const dot = (v: number): void => {
        const r = 1.8;
        const y = at(v);
        p.out += `q ${lineColor.map(fmt).join(' ')} rg ${fmt(center - r)} ${fmt(y)} m ${fmt(center)} ${fmt(y + r)} l ${fmt(center + r)} ${fmt(y)} l ${fmt(center)} ${fmt(y - r)} l h f Q\n`;
      };
      if (show('nonoutliers', true)) for (const v of inside) dot(v);
      if (show('outliers', true)) for (const v of values) if (v < q1 - 1.5 * iqr || v > q3 + 1.5 * iqr) dot(v);
      const mean = values.reduce((a, b) => a + b, 0) / values.length;
      if (show('meanMarker', true)) {
        const [m, r] = [at(mean), 2];
        p.line(center - r, m - r, center + r, m + r, lineColor, 0.75);
        p.line(center - r, m + r, center + r, m - r, lineColor, 0.75);
      }
      if (show('meanLine', false)) p.line(center - half, at(mean), center + half, at(mean), lineColor, 0.75);
    });
  });
  drawCategoryLabels(p, catAxis, groups, plot, catLook, slot);
}

/** Whether a part is one of these charts. */
export function isChartEx(part: Part): boolean {
  return localName(part.root.name) === 'chartSpace' && !!xmlChild(part.root, 'chartData');
}

/** Page operators for a chart filling a box. */
export function drawChartEx(dr: DrawingReader, part: Part, ctx: DrawContext, box: Box, options: ChartExOptions = {}): string {
  const space = part.root;
  const chart = xmlChild(space, 'chart');
  const area = chart ? xmlChild(chart, 'plotArea') : undefined;
  const region = area ? xmlChild(area, 'plotAreaRegion') : undefined;
  const list = region ? xmlChildren(region, 'series') : [];
  if (!chart || !area || !list.length) {
    dr.notes.add('A kind of chart this does not draw was left out.');
    return '';
  }
  const kind = list[0].attrs.layoutId ?? '';
  const data = readDataSets(space, options);
  const painter = new ExPainter(dr, ctx, space, dr.pkgOf(part, 'chartStyle'));
  painter.ground(box, !!options.framed);
  const pad = 6.5;
  const plot: Plot = { top: box.y + box.h - 7, bottom: box.y + pad, left: box.x + pad, right: box.x + box.w - pad };
  painter.title(chart, plot);
  const first = data.get(xmlChild(list[0], 'dataId')?.attrs.val ?? '0');
  if (!first) {
    dr.notes.add('A chart with no data to read was left out.');
    return '';
  }
  switch (kind) {
    case 'waterfall':
      drawWaterfall(painter, chart, area, list[0], first, plot);
      break;
    case 'funnel':
      drawFunnel(painter, area, list[0], first, plot);
      break;
    case 'treemap':
      drawTreemap(painter, chart, list[0], first, plot);
      break;
    case 'sunburst':
      drawSunburst(painter, list[0], first, plot);
      break;
    case 'clusteredColumn':
      drawColumns(painter, area, list, data, plot);
      break;
    case 'boxWhisker':
      drawBoxes(painter, chart, area, list, data, plot);
      break;
    default:
      dr.notes.add(kind === 'regionMap' ? 'A map chart was left out, since drawing one needs map data from an online service.' : 'A kind of chart this does not draw was left out.');
      return '';
  }
  return `q ${fmt(box.x)} ${fmt(box.y)} ${fmt(box.w)} ${fmt(box.h)} re W n\n${painter.out}Q\n`;
}
