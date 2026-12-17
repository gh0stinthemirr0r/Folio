/**
 * Charts in Office files, drawn from the numbers the file keeps with them. Slides and sheets hold the same
 * kind of chart, so both come here. 3-D bars and columns are drawn with depth, and 3-D pies tilted with a side, as the chart's
 * view asks; 3-D lines, areas and surfaces are drawn flat, since what they say is the same.
 */
import { formatNumber as fmt } from '../objects';
import { XmlNode, localName, xmlChild, xmlChildren, xmlDescend, xmlText } from '../xml';
import { fontsOf } from '../fonts/embed';
import { addFontResource } from '../edit/stamping';
import { hexString } from '../annots/appearance';
import { Box, DrawContext, DrawingReader, Part, Rgb, Theme, colorIn, mixInLight, pt } from './drawingml';
import { arcTo, ellipsePath, PathCommand } from './shapes';
import { formatCellValue } from './numfmt';

interface Series {
  name: string;
  cats: string[];
  vals: Array<number | null>;
  xs: Array<number | null>;
  sizes: Array<number | null>;
  format?: string;
  spPr?: XmlNode;
  points: Map<number, XmlNode>;
  index: number;
  order: number;
  labels?: XmlNode;
  marker?: XmlNode;
  smooth: boolean;
}

type GroupKind = 'bar' | 'line' | 'area' | 'pie' | 'doughnut' | 'scatter' | 'bubble' | 'radar';

interface ChartGroup {
  kind: GroupKind;
  node: XmlNode;
  /** A 3-D chart, drawn with depth where Folio can. */
  threeD: boolean;
  series: Series[];
  horizontal: boolean;
  grouping: string;
  axisIds: string[];
  markers: boolean;
  labels?: XmlNode;
}

interface Scale {
  min: number;
  max: number;
  major: number;
  log: number;
}

const GREY: Rgb = [0.53, 0.53, 0.53];

/** Reads the values a chart keeps beside its references, or asks for them when it keeps none. */
function readValues(node: XmlNode | undefined, cells?: (ref: string) => Array<string | number | null>): { values: Array<string | null>; format?: string } {
  if (!node) return { values: [] };
  const holder = xmlChildren(node)[0];
  if (!holder) return { values: [] };
  const cache = xmlChild(holder, 'strCache') ?? xmlChild(holder, 'numCache') ?? xmlChild(holder, 'multiLvlStrCache') ?? holder;
  const count = Number(xmlChild(cache, 'ptCount')?.attrs.val ?? 0);
  const format = xmlText(xmlChild(cache, 'formatCode')) || undefined;
  const levels = localName(cache.name) === 'multiLvlStrCache' ? xmlChildren(cache, 'lvl') : [cache];
  const points = xmlChildren(levels[0] ?? cache, 'pt');
  if (!points.length && !count) {
    const ref = xmlText(xmlChild(holder, 'f'));
    if (ref && cells) return { values: cells(ref).map((v) => (v === null ? null : String(v))) };
    return { values: [] };
  }
  const values: Array<string | null> = Array.from({ length: Math.max(count, 0) }, () => null);
  for (const p of points) {
    const i = Number(p.attrs.idx ?? 0);
    if (i >= 0 && i < 100000) values[i] = xmlText(xmlChild(p, 'v'));
  }
  return { values, format };
}

function readGroups(area: XmlNode, cells?: (ref: string) => Array<string | number | null>): ChartGroup[] {
  const groups: ChartGroup[] = [];
  const kinds: Record<string, GroupKind> = { barChart: 'bar', bar3DChart: 'bar', lineChart: 'line', line3DChart: 'line', stockChart: 'line', areaChart: 'area', area3DChart: 'area', pieChart: 'pie', pie3DChart: 'pie', ofPieChart: 'pie', doughnutChart: 'doughnut', scatterChart: 'scatter', bubbleChart: 'bubble', radarChart: 'radar' };
  for (const node of xmlChildren(area)) {
    const kind = kinds[localName(node.name)];
    if (!kind) continue;
    const threeD = /3DChart$/.test(localName(node.name));
    const series: Series[] = xmlChildren(node, 'ser').map((s, i) => {
      const cat = readValues(xmlChild(s, 'cat') ?? xmlChild(s, 'xVal'), cells);
      const val = readValues(xmlChild(s, 'val') ?? xmlChild(s, 'yVal'), cells);
      const size = readValues(xmlChild(s, 'bubbleSize'), cells);
      const tx = xmlChild(s, 'tx');
      const number = (v: string | null | undefined): number | null => {
        if (v === null || v === undefined || v === '') return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      };
      const points = new Map<number, XmlNode>();
      for (const d of xmlChildren(s, 'dPt')) {
        const pr = xmlChild(d, 'spPr');
        if (pr) points.set(Number(xmlChild(d, 'idx')?.attrs.val ?? -1), pr);
      }
      return {
        name: tx ? (readValues(tx, cells).values[0] ?? (xmlText(xmlChild(tx, 'v')) || '')) : '',
        cats: cat.values.map((v) => {
          if (v === null) return '';
          const n = Number(v);
          return cat.format && v !== '' && Number.isFinite(n) ? formatCellValue(n, cat.format).text : v;
        }),
        vals: val.values.map(number),
        xs: cat.values.map(number),
        sizes: size.values.map(number),
        format: val.format,
        spPr: xmlChild(s, 'spPr'),
        points,
        index: Number(xmlChild(s, 'idx')?.attrs.val ?? i),
        order: Number(xmlChild(s, 'order')?.attrs.val ?? i),
        labels: xmlChild(s, 'dLbls'),
        marker: xmlChild(s, 'marker'),
        smooth: xmlChild(s, 'smooth')?.attrs.val === '1',
      };
    });
    series.sort((a, b) => a.order - b.order);
    groups.push({
      kind,
      threeD,
      node,
      series,
      horizontal: xmlChild(node, 'barDir')?.attrs.val === 'bar',
      grouping: xmlChild(node, 'grouping')?.attrs.val ?? (kind === 'bar' ? 'clustered' : 'standard'),
      axisIds: xmlChildren(node, 'axId').map((a) => a.attrs.val),
      markers: localName(node.name) === 'scatterChart' || xmlChild(node, 'marker')?.attrs.val === '1',
      labels: xmlChild(node, 'dLbls'),
    });
  }
  return groups;
}

/** Round numbers for an axis, in the way charts usually choose them. */
function chooseScale(low: number, high: number, length: number, fontSize: number, axis: XmlNode | undefined, percent: boolean): Scale {
  const scaling = axis ? xmlChild(axis, 'scaling') : undefined;
  const fixedMin = scaling ? xmlChild(scaling, 'min')?.attrs.val : undefined;
  const fixedMax = scaling ? xmlChild(scaling, 'max')?.attrs.val : undefined;
  const given = axis ? xmlChild(axis, 'majorUnit')?.attrs.val : undefined;
  const logBase = scaling ? Number(xmlChild(scaling, 'logBase')?.attrs.val ?? 0) : 0;
  if (percent) return { min: 0, max: 1, major: given ? Number(given) : 0.1, log: 0 };
  if (logBase > 1) {
    const min = fixedMin !== undefined ? Number(fixedMin) : logBase ** Math.floor(Math.log(Math.max(low, 1e-9)) / Math.log(logBase));
    const max = fixedMax !== undefined ? Number(fixedMax) : logBase ** Math.ceil(Math.log(Math.max(high, 1e-9)) / Math.log(logBase));
    return { min, max, major: logBase, log: logBase };
  }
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
  const room = Math.max(2, Math.floor(length / (fontSize * 2.2)));
  const rough = span / room;
  const power = 10 ** Math.floor(Math.log10(rough));
  const nice = [1, 2, 5, 10].map((m) => m * power).find((m) => m >= rough) ?? 10 * power;
  const major = given ? Number(given) : nice;
  const upper = high > 0 && fixedMax === undefined ? Math.ceil((max + span * 0.05) / major - 1e-9) * major : max;
  const lower = fixedMin === undefined ? (min === 0 ? 0 : Math.floor((min - (min < 0 ? span * 0.05 : 0)) / major + 1e-9) * major) : min;
  return { min: fixedMin !== undefined ? Number(fixedMin) : lower, max: fixedMax !== undefined ? Number(fixedMax) : upper <= lower ? lower + major : upper, major, log: 0 };
}

export interface ChartOptions {
  /** Excel gives a chart a white ground and a border unless told otherwise. PowerPoint gives it neither. */
  framed?: boolean;
  cells?: (ref: string) => Array<string | number | null>;
}

class ChartPainter {
  out = '';
  private readonly theme: Theme;
  private textColor: Rgb;
  private baseSize: number;
  private family: string;

  constructor(
    private readonly dr: DrawingReader,
    private readonly ctx: DrawContext,
    private readonly space: XmlNode,
    private readonly box: Box,
  ) {
    this.theme = ctx.theme;
    const tx = xmlChild(space, 'txPr');
    const def = tx ? xmlDescend(tx, 'defRPr')[0] : undefined;
    this.baseSize = def?.attrs.sz ? Number(def.attrs.sz) / 100 : 10;
    this.textColor = (def ? colorIn(xmlChild(def, 'solidFill'), this.theme)?.rgb : undefined) ?? this.theme.colors.get(this.theme.map.tx1 ?? 'dk1') ?? [0, 0, 0];
    this.family = (def ? xmlChild(def, 'latin')?.attrs.typeface : undefined) ?? this.theme.minorFont;
    if (this.family.startsWith('+mj')) this.family = this.theme.majorFont;
    else if (this.family.startsWith('+mn')) this.family = this.theme.minorFont;
  }

  private rawStyle(node: XmlNode | undefined): { size: number; bold: boolean; italic: boolean; color: Rgb; rotate: number } {
    const tx = node ? xmlChild(node, 'txPr') : undefined;
    const def = tx ? xmlDescend(tx, 'defRPr')[0] : undefined;
    const body = tx ? xmlChild(tx, 'bodyPr') : undefined;
    return {
      size: def?.attrs.sz ? Number(def.attrs.sz) / 100 : this.baseSize,
      bold: def?.attrs.b === '1',
      italic: def?.attrs.i === '1',
      color: (def ? colorIn(xmlChild(def, 'solidFill'), this.theme)?.rgb : undefined) ?? this.textColor,
      rotate: body?.attrs.rot ? Number(body.attrs.rot) / 60000 : 0,
    };
  }

  private widthOf(text: string, size: number, bold = false): number {
    return fontsOf(this.dr.doc).forFamily(this.family, text || ' ', { bold }).widthOf(text, size);
  }

  /** One line of text. Align is where x falls: 0 at its left, 0.5 in its middle, 1 at its right. */
  private label(text: string, x: number, y: number, o: { size: number; bold?: boolean; italic?: boolean; color?: Rgb; align?: number; rotate?: number }): void {
    if (!text) return;
    const font = fontsOf(this.dr.doc).forFamily(this.family, text, { bold: o.bold, italic: o.italic });
    const res = addFontResource(this.dr.doc, this.ctx.page, font);
    const w = font.widthOf(text, o.size);
    const color = (o.color ?? this.textColor).map(fmt).join(' ');
    const shift = -(o.align ?? 0) * w;
    if (o.rotate) {
      const a = (o.rotate * Math.PI) / 180;
      const [c, s] = [Math.cos(a), Math.sin(a)];
      this.out += `BT ${color} rg /${res} ${fmt(o.size)} Tf ${fmt(c)} ${fmt(s)} ${fmt(-s)} ${fmt(c)} ${fmt(x + shift * c)} ${fmt(y + shift * s)} Tm ${hexString(font.encodeString(text))} Tj ET\n`;
    } else this.out += `BT ${color} rg /${res} ${fmt(o.size)} Tf ${fmt(x + shift)} ${fmt(y)} Td ${hexString(font.encodeString(text))} Tj ET\n`;
  }

  private seriesColor(s: Series, i: number, total: number, palette: number): Rgb {
    const accent = (k: number): Rgb => this.theme.colors.get(`accent${(k % 6) + 1}`) ?? GREY;
    if (palette === 1) {
      const g = 0.25 + (0.55 * i) / Math.max(1, total);
      return [g, g, g];
    }
    if (palette >= 3 && palette <= 8) {
      // A single accent, from darker to lighter.
      const base = accent(palette - 3);
      const t = total > 1 ? i / (total - 1) : 0.5;
      return t < 0.5 ? mixInLight(base, 0.58 + t * 0.84, false) : mixInLight(base, 1 - (t - 0.5) * 0.84, true);
    }
    void s;
    const k = i % 6;
    const round = Math.floor(i / 6);
    const c = accent(k);
    return (round ? c.map((v) => v * (1 - 0.2 * round)) : c) as Rgb;
  }

  private paintOf(pr: XmlNode | undefined, fallback: Rgb): { fill: string; line: string; rgb: Rgb; noFill: boolean; noLine: boolean; width: number } {
    let rgb = fallback;
    let noFill = false;
    let noLine = false;
    let width = 0.75;
    let lineRgb: Rgb | null = null;
    let alpha = 1;
    if (pr) {
      if (xmlChild(pr, 'noFill')) noFill = true;
      const solid = xmlChild(pr, 'solidFill');
      const grad = xmlChild(pr, 'gradFill');
      const paint = solid ? colorIn(solid, this.theme) : grad ? colorIn(xmlDescend(grad, 'gs')[0], this.theme) : null;
      if (paint) {
        rgb = paint.rgb;
        alpha = paint.alpha;
      }
      const ln = xmlChild(pr, 'ln');
      if (ln) {
        if (xmlChild(ln, 'noFill')) noLine = true;
        lineRgb = colorIn(xmlChild(ln, 'solidFill'), this.theme)?.rgb ?? null;
        if (ln.attrs.w) width = pt(ln.attrs.w);
      }
    }
    return {
      fill: `${this.dr.alphaOp(alpha, this.ctx.page)}${rgb.map(fmt).join(' ')} rg `,
      line: lineRgb ? `${lineRgb.map(fmt).join(' ')} RG ${fmt(width)} w ` : '',
      rgb: lineRgb ?? rgb,
      noFill,
      noLine,
      width,
    };
  }

  private rect(x: number, y: number, w: number, h: number, ops: string): void {
    this.out += `q ${ops}${fmt(x)} ${fmt(y)} ${fmt(w)} ${fmt(h)} re ${/RG/.test(ops) && /rg/.test(ops) ? 'B' : /RG/.test(ops) ? 'S' : 'f'} Q\n`;
  }

  private lineBetween(x0: number, y0: number, x1: number, y1: number, color: Rgb, width: number, dash = ''): void {
    this.out += `q ${color.map(fmt).join(' ')} RG ${fmt(width)} w ${dash}${fmt(x0)} ${fmt(y0)} m ${fmt(x1)} ${fmt(y1)} l S Q\n`;
  }

  private titleOf(node: XmlNode | undefined, fallback: string): { text: string; size: number; bold: boolean; italic: boolean; color: Rgb } | null {
    if (!node) return null;
    const tx = xmlChild(node, 'tx');
    const rich = tx ? xmlChild(tx, 'rich') : undefined;
    const fromRef = tx && !rich ? readValues(tx).values[0] : undefined;
    const paragraphs = rich ? xmlChildren(rich, 'p').map((p) => xmlDescend(p, 't').map(xmlText).join('')).filter(Boolean) : [];
    const text = paragraphs.join(' ') || fromRef || fallback;
    if (!text) return null;
    const run = rich ? (xmlDescend(rich, 'rPr')[0] ?? xmlDescend(rich, 'defRPr')[0]) : undefined;
    const paragraphDefault = rich ? xmlDescend(rich, 'defRPr')[0] : undefined;
    const pick = (name: string): string | undefined => run?.attrs[name] ?? paragraphDefault?.attrs[name];
    const color = (run ? colorIn(xmlChild(run, 'solidFill'), this.theme)?.rgb : undefined) ?? (paragraphDefault ? colorIn(xmlChild(paragraphDefault, 'solidFill'), this.theme)?.rgb : undefined) ?? this.textColor;
    return { text, size: pick('sz') ? Number(pick('sz')) / 100 : this.baseSize * 1.4, bold: pick('b') !== '0', italic: pick('i') === '1', color };
  }

  /** How a 3-D chart is turned, from its view: degrees up and round, and how deep, as a share of a bar's width. */
  private view3d = { rotX: 15, rotY: 20, depth: 1 };

  /** Where the back of something of the given depth lies, from its front, on the page. */
  private depthOffset(depth: number): [number, number] {
    const { rotX, rotY } = this.view3d;
    // Office's right-angled axes: the depth runs up and to the right, more of it showing the more the chart is turned.
    const across = Math.max(0.25, Math.sin((Math.max(5, Math.min(80, Math.abs(rotY))) * Math.PI) / 180) + 0.3);
    const up = Math.max(0.2, Math.sin((Math.max(5, Math.min(80, Math.abs(rotX))) * Math.PI) / 180) + 0.25);
    return [depth * across * (rotY < 0 ? -1 : 1), depth * up];
  }

  draw(groups: ChartGroup[], framed: boolean): void {
    const space = this.space;
    const chart = xmlChild(space, 'chart')!;
    const area = xmlChild(chart, 'plotArea')!;
    const view = xmlChild(chart, 'view3D');
    if (groups.some((g) => g.threeD)) {
      const num = (name: string, d: number): number => {
        const v = Number(view ? xmlChild(view, name)?.attrs.val : undefined);
        return Number.isFinite(v) ? v : d;
      };
      const pie3d = groups.some((g) => g.threeD && g.kind === 'pie');
      this.view3d = { rotX: num('rotX', pie3d ? 30 : 15), rotY: num('rotY', 20), depth: num('depthPercent', 100) / 100 };
    }
    const box = this.box;
    const ground = xmlChild(space, 'spPr');
    if (framed || ground) {
      const paint = this.paintOf(ground, [1, 1, 1]);
      const groundLine = framed && (!ground || !xmlChild(ground, 'ln')) ? `${GREY.map(fmt).join(' ')} RG 0.75 w ` : paint.line;
      const filled = framed ? !paint.noFill : !!ground && !paint.noFill && (!!xmlChild(ground, 'solidFill') || !!xmlChild(ground, 'gradFill'));
      const roundNode = xmlChild(space, 'roundedCorners');
      const rounded = framed && (roundNode ? roundNode.attrs.val !== '0' : true);
      if (rounded) {
        // A rectangle with its corners rounded: about the size Excel uses, whatever the chart's size.
        const r = Math.min(10, box.w / 4, box.h / 4);
        const [x0, y0, x1, y1] = [box.x, box.y, box.x + box.w, box.y + box.h];
        const k = r * 0.5523;
        const path = `${fmt(x0 + r)} ${fmt(y0)} m ${fmt(x1 - r)} ${fmt(y0)} l ${fmt(x1 - r + k)} ${fmt(y0)} ${fmt(x1)} ${fmt(y0 + r - k)} ${fmt(x1)} ${fmt(y0 + r)} c ${fmt(x1)} ${fmt(y1 - r)} l ${fmt(x1)} ${fmt(y1 - r + k)} ${fmt(x1 - r + k)} ${fmt(y1)} ${fmt(x1 - r)} ${fmt(y1)} c ${fmt(x0 + r)} ${fmt(y1)} l ${fmt(x0 + r - k)} ${fmt(y1)} ${fmt(x0)} ${fmt(y1 - r + k)} ${fmt(x0)} ${fmt(y1 - r)} c ${fmt(x0)} ${fmt(y0 + r)} l ${fmt(x0)} ${fmt(y0 + r - k)} ${fmt(x0 + r - k)} ${fmt(y0)} ${fmt(x0 + r)} ${fmt(y0)} c h `;
        if (filled) this.out += `q ${paint.fill}${path}f Q\n`;
        if (groundLine && !paint.noLine) this.out += `q ${groundLine}${path}S Q\n`;
      } else {
        if (filled) this.rect(box.x, box.y, box.w, box.h, paint.fill);
        if (groundLine && !paint.noLine) this.rect(box.x, box.y, box.w, box.h, groundLine);
      }
    }
    const pad = Math.max(4, Math.min(box.w, box.h) * 0.025);
    let top = box.y + box.h - pad;
    let bottom = box.y + pad;
    let left = box.x + pad;
    let right = box.x + box.w - pad;
    const allSeries = groups.flatMap((g) => g.series);
    const palette = (() => {
      const style = xmlDescend(space, 'style').map((s) => Number(s.attrs.val)).find((v) => v > 0);
      return style ? ((style - 1) % 8) + 1 : 2;
    })();
    // A chart of one series is named for it, unless told not to be.
    const deleted = xmlChild(chart, 'autoTitleDeleted')?.attrs.val === '1';
    const titleNode = xmlChild(chart, 'title');
    const title = titleNode ? this.titleOf(titleNode, allSeries.length === 1 ? allSeries[0].name : 'Chart Title') : !deleted && allSeries.length === 1 && allSeries[0].name ? { text: allSeries[0].name, size: this.baseSize * 1.4, bold: true, italic: false, color: this.textColor } : null;
    if (title) {
      this.label(title.text, box.x + box.w / 2, top - title.size * 0.9, { ...title, align: 0.5 });
      top -= title.size * 1.4;
    }
    const pie = groups.some((g) => g.kind === 'pie' || g.kind === 'doughnut');
    const legendNode = xmlChild(chart, 'legend');
    const legendStyle = this.rawStyle(legendNode);
    const legendItems: Array<{ text: string; rgb: Rgb; isLine: boolean }> = [];
    if (legendNode) {
      if (pie) {
        const first = groups.find((g) => g.kind === 'pie' || g.kind === 'doughnut')!.series[0];
        (first?.cats.length ? first.cats : first?.vals.map((_, i) => String(i + 1)) ?? []).forEach((c, i) => legendItems.push({ text: c, rgb: this.paintOf(first.points.get(i), this.seriesColor(first, i, first.vals.length, palette)).rgb, isLine: false }));
      } else {
        for (const g of groups) {
          g.series.forEach((s) => {
            const i = allSeries.indexOf(s);
            const fallback = this.seriesColor(s, i, allSeries.length, palette);
            const p = this.paintOf(s.spPr, fallback);
            legendItems.push({ text: s.name || `Series${i + 1}`, rgb: g.kind === 'line' || g.kind === 'scatter' ? p.rgb : this.paintOf(s.spPr && xmlChild(s.spPr, 'ln') ? undefined : s.spPr, p.rgb).rgb, isLine: g.kind === 'line' || (g.kind === 'scatter' && !p.noLine) });
          });
        }
      }
      for (const e of xmlChildren(legendNode, 'legendEntry')) {
        if (xmlChild(e, 'delete')?.attrs.val === '1') {
          const k = Number(xmlChild(e, 'idx')?.attrs.val ?? -1);
          if (k >= 0 && k < legendItems.length) legendItems[k].text = '';
        }
      }
    }
    const shown = legendItems.filter((l) => l.text);
    const overlay = legendNode ? xmlChild(legendNode, 'overlay')?.attrs.val === '1' : false;
    const position = legendNode ? (xmlChild(legendNode, 'legendPos')?.attrs.val ?? 'r') : 'r';
    const size = legendStyle.size;
    if (shown.length) {
      const swatch = size * 0.75;
      const entry = (l: { text: string }): number => swatch + size * 0.4 + this.widthOf(l.text, size) + size;
      if (position === 'b' || position === 't') {
        const rows: Array<typeof shown> = [[]];
        let used = 0;
        for (const l of shown) {
          if (used + entry(l) > right - left && rows[rows.length - 1].length) {
            rows.push([]);
            used = 0;
          }
          rows[rows.length - 1].push(l);
          used += entry(l);
        }
        const height = rows.length * size * 1.35;
        let y = position === 't' ? top - size : bottom + height - size;
        for (const row of rows) {
          let x = box.x + (box.w - row.reduce((a, l) => a + entry(l), 0)) / 2;
          for (const l of row) {
            this.swatch(l, x, y, swatch);
            this.label(l.text, x + swatch + size * 0.4, y, { ...legendStyle });
            x += entry(l);
          }
          y -= size * 1.35;
        }
        if (!overlay) {
          if (position === 't') top -= height + size * 0.3;
          else bottom += height + size * 0.3;
        }
      } else {
        const width = Math.min((right - left) * 0.45, Math.max(...shown.map(entry)));
        const height = shown.length * size * 1.35;
        const x = position === 'l' ? left : right - width;
        let y = position === 'tr' ? top - size : (top + bottom + height) / 2 - size;
        for (const l of shown) {
          this.swatch(l, x, y, swatch);
          this.label(l.text, x + swatch + size * 0.4, y, { ...legendStyle });
          y -= size * 1.35;
        }
        if (!overlay) {
          if (position === 'l') left += width + size * 0.5;
          else right -= width + size * 0.5;
        }
      }
    }
    // Where the file fixes the plot's place, that is where it goes.
    const manual = xmlChild(xmlChild(area, 'layout') ?? area, 'manualLayout');
    const part = (name: string): number | undefined => {
      const v = manual ? xmlChild(manual, name)?.attrs.val : undefined;
      return v !== undefined ? Number(v) : undefined;
    };
    const inner = manual && xmlChild(manual, 'layoutTarget')?.attrs.val === 'inner' && part('x') !== undefined && part('w') !== undefined;
    const placed = inner ? { x: box.x + box.w * part('x')!, w: box.w * part('w')!, h: box.h * (part('h') ?? 0.8), y: box.y + box.h * (1 - (part('y') ?? 0) - (part('h') ?? 0.8)) } : null;
    if (pie) {
      this.drawPies(groups, { x: left, y: bottom, w: right - left, h: top - bottom }, palette);
      return;
    }
    if (groups.some((g) => g.kind === 'radar')) {
      this.drawRadar(groups, { x: left, y: bottom, w: right - left, h: top - bottom }, palette, allSeries);
      return;
    }
    this.drawAxes(groups, area, { left, right, top, bottom }, placed, palette, allSeries);
  }

  private swatch(l: { rgb: Rgb; isLine: boolean }, x: number, y: number, s: number): void {
    if (l.isLine) this.lineBetween(x, y + s * 0.4, x + s, y + s * 0.4, l.rgb, 1.5);
    else this.rect(x, y, s, s * 0.85, `${l.rgb.map(fmt).join(' ')} rg `);
  }

  private drawPies(groups: ChartGroup[], area: Box, palette: number): void {
    const g = groups.find((x) => x.kind === 'pie' || x.kind === 'doughnut')!;
    const s = g.series[0];
    if (!s) return;
    const cx = area.x + area.w / 2;
    const cy = area.y + area.h / 2;
    const labels = s.labels ?? g.labels;
    const showing = labels && xmlChild(labels, 'delete')?.attrs.val !== '1';
    const margin = showing ? this.baseSize * 1.6 : 2;
    let r = Math.min(area.w, area.h) / 2 - margin;
    if (g.threeD) {
      // Tilted back, the pie is shorter than it is wide, so it grows to fill the width, as Office draws it.
      const t = Math.max(0.15, Math.min(1, Math.sin((this.view3d.rotX * Math.PI) / 180)));
      r = Math.min(area.w / 2 - margin, (area.h / 2 - margin) / (t + 0.18));
    }
    if (r <= 0) return;
    const total = s.vals.reduce<number>((a, v) => a + Math.max(0, v ?? 0), 0);
    if (total <= 0) return;
    const hole = g.kind === 'doughnut' ? Number(xmlChild(g.node, 'holeSize')?.attrs.val ?? 50) / 100 : 0;
    let angle = Number(xmlChild(g.node, 'firstSliceAng')?.attrs.val ?? 0) - 90;
    const box: Box = { x: cx - r, y: cy - r, w: r * 2, h: r * 2 };
    // A 3-D pie is tilted back, so its circle is an ellipse, and stands on a side of some thickness.
    const tilt = g.threeD ? Math.max(0.15, Math.min(1, Math.sin((this.view3d.rotX * Math.PI) / 180))) : 1;
    const thickness = g.threeD ? r * 0.18 : 0;
    const squash = (t: number): string => `1 0 0 ${fmt(tilt)} 0 ${fmt(cy * (1 - tilt) - t)} cm `;
    if (g.threeD) {
      let a0 = angle;
      const steps = Math.max(2, Math.min(40, Math.ceil(thickness / 0.6)));
      s.vals.forEach((raw, i) => {
        const v = Math.max(0, raw ?? 0);
        const sweep = (v / total) * 360;
        if (sweep > 0) {
          const rgb = this.seriesColor(s, i, s.vals.length, palette);
          const paint = this.paintOf(s.points.get(i) ?? undefined, rgb);
          const a = (a0 * Math.PI) / 180;
          const path: PathCommand[] = [['M', r, r], ['L', r + r * Math.cos(a), r + r * Math.sin(a)], ...arcTo(r, r, r, r, a0, sweep), ['Z']];
          const ops = path.map((c) => (c[0] === 'Z' ? 'h' : c[0] === 'C' ? `${fmt(box.x + c[1])} ${fmt(box.y + box.h - c[2])} ${fmt(box.x + c[3])} ${fmt(box.y + box.h - c[4])} ${fmt(box.x + c[5])} ${fmt(box.y + box.h - c[6])} c` : `${fmt(box.x + c[1])} ${fmt(box.y + box.h - c[2])} ${c[0] === 'M' ? 'm' : 'l'}`)).join(' ');
          const side = `${paint.rgb.map((c) => fmt(Math.max(0, c * 0.7))).join(' ')} rg `;
          // The side is the slice drawn again, a little lower each time, down to its thickness.
          for (let k = steps; k >= 1; k--) this.out += `q ${squash((thickness * k) / steps)}${side}${ops} f Q\n`;
        }
        a0 += sweep;
      });
    }
    s.vals.forEach((raw, i) => {
      const v = Math.max(0, raw ?? 0);
      const sweep = (v / total) * 360;
      const rgb = this.seriesColor(s, i, s.vals.length, palette);
      const paint = this.paintOf(s.points.get(i) ?? undefined, s.points.get(i) ? rgb : (s.spPr && !g.node ? rgb : rgb));
      if (sweep > 0) {
        const a = (angle * Math.PI) / 180;
        const path: PathCommand[] = hole
          ? [['M', r + r * Math.cos(a), r + r * Math.sin(a)], ...arcTo(r, r, r, r, angle, sweep), ...arcTo(r, r, r * hole, r * hole, angle + sweep, -sweep), ['Z']]
          : [['M', r, r], ['L', r + r * Math.cos(a), r + r * Math.sin(a)], ...arcTo(r, r, r, r, angle, sweep), ['Z']];
        const ops = path.map((c) => (c[0] === 'Z' ? 'h' : c[0] === 'C' ? `${fmt(box.x + c[1])} ${fmt(box.y + box.h - c[2])} ${fmt(box.x + c[3])} ${fmt(box.y + box.h - c[4])} ${fmt(box.x + c[5])} ${fmt(box.y + box.h - c[6])} c` : `${fmt(box.x + c[1])} ${fmt(box.y + box.h - c[2])} ${c[0] === 'M' ? 'm' : 'l'}`)).join(' ');
        const edge = paint.line || '1 1 1 RG 0.75 w ';
        this.out += `q ${g.threeD ? squash(0) : ''}${paint.fill}${edge}${ops} B Q\n`;
        if (showing) {
          const text = this.pointLabel(labels!, s, i, v, total);
          if (text) {
            const mid = ((angle + sweep / 2) * Math.PI) / 180;
            const position = xmlChild(labels!, 'dLblPos')?.attrs.val;
            const outside = position === 'outEnd' || position === 'bestFit' && sweep < 30;
            const reach = hole ? r * (1 + hole) / 2 : outside ? r + this.baseSize * 0.8 : r * 0.68;
            const lx = cx + reach * Math.cos(mid);
            const ly = cy - reach * Math.sin(mid) * tilt;
            const style = this.rawStyle(labels);
            const color = !outside && !xmlChild(labels!, 'txPr') ? ([1, 1, 1] as Rgb) : style.color;
            this.label(text, lx, ly - style.size * 0.35, { ...style, color, align: outside ? (Math.cos(mid) >= 0 ? 0 : 1) : 0.5 });
          }
        }
      }
      angle += sweep;
    });
  }

  private pointLabel(labels: XmlNode, s: Series, i: number, value: number, total: number): string {
    const on = (name: string): boolean => xmlChild(labels, name)?.attrs.val === '1';
    const pieces: string[] = [];
    if (on('showSerName')) pieces.push(s.name);
    if (on('showCatName')) pieces.push(s.cats[i] ?? '');
    if (on('showVal')) {
      const code = xmlChild(labels, 'numFmt')?.attrs.formatCode ?? s.format;
      pieces.push(formatCellValue(value, code).text.trim());
    }
    if (on('showPercent')) {
      const share = total > 0 ? value / total : 0;
      const code = xmlChild(labels, 'numFmt')?.attrs.formatCode;
      pieces.push(formatCellValue(share, code && /%/.test(code) ? code : '0%').text.trim());
    }
    return pieces.filter(Boolean).join(xmlText(xmlChild(labels, 'separator')) || '; ');
  }

  private drawRadar(groups: ChartGroup[], area: Box, palette: number, all: Series[]): void {
    const g = groups.find((x) => x.kind === 'radar')!;
    const first = g.series[0];
    if (!first) return;
    const n = Math.max(first.vals.length, 3);
    const cx = area.x + area.w / 2;
    const cy = area.y + area.h / 2;
    const r = Math.min(area.w, area.h) / 2 - this.baseSize * 1.6;
    const high = Math.max(0, ...g.series.flatMap((s) => s.vals.map((v) => v ?? 0)));
    const scale = chooseScale(0, high, r, this.baseSize, undefined, false);
    const point = (i: number, v: number): [number, number] => {
      const a = (-90 + (i * 360) / n) * (Math.PI / 180);
      const d = (r * (v - scale.min)) / (scale.max - scale.min || 1);
      return [cx + d * Math.cos(a), cy - d * Math.sin(a)];
    };
    for (let tick = scale.min + scale.major; tick <= scale.max + 1e-9; tick += scale.major) {
      let ring = '';
      for (let i = 0; i < n; i++) {
        const [x, y] = point(i, tick);
        ring += `${fmt(x)} ${fmt(y)} ${i ? 'l' : 'm'} `;
      }
      this.out += `q ${GREY.map(fmt).join(' ')} RG 0.5 w ${ring}h S Q\n`;
    }
    for (let i = 0; i < n; i++) {
      const [x, y] = point(i, scale.max);
      this.lineBetween(cx, cy, x, y, GREY, 0.5);
      const [lx, ly] = point(i, scale.max * 1.08);
      this.label(first.cats[i] ?? '', lx, ly - this.baseSize * 0.35, { size: this.baseSize, align: Math.abs(lx - cx) < 2 ? 0.5 : lx > cx ? 0 : 1 });
    }
    const filled = xmlChild(g.node, 'radarStyle')?.attrs.val === 'filled';
    g.series.forEach((s) => {
      const k = all.indexOf(s);
      const paint = this.paintOf(s.spPr, this.seriesColor(s, k, all.length, palette));
      let ops = '';
      s.vals.forEach((v, i) => {
        const [x, y] = point(i, v ?? 0);
        ops += `${fmt(x)} ${fmt(y)} ${i ? 'l' : 'm'} `;
      });
      this.out += filled ? `q ${paint.fill}${ops}h f Q\n` : `q ${paint.rgb.map(fmt).join(' ')} RG ${fmt(Math.max(paint.width, 1.5))} w ${ops}h S Q\n`;
    });
  }

  private drawAxes(groups: ChartGroup[], area: XmlNode, edges: { left: number; right: number; top: number; bottom: number }, placed: Box | null, palette: number, all: Series[]): void {
    const axes = new Map<string, XmlNode>();
    for (const c of xmlChildren(area)) if (/^(catAx|valAx|dateAx|serAx)$/.test(localName(c.name))) axes.set(xmlChild(c, 'axId')?.attrs.val ?? '', c);
    const first = groups[0];
    if (!first) return;
    const numericX = first.kind === 'scatter' || first.kind === 'bubble';
    const horizontal = first.kind === 'bar' && first.horizontal;
    const axisNodes = first.axisIds.map((id) => axes.get(id));
    const catAxis = numericX ? axisNodes.find((a) => a && (xmlChild(a, 'axPos')?.attrs.val === 'b' || xmlChild(a, 'axPos')?.attrs.val === 't')) : axisNodes.find((a) => a && localName(a.name) !== 'valAx');
    const valAxis = axisNodes.find((a) => a && a !== catAxis);
    const visible = (a: XmlNode | undefined): boolean => !!a && xmlChild(a, 'delete')?.attrs.val !== '1';
    const catStyle = this.rawStyle(catAxis);
    const valStyle = this.rawStyle(valAxis);
    const count = Math.max(1, ...groups.flatMap((g) => g.series.map((s) => s.vals.length)));
    const cats = groups.flatMap((g) => g.series).find((s) => s.cats.length)?.cats ?? [];
    // The range of values, added up where they stack.
    const stacking = (g: ChartGroup): boolean => g.grouping === 'stacked' || g.grouping === 'percentStacked';
    const percent = groups.some((g) => g.grouping === 'percentStacked');
    let low = Infinity;
    let high = -Infinity;
    for (const g of groups) {
      if (stacking(g) && !percent) {
        for (let i = 0; i < count; i++) {
          let up = 0;
          let down = 0;
          for (const s of g.series) {
            const v = s.vals[i] ?? 0;
            if (v >= 0) up += v;
            else down += v;
          }
          high = Math.max(high, up);
          low = Math.min(low, down);
        }
      } else {
        for (const s of g.series) {
          for (const v of s.vals) {
            if (v === null) continue;
            high = Math.max(high, v);
            low = Math.min(low, v);
          }
        }
      }
    }
    if (!Number.isFinite(low)) [low, high] = [0, 1];
    if (groups.some((g) => g.kind === 'bar' || g.kind === 'area') && !percent) {
      low = Math.min(low, 0);
      high = Math.max(high, 0);
    }
    const plotGuess = placed ? (horizontal ? placed.w : placed.h) : horizontal ? edges.right - edges.left : edges.top - edges.bottom;
    const scale = chooseScale(low, high, plotGuess, valStyle.size, valAxis, percent);
    // Scatter charts have numbers both ways.
    let xLow = Infinity;
    let xHigh = -Infinity;
    if (numericX) {
      for (const g of groups) {
        for (const s of g.series) {
          s.xs.forEach((x, i) => {
            const v = x ?? i + 1;
            xLow = Math.min(xLow, v);
            xHigh = Math.max(xHigh, v);
          });
        }
      }
      if (!Number.isFinite(xLow)) [xLow, xHigh] = [0, 1];
    }
    const xScale = numericX ? chooseScale(xLow, xHigh, edges.right - edges.left, catStyle.size, catAxis, false) : null;
    const code = valAxis ? xmlChild(valAxis, 'numFmt')?.attrs : undefined;
    const valFormat = (percent ? '0%' : code && code.sourceLinked !== '1' ? code.formatCode : (all[0]?.format ?? code?.formatCode)) ?? 'General';
    const tickValues = (sc: Scale): number[] => {
      const out: number[] = [];
      if (sc.log) {
        for (let v = sc.min; v <= sc.max * 1.0001 && out.length < 40; v *= sc.log) out.push(v);
        return out;
      }
      const steps = Math.min(200, Math.round((sc.max - sc.min) / sc.major));
      for (let i = 0; i <= steps; i++) out.push(sc.min + i * sc.major);
      return out;
    };
    const valLabels = tickValues(scale).map((v) => ({ v, text: formatCellValue(Math.abs(v) < 1e-12 ? 0 : v, valFormat).text.trim() }));
    const longestVal = Math.max(0, ...valLabels.map((l) => this.widthOf(l.text, valStyle.size)));
    const titleOf = (a: XmlNode | undefined): ReturnType<ChartPainter['titleOf']> => (a ? this.titleOf(xmlChild(a, 'title'), '') : null);
    const catTitle = titleOf(catAxis);
    const valTitle = titleOf(valAxis);
    let plot: Box;
    const labelPos = (a: XmlNode | undefined): string => (a ? (xmlChild(a, 'tickLblPos')?.attrs.val ?? 'nextTo') : 'none');
    const showVal = visible(valAxis) && labelPos(valAxis) !== 'none';
    const showCat = visible(catAxis) && labelPos(catAxis) !== 'none';
    if (placed) plot = placed;
    else {
      const leftSpace = horizontal ? (showCat ? Math.min((edges.right - edges.left) * 0.35, Math.max(...cats.map((c) => this.widthOf(c, catStyle.size)), 0) + 6) : 2) : showVal ? longestVal + 6 : 2;
      const lineH = (horizontal ? valStyle.size : catStyle.size) * 1.4;
      let bottomSpace = (horizontal ? showVal : showCat) ? lineH + 2 : 2;
      if (!horizontal && showCat && !numericX) {
        const slot = (edges.right - edges.left - leftSpace) / count;
        const wide = Math.max(0, ...cats.map((c) => this.widthOf(c, catStyle.size)));
        if (wide > slot * 2.2) bottomSpace = Math.min((edges.top - edges.bottom) * 0.35, wide * 0.72 + lineH);
        else if (wide > slot) bottomSpace = lineH * 2;
      }
      const leftTitle = horizontal ? catTitle : valTitle;
      const bottomTitle = horizontal ? valTitle : catTitle;
      plot = {
        x: edges.left + leftSpace + (leftTitle ? leftTitle.size * 1.4 : 0),
        y: edges.bottom + bottomSpace + (bottomTitle ? bottomTitle.size * 1.5 : 0),
        w: 0,
        h: 0,
      };
      plot.w = Math.max(10, edges.right - plot.x - 4);
      plot.h = Math.max(10, edges.top - plot.y - 4);
    }
    const plotPr = xmlChild(area, 'spPr');
    if (plotPr && (xmlChild(plotPr, 'solidFill') || xmlChild(plotPr, 'gradFill'))) this.rect(plot.x, plot.y, plot.w, plot.h, this.paintOf(plotPr, [1, 1, 1]).fill);
    const logOf = (sc: Scale, v: number): number => Math.log(Math.max(v, 1e-12)) / Math.log(sc.log);
    const fraction = (sc: Scale, v: number): number => (sc.log ? (logOf(sc, v) - logOf(sc, sc.min)) / (logOf(sc, sc.max) - logOf(sc, sc.min) || 1) : (v - sc.min) / (sc.max - sc.min || 1));
    const reversed = (a: XmlNode | undefined): boolean => (a ? xmlChild(xmlChild(a, 'scaling') ?? a, 'orientation')?.attrs.val === 'maxMin' : false);
    const valReversed = reversed(valAxis);
    const catReversed = reversed(catAxis);
    const valAt = (v: number): number => {
      const f = valReversed ? 1 - fraction(scale, v) : fraction(scale, v);
      return horizontal ? plot.x + plot.w * f : plot.y + plot.h * f;
    };
    const xAt = (v: number): number => plot.x + plot.w * (catReversed ? 1 - fraction(xScale!, v) : fraction(xScale!, v));
    // Gridlines go under everything.
    const gridOf = (a: XmlNode | undefined, name: string): XmlNode | undefined => (a ? xmlChild(a, name) : undefined);
    const gridPaint = (g: XmlNode): { rgb: Rgb; width: number } => {
      const ln = xmlChild(xmlChild(g, 'spPr') ?? g, 'ln');
      return { rgb: ln ? (colorIn(xmlChild(ln, 'solidFill'), this.theme)?.rgb ?? GREY) : GREY, width: ln?.attrs.w ? pt(ln.attrs.w) : 0.75 };
    };
    const valGrid = gridOf(valAxis, 'majorGridlines');
    if (valGrid && visible(valAxis)) {
      const { rgb, width } = gridPaint(valGrid);
      for (const { v } of valLabels) {
        const p = valAt(v);
        if (horizontal) this.lineBetween(p, plot.y, p, plot.y + plot.h, rgb, width);
        else this.lineBetween(plot.x, p, plot.x + plot.w, p, rgb, width);
      }
    }
    const catGrid = gridOf(catAxis, 'majorGridlines');
    if (catGrid) {
      const { rgb, width } = gridPaint(catGrid);
      if (numericX) for (const v of tickValues(xScale!)) this.lineBetween(xAt(v), plot.y, xAt(v), plot.y + plot.h, rgb, width);
      else {
        for (let i = 0; i <= count; i++) {
          const p = (horizontal ? plot.h : plot.w) * (i / count);
          if (horizontal) this.lineBetween(plot.x, plot.y + p, plot.x + plot.w, plot.y + p, rgb, width);
          else this.lineBetween(plot.x + p, plot.y, plot.x + p, plot.y + plot.h, rgb, width);
        }
      }
    }
    const slotCenter = (i: number): number => {
      const k = catReversed ? count - 1 - i : i;
      // A horizontal chart counts categories from the bottom up.
      return horizontal ? plot.y + plot.h * ((k + 0.5) / count) : plot.x + plot.w * ((k + 0.5) / count);
    };
    // Areas first, then bars, then lines on top, as Office stacks them.
    const order: GroupKind[] = ['area', 'bar', 'line', 'bubble', 'scatter'];
    const baseline = valAt(Math.max(scale.min, Math.min(scale.max, 0)));
    for (const kind of order) {
      for (const g of groups) {
        if (g.kind !== kind) continue;
        if (kind === 'bar') this.drawBars(g, plot, count, horizontal, slotCenter, valAt, baseline, percent, palette, all);
        else if (kind === 'area') this.drawArea(g, plot, count, valAt, percent, palette, all, catAxis);
        else if (kind === 'line') this.drawLines(g, count, slotCenter, valAt, percent, palette, all);
        else this.drawPoints(g, xAt, valAt, palette, all, kind === 'bubble', plot);
      }
    }
    // Axis lines and labels.
    const lineOf = (a: XmlNode | undefined): { rgb: Rgb; width: number; hidden: boolean } => {
      const ln = a ? xmlChild(xmlChild(a, 'spPr') ?? a, 'ln') : undefined;
      return { rgb: ln ? (colorIn(xmlChild(ln, 'solidFill'), this.theme)?.rgb ?? GREY) : GREY, width: ln?.attrs.w ? pt(ln.attrs.w) : 0.75, hidden: !!ln && !!xmlChild(ln, 'noFill') };
    };
    if (visible(valAxis)) {
      const l = lineOf(valAxis);
      if (!l.hidden) {
        if (horizontal) this.lineBetween(plot.x, plot.y, plot.x + plot.w, plot.y, l.rgb, l.width);
        else this.lineBetween(plot.x, plot.y, plot.x, plot.y + plot.h, l.rgb, l.width);
      }
      if (showVal) {
        let lastEnd = -Infinity;
        for (const { v, text } of valLabels) {
          const p = valAt(v);
          if (horizontal) {
            const w = this.widthOf(text, valStyle.size);
            if (p - w / 2 > lastEnd + 2) {
              this.label(text, p, plot.y - valStyle.size * 1.15, { ...valStyle, align: 0.5 });
              lastEnd = p + w / 2;
            }
          } else this.label(text, plot.x - 4, p - valStyle.size * 0.35, { ...valStyle, align: 1 });
        }
      }
    }
    if (visible(catAxis)) {
      const l = lineOf(catAxis);
      if (!l.hidden) {
        if (horizontal) this.lineBetween(baseline, plot.y, baseline, plot.y + plot.h, l.rgb, l.width);
        else if (numericX) this.lineBetween(plot.x, plot.y, plot.x + plot.w, plot.y, l.rgb, l.width);
        else this.lineBetween(plot.x, baseline, plot.x + plot.w, baseline, l.rgb, l.width);
      }
      if (showCat) {
        if (numericX) {
          for (const v of tickValues(xScale!)) this.label(formatCellValue(v, xmlChild(catAxis!, 'numFmt')?.attrs.formatCode).text.trim(), xAt(v), plot.y - catStyle.size * 1.15, { ...catStyle, align: 0.5 });
        } else this.categoryLabels(cats, count, plot, horizontal, slotCenter, catStyle, catAxis!);
      }
    }
    if (valTitle) {
      if (horizontal) this.label(valTitle.text, plot.x + plot.w / 2, plot.y - valStyle.size * 1.2 - valTitle.size * 1.3, { ...valTitle, align: 0.5 });
      else this.label(valTitle.text, plot.x - longestVal - 8 - valTitle.size * 0.2, plot.y + plot.h / 2, { ...valTitle, align: 0.5, rotate: 90 });
    }
    if (catTitle) {
      if (horizontal) this.label(catTitle.text, edges.left + catTitle.size, plot.y + plot.h / 2, { ...catTitle, align: 0.5, rotate: 90 });
      else this.label(catTitle.text, plot.x + plot.w / 2, edges.bottom + catTitle.size * 0.3, { ...catTitle, align: 0.5 });
    }
  }

  private categoryLabels(cats: string[], count: number, plot: Box, horizontal: boolean, at: (i: number) => number, style: ReturnType<ChartPainter['rawStyle']>, axis: XmlNode): void {
    const slot = (horizontal ? plot.h : plot.w) / count;
    if (horizontal) {
      const every = Math.max(1, Math.ceil((style.size * 1.1) / slot));
      for (let i = 0; i < count; i += every) this.label(cats[i] ?? '', plot.x - 4, at(i) - style.size * 0.35, { ...style, align: 1 });
      return;
    }
    const wide = Math.max(0, ...cats.map((c) => this.widthOf(c, style.size)));
    const skip = Number(xmlChild(axis, 'tickLblSkip')?.attrs.val ?? 0);
    const y = plot.y - style.size * 1.15;
    if (style.rotate || wide > slot * 2.2) {
      const every = skip || Math.max(1, Math.ceil((style.size * 1.15) / slot));
      const rotate = style.rotate ? -style.rotate : 45;
      for (let i = 0; i < count; i += every) this.label(cats[i] ?? '', at(i) + style.size * 0.2, plot.y - style.size * 0.8, { ...style, rotate, align: 1 });
      return;
    }
    if (wide > slot) {
      // Wrap on spaces into two lines, which is usually room enough.
      const every = skip || 1;
      for (let i = 0; i < count; i += every) {
        const words = (cats[i] ?? '').split(/\s+/);
        const lines: string[] = [];
        let line = '';
        for (const word of words) {
          const test = line ? `${line} ${word}` : word;
          if (this.widthOf(test, style.size) > slot - 2 && line) {
            lines.push(line);
            line = word;
          } else line = test;
        }
        if (line) lines.push(line);
        lines.slice(0, 2).forEach((text, k) => this.label(text, at(i), y - k * style.size * 1.1, { ...style, align: 0.5 }));
      }
      return;
    }
    const every = skip || 1;
    for (let i = 0; i < count; i += every) this.label(cats[i] ?? '', at(i), y, { ...style, align: 0.5 });
  }

  private dataLabel(g: ChartGroup, s: Series, i: number, value: number, x: number, y: number, align: number, center: boolean, total: number): void {
    const labels = s.labels ?? g.labels;
    if (!labels || xmlChild(labels, 'delete')?.attrs.val === '1') return;
    const text = this.pointLabel(labels, s, i, value, total);
    if (!text) return;
    const style = this.rawStyle(labels);
    this.label(text, x, center ? y - style.size * 0.35 : y, { ...style, align });
  }

  private drawBars(g: ChartGroup, plot: Box, count: number, horizontal: boolean, at: (i: number) => number, valAt: (v: number) => number, baseline: number, percent: boolean, palette: number, all: Series[]): void {
    const stacked = g.grouping === 'stacked' || g.grouping === 'percentStacked';
    const k = stacked ? 1 : g.series.length;
    const gap = Number(xmlChild(g.node, 'gapWidth')?.attrs.val ?? 150) / 100;
    const overlap = Number(xmlChild(g.node, 'overlap')?.attrs.val ?? (stacked ? 100 : 0)) / 100;
    const slot = (horizontal ? plot.h : plot.w) / count;
    const thick = slot / (k - (k - 1) * overlap + gap);
    const vary = xmlChild(g.node, 'varyColors')?.attrs.val === '1' && g.series.length === 1;
    const totals = Array.from({ length: count }, (_, i) => g.series.reduce((a, s) => a + Math.abs(s.vals[i] ?? 0), 0));
    const ups = new Array(count).fill(0);
    const downs = new Array(count).fill(0);
    g.series.forEach((s, n) => {
      const index = all.indexOf(s);
      const base = this.seriesColor(s, index, all.length, palette);
      for (let i = 0; i < count; i++) {
        const raw = s.vals[i];
        if (raw === null || raw === undefined) continue;
        const v = percent ? raw / (totals[i] || 1) : raw;
        const pointColor = vary ? this.seriesColor(s, i, count, palette) : base;
        const paint = s.points.has(i) ? this.paintOf(s.points.get(i), pointColor) : this.paintOf(s.spPr, pointColor);
        let from = baseline;
        let to = valAt(v);
        if (stacked) {
          const start = v >= 0 ? ups[i] : downs[i];
          from = valAt(start);
          to = valAt(start + v);
          if (v >= 0) ups[i] += v;
          else downs[i] += v;
        }
        const center = at(i);
        const offset = stacked ? 0 : (n - (k - 1) / 2) * thick * (1 - overlap);
        const a = center + offset - thick / 2;
        const ops = (paint.noFill ? '' : paint.fill) + (paint.line && !paint.noLine ? paint.line : '');
        if (!ops) continue;
        const [x, y, w, h] = horizontal ? [Math.min(from, to), a, Math.abs(to - from), thick] : [a, Math.min(from, to), thick, Math.abs(to - from)];
        if (w > 0 && h > 0 && g.threeD && !paint.noFill) {
          // The bar's top and side, going back as the chart's view turns it, in its own color shaded.
          const [dx, dy] = this.depthOffset(thick * 0.6 * this.view3d.depth);
          const shade = (k: number): string => `${paint.rgb.map((c) => fmt(Math.max(0, Math.min(1, c * k)))).join(' ')} rg `;
          const edge = paint.line && !paint.noLine ? paint.line : '';
          const fillOp = edge ? 'b' : 'f';
          this.out += `q ${shade(0.72)}${edge}${fmt(x + w)} ${fmt(y)} m ${fmt(x + w + dx)} ${fmt(y + dy)} l ${fmt(x + w + dx)} ${fmt(y + h + dy)} l ${fmt(x + w)} ${fmt(y + h)} l ${fillOp} Q\n`;
          this.out += `q ${shade(0.86)}${edge}${fmt(x)} ${fmt(y + h)} m ${fmt(x + dx)} ${fmt(y + h + dy)} l ${fmt(x + w + dx)} ${fmt(y + h + dy)} l ${fmt(x + w)} ${fmt(y + h)} l ${fillOp} Q\n`;
        }
        if (w > 0 && h > 0) this.rect(x, y, w, h, ops);
        const shownValue = raw;
        if (stacked) this.dataLabel(g, s, i, shownValue, horizontal ? x + w / 2 : x + w / 2, horizontal ? y + h / 2 : y + h / 2, 0.5, true, totals[i]);
        else if (horizontal) this.dataLabel(g, s, i, shownValue, to + (v >= 0 ? 3 : -3), y + h / 2, v >= 0 ? 0 : 1, true, totals[i]);
        else this.dataLabel(g, s, i, shownValue, x + w / 2, v >= 0 ? to + 3 : to - 10, 0.5, false, totals[i]);
      }
    });
  }

  private drawArea(g: ChartGroup, plot: Box, count: number, valAt: (v: number) => number, percent: boolean, palette: number, all: Series[], axis: XmlNode | undefined): void {
    const stacked = g.grouping === 'stacked' || g.grouping === 'percentStacked';
    // Areas run from edge to edge unless the axis says to sit between the marks.
    const between = axis ? xmlChild(axis, 'crossBetween')?.attrs.val === 'between' : false;
    const xAt = (i: number): number => (count <= 1 ? plot.x : between ? plot.x + plot.w * ((i + 0.5) / count) : plot.x + (plot.w * i) / (count - 1));
    const totals = Array.from({ length: count }, (_, i) => g.series.reduce((a, s) => a + Math.abs(s.vals[i] ?? 0), 0));
    const under = new Array(count).fill(0);
    // Without stacking the first series sits behind the rest.
    g.series.forEach((s) => {
      const paint = this.paintOf(s.spPr, this.seriesColor(s, all.indexOf(s), all.length, palette));
      const tops = Array.from({ length: count }, (_, i) => {
        const raw = s.vals[i] ?? 0;
        const v = percent ? raw / (totals[i] || 1) : raw;
        return stacked ? under[i] + v : v;
      });
      let ops = `${fmt(xAt(0))} ${fmt(valAt(stacked ? under[0] : 0))} m `;
      for (let i = 0; i < count; i++) ops += `${fmt(xAt(i))} ${fmt(valAt(tops[i]))} l `;
      for (let i = count - 1; i >= 0; i--) ops += `${fmt(xAt(i))} ${fmt(valAt(stacked ? under[i] : 0))} l `;
      if (!paint.noFill) this.out += `q ${paint.fill}${ops}h f Q\n`;
      if (stacked) for (let i = 0; i < count; i++) under[i] = tops[i];
    });
  }

  /** A line through points, smoothed where a series asks. */
  private curve(points: Array<[number, number] | null>, smooth: boolean): string {
    let out = '';
    let run: Array<[number, number]> = [];
    const flush = (): void => {
      if (run.length > 1) {
        out += `${fmt(run[0][0])} ${fmt(run[0][1])} m `;
        for (let i = 1; i < run.length; i++) {
          if (smooth) {
            const p0 = run[Math.max(0, i - 2)];
            const p1 = run[i - 1];
            const p2 = run[i];
            const p3 = run[Math.min(run.length - 1, i + 1)];
            out += `${fmt(p1[0] + (p2[0] - p0[0]) / 6)} ${fmt(p1[1] + (p2[1] - p0[1]) / 6)} ${fmt(p2[0] - (p3[0] - p1[0]) / 6)} ${fmt(p2[1] - (p3[1] - p1[1]) / 6)} ${fmt(p2[0])} ${fmt(p2[1])} c `;
          } else out += `${fmt(run[i][0])} ${fmt(run[i][1])} l `;
        }
      }
      run = [];
    };
    for (const p of points) {
      if (p) run.push(p);
      else flush();
    }
    flush();
    return out;
  }

  private marker(s: Series, x: number, y: number, rgb: Rgb, fallback: string): void {
    const symbol = (s.marker ? xmlChild(s.marker, 'symbol')?.attrs.val : undefined) ?? fallback;
    if (symbol === 'none') return;
    const size = Number((s.marker ? xmlChild(s.marker, 'size')?.attrs.val : undefined) ?? 6);
    const pr = s.marker ? xmlChild(s.marker, 'spPr') : undefined;
    const paint = this.paintOf(pr, rgb);
    const r = size / 2;
    const fill = paint.noFill ? '' : `${(pr && xmlChild(pr, 'solidFill') ? paint.rgb : rgb).map(fmt).join(' ')} rg `;
    const stroke = `${paint.rgb.map(fmt).join(' ')} RG 0.75 w `;
    const poly = (pts: Array<[number, number]>): string => `${pts.map(([a, b], i) => `${fmt(x + a * r)} ${fmt(y + b * r)} ${i ? 'l' : 'm'}`).join(' ')} h`;
    switch (symbol) {
      case 'square':
        this.out += `q ${fill}${stroke}${poly([[-1, -1], [1, -1], [1, 1], [-1, 1]])} ${fill ? 'B' : 'S'} Q\n`;
        break;
      case 'diamond':
        this.out += `q ${fill}${stroke}${poly([[0, -1.2], [1.2, 0], [0, 1.2], [-1.2, 0]])} ${fill ? 'B' : 'S'} Q\n`;
        break;
      case 'triangle':
        this.out += `q ${fill}${stroke}${poly([[0, 1.2], [1.1, -0.8], [-1.1, -0.8]])} ${fill ? 'B' : 'S'} Q\n`;
        break;
      case 'x':
        this.out += `q ${stroke}${fmt(x - r)} ${fmt(y - r)} m ${fmt(x + r)} ${fmt(y + r)} l ${fmt(x - r)} ${fmt(y + r)} m ${fmt(x + r)} ${fmt(y - r)} l S Q\n`;
        break;
      case 'plus':
        this.out += `q ${stroke}${fmt(x - r)} ${fmt(y)} m ${fmt(x + r)} ${fmt(y)} l ${fmt(x)} ${fmt(y - r)} m ${fmt(x)} ${fmt(y + r)} l S Q\n`;
        break;
      case 'star':
        this.out += `q ${stroke}${fmt(x - r)} ${fmt(y)} m ${fmt(x + r)} ${fmt(y)} l ${fmt(x)} ${fmt(y - r)} m ${fmt(x)} ${fmt(y + r)} l ${fmt(x - r * 0.7)} ${fmt(y - r * 0.7)} m ${fmt(x + r * 0.7)} ${fmt(y + r * 0.7)} l ${fmt(x - r * 0.7)} ${fmt(y + r * 0.7)} m ${fmt(x + r * 0.7)} ${fmt(y - r * 0.7)} l S Q\n`;
        break;
      case 'dash':
      case 'dot':
        this.out += `q ${stroke}${fmt(x - r)} ${fmt(y)} m ${fmt(x + (symbol === 'dot' ? 0 : r))} ${fmt(y)} l S Q\n`;
        break;
      default: {
        const box: Box = { x: x - r, y: y - r, w: r * 2, h: r * 2 };
        const ops = ellipsePath(r, r, r, r).map((c) => (c[0] === 'Z' ? 'h' : c[0] === 'C' ? `${fmt(box.x + c[1])} ${fmt(box.y + box.h - c[2])} ${fmt(box.x + c[3])} ${fmt(box.y + box.h - c[4])} ${fmt(box.x + c[5])} ${fmt(box.y + box.h - c[6])} c` : `${fmt(box.x + c[1])} ${fmt(box.y + box.h - c[2])} ${c[0] === 'M' ? 'm' : 'l'}`)).join(' ');
        this.out += `q ${fill}${stroke}${ops} ${fill ? 'B' : 'S'} Q\n`;
      }
    }
  }

  private drawLines(g: ChartGroup, count: number, at: (i: number) => number, valAt: (v: number) => number, percent: boolean, palette: number, all: Series[]): void {
    const stacked = g.grouping === 'stacked' || g.grouping === 'percentStacked';
    const totals = Array.from({ length: count }, (_, i) => g.series.reduce((a, s) => a + Math.abs(s.vals[i] ?? 0), 0));
    const under = new Array(count).fill(0);
    const SYMBOLS = ['diamond', 'square', 'triangle', 'x', 'star', 'circle', 'plus', 'dot', 'dash'];
    g.series.forEach((s) => {
      const index = all.indexOf(s);
      const paint = this.paintOf(s.spPr, this.seriesColor(s, index, all.length, palette));
      const color = paint.line ? paint.rgb : paint.rgb;
      const points = Array.from({ length: count }, (_, i): [number, number] | null => {
        const raw = s.vals[i];
        if (raw === null || raw === undefined) return null;
        const v = percent ? raw / (totals[i] || 1) : raw;
        const y = stacked ? under[i] + v : v;
        if (stacked) under[i] = y;
        return [at(i), valAt(y)];
      });
      const path = this.curve(points, s.smooth);
      if (path && !paint.noLine) {
        const ln = s.spPr ? xmlChild(s.spPr, 'ln') : undefined;
        this.out += `q ${color.map(fmt).join(' ')} RG ${fmt(ln?.attrs.w ? pt(ln.attrs.w) : 2.25)} w 1 J 1 j ${path}S Q\n`;
      }
      if (g.markers || s.marker) {
        points.forEach((p, i) => {
          if (!p) return;
          this.marker(s, p[0], p[1], color, g.markers ? SYMBOLS[index % SYMBOLS.length] : 'none');
          this.dataLabel(g, s, i, s.vals[i] ?? 0, p[0], p[1] + 5, 0.5, false, totals[i]);
        });
      } else points.forEach((p, i) => p && this.dataLabel(g, s, i, s.vals[i] ?? 0, p[0], p[1] + 5, 0.5, false, totals[i]));
    });
  }

  private drawPoints(g: ChartGroup, xAt: (v: number) => number, valAt: (v: number) => number, palette: number, all: Series[], bubble: boolean, plot: Box): void {
    const style = xmlChild(g.node, 'scatterStyle')?.attrs.val ?? 'lineMarker';
    const SYMBOLS = ['diamond', 'square', 'triangle', 'x', 'star', 'circle', 'plus', 'dot', 'dash'];
    const largest = bubble ? Math.max(1, ...g.series.flatMap((s) => s.sizes.map((v) => v ?? 0))) : 1;
    g.series.forEach((s) => {
      const index = all.indexOf(s);
      const paint = this.paintOf(s.spPr, this.seriesColor(s, index, all.length, palette));
      const points = s.vals.map((v, i): [number, number] | null => (v === null ? null : [xAt(s.xs[i] ?? i + 1), valAt(v)]));
      if (bubble) {
        points.forEach((p, i) => {
          if (!p) return;
          const r = Math.sqrt(Math.max(0, s.sizes[i] ?? 1) / largest) * Math.min(plot.w, plot.h) * 0.1;
          const box: Box = { x: p[0] - r, y: p[1] - r, w: r * 2, h: r * 2 };
          const ops = ellipsePath(r, r, r, r).map((c) => (c[0] === 'Z' ? 'h' : c[0] === 'C' ? `${fmt(box.x + c[1])} ${fmt(box.y + box.h - c[2])} ${fmt(box.x + c[3])} ${fmt(box.y + box.h - c[4])} ${fmt(box.x + c[5])} ${fmt(box.y + box.h - c[6])} c` : `${fmt(box.x + c[1])} ${fmt(box.y + box.h - c[2])} ${c[0] === 'M' ? 'm' : 'l'}`)).join(' ');
          this.out += `q ${paint.fill}${ops} f Q\n`;
        });
        return;
      }
      const ln = s.spPr ? xmlChild(s.spPr, 'ln') : undefined;
      const wantLine = !paint.noLine && (ln ? true : style !== 'marker' && style !== 'lineMarker' ? true : false);
      if (wantLine) {
        const path = this.curve(points, s.smooth || style === 'smooth' || style === 'smoothMarker');
        if (path) this.out += `q ${paint.rgb.map(fmt).join(' ')} RG ${fmt(ln?.attrs.w ? pt(ln.attrs.w) : 2.25)} w 1 J 1 j ${path}S Q\n`;
      }
      const hideMarkers = style === 'line' || style === 'smooth';
      points.forEach((p, i) => {
        if (!p) return;
        if (!hideMarkers || s.marker) this.marker(s, p[0], p[1], paint.rgb, hideMarkers ? 'none' : SYMBOLS[index % SYMBOLS.length]);
        this.dataLabel(g, s, i, s.vals[i] ?? 0, p[0], p[1] + 5, 0.5, false, 0);
      });
    });
  }
}

/** Page operators for a chart filling a box. */
export function drawChart(dr: DrawingReader, part: Part, ctx: DrawContext, box: Box, options: ChartOptions = {}): string {
  const space = part.root;
  const chart = xmlChild(space, 'chart');
  const area = chart ? xmlChild(chart, 'plotArea') : undefined;
  if (!chart || !area) return '';
  const groups = readGroups(area, options.cells);
  if (!groups.length) {
    dr.notes.add('A kind of chart this does not draw was left out.');
    return '';
  }
  const painter = new ChartPainter(dr, ctx, space, box);
  painter.draw(groups, !!options.framed);
  return `q ${fmt(box.x)} ${fmt(box.y)} ${fmt(box.w)} ${fmt(box.h)} re W n\n${painter.out}Q\n`;
}
