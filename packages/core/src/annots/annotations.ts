import { PdfDocument } from '../document';
import { Rect, rectFromArray, normRect, Matrix, transformRect, IDENTITY } from '../geometry';
import { N, PdfArray, PdfDict, PdfObject, PdfRef, PdfString, Str, formatNumber as fmt, isDict, isRef, isStream } from '../objects';
import { pagesOf } from '../pages';
import { regenerateWidgetAppearance } from '../forms/fields';
import { makeFileSpec, pdfDate } from '../nav';
import { imageXObjectFromFile } from '../images/xobject';
import { randomBytes } from '../crypto/primitives';
import { bytesToHex } from '../objects';
import { LineEnding, RGBColor, buildAppearance, cloudPath, colorOp, dashOp, defaultFont, ellipsePath, hexString, lineEndingPath, ops, polyPath, textBlockOps } from './appearance';

export type AnnotationKind =
  | 'Text' | 'Link' | 'FreeText' | 'Line' | 'Square' | 'Circle' | 'Polygon' | 'PolyLine' | 'Highlight' | 'Underline' | 'Squiggly' | 'StrikeOut'
  | 'Stamp' | 'Caret' | 'Ink' | 'Popup' | 'FileAttachment' | 'Sound' | 'Movie' | 'Widget' | 'Screen' | 'PrinterMark' | 'TrapNet' | 'Watermark' | '3D' | 'Redact' | 'RichMedia' | 'Projection';

export interface CommonSpec {
  pageIndex: number;
  author?: string;
  contents?: string;
  subject?: string;
  color?: RGBColor | null;
  opacity?: number;
  /** Stable annotation identifier (/NM). Generated when absent. */
  name?: string;
  flags?: number;
  modified?: Date;
  locked?: boolean;
}

export type AnnotationSpec = CommonSpec &
  (
    | { type: 'Text'; rect: Rect; icon?: string; open?: boolean; state?: string; stateModel?: string; inReplyTo?: PdfRef }
    | { type: 'Highlight' | 'Underline' | 'Squiggly' | 'StrikeOut'; quads: number[] }
    | { type: 'FreeText'; rect: Rect; text: string; fontFamily?: string; fontSize?: number; textColor?: RGBColor; align?: 0 | 1 | 2; borderWidth?: number; borderColor?: RGBColor | null; fillColor?: RGBColor | null; callout?: number[]; typewriter?: boolean; lineEnding?: LineEnding }
    | { type: 'Line'; line: [number, number, number, number]; width?: number; dash?: number[]; startEnding?: LineEnding; endEnding?: LineEnding; interior?: RGBColor | null; measure?: PdfDict; caption?: string }
    | { type: 'Square' | 'Circle'; rect: Rect; width?: number; dash?: number[]; interior?: RGBColor | null; cloud?: boolean }
    | { type: 'Polygon' | 'PolyLine'; vertices: number[]; width?: number; dash?: number[]; interior?: RGBColor | null; cloud?: boolean; startEnding?: LineEnding; endEnding?: LineEnding; measure?: PdfDict; intent?: string }
    | { type: 'Ink'; strokes: number[][]; width?: number; dash?: number[] }
    | { type: 'Stamp'; rect: Rect; stampName?: string; text?: string; image?: Uint8Array; appearance?: PdfRef; rotation?: number; subtitle?: string }
    | { type: 'Caret'; rect: Rect; symbol?: 'None' | 'P' }
    | { type: 'FileAttachment'; rect: Rect; fileName: string; data: Uint8Array; mimeType?: string; icon?: string }
    | { type: 'Sound'; rect: Rect; samples: Uint8Array; rate: number; channels?: number; bits?: number; encoding?: string; icon?: string }
    | { type: 'Redact'; quads?: number[]; rect?: Rect; overlayText?: string; fillColor?: RGBColor; fontSize?: number; repeat?: boolean; repeatText?: boolean }
    | { type: 'Link'; rect: Rect; uri?: string; destPage?: number; destTop?: number; borderWidth?: number; highlight?: 'N' | 'I' | 'O' | 'P'; quads?: number[] }
  );

function annotId(): string {
  return 'folio-' + bytesToHex(randomBytes(8));
}

function unionOfPoints(points: number[]): Rect {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i + 1 < points.length; i += 2) {
    x0 = Math.min(x0, points[i]);
    x1 = Math.max(x1, points[i]);
    y0 = Math.min(y0, points[i + 1]);
    y1 = Math.max(y1, points[i + 1]);
  }
  return { x0, y0, x1, y1 };
}

const expand = (r: Rect, m: number): Rect => ({ x0: r.x0 - m, y0: r.y0 - m, x1: r.x1 + m, y1: r.y1 + m });
const arr = (r: Rect): number[] => [r.x0, r.y0, r.x1, r.y1];

function borderStyle(width: number, dash?: number[]): PdfDict {
  const bs = new PdfDict({ Type: N('Border'), W: width, S: N(dash?.length ? 'D' : 'S') });
  if (dash?.length) bs.set('D', dash);
  return bs;
}

/** A square bracket of colour under text: the quad order is the PDF one, TL TR BL BR. */
function quadCorners(quads: number[], i: number): { tlx: number; tly: number; trx: number; try_: number; blx: number; bly: number; brx: number; bry: number } {
  return { tlx: quads[i], tly: quads[i + 1], trx: quads[i + 2], try_: quads[i + 3], blx: quads[i + 4], bly: quads[i + 5], brx: quads[i + 6], bry: quads[i + 7] };
}

const STAMP_PRESETS: Record<string, { label: string; color: RGBColor }> = {
  Approved: { label: 'APPROVED', color: [0.13, 0.55, 0.13] },
  Draft: { label: 'DRAFT', color: [0.2, 0.3, 0.8] },
  Confidential: { label: 'CONFIDENTIAL', color: [0.8, 0.1, 0.1] },
  Final: { label: 'FINAL', color: [0.13, 0.55, 0.13] },
  Experimental: { label: 'EXPERIMENTAL', color: [0.2, 0.3, 0.8] },
  Expired: { label: 'EXPIRED', color: [0.8, 0.1, 0.1] },
  NotApproved: { label: 'NOT APPROVED', color: [0.8, 0.1, 0.1] },
  NotForPublicRelease: { label: 'NOT FOR PUBLIC RELEASE', color: [0.8, 0.1, 0.1] },
  Sold: { label: 'SOLD', color: [0.2, 0.3, 0.8] },
  TopSecret: { label: 'TOP SECRET', color: [0.8, 0.1, 0.1] },
  AsIs: { label: 'AS IS', color: [0.2, 0.3, 0.8] },
  Departmental: { label: 'DEPARTMENTAL', color: [0.2, 0.3, 0.8] },
  ForComment: { label: 'FOR COMMENT', color: [0.2, 0.3, 0.8] },
  ForPublicRelease: { label: 'FOR PUBLIC RELEASE', color: [0.13, 0.55, 0.13] },
  Void: { label: 'VOID', color: [0.8, 0.1, 0.1] },
  Completed: { label: 'COMPLETED', color: [0.13, 0.55, 0.13] },
  Received: { label: 'RECEIVED', color: [0.2, 0.3, 0.8] },
  Reviewed: { label: 'REVIEWED', color: [0.13, 0.55, 0.13] },
  Revised: { label: 'REVISED', color: [0.2, 0.3, 0.8] },
  InitialHere: { label: 'INITIAL HERE', color: [0.8, 0.45, 0.1] },
  SignHere: { label: 'SIGN HERE', color: [0.8, 0.45, 0.1] },
  Rejected: { label: 'REJECTED', color: [0.8, 0.1, 0.1] },
  Accepted: { label: 'ACCEPTED', color: [0.13, 0.55, 0.13] },
};

/**
 * Stamps that are pictures rather than words. These are drawn here in a square a hundred units across, so that they keep their shape in
 * any box. Faces and hands are the kinds people reach for in a review, and the drawings are Folio's own.
 */
const circle = (x: number, y: number, r: number): string => {
  const k = r * 0.5523;
  return `${x + r} ${y} m ${x + r} ${y + k} ${x + k} ${y + r} ${x} ${y + r} c ${x - k} ${y + r} ${x - r} ${y + k} ${x - r} ${y} c ${x - r} ${y - k} ${x - k} ${y - r} ${x} ${y - r} c ${x + k} ${y - r} ${x + r} ${y - k} ${x + r} ${y} c h `;
};

const FACE = `0.98 0.82 0.25 rg 0.45 0.3 0 RG 4 w ${circle(50, 50, 44)}B\n0.25 0.15 0 rg `;

/** A hand pointing to the right, in outline. The others are this one turned. */
const HAND = '0.98 0.87 0.75 rg 0.35 0.25 0.15 RG 3 w 8 34 m 8 72 l 22 72 l 22 34 l h B 22 38 m 30 34 40 32 52 32 c 62 32 66 36 66 41 c 66 44 64 46 62 47 c 66 48 68 51 68 55 c 68 58 66 60 64 61 c 90 61 l 96 61 96 73 90 73 c 52 73 l 46 73 46 76 42 79 c 38 82 32 80 34 74 c 36 68 30 68 22 68 c h B 50 47 m 62 47 l 50 61 m 64 61 l S\n';

const PICTURE_STAMPS: Record<string, string> = {
  HappyFace: `${FACE}${circle(34, 62, 6)}${circle(66, 62, 6)}f 0.25 0.15 0 RG 5 w 1 J 26 38 m 36 22 64 22 74 38 c S\n`,
  WinkingFace: `${FACE}${circle(34, 62, 6)}f 0.25 0.15 0 RG 5 w 1 J 58 62 m 74 62 l S 26 38 m 36 22 64 22 74 38 c S\n`,
  NeutralFace: `${FACE}${circle(34, 62, 6)}${circle(66, 62, 6)}f 0.25 0.15 0 RG 5 w 1 J 30 32 m 70 32 l S\n`,
  SadFace: `${FACE}${circle(34, 62, 6)}${circle(66, 62, 6)}f 0.25 0.15 0 RG 5 w 1 J 26 24 m 36 40 64 40 74 24 c S\n`,
  SurprisedFace: `${FACE}${circle(34, 62, 6)}${circle(66, 62, 6)}${circle(50, 30, 10)}f\n`,
  PointRight: HAND,
  PointLeft: `-1 0 0 1 100 0 cm ${HAND}`,
  PointUp: `0 1 -1 0 100 0 cm ${HAND}`,
  PointDown: `0 -1 1 0 0 100 cm ${HAND}`,
};

export const STAMP_NAMES = [...Object.keys(STAMP_PRESETS), ...Object.keys(PICTURE_STAMPS)];

export function createAnnotation(doc: PdfDocument, spec: AnnotationSpec): PdfRef {
  const tree = pagesOf(doc);
  const page = tree.page(spec.pageIndex);
  const d = new PdfDict({ Type: N('Annot'), Subtype: N(spec.type), P: page.ref });
  d.set('NM', Str(spec.name ?? annotId()));
  d.set('M', PdfString.fromLatin1(pdfDate(spec.modified)));
  d.set('CreationDate', PdfString.fromLatin1(pdfDate(spec.modified)));
  // Print flag: reviewers expect comments to print when asked.
  d.set('F', spec.flags ?? 4);
  if (spec.author) d.set('T', Str(spec.author));
  if (spec.contents !== undefined) d.set('Contents', Str(spec.contents));
  if (spec.subject) d.set('Subj', Str(spec.subject));
  if (spec.color) d.set('C', spec.color);
  if (spec.opacity !== undefined && spec.opacity < 1) d.set('CA', spec.opacity);
  if (spec.locked) d.set('F', (d.get('F') as number) | 128);
  buildAnnotation(doc, d, spec);
  const ref = doc.alloc(d);
  const annots = doc.arrayOf(page.dict.get('Annots'));
  if (annots) annots.push(ref);
  else page.dict.set('Annots', [ref]);
  // Viewers need a tab order that includes the new annotation.
  if (!page.dict.has('Tabs')) page.dict.set('Tabs', N('S'));
  return ref;
}

function buildAnnotation(doc: PdfDocument, d: PdfDict, spec: AnnotationSpec): void {
  const alpha = spec.opacity;
  const color = spec.color ?? undefined;
  switch (spec.type) {
    case 'Text': {
      const r = normRect(spec.rect);
      d.set('Rect', arr(r));
      d.set('Name', N(spec.icon ?? 'Comment'));
      if (spec.open) d.set('Open', true);
      if (spec.state) d.set('State', Str(spec.state));
      if (spec.stateModel) d.set('StateModel', Str(spec.stateModel));
      if (spec.inReplyTo) {
        d.set('IRT', spec.inReplyTo);
        d.set('RT', N('R'));
      }
      d.set('AP', new PdfDict({ N: noteIcon(doc, r, spec.color ?? [1, 0.82, 0.2], alpha) }));
      return;
    }
    case 'Highlight':
    case 'Underline':
    case 'Squiggly':
    case 'StrikeOut': {
      const quads = spec.quads;
      const box = expand(unionOfPoints(quads), 1);
      d.set('Rect', arr(box));
      d.set('QuadPoints', quads);
      let content = '';
      const c = color ?? (spec.type === 'Highlight' ? ([1, 0.92, 0.23] as RGBColor) : ([0.9, 0.1, 0.1] as RGBColor));
      if (!spec.color) d.set('C', c);
      for (let i = 0; i + 7 < quads.length; i += 8) {
        const q = quadCorners(quads, i);
        if (spec.type === 'Highlight') {
          content += colorOp(c, false) + ops(q.tlx, q.tly, 'm', q.trx, q.try_, 'l', q.brx, q.bry, 'l', q.blx, q.bly, 'l h f\n');
        } else {
          const h = Math.hypot(q.tlx - q.blx, q.tly - q.bly);
          const lw = Math.max(0.5, h * 0.07);
          content += colorOp(c, true) + ops(lw, 'w\n');
          if (spec.type === 'StrikeOut') {
            content += ops((q.tlx + q.blx) / 2, (q.tly + q.bly) / 2, 'm', (q.trx + q.brx) / 2, (q.try_ + q.bry) / 2, 'l S\n');
          } else if (spec.type === 'Underline') {
            const off = h * 0.08;
            content += ops(q.blx, q.bly + off, 'm', q.brx, q.bry + off, 'l S\n');
          } else {
            const len = Math.hypot(q.brx - q.blx, q.bry - q.bly) || 1;
            const ux = (q.brx - q.blx) / len;
            const uy = (q.bry - q.bly) / len;
            const step = Math.max(2, h * 0.15);
            const amp = step * 0.6;
            let s = 0;
            let up = false;
            content += ops(q.blx, q.bly, 'm\n');
            while (s < len) {
              s = Math.min(len, s + step);
              const off = up ? 0 : amp;
              content += ops(q.blx + ux * s - uy * off, q.bly + uy * s + ux * off, 'l\n');
              up = !up;
            }
            content += 'S\n';
          }
        }
      }
      d.set(
        'AP',
        new PdfDict({
          N: buildAppearance(doc, {
            bbox: box,
            content: spec.type === 'Highlight' ? `/GS0 gs\n${content}` : alpha !== undefined && alpha < 1 ? `/GS0 gs\n${content}` : content,
            opacity: alpha,
            blendMode: spec.type === 'Highlight' ? 'Multiply' : undefined,
            group: true,
          }),
        }),
      );
      return;
    }
    case 'FreeText': {
      const r = normRect(spec.rect);
      const family = spec.fontFamily ?? 'Helvetica';
      const size = spec.fontSize ?? 12;
      const font = defaultFont(doc, family, spec.text);
      const tc = spec.textColor ?? [0, 0, 0];
      d.set('Contents', Str(spec.text));
      d.set('DA', PdfString.fromLatin1(`${tc.map(fmt).join(' ')} rg /F0 ${fmt(size)} Tf`));
      d.set('Q', spec.align ?? 0);
      const bw = spec.borderWidth ?? (spec.typewriter ? 0 : 1);
      if (spec.typewriter) d.set('IT', N('FreeTextTypeWriter'));
      d.set('BS', borderStyle(bw));
      const bc = spec.borderColor === undefined ? (spec.typewriter ? null : [0, 0, 0] as RGBColor) : spec.borderColor;
      if (bc) d.set('C', bc);
      if (spec.fillColor) d.set('IC', spec.fillColor);
      let box = r;
      let extra = '';
      if (spec.callout && spec.callout.length >= 4) {
        d.set('IT', N('FreeTextCallout'));
        d.set('CL', spec.callout);
        d.set('LE', N(spec.lineEnding ?? 'OpenArrow'));
        box = expand(unionOfPoints([...arr(r), ...spec.callout]), Math.max(4, bw * 4));
        d.set('RD', [r.x0 - box.x0, r.y0 - box.y0, box.x1 - r.x1, box.y1 - r.y1]);
        extra += colorOp(bc ?? [0, 0, 0], true) + ops(bw || 1, 'w\n') + polyPath(spec.callout, false) + 'S\n';
        const n = spec.callout.length;
        const ending = lineEndingPath(spec.lineEnding ?? 'OpenArrow', spec.callout[0], spec.callout[1], spec.callout[2], spec.callout[3], bw || 1);
        extra += ending.path + (ending.closed ? 'B\n' : 'S\n');
        void n;
      }
      d.set('Rect', arr(box));
      let content = '';
      if (alpha !== undefined && alpha < 1) content += '/GS0 gs\n';
      if (spec.fillColor) content += colorOp(spec.fillColor, false) + ops(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0, 're f\n');
      if (bc && bw > 0) content += colorOp(bc, true) + ops(bw, 'w\n') + ops(r.x0 + bw / 2, r.y0 + bw / 2, r.x1 - r.x0 - bw, r.y1 - r.y0 - bw, 're S\n');
      content += extra;
      content += textBlockOps({ rect: r, text: spec.text, font, fontResName: 'F0', size, color: tc, align: spec.align ?? 0, padding: bw + 2 });
      d.set('AP', new PdfDict({ N: buildAppearance(doc, { bbox: box, content, fonts: { F0: font.ref }, opacity: alpha }) }));
      return;
    }
    case 'Line': {
      const [x1, y1, x2, y2] = spec.line;
      const w = spec.width ?? 1;
      const box = expand(unionOfPoints(spec.line), w * 5 + 2);
      d.set('Rect', arr(box));
      d.set('L', spec.line as number[]);
      d.set('BS', borderStyle(w, spec.dash));
      d.set('LE', [N(spec.startEnding ?? 'None'), N(spec.endEnding ?? 'None')]);
      if (spec.interior) d.set('IC', spec.interior);
      if (spec.measure) {
        d.set('Measure', spec.measure);
        d.set('IT', N('LineDimension'));
      }
      if (spec.caption) d.set('Cap', true);
      const c = color ?? [0, 0, 0];
      let content = alpha !== undefined && alpha < 1 ? '/GS0 gs\n' : '';
      content += colorOp(c, true) + colorOp(spec.interior ?? c, false) + ops(w, 'w\n') + dashOp(spec.dash);
      content += ops(x1, y1, 'm', x2, y2, 'l S\n');
      for (const [kind, px, py, fx, fy] of [
        [spec.startEnding, x1, y1, x2, y2],
        [spec.endEnding, x2, y2, x1, y1],
      ] as Array<[LineEnding | undefined, number, number, number, number]>) {
        if (!kind || kind === 'None') continue;
        const e = lineEndingPath(kind, px, py, fx, fy, w);
        content += '[] 0 d\n' + e.path + (e.closed ? (spec.interior ? 'B\n' : 's\n') : 'S\n');
      }
      d.set('AP', new PdfDict({ N: buildAppearance(doc, { bbox: box, content, opacity: alpha }) }));
      return;
    }
    case 'Square':
    case 'Circle': {
      const r = normRect(spec.rect);
      const w = spec.width ?? 1;
      const c = color ?? [0.9, 0.1, 0.1];
      if (!spec.color) d.set('C', c);
      d.set('BS', borderStyle(w, spec.dash));
      if (spec.interior) d.set('IC', spec.interior);
      let box = r;
      const inner = expand(r, -w / 2);
      let path: string;
      if (spec.cloud) {
        d.set('BE', new PdfDict({ S: N('C'), I: 1 }));
        const pad = 6;
        box = expand(r, pad);
        d.set('RD', [pad, pad, pad, pad]);
        const pts: number[] = [];
        if (spec.type === 'Square') pts.push(inner.x0, inner.y0, inner.x1, inner.y0, inner.x1, inner.y1, inner.x0, inner.y1);
        else {
          const cx = (inner.x0 + inner.x1) / 2;
          const cy = (inner.y0 + inner.y1) / 2;
          for (let a = 0; a < 24; a++) {
            const t = (a / 24) * Math.PI * 2;
            pts.push(cx + (Math.cos(t) * (inner.x1 - inner.x0)) / 2, cy + (Math.sin(t) * (inner.y1 - inner.y0)) / 2);
          }
        }
        path = cloudPath(pts);
      } else if (spec.type === 'Square') {
        path = ops(inner.x0, inner.y0, inner.x1 - inner.x0, inner.y1 - inner.y0, 're\n');
      } else path = ellipsePath(inner.x0, inner.y0, inner.x1, inner.y1);
      d.set('Rect', arr(box));
      let content = alpha !== undefined && alpha < 1 ? '/GS0 gs\n' : '';
      content += colorOp(c, true) + (spec.interior ? colorOp(spec.interior, false) : '') + ops(w, 'w\n') + dashOp(spec.dash) + path + (spec.interior ? 'B\n' : 'S\n');
      d.set('AP', new PdfDict({ N: buildAppearance(doc, { bbox: box, content, opacity: alpha }) }));
      return;
    }
    case 'Polygon':
    case 'PolyLine': {
      const w = spec.width ?? 1;
      const closed = spec.type === 'Polygon';
      const c = color ?? [0.9, 0.1, 0.1];
      if (!spec.color) d.set('C', c);
      const pad = spec.cloud ? 8 : w * 5 + 2;
      const box = expand(unionOfPoints(spec.vertices), pad);
      d.set('Rect', arr(box));
      d.set('Vertices', spec.vertices);
      d.set('BS', borderStyle(w, spec.dash));
      if (spec.interior) d.set('IC', spec.interior);
      if (spec.measure) d.set('Measure', spec.measure);
      if (spec.intent) d.set('IT', N(spec.intent));
      if (!closed) d.set('LE', [N(spec.startEnding ?? 'None'), N(spec.endEnding ?? 'None')]);
      let path: string;
      if (spec.cloud && closed) {
        d.set('BE', new PdfDict({ S: N('C'), I: 1 }));
        path = cloudPath(spec.vertices);
      } else path = polyPath(spec.vertices, closed);
      let content = alpha !== undefined && alpha < 1 ? '/GS0 gs\n' : '';
      content += colorOp(c, true) + (spec.interior ? colorOp(spec.interior, false) : '') + ops(w, 'w\n') + dashOp(spec.dash) + path + (spec.interior && closed ? 'B\n' : closed ? 'S\n' : 'S\n');
      const v = spec.vertices;
      if (!closed && v.length >= 4) {
        const n = v.length;
        for (const [kind, px, py, fx, fy] of [
          [spec.startEnding, v[0], v[1], v[2], v[3]],
          [spec.endEnding, v[n - 2], v[n - 1], v[n - 4], v[n - 3]],
        ] as Array<[LineEnding | undefined, number, number, number, number]>) {
          if (!kind || kind === 'None') continue;
          const e = lineEndingPath(kind, px, py, fx, fy, w);
          content += e.path + (e.closed ? 's\n' : 'S\n');
        }
      }
      d.set('AP', new PdfDict({ N: buildAppearance(doc, { bbox: box, content, opacity: alpha }) }));
      return;
    }
    case 'Ink': {
      const w = spec.width ?? 1.5;
      const c = color ?? [0.1, 0.1, 0.8];
      if (!spec.color) d.set('C', c);
      const all = spec.strokes.flat();
      const box = expand(unionOfPoints(all), w + 2);
      d.set('Rect', arr(box));
      d.set('InkList', spec.strokes);
      d.set('BS', borderStyle(w, spec.dash));
      let content = alpha !== undefined && alpha < 1 ? '/GS0 gs\n' : '';
      content += colorOp(c, true) + ops(w, 'w 1 J 1 j\n') + dashOp(spec.dash);
      for (const stroke of spec.strokes) content += smoothStroke(stroke) + 'S\n';
      d.set('AP', new PdfDict({ N: buildAppearance(doc, { bbox: box, content, opacity: alpha }) }));
      return;
    }
    case 'Stamp': {
      const r = normRect(spec.rect);
      d.set('Rect', arr(r));
      d.set('Name', N(spec.stampName ?? 'Draft'));
      if (spec.rotation) d.set('Rotate', spec.rotation);
      if (spec.appearance) {
        d.set('AP', new PdfDict({ N: spec.appearance }));
        return;
      }
      if (spec.image) {
        const img = imageXObjectFromFile(doc, spec.image);
        const content = `q ${fmt(r.x1 - r.x0)} 0 0 ${fmt(r.y1 - r.y0)} ${fmt(r.x0)} ${fmt(r.y0)} cm /Im0 Do Q\n`;
        d.set('AP', new PdfDict({ N: buildAppearance(doc, { bbox: r, content, xobjects: { Im0: img.ref }, opacity: alpha }) }));
        return;
      }
      const picture = spec.text ? undefined : PICTURE_STAMPS[spec.stampName ?? ''];
      if (picture) {
        // Kept square and in the middle of the box it is given.
        const side = Math.min(r.x1 - r.x0, r.y1 - r.y0);
        const scale = side / 100;
        const x = r.x0 + (r.x1 - r.x0 - side) / 2;
        const y = r.y0 + (r.y1 - r.y0 - side) / 2;
        const body = `${alpha !== undefined && alpha < 1 ? '/GS0 gs\n' : ''}q ${fmt(scale)} 0 0 ${fmt(scale)} ${fmt(x)} ${fmt(y)} cm\n${picture}Q\n`;
        d.set('AP', new PdfDict({ N: buildAppearance(doc, { bbox: r, content: body, opacity: alpha }) }));
        return;
      }
      const preset = STAMP_PRESETS[spec.stampName ?? ''] ?? { label: (spec.text ?? spec.stampName ?? 'DRAFT').toUpperCase(), color: [0.2, 0.3, 0.8] as RGBColor };
      const label = spec.text ?? preset.label;
      const c = spec.color ?? preset.color;
      const w = r.x1 - r.x0;
      const h = r.y1 - r.y0;
      const font = defaultFont(doc, 'Helvetica-Bold', label, { bold: true });
      const sub = spec.subtitle;
      const mainH = sub ? h * 0.62 : h;
      let size = Math.min(mainH * 0.62, 64);
      const tw = font.widthOf(label, size);
      if (tw > w * 0.88) size *= (w * 0.88) / tw;
      const th = font.widthOf(label, size);
      const baseline = r.y1 - mainH / 2 - size * 0.35;
      let content = alpha !== undefined && alpha < 1 ? '/GS0 gs\n' : '';
      const radius = Math.min(6, h * 0.12);
      content += colorOp(c, true) + colorOp(tint(c, 0.92), false) + ops(2, 'w\n') + roundRect(r.x0 + 1.5, r.y0 + 1.5, w - 3, h - 3, radius) + 'B\n';
      content += `BT\n${colorOp(c, false)}/F0 ${fmt(size)} Tf\n1 0 0 1 ${fmt(r.x0 + (w - th) / 2)} ${fmt(baseline)} Tm\n${hexString(font.encodeString(label))} Tj\nET\n`;
      const fonts: Record<string, PdfRef> = { F0: font.ref };
      if (sub) {
        const sf = defaultFont(doc, 'Helvetica', sub);
        fonts.F1 = sf.ref;
        let ss = Math.min(h * 0.2, 10);
        const stw = sf.widthOf(sub, ss);
        if (stw > w * 0.9) ss *= (w * 0.9) / stw;
        const sw = sf.widthOf(sub, ss);
        content += `BT\n${colorOp(c, false)}/F1 ${fmt(ss)} Tf\n1 0 0 1 ${fmt(r.x0 + (w - sw) / 2)} ${fmt(r.y0 + h * 0.12)} Tm\n${hexString(sf.encodeString(sub))} Tj\nET\n`;
      }
      d.set('AP', new PdfDict({ N: buildAppearance(doc, { bbox: r, content, fonts, opacity: alpha }) }));
      return;
    }
    case 'Caret': {
      const r = normRect(spec.rect);
      d.set('Rect', arr(r));
      d.set('Sy', N(spec.symbol ?? 'None'));
      const c = color ?? [0.1, 0.3, 0.9];
      const content = colorOp(c, false) + ops(r.x0, r.y0, 'm', (r.x0 + r.x1) / 2, r.y1, 'l', r.x1, r.y0, 'l h f\n');
      d.set('AP', new PdfDict({ N: buildAppearance(doc, { bbox: r, content, opacity: alpha }) }));
      return;
    }
    case 'FileAttachment': {
      const r = normRect(spec.rect);
      d.set('Rect', arr(r));
      d.set('Name', N(spec.icon ?? 'PushPin'));
      d.set('FS', makeFileSpec(doc, spec.fileName, spec.data, { mimeType: spec.mimeType }));
      if (spec.contents === undefined) d.set('Contents', Str(spec.fileName));
      d.set('AP', new PdfDict({ N: attachmentIcon(doc, r, color ?? [0.25, 0.35, 0.65]) }));
      return;
    }
    case 'Sound': {
      const r = normRect(spec.rect);
      d.set('Rect', arr(r));
      d.set('Name', N(spec.icon ?? 'Speaker'));
      const snd = doc.newStream(spec.samples, new PdfDict({ Type: N('Sound'), R: spec.rate, C: spec.channels ?? 1, B: spec.bits ?? 16, E: N(spec.encoding ?? 'Signed') }));
      d.set('Sound', snd);
      d.set('AP', new PdfDict({ N: speakerIcon(doc, r, color ?? [0.25, 0.35, 0.65]) }));
      return;
    }
    case 'Redact': {
      const quads = spec.quads;
      const r = quads && quads.length ? expand(unionOfPoints(quads), 0.5) : normRect(spec.rect!);
      d.set('Rect', arr(r));
      if (quads) d.set('QuadPoints', quads);
      const ic = spec.fillColor ?? [0, 0, 0];
      d.set('IC', ic);
      if (spec.overlayText) {
        d.set('OverlayText', Str(spec.overlayText));
        const size = spec.fontSize ?? 10;
        d.set('DA', PdfString.fromLatin1(`${isDark(ic) ? '1 1 1' : '0 0 0'} rg /Helv ${fmt(size)} Tf`));
        if (spec.repeat) d.set('Repeat', true);
      }
      // Marked state: a red outline. Applying the redaction later does the real removal.
      const c = spec.color ?? [0.85, 0.1, 0.1];
      d.set('C', c);
      const outline = colorOp(c, true) + '1 w\n' + ops(r.x0 + 0.5, r.y0 + 0.5, r.x1 - r.x0 - 1, r.y1 - r.y0 - 1, 're S\n');
      d.set('AP', new PdfDict({ N: buildAppearance(doc, { bbox: r, content: outline }) }));
      return;
    }
    case 'Link': {
      const r = normRect(spec.rect);
      d.set('Rect', arr(r));
      d.set('Border', [0, 0, spec.borderWidth ?? 0]);
      if (spec.highlight) d.set('H', N(spec.highlight));
      if (spec.quads) d.set('QuadPoints', spec.quads);
      if (spec.uri) d.set('A', new PdfDict({ S: N('URI'), URI: PdfString.fromLatin1(spec.uri) }));
      else if (spec.destPage !== undefined) {
        const ref = pagesOf(doc).page(spec.destPage).ref;
        d.set('Dest', [ref, N('XYZ'), null, spec.destTop ?? null, null]);
      }
      d.delete('CA');
      return;
    }
  }
}

function isDark(c: number[]): boolean {
  return 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2] < 0.5;
}

function tint(c: RGBColor, amount: number): RGBColor {
  return c.map((v) => v + (1 - v) * amount) as RGBColor;
}

export function roundRect(x: number, y: number, w: number, h: number, r: number): string {
  const k = r * 0.5523;
  return (
    ops(x + r, y, 'm\n') +
    ops(x + w - r, y, 'l\n') +
    ops(x + w - r + k, y, x + w, y + r - k, x + w, y + r, 'c\n') +
    ops(x + w, y + h - r, 'l\n') +
    ops(x + w, y + h - r + k, x + w - r + k, y + h, x + w - r, y + h, 'c\n') +
    ops(x + r, y + h, 'l\n') +
    ops(x + r - k, y + h, x, y + h - r + k, x, y + h - r, 'c\n') +
    ops(x, y + r, 'l\n') +
    ops(x, y + r - k, x + r - k, y, x + r, y, 'c\nh\n')
  );
}

/** Catmull-Rom smoothing turns jittery pointer input into pleasant curves. */
function smoothStroke(p: number[]): string {
  if (p.length < 4) return p.length >= 2 ? ops(p[0], p[1], 'm', p[0] + 0.01, p[1], 'l\n') : '';
  let s = ops(p[0], p[1], 'm\n');
  const n = p.length / 2;
  if (n === 2) return s + ops(p[2], p[3], 'l\n');
  for (let i = 0; i < n - 1; i++) {
    const p0x = p[Math.max(0, i - 1) * 2];
    const p0y = p[Math.max(0, i - 1) * 2 + 1];
    const p1x = p[i * 2];
    const p1y = p[i * 2 + 1];
    const p2x = p[(i + 1) * 2];
    const p2y = p[(i + 1) * 2 + 1];
    const p3x = p[Math.min(n - 1, i + 2) * 2];
    const p3y = p[Math.min(n - 1, i + 2) * 2 + 1];
    s += ops(p1x + (p2x - p0x) / 6, p1y + (p2y - p0y) / 6, p2x - (p3x - p1x) / 6, p2y - (p3y - p1y) / 6, p2x, p2y, 'c\n');
  }
  return s;
}

function noteIcon(doc: PdfDocument, r: Rect, c: RGBColor, alpha?: number): PdfRef {
  const w = r.x1 - r.x0;
  const h = r.y1 - r.y0;
  const x = r.x0;
  const y = r.y0;
  let s = alpha !== undefined && alpha < 1 ? '/GS0 gs\n' : '';
  s += colorOp(c, false) + '0.25 0.25 0.25 RG 0.6 w\n';
  s += roundRect(x + 0.5, y + h * 0.28, w - 1, h * 0.72 - 0.5, Math.min(w, h) * 0.14);
  s += 'B\n' + ops(x + w * 0.28, y + h * 0.3, 'm', x + w * 0.28, y + 0.5, 'l', x + w * 0.52, y + h * 0.3, 'l h B\n');
  s += '0.25 0.25 0.25 RG 0.5 w\n';
  for (const f of [0.78, 0.62, 0.46]) s += ops(x + w * 0.18, y + h * f, 'm', x + w * 0.82, y + h * f, 'l S\n');
  return buildAppearance(doc, { bbox: r, content: s, opacity: alpha });
}

function attachmentIcon(doc: PdfDocument, r: Rect, c: RGBColor): PdfRef {
  const w = r.x1 - r.x0;
  const h = r.y1 - r.y0;
  const s = colorOp(c, true) + '1.2 w 1 J\n' +
    ops(r.x0 + w * 0.35, r.y0 + h * 0.25, 'm') + ' ' +
    ops(r.x0 + w * 0.35, r.y0 + h * 0.82, 'l\n') +
    ops(r.x0 + w * 0.35, r.y0 + h * 0.97, r.x0 + w * 0.68, r.y0 + h * 0.97, r.x0 + w * 0.68, r.y0 + h * 0.82, 'c\n') +
    ops(r.x0 + w * 0.68, r.y0 + h * 0.2, 'l\n') +
    ops(r.x0 + w * 0.68, r.y0, r.x0 + w * 0.2, r.y0, r.x0 + w * 0.2, r.y0 + h * 0.2, 'c\n') +
    ops(r.x0 + w * 0.2, r.y0 + h * 0.75, 'l S\n');
  return buildAppearance(doc, { bbox: r, content: s });
}

function speakerIcon(doc: PdfDocument, r: Rect, c: RGBColor): PdfRef {
  const w = r.x1 - r.x0;
  const h = r.y1 - r.y0;
  const s = colorOp(c, false) + colorOp(c, true) + '1 w\n' +
    ops(r.x0 + w * 0.1, r.y0 + h * 0.35, 'm', r.x0 + w * 0.3, r.y0 + h * 0.35, 'l', r.x0 + w * 0.55, r.y0 + h * 0.12, 'l', r.x0 + w * 0.55, r.y0 + h * 0.88, 'l', r.x0 + w * 0.3, r.y0 + h * 0.65, 'l', r.x0 + w * 0.1, r.y0 + h * 0.65, 'l h f\n') +
    ops(r.x0 + w * 0.68, r.y0 + h * 0.3, 'm', r.x0 + w * 0.8, r.y0 + h * 0.5, r.x0 + w * 0.68, r.y0 + h * 0.7, 'v S\n');
  return buildAppearance(doc, { bbox: r, content: s });
}

// ------------------------------------------------------------------ reading and editing

export interface AnnotationView {
  ref: string;
  id: string;
  type: string;
  pageIndex: number;
  rect: Rect;
  author?: string;
  contents?: string;
  subject?: string;
  color?: number[];
  opacity?: number;
  modified?: string;
  created?: string;
  /** Reply parent, for threaded comments. */
  inReplyTo?: string;
  state?: string;
  stateModel?: string;
  flags: number;
  quads?: number[];
  hasAppearance: boolean;
  intent?: string;
  uri?: string;
  destPage?: number;
  replies: AnnotationView[];
}

export function listAnnotations(doc: PdfDocument, pages?: number[]): AnnotationView[] {
  const tree = pagesOf(doc);
  const all = tree.list();
  const indices = pages ?? all.map((_, i) => i);
  const pageIndex = new Map(all.map((p, i) => [p.ref.num, i]));
  const out: AnnotationView[] = [];
  for (const i of indices) {
    const annots = doc.arrayOf(all[i].dict.get('Annots'));
    if (!annots) continue;
    for (const a of annots) {
      const d = doc.dictOf(a);
      if (!d) continue;
      const rect = rectFromArray(doc.arrayOf(d.get('Rect'))?.map((x) => doc.numberOf(x, 0)));
      const irt = d.get('IRT');
      const act = doc.dictOf(d.get('A'));
      const destArr = doc.arrayOf(d.get('Dest')) ?? (act && doc.nameOf(act.get('S')) === 'GoTo' ? doc.arrayOf(act.get('D')) : undefined);
      out.push({
        ref: isRef(a) ? `${a.num}` : '',
        id: doc.textOf(d.get('NM')) ?? (isRef(a) ? `${a.num}R` : ''),
        type: doc.nameOf(d.get('Subtype')) ?? 'Unknown',
        pageIndex: i,
        rect: rect ?? { x0: 0, y0: 0, x1: 0, y1: 0 },
        author: doc.textOf(d.get('T')),
        contents: doc.textOf(d.get('Contents')),
        subject: doc.textOf(d.get('Subj')),
        color: doc.arrayOf(d.get('C'))?.map((x) => doc.numberOf(x, 0)),
        opacity: doc.numberOf(d.get('CA')),
        modified: doc.textOf(d.get('M')),
        created: doc.textOf(d.get('CreationDate')),
        inReplyTo: isRef(irt) ? `${irt.num}` : undefined,
        state: doc.textOf(d.get('State')),
        stateModel: doc.textOf(d.get('StateModel')),
        flags: doc.numberOf(d.get('F'), 0),
        quads: doc.arrayOf(d.get('QuadPoints'))?.map((x) => doc.numberOf(x, 0)),
        hasAppearance: !!doc.dictOf(d.get('AP')),
        intent: doc.nameOf(d.get('IT')),
        uri: act ? doc.textOf(act.get('URI')) : undefined,
        destPage: destArr && isRef(destArr[0]) ? pageIndex.get(destArr[0].num) : undefined,
        replies: [],
      });
    }
  }
  return out;
}

/** Comments as threads: replies are nested under the annotation they respond to. */
export function commentThreads(doc: PdfDocument, pages?: number[]): AnnotationView[] {
  const all = listAnnotations(doc, pages).filter((a) => !['Link', 'Widget', 'Popup', 'PrinterMark', 'TrapNet', 'Screen', 'RichMedia', '3D', 'Movie', 'Watermark'].includes(a.type));
  const byRef = new Map(all.map((a) => [a.ref, a]));
  const roots: AnnotationView[] = [];
  for (const a of all) {
    const parent = a.inReplyTo ? byRef.get(a.inReplyTo) : undefined;
    if (parent) parent.replies.push(a);
    else roots.push(a);
  }
  return roots;
}

function findAnnotation(doc: PdfDocument, id: string): { ref: PdfObject; dict: PdfDict; page: PdfDict; pageIndex: number } | null {
  const tree = pagesOf(doc);
  const pages = tree.list();
  for (let i = 0; i < pages.length; i++) {
    const annots = doc.arrayOf(pages[i].dict.get('Annots'));
    if (!annots) continue;
    for (const a of annots) {
      const d = doc.dictOf(a);
      if (!d) continue;
      if (doc.textOf(d.get('NM')) === id || (isRef(a) && (String(a.num) === id || `${a.num}R` === id))) return { ref: a, dict: d, page: pages[i].dict, pageIndex: i };
    }
  }
  return null;
}

export function updateAnnotation(doc: PdfDocument, id: string, fields: { contents?: string; author?: string; subject?: string; color?: RGBColor | null; opacity?: number; flags?: number }): boolean {
  const hit = findAnnotation(doc, id);
  if (!hit) return false;
  const d = hit.dict;
  if (fields.contents !== undefined) d.set('Contents', Str(fields.contents));
  if (fields.author !== undefined) d.set('T', Str(fields.author));
  if (fields.subject !== undefined) d.set('Subj', Str(fields.subject));
  if (fields.color !== undefined) {
    if (fields.color) d.set('C', fields.color);
    else d.delete('C');
  }
  if (fields.opacity !== undefined) d.set('CA', fields.opacity);
  if (fields.flags !== undefined) d.set('F', fields.flags);
  d.set('M', PdfString.fromLatin1(pdfDate()));
  const type = doc.nameOf(d.get('Subtype'));
  if (fields.color !== undefined || fields.opacity !== undefined || (fields.contents !== undefined && type === 'FreeText')) redraw(doc, d, hit.pageIndex);
  return true;
}

/** Draws an annotation again from its settings. Stamps keep theirs, since a stamp's picture cannot be recreated from them. */
function redraw(doc: PdfDocument, d: PdfDict, pageIndex: number): void {
  const data = describeAnnotation(doc, d, pageIndex);
  if (!data || data.type === 'Stamp' || !d.has('AP')) return;
  const fresh = new PdfDict({});
  buildAnnotation(doc, fresh, annotationSpecFrom(data));
  if (fresh.has('AP')) d.set('AP', fresh.get('AP')!);
}

/** The kinds of comment that can be described as plain data. */
const DESCRIBABLE = new Set(['Text', 'FreeText', 'Highlight', 'Underline', 'Squiggly', 'StrikeOut', 'Line', 'Square', 'Circle', 'Polygon', 'PolyLine', 'Ink', 'Stamp', 'Caret']);

/** One comment as plain data: all that is needed to draw it again in another copy of the document. */
export interface CommentData {
  id: string;
  type: string;
  pageIndex: number;
  /** What the comment covers, as it was drawn. */
  rect?: Rect;
  /** The whole area it takes up, including anything drawn around the rectangle. */
  bounds?: Rect;
  author?: string;
  contents?: string;
  subject?: string;
  color?: number[];
  opacity?: number;
  /** The identifier of the comment this one answers. */
  replyTo?: string;
  state?: string;
  stateModel?: string;
  quads?: number[];
  line?: number[];
  vertices?: number[];
  strokes?: number[][];
  width?: number;
  dash?: number[];
  interior?: number[];
  startEnding?: string;
  endEnding?: string;
  cloud?: boolean;
  icon?: string;
  stampName?: string;
  symbol?: string;
  fontSize?: number;
  textColor?: number[];
  align?: number;
  fillColor?: number[];
  callout?: number[];
  lineEnding?: string;
  typewriter?: boolean;
  intent?: string;
}

export function describeAnnotation(doc: PdfDocument, d: PdfDict, pageIndex: number, replyTo?: string): CommentData | null {
  const type = doc.nameOf(d.get('Subtype'));
  if (!type || !DESCRIBABLE.has(type)) return null;
  const nums = (key: string): number[] | undefined => {
    const a = doc.arrayOf(d.get(key));
    return a?.map((x) => doc.numberOf(x, 0));
  };
  const bounds = rectFromArray(nums('Rect'));
  const rd = nums('RD');
  const rect = bounds && rd?.length === 4 ? { x0: bounds.x0 + rd[0], y0: bounds.y0 + rd[1], x1: bounds.x1 - rd[2], y1: bounds.y1 - rd[3] } : bounds;
  const ref = d.get('NM');
  const out: CommentData = { id: doc.textOf(ref) ?? '', type, pageIndex, rect: rect ?? undefined, bounds: bounds ?? undefined };
  const text = (key: string): string | undefined => doc.textOf(d.get(key)) || undefined;
  out.author = text('T');
  out.contents = text('Contents');
  out.subject = text('Subj');
  out.color = nums('C');
  const opacity = doc.numberOf(d.get('CA'));
  if (opacity !== undefined && opacity < 1) out.opacity = opacity;
  out.replyTo = replyTo;
  out.state = text('State');
  out.stateModel = text('StateModel');
  const bs = doc.dictOf(d.get('BS'));
  if (bs) {
    out.width = doc.numberOf(bs.get('W'));
    const dash = doc.arrayOf(bs.get('D'))?.map((x) => doc.numberOf(x, 0));
    if (dash?.length) out.dash = dash;
  }
  out.interior = nums('IC');
  out.intent = doc.nameOf(d.get('IT'));
  const ends = doc.arrayOf(d.get('LE'))?.map((x) => doc.nameOf(x));
  if (ends?.[0] && ends[0] !== 'None') out.startEnding = ends[0];
  if (ends?.[1] && ends[1] !== 'None') out.endEnding = ends[1];
  if (doc.nameOf(doc.dictOf(d.get('BE'))?.get('S')) === 'C') out.cloud = true;
  switch (type) {
    case 'Text':
      out.icon = doc.nameOf(d.get('Name'));
      break;
    case 'Highlight':
    case 'Underline':
    case 'Squiggly':
    case 'StrikeOut':
      out.quads = nums('QuadPoints');
      break;
    case 'Line':
      out.line = nums('L');
      break;
    case 'Polygon':
    case 'PolyLine':
      out.vertices = nums('Vertices');
      break;
    case 'Ink':
      out.strokes = doc.arrayOf(d.get('InkList'))?.map((s) => (doc.arrayOf(s) ?? []).map((x) => doc.numberOf(x, 0)));
      break;
    case 'Stamp':
      out.stampName = doc.nameOf(d.get('Name'));
      break;
    case 'Caret':
      out.symbol = doc.nameOf(d.get('Sy'));
      break;
    case 'FreeText': {
      const da = doc.textOf(d.get('DA')) ?? '';
      const size = /\/\S+\s+([\d.]+)\s+Tf/.exec(da);
      if (size) out.fontSize = Number(size[1]);
      const rgb = /([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+rg/.exec(da);
      if (rgb) out.textColor = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
      out.align = doc.numberOf(d.get('Q'));
      out.fillColor = out.interior;
      delete out.interior;
      out.callout = nums('CL');
      out.lineEnding = doc.nameOf(d.get('LE'));
      if (out.intent === 'FreeTextTypeWriter') out.typewriter = true;
      break;
    }
  }
  for (const k of Object.keys(out) as Array<keyof CommentData>) if (out[k] === undefined) delete out[k];
  return out;
}

const pointList = (v: unknown, what: string): number[] => {
  if (!Array.isArray(v) || v.length > 200000 || !v.every((n) => typeof n === 'number' && Number.isFinite(n))) throw new Error(`Its ${what} are not a list of numbers`);
  return v as number[];
};

const colorOf = (v: unknown, what: string): RGBColor | undefined => {
  if (v === undefined || v === null) return undefined;
  const c = pointList(v, what);
  if (c.length !== 3) throw new Error(`Its ${what} is not an RGB color`);
  return c as RGBColor;
};

const rectOf = (v: unknown): Rect => {
  const r = v as Rect | undefined;
  if (!r || ![r.x0, r.y0, r.x1, r.y1].every((n) => typeof n === 'number' && Number.isFinite(n))) throw new Error('Its rectangle is not usable');
  return r;
};

/** Turns plain data back into what createAnnotation takes. It refuses data that does not fit, since it may come from anyone in a review. */
export function annotationSpecFrom(c: CommentData): AnnotationSpec {
  if (!DESCRIBABLE.has(c.type)) throw new Error(`${c.type} comments cannot be shared`);
  if (!Number.isInteger(c.pageIndex) || c.pageIndex < 0) throw new Error('Its page is not usable');
  for (const k of ['author', 'contents', 'subject', 'state', 'stateModel', 'icon', 'stampName', 'symbol', 'startEnding', 'endEnding', 'lineEnding'] as const) {
    if (c[k] !== undefined && (typeof c[k] !== 'string' || (c[k] as string).length > 100000)) throw new Error(`Its ${k} is not usable`);
  }
  const common = { pageIndex: c.pageIndex, name: c.id, author: c.author, contents: c.contents, subject: c.subject, color: colorOf(c.color, 'color'), opacity: typeof c.opacity === 'number' ? c.opacity : undefined };
  const stroke = { width: typeof c.width === 'number' ? c.width : undefined, dash: c.dash ? pointList(c.dash, 'dash') : undefined, interior: colorOf(c.interior, 'fill') };
  const ending = { startEnding: c.startEnding as LineEnding | undefined, endEnding: c.endEnding as LineEnding | undefined };
  switch (c.type) {
    case 'Text':
      return { ...common, type: 'Text', rect: rectOf(c.rect), icon: c.icon, state: c.state, stateModel: c.stateModel };
    case 'Highlight':
    case 'Underline':
    case 'Squiggly':
    case 'StrikeOut':
      return { ...common, type: c.type, quads: pointList(c.quads, 'corners') };
    case 'FreeText':
      return { ...common, color: undefined, type: 'FreeText', rect: rectOf(c.rect), text: c.contents ?? '', fontSize: typeof c.fontSize === 'number' ? c.fontSize : undefined, textColor: colorOf(c.textColor, 'text color'), align: c.align === 1 || c.align === 2 ? c.align : 0, borderWidth: stroke.width, borderColor: colorOf(c.color, 'border color') ?? null, fillColor: colorOf(c.fillColor, 'fill'), callout: c.callout ? pointList(c.callout, 'callout') : undefined, lineEnding: c.lineEnding as LineEnding | undefined, typewriter: c.typewriter === true };
    case 'Line': {
      const line = pointList(c.line, 'ends');
      if (line.length !== 4) throw new Error('A line has two ends');
      return { ...common, ...stroke, ...ending, type: 'Line', line: line as [number, number, number, number] };
    }
    case 'Square':
    case 'Circle':
      return { ...common, ...stroke, type: c.type, rect: rectOf(c.rect), cloud: c.cloud === true };
    case 'Polygon':
    case 'PolyLine':
      return { ...common, ...stroke, ...ending, type: c.type, vertices: pointList(c.vertices, 'points'), cloud: c.cloud === true };
    case 'Ink':
      if (!Array.isArray(c.strokes)) throw new Error('Its strokes are not usable');
      return { ...common, width: stroke.width, dash: stroke.dash, type: 'Ink', strokes: c.strokes.map((s) => pointList(s, 'strokes')) };
    case 'Stamp':
      return { ...common, type: 'Stamp', rect: rectOf(c.rect), stampName: c.stampName };
    default:
      return { ...common, type: 'Caret', rect: rectOf(c.rect), symbol: c.symbol === 'P' ? 'P' : 'None' };
  }
}

/** Moves or resizes an annotation; the appearance is reused via a BBox-to-Rect fit. */
export function moveAnnotation(doc: PdfDocument, id: string, rect: Rect): boolean {
  const hit = findAnnotation(doc, id);
  if (!hit) return false;
  const old = rectFromArray(doc.arrayOf(hit.dict.get('Rect'))?.map((x) => doc.numberOf(x, 0)));
  const next = normRect(rect);
  hit.dict.set('Rect', arr(next));
  if (old) {
    const sx = old.x1 - old.x0 ? (next.x1 - next.x0) / (old.x1 - old.x0) : 1;
    const sy = old.y1 - old.y0 ? (next.y1 - next.y0) / (old.y1 - old.y0) : 1;
    const m: Matrix = [sx, 0, 0, sy, next.x0 - old.x0 * sx, next.y0 - old.y0 * sy];
    const mapList = (key: string): void => {
      const a = doc.arrayOf(hit.dict.get(key));
      if (!a) return;
      hit.dict.set(key, a.map((x, i) => {
        const v = doc.numberOf(x, 0);
        return i % 2 === 0 ? v * m[0] + m[4] : v * m[3] + m[5];
      }));
    };
    for (const k of ['QuadPoints', 'Vertices', 'L', 'CL']) mapList(k);
    const ink = doc.arrayOf(hit.dict.get('InkList'));
    if (ink) {
      hit.dict.set('InkList', ink.map((s) => (doc.arrayOf(s) ?? []).map((x, i) => {
        const v = doc.numberOf(x, 0);
        return i % 2 === 0 ? v * m[0] + m[4] : v * m[3] + m[5];
      })));
    }
  }
  hit.dict.set('M', PdfString.fromLatin1(pdfDate()));
  return true;
}

/** The dictionary behind a comment, for what the plain view of it leaves out. */
export function readAnnotationDict(doc: PdfDocument, id: string): PdfDict | undefined {
  return findAnnotation(doc, id)?.dict;
}

export function deleteAnnotation(doc: PdfDocument, id: string): boolean {
  const hit = findAnnotation(doc, id);
  if (!hit) return false;
  const annots = doc.arrayOf(hit.page.get('Annots'))!;
  const victims = new Set<PdfDict>([hit.dict]);
  // Deleting a comment takes its replies and popup with it.
  let grew = true;
  while (grew) {
    grew = false;
    for (const a of annots) {
      const d = doc.dictOf(a);
      if (!d || victims.has(d)) continue;
      const parent = doc.dictOf(d.get('IRT')) ?? doc.dictOf(d.get('Parent'));
      if (parent && victims.has(parent)) {
        victims.add(d);
        grew = true;
      }
    }
  }
  hit.page.set('Annots', annots.filter((a) => {
    const d = doc.dictOf(a);
    return !d || !victims.has(d);
  }));
  return true;
}

export function replyToAnnotation(doc: PdfDocument, parentId: string, text: string, author?: string, state?: { model: 'Review' | 'Marked'; value: string }, name?: string): PdfRef | null {
  const hit = findAnnotation(doc, parentId);
  if (!hit || !isRef(hit.ref)) return null;
  const rect = rectFromArray(doc.arrayOf(hit.dict.get('Rect'))?.map((x) => doc.numberOf(x, 0))) ?? { x0: 0, y0: 0, x1: 18, y1: 18 };
  // Replies carry no visible appearance: they exist inside the parent's thread (Hidden + NoView flags).
  const d = new PdfDict({
    Type: N('Annot'),
    Subtype: N('Text'),
    Rect: [rect.x0, rect.y0, rect.x0 + 18, rect.y0 + 18],
    Contents: Str(text),
    IRT: hit.ref,
    RT: N('R'),
    F: state ? 30 : 28,
    NM: Str(name ?? annotId()),
    M: PdfString.fromLatin1(pdfDate()),
    CreationDate: PdfString.fromLatin1(pdfDate()),
    P: pagesOf(doc).page(hit.pageIndex).ref,
  });
  if (author) d.set('T', Str(author));
  if (state) {
    d.set('State', Str(state.value));
    d.set('StateModel', Str(state.model));
  }
  const ref = doc.alloc(d);
  doc.arrayOf(hit.page.get('Annots'))!.push(ref);
  return ref;
}

/** Flattens comments into page content so they survive in any viewer, then removes them. */
/**
 * What an annotation with no appearance of its own shows as, drawn from what its dictionary says. A file may leave this to
 * the viewer, and what prints should be what a viewer shows.
 */
function drawnFromDictionary(doc: PdfDocument, d: PdfDict): void {
  const rect = rectFromArray(doc.arrayOf(d.get('Rect'))?.map((x) => doc.numberOf(x, 0)));
  if (!rect) return;
  const sub = doc.nameOf(d.get('Subtype'));
  const numbers = (key: string): number[] | undefined => doc.arrayOf(d.get(key))?.map((x) => doc.numberOf(x, 0));
  const color = (c: number[] | undefined, stroke: boolean): string => {
    if (!c?.length) return '';
    const v = c.map((x) => fmt(x)).join(' ');
    if (c.length === 1) return `${v} ${stroke ? 'G' : 'g'}\n`;
    if (c.length === 4) return `${v} ${stroke ? 'K' : 'k'}\n`;
    return `${v} ${stroke ? 'RG' : 'rg'}\n`;
  };
  const border = doc.dictOf(d.get('BS'));
  const width = border ? doc.numberOf(border.get('W'), 1) : numbers('Border')?.[2] ?? 1;
  const dash = border && doc.nameOf(border.get('S')) === 'D' ? doc.arrayOf(border.get('D'))?.map((x) => doc.numberOf(x, 0)) ?? [3] : null;
  const stroke = numbers('C');
  const fill = numbers('IC');
  const alpha = d.has('CA') ? doc.numberOf(d.get('CA'), 1) : 1;
  let body = color(stroke, true) + color(fill, false);
  if (width !== 1) body += `${fmt(width)} w\n`;
  if (dash) body += `[${dash.map((x) => fmt(x)).join(' ')}] 0 d\n`;
  const paint = (closed: boolean): string => {
    const hasStroke = !!stroke?.length && width > 0;
    const hasFill = !!fill?.length && closed;
    if (hasStroke && hasFill) return 'B\n';
    if (hasFill) return 'f\n';
    return hasStroke ? 'S\n' : 'n\n';
  };
  const inset = width / 2;
  if (sub === 'Square') {
    body += `${fmt(rect.x0 + inset)} ${fmt(rect.y0 + inset)} ${fmt(rect.x1 - rect.x0 - width)} ${fmt(rect.y1 - rect.y0 - width)} re\n${paint(true)}`;
  } else if (sub === 'Circle') {
    const k = 0.5523;
    const cx = (rect.x0 + rect.x1) / 2;
    const cy = (rect.y0 + rect.y1) / 2;
    const rx = (rect.x1 - rect.x0) / 2 - inset;
    const ry = (rect.y1 - rect.y0) / 2 - inset;
    body += `${fmt(cx + rx)} ${fmt(cy)} m\n`;
    body += `${fmt(cx + rx)} ${fmt(cy + k * ry)} ${fmt(cx + k * rx)} ${fmt(cy + ry)} ${fmt(cx)} ${fmt(cy + ry)} c\n`;
    body += `${fmt(cx - k * rx)} ${fmt(cy + ry)} ${fmt(cx - rx)} ${fmt(cy + k * ry)} ${fmt(cx - rx)} ${fmt(cy)} c\n`;
    body += `${fmt(cx - rx)} ${fmt(cy - k * ry)} ${fmt(cx - k * rx)} ${fmt(cy - ry)} ${fmt(cx)} ${fmt(cy - ry)} c\n`;
    body += `${fmt(cx + k * rx)} ${fmt(cy - ry)} ${fmt(cx + rx)} ${fmt(cy - k * ry)} ${fmt(cx + rx)} ${fmt(cy)} c h\n${paint(true)}`;
  } else if (sub === 'Line') {
    const l = numbers('L');
    if (!l || l.length < 4) return;
    body += `${fmt(l[0])} ${fmt(l[1])} m ${fmt(l[2])} ${fmt(l[3])} l\n${paint(false)}`;
  } else if (sub === 'PolyLine' || sub === 'Polygon') {
    const v = numbers('Vertices');
    if (!v || v.length < 4) return;
    body += `${fmt(v[0])} ${fmt(v[1])} m\n`;
    for (let i = 2; i + 1 < v.length; i += 2) body += `${fmt(v[i])} ${fmt(v[i + 1])} l\n`;
    if (sub === 'Polygon') body += 'h\n';
    body += paint(sub === 'Polygon');
  } else if (sub === 'Ink') {
    const lists = doc.arrayOf(d.get('InkList'));
    if (!lists) return;
    for (const list of lists) {
      const v = doc.arrayOf(list)?.map((x) => doc.numberOf(x, 0)) ?? [];
      if (v.length < 2) continue;
      body += `${fmt(v[0])} ${fmt(v[1])} m\n`;
      for (let i = 2; i + 1 < v.length; i += 2) body += `${fmt(v[i])} ${fmt(v[i + 1])} l\n`;
      body += 'S\n';
    }
  } else if (sub === 'Highlight' || sub === 'Underline' || sub === 'StrikeOut' || sub === 'Squiggly') {
    const q = numbers('QuadPoints');
    if (!q || q.length < 8) return;
    for (let i = 0; i + 7 < q.length; i += 8) {
      const p = q.slice(i, i + 8);
      if (sub === 'Highlight') {
        body += `${fmt(p[0])} ${fmt(p[1])} m ${fmt(p[2])} ${fmt(p[3])} l ${fmt(p[6])} ${fmt(p[7])} l ${fmt(p[4])} ${fmt(p[5])} l h f\n`;
      } else {
        const at = sub === 'StrikeOut' ? 0.5 : 0.08;
        const y0 = p[5] + (p[1] - p[5]) * at;
        const y1 = p[7] + (p[3] - p[7]) * at;
        const x0 = p[4] + (p[0] - p[4]) * at;
        const x1 = p[6] + (p[2] - p[6]) * at;
        body += `${fmt(x0)} ${fmt(y0)} m ${fmt(x1)} ${fmt(y1)} l S\n`;
      }
    }
    if (sub === 'Highlight') body = color(stroke ?? [1, 1, 0], false) + body.slice(color(stroke, true).length + color(fill, false).length);
  } else return;
  d.set('AP', new PdfDict({ N: buildAppearance(doc, { bbox: rect, content: body, opacity: alpha < 1 ? alpha : undefined, blendMode: sub === 'Highlight' ? 'Multiply' : undefined, group: sub === 'Highlight' }) }));
}

export function flattenAnnotations(doc: PdfDocument, opts: { pages?: number[]; includeForms?: boolean; includeLinks?: boolean; forPrint?: boolean } = {}): number {
  const tree = pagesOf(doc);
  const indices = opts.pages ?? tree.list().map((_, i) => i);
  let count = 0;
  for (const i of indices) {
    const page = tree.page(i);
    const annots = doc.arrayOf(page.dict.get('Annots'));
    if (!annots) continue;
    const keep: PdfArray = [];
    let stream = '';
    const res = tree.resources(page.dict);
    let xobjects = doc.dictOf(res.get('XObject'));
    if (!xobjects) {
      xobjects = new PdfDict();
      res.set('XObject', xobjects);
    }
    let n = 0;
    for (const a of annots) {
      const d = doc.dictOf(a);
      if (!d) continue;
      const sub = doc.nameOf(d.get('Subtype'));
      const flags = doc.numberOf(d.get('F'), 0);
      // On paper it is the print flag that counts, and what is not to be shown on screen may still print.
      const hidden = opts.forPrint ? !(flags & 4) || !!(flags & 2) : !!(flags & 2) || !!(flags & 32);
      if (sub === 'Popup' || sub === 'Link' && !opts.includeLinks || sub === 'Widget' && !opts.includeForms) {
        if (sub !== 'Popup') keep.push(a);
        continue;
      }
      if (hidden) {
        count++;
        continue;
      }
      if (!doc.dictOf(d.get('AP'))) {
        if (sub === 'Widget') {
          try {
            regenerateWidgetAppearance(doc, d, d);
          } catch {
            /* A field that cannot be drawn prints as nothing, as it shows on screen. */
          }
        } else drawnFromDictionary(doc, d);
      }
      const ap = doc.dictOf(d.get('AP'));
      let normal = ap ? doc.resolve(ap.get('N')) : undefined;
      if (isDict(normal)) {
        const as = doc.nameOf(d.get('AS'));
        normal = as ? doc.resolve(normal.get(as)) : undefined;
      }
      const rect = rectFromArray(doc.arrayOf(d.get('Rect'))?.map((x) => doc.numberOf(x, 0)));
      if (isStream(normal) && rect) {
        const nameKey = `FolioFlat${n++}_${i}`;
        const apRef = ap!.get('N');
        const obj = isRef(apRef) && !isDict(doc.resolve(apRef)) ? apRef : doc.alloc(normal);
        xobjects.set(nameKey, obj);
        stream += appearanceDrawOps(doc, normal, rect, nameKey);
      }
      count++;
    }
    if (stream) tree.addContent(page.dict, new TextEncoder().encode(stream));
    if (keep.length) page.dict.set('Annots', keep);
    else page.dict.delete('Annots');
  }
  return count;
}

/** Algorithm 8.1 of ISO 32000: maps the appearance bounding box onto the annotation rectangle. */
export function appearanceDrawOps(doc: PdfDocument, form: { dict: PdfDict }, rect: Rect, name: string): string {
  const bb = rectFromArray(doc.arrayOf(form.dict.get('BBox'))?.map((x) => doc.numberOf(x, 0))) ?? { x0: 0, y0: 0, x1: 1, y1: 1 };
  const mArr = doc.arrayOf(form.dict.get('Matrix'))?.map((x) => doc.numberOf(x, 0)) as Matrix | undefined;
  const m: Matrix = mArr && mArr.length === 6 ? mArr : IDENTITY;
  const t = transformRect(m, bb);
  const w = t.x1 - t.x0;
  const h = t.y1 - t.y0;
  const sx = w ? (rect.x1 - rect.x0) / w : 1;
  const sy = h ? (rect.y1 - rect.y0) / h : 1;
  const a: Matrix = [sx, 0, 0, sy, rect.x0 - t.x0 * sx, rect.y0 - t.y0 * sy];
  return `q ${a.map(fmt).join(' ')} cm /${name} Do Q\n`;
}

export function quadsFromRects(rects: Rect[]): number[] {
  const q: number[] = [];
  for (const r of rects) q.push(r.x0, r.y1, r.x1, r.y1, r.x0, r.y0, r.x1, r.y0);
  return q;
}

