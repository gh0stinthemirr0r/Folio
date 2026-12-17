// Where drawing goes: the content of a page, a pattern or a glyph, in the terms of a PDF. PostScript can restore any clip at any
// time and a PDF can only leave one by closing it, so the clips in force are worked out here, from those that paint asks for.
import type { PdfDocument } from '../../document';
import { PdfDict, PdfObject, PdfRef, formatNumber as fmt } from '../../objects';
import type { Mat, Seg } from './values';

export class Resources {
  fonts = new Map<string, PdfRef>();
  xobjects = new Map<string, PdfRef>();
  states = new Map<string, PdfObject>();
  spaces = new Map<string, PdfObject>();
  patterns = new Map<string, PdfRef>();
  shadings = new Map<string, PdfRef>();
  properties = new Map<string, PdfRef>();

  toDict(): PdfDict {
    const out = new PdfDict();
    const part = (key: string, map: Map<string, PdfObject>): void => {
      if (!map.size) return;
      const d = new PdfDict();
      for (const [k, v] of map) d.set(k, v);
      out.set(key, d);
    };
    part('Font', this.fonts as Map<string, PdfObject>);
    part('XObject', this.xobjects as Map<string, PdfObject>);
    part('ExtGState', this.states);
    part('ColorSpace', this.spaces);
    part('Pattern', this.patterns as Map<string, PdfObject>);
    part('Shading', this.shadings as Map<string, PdfObject>);
    part('Properties', this.properties as Map<string, PdfObject>);
    return out;
  }
}

export interface ClipNode {
  parent: ClipNode | null;
  /** The path in the canvas's terms, with its clipping operator. */
  ops: string;
  depth: number;
  /** Its extent on the device, for finding what a clip comes to. */
  box: [number, number, number, number];
  segs: Seg[];
}

interface Painted {
  fill: string;
  stroke: string;
  width: string;
  cap: string;
  join: string;
  miter: string;
  dash: string;
  state: string;
}

const NOTHING: Painted = { fill: '0 g', stroke: '0 G', width: '1', cap: '0', join: '0', miter: '10', dash: '[] 0', state: '' };

export class Canvas {
  private parts: string[] = [];
  private size = 0;
  /** Each q that is open, with the clips made inside it. */
  private open: ClipNode[][] = [];
  private savedState: Painted[] = [];
  private cur: Painted = { ...NOTHING };
  marked = false;

  // Text in progress.
  private inText = false;
  private tFont = '';
  private tMatrix: Mat | null = null;
  private tPending = '';
  private tNextX = 0;
  private tNextY = 0;

  constructor(
    readonly doc: PdfDocument,
    /** How far device units are from those of the PDF. */
    readonly k: number,
    readonly res: Resources,
    /** For content whose color comes from elsewhere: a glyph that says so, or a pattern colored when used. */
    public colorless = false,
  ) {}

  emit(s: string): void {
    this.parts.push(s);
    this.size += s.length + 1;
  }

  get bytes(): number {
    return this.size;
  }

  /** Forgets what was drawn, as erasepage does. */
  clear(): void {
    this.parts = [];
    this.size = 0;
    this.open = [];
    this.savedState = [];
    this.cur = { ...NOTHING };
    this.marked = false;
  }

  finish(): string {
    this.endText();
    for (let i = this.open.length; i > 0; i--) this.parts.push('Q');
    this.open = [];
    const out = this.parts.join('\n');
    return out;
  }

  /** What has been drawn so far, leaving the page able to go on, as copypage needs. */
  snapshot(): string {
    this.endText();
    return `${this.parts.join('\n')}\n${'Q\n'.repeat(this.open.length)}`;
  }

  // ---------------------------------------------------------------- clips

  syncClip(clip: ClipNode | null): void {
    const wanted: ClipNode[] = [];
    for (let n = clip; n; n = n.parent) wanted.push(n);
    wanted.reverse();
    let keep = 0;
    let at = 0;
    for (const group of this.open) {
      let fits = true;
      for (let i = 0; i < group.length; i++) {
        if (wanted[at + i] !== group[i]) {
          fits = false;
          break;
        }
      }
      if (!fits) break;
      at += group.length;
      keep++;
    }
    if (keep === this.open.length && at === wanted.length) return;
    this.endText();
    while (this.open.length > keep) {
      this.parts.push('Q');
      this.open.pop();
      this.cur = this.savedState.pop()!;
    }
    if (at < wanted.length) {
      const rest = wanted.slice(at);
      this.parts.push('q');
      for (const n of rest) this.parts.push(n.ops);
      this.open.push(rest);
      this.savedState.push({ ...this.cur });
    }
  }

  // ---------------------------------------------------------------- settings

  setFill(color: string): void {
    if (this.colorless || this.cur.fill === color) return;
    this.endText();
    this.parts.push(color);
    this.cur.fill = color;
  }

  setStroke(color: string): void {
    if (this.colorless || this.cur.stroke === color) return;
    this.endText();
    this.parts.push(color);
    this.cur.stroke = color;
  }

  setLine(width: number, cap: number, join: number, miter: number, dash: string): void {
    this.endText();
    const w = fmt(width);
    const c = String(cap);
    const j = String(join);
    const m = fmt(miter);
    if (w !== this.cur.width) {
      this.parts.push(`${w} w`);
      this.cur.width = w;
    }
    if (c !== this.cur.cap) {
      this.parts.push(`${c} J`);
      this.cur.cap = c;
    }
    if (j !== this.cur.join) {
      this.parts.push(`${j} j`);
      this.cur.join = j;
    }
    if (m !== this.cur.miter) {
      this.parts.push(`${m} M`);
      this.cur.miter = m;
    }
    if (dash !== this.cur.dash) {
      this.parts.push(`${dash} d`);
      this.cur.dash = dash;
    }
  }

  /** Graphics settings a PDF keeps in a dictionary, given as what makes them differ from the defaults. */
  setState(key: string, make: () => PdfObject): void {
    if (this.cur.state === key) return;
    this.endText();
    const name = `S${stateIndex(key)}`;
    if (!this.res.states.has(name)) this.res.states.set(name, make());
    this.parts.push(`/${name} gs`);
    this.cur.state = key;
  }

  // ---------------------------------------------------------------- paths

  pathOps(segs: Seg[]): string {
    const k = this.k;
    const out: string[] = [];
    for (const s of segs) {
      const p = s.pts;
      if (s.op === 'h') out.push('h');
      else if (s.op === 'c') out.push(`${fmt(p[0] * k)} ${fmt(p[1] * k)} ${fmt(p[2] * k)} ${fmt(p[3] * k)} ${fmt(p[4] * k)} ${fmt(p[5] * k)} c`);
      else out.push(`${fmt(p[0] * k)} ${fmt(p[1] * k)} ${s.op}`);
    }
    return out.join('\n');
  }

  /** The same path in another coordinate system, for a pen that the drawing's matrix bends. */
  pathOpsThrough(segs: Seg[], m: Mat): string {
    const out: string[] = [];
    const x = (a: number, b: number): string => fmt(m[0] * a + m[2] * b + m[4]);
    const y = (a: number, b: number): string => fmt(m[1] * a + m[3] * b + m[5]);
    for (const s of segs) {
      const p = s.pts;
      if (s.op === 'h') out.push('h');
      else if (s.op === 'c') out.push(`${x(p[0], p[1])} ${y(p[0], p[1])} ${x(p[2], p[3])} ${y(p[2], p[3])} ${x(p[4], p[5])} ${y(p[4], p[5])} c`);
      else out.push(`${x(p[0], p[1])} ${y(p[0], p[1])} ${s.op}`);
    }
    return out.join('\n');
  }

  paint(ops: string): void {
    this.endText();
    this.parts.push(ops);
    this.size += ops.length + 1;
    this.marked = true;
  }

  // ---------------------------------------------------------------- text

  beginText(): void {
    if (this.inText) return;
    this.parts.push('BT');
    this.inText = true;
    this.tFont = '';
    this.tMatrix = null;
    this.tPending = '';
  }

  /** One glyph, at the matrix that places it. A run goes out as one string as long as each glyph lands where the last one left off. */
  glyph(font: string, hex: string, m: Mat, advance: number): void {
    const t = this.tMatrix;
    const same = font === this.tFont && t !== null && Math.abs(t[0] - m[0]) < 1e-6 && Math.abs(t[1] - m[1]) < 1e-6 && Math.abs(t[2] - m[2]) < 1e-6 && Math.abs(t[3] - m[3]) < 1e-6 && Math.abs(this.tNextX - m[4]) < 1e-3 && Math.abs(this.tNextY - m[5]) < 1e-3;
    if (!same) {
      this.flushText();
      if (font !== this.tFont) {
        this.parts.push(`/${font} 1 Tf`);
        this.tFont = font;
      }
      this.parts.push(`${fmt(m[0])} ${fmt(m[1])} ${fmt(m[2])} ${fmt(m[3])} ${fmt(m[4])} ${fmt(m[5])} Tm`);
      this.tMatrix = m;
      this.tNextX = m[4];
      this.tNextY = m[5];
    }
    this.tPending += hex;
    this.tNextX += advance * m[0];
    this.tNextY += advance * m[1];
    this.marked = true;
    this.size += hex.length;
  }

  private flushText(): void {
    if (this.tPending) {
      this.parts.push(`<${this.tPending}> Tj`);
      this.tPending = '';
    }
  }

  endText(): void {
    if (!this.inText) return;
    this.flushText();
    this.parts.push('ET');
    this.inText = false;
  }
}

const STATE_INDEX = new Map<string, number>();
function stateIndex(key: string): number {
  let i = STATE_INDEX.get(key);
  if (i === undefined) {
    i = STATE_INDEX.size;
    STATE_INDEX.set(key, i);
  }
  return i;
}
