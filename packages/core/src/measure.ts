import { PdfDocument } from './document';
import { createAnnotation } from './annots/annotations';
import { N, PdfDict, PdfRef, Str } from './objects';
import { analyzePage } from './content/interpreter';
import { pagesOf } from './pages';
import { apply, Point } from './geometry';

export type LengthUnit = 'pt' | 'in' | 'ft' | 'mm' | 'cm' | 'm' | 'yd';

const POINTS_PER: Record<LengthUnit, number> = { pt: 1, in: 72, ft: 72 * 12, yd: 72 * 36, mm: 72 / 25.4, cm: 72 / 2.54, m: 72 / 0.0254 };

export interface MeasureScale {
  /** "1 in = 10 ft" reads as paperValue 1, paperUnit in, worldValue 10, worldUnit ft. */
  paperValue: number;
  paperUnit: LengthUnit;
  worldValue: number;
  worldUnit: LengthUnit;
  precision?: number;
}

export const DEFAULT_SCALE: MeasureScale = { paperValue: 1, paperUnit: 'in', worldValue: 1, worldUnit: 'in', precision: 2 };

/** World units per PDF point. */
export function worldPerPoint(s: MeasureScale): number {
  return s.worldValue / (s.paperValue * POINTS_PER[s.paperUnit]);
}

export function polylineLength(points: number[]): number {
  let t = 0;
  for (let i = 2; i + 1 < points.length; i += 2) t += Math.hypot(points[i] - points[i - 2], points[i + 1] - points[i - 1]);
  return t;
}

export function polygonArea(points: number[]): number {
  let a = 0;
  const n = points.length / 2;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    a += points[i * 2] * points[j * 2 + 1] - points[j * 2] * points[i * 2 + 1];
  }
  return Math.abs(a) / 2;
}

export function formatMeasure(value: number, unit: string, precision = 2, square = false): string {
  return `${value.toFixed(precision)} ${unit}${square ? '²' : ''}`;
}

/** ISO 32000 §12.9: a rectilinear measurement dictionary stored with the annotation. */
function measureDict(doc: PdfDocument, s: MeasureScale): PdfRef {
  const c = worldPerPoint(s);
  const fmt = (unit: string, factor: number): PdfDict => new PdfDict({ Type: N('NumberFormat'), U: Str(unit), C: factor, D: Math.pow(10, s.precision ?? 2) });
  const d = new PdfDict({
    Type: N('Measure'),
    Subtype: N('RL'),
    R: Str(`${s.paperValue} ${s.paperUnit} = ${s.worldValue} ${s.worldUnit}`),
    X: [fmt(s.worldUnit, c)],
    Y: [fmt(s.worldUnit, c)],
    D: [fmt(s.worldUnit, 1)],
    A: [fmt(`${s.worldUnit}²`, 1)],
  });
  return doc.alloc(d);
}

export interface MeasureResult {
  value: number;
  label: string;
  ref: PdfRef;
}

export function addDistanceMeasure(doc: PdfDocument, pageIndex: number, line: [number, number, number, number], s: MeasureScale = DEFAULT_SCALE, author?: string): MeasureResult {
  const pts = polylineLength(line);
  const value = pts * worldPerPoint(s);
  const label = formatMeasure(value, s.worldUnit, s.precision);
  const measure = doc.resolve(measureDict(doc, s)) as PdfDict;
  const ref = createAnnotation(doc, { type: 'Line', pageIndex, line, startEnding: 'Butt', endEnding: 'Butt', color: [0.8, 0.1, 0.1], contents: label, subject: 'Distance Measurement', author, measure, caption: label });
  return { value, label, ref };
}

export function addPerimeterMeasure(doc: PdfDocument, pageIndex: number, vertices: number[], s: MeasureScale = DEFAULT_SCALE, author?: string): MeasureResult {
  const value = polylineLength(vertices) * worldPerPoint(s);
  const label = formatMeasure(value, s.worldUnit, s.precision);
  const measure = doc.resolve(measureDict(doc, s)) as PdfDict;
  const ref = createAnnotation(doc, { type: 'PolyLine', pageIndex, vertices, color: [0.8, 0.1, 0.1], contents: label, subject: 'Perimeter Measurement', author, measure, intent: 'PolyLineDimension' });
  return { value, label, ref };
}

export function addAreaMeasure(doc: PdfDocument, pageIndex: number, vertices: number[], s: MeasureScale = DEFAULT_SCALE, author?: string): MeasureResult {
  const w = worldPerPoint(s);
  const value = polygonArea(vertices) * w * w;
  const label = formatMeasure(value, s.worldUnit, s.precision, true);
  const measure = doc.resolve(measureDict(doc, s)) as PdfDict;
  const ref = createAnnotation(doc, { type: 'Polygon', pageIndex, vertices, color: [0.8, 0.1, 0.1], interior: [1, 0.85, 0.85], opacity: 0.6, contents: label, subject: 'Area Measurement', author, measure, intent: 'PolygonDimension' });
  return { value, label, ref };
}

/** Snap targets: endpoints, midpoints and intersections of page vector art, for precise measuring. */
export function snapPoints(doc: PdfDocument, pageIndex: number): { endpoints: Point[]; midpoints: Point[] } {
  const content = analyzePage(doc, pagesOf(doc).page(pageIndex).dict);
  const endpoints: Point[] = [];
  const midpoints: Point[] = [];
  for (const p of content.paths) {
    const m = p.state.ctm;
    let cx = 0;
    let cy = 0;
    for (const s of p.segments) {
      if (s.type === 'm') {
        cx = s.pts[0];
        cy = s.pts[1];
        endpoints.push(apply(m, cx, cy));
      } else if (s.type === 'l') {
        const a = apply(m, cx, cy);
        const b = apply(m, s.pts[0], s.pts[1]);
        endpoints.push(b);
        midpoints.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
        cx = s.pts[0];
        cy = s.pts[1];
      } else if (s.type === 're') {
        const [x, y, w, h] = s.pts;
        const c = [apply(m, x, y), apply(m, x + w, y), apply(m, x + w, y + h), apply(m, x, y + h)];
        endpoints.push(...c);
        for (let i = 0; i < 4; i++) midpoints.push({ x: (c[i].x + c[(i + 1) % 4].x) / 2, y: (c[i].y + c[(i + 1) % 4].y) / 2 });
      } else if (s.type === 'c') {
        cx = s.pts[4];
        cy = s.pts[5];
        endpoints.push(apply(m, cx, cy));
      }
    }
  }
  return { endpoints, midpoints };
}

/** Geospatial PDF: reads a /VP viewport's GPTS control points to convert page positions to lat/long. */
export function geospatialTransform(doc: PdfDocument, pageIndex: number): ((x: number, y: number) => { lat: number; lon: number } | null) | null {
  const page = pagesOf(doc).page(pageIndex).dict;
  const vp = doc.arrayOf(page.get('VP'));
  if (!vp) return null;
  for (const v of vp) {
    const d = doc.dictOf(v);
    const measure = d ? doc.dictOf(d.get('Measure')) : undefined;
    if (!measure || doc.nameOf(measure.get('Subtype')) !== 'GEO') continue;
    const bbox = doc.arrayOf(d!.get('BBox'))?.map((x) => doc.numberOf(x, 0));
    const gpts = doc.arrayOf(measure.get('GPTS'))?.map((x) => doc.numberOf(x, 0));
    const lpts = doc.arrayOf(measure.get('LPTS'))?.map((x) => doc.numberOf(x, 0));
    if (!bbox || !gpts || gpts.length < 8) continue;
    return (x, y) => {
      const u = (x - bbox[0]) / (bbox[2] - bbox[0]);
      const w = (y - bbox[1]) / (bbox[3] - bbox[1]);
      if (u < 0 || u > 1 || w < 0 || w > 1) return null;
      const l = lpts && lpts.length >= 8 ? lpts : [0, 0, 0, 1, 1, 1, 1, 0];
      // Bilinear interpolation using the corner mapping.
      const interp = (arr: number[], off: number): number => {
        const c00 = arr[off];
        const c01 = arr[off + 2];
        const c11 = arr[off + 4];
        const c10 = arr[off + 6];
        const tu = l[0] === 0 ? u : 1 - u;
        const tw = l[1] === 0 ? w : 1 - w;
        return c00 * (1 - tu) * (1 - tw) + c01 * (1 - tu) * tw + c11 * tu * tw + c10 * tu * (1 - tw);
      };
      return { lat: interp(gpts, 0), lon: interp(gpts, 1) };
    };
  }
  return null;
}

// ------------------------------------------------------------------ geospatial

export interface GeoViewport {
  pageIndex: number;
  name?: string;
  /** The part of the page that is the map. */
  bbox: { x0: number; y0: number; x1: number; y1: number };
  coordinateSystem?: string;
  epsg?: number;
  /** Latitude and longitude of the corners or other known points. */
  points: Array<{ lat: number; lon: number; x: number; y: number }>;
}

/** Maps in a document: viewports registered to the earth, as ISO 32000-2 describes them. */
export function listGeoViewports(doc: PdfDocument, pageIndex?: number): GeoViewport[] {
  const out: GeoViewport[] = [];
  pagesOf(doc).list().forEach((p, i) => {
    if (pageIndex !== undefined && i !== pageIndex) return;
    for (const v of doc.arrayOf(p.dict.get('VP')) ?? []) {
      const d = doc.dictOf(v);
      const m = doc.dictOf(d?.get('Measure'));
      if (!d || !m || doc.nameOf(m.get('Subtype')) !== 'GEO') continue;
      const num = (key: string, from = m): number[] => (doc.arrayOf(from.get(key)) ?? []).map((x) => doc.numberOf(x, 0));
      const box = num('BBox', d);
      if (box.length < 4) continue;
      const bbox = { x0: Math.min(box[0], box[2]), y0: Math.min(box[1], box[3]), x1: Math.max(box[0], box[2]), y1: Math.max(box[1], box[3]) };
      const gpts = num('GPTS');
      const lpts = num('LPTS');
      const points: GeoViewport['points'] = [];
      // LPTS run from 0 to 1 across the viewport, unless BOUNDS says otherwise, and default to its corners.
      const unit = lpts.length === gpts.length ? lpts : [0, 0, 0, 1, 1, 1, 1, 0];
      for (let k = 0; k + 1 < gpts.length && k + 1 < unit.length; k += 2) points.push({ lat: gpts[k], lon: gpts[k + 1], x: bbox.x0 + unit[k] * (bbox.x1 - bbox.x0), y: bbox.y0 + unit[k + 1] * (bbox.y1 - bbox.y0) });
      if (points.length < 3) continue;
      const gcs = doc.dictOf(m.get('GCS'));
      out.push({ pageIndex: i, name: doc.textOf(d.get('Name')), bbox, coordinateSystem: gcs ? doc.nameOf(gcs.get('Type')) : undefined, epsg: gcs ? doc.numberOf(gcs.get('EPSG'), 0) || undefined : undefined, points });
    }
  });
  return out;
}

function solve3(a: number[][], b: number[]): number[] {
  const m = a.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < 3; c++) {
    let best = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(m[r][c]) > Math.abs(m[best][c])) best = r;
    [m[c], m[best]] = [m[best], m[c]];
    if (Math.abs(m[c][c]) < 1e-12) throw new Error('The map\'s reference points do not fix its position');
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const f = m[r][c] / m[c][c];
      for (let k = c; k < 4; k++) m[r][k] -= f * m[c][k];
    }
  }
  return m.map((row, i) => row[3] / row[i]);
}

/** A straight fit from the page to latitude and longitude. It holds well at the scale of most maps, and less well across a continent. */
export function pageToGeo(v: GeoViewport): (x: number, y: number) => { lat: number; lon: number } {
  const ata = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const atLat = [0, 0, 0];
  const atLon = [0, 0, 0];
  for (const p of v.points) {
    const row = [p.x, p.y, 1];
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) ata[i][j] += row[i] * row[j];
      atLat[i] += row[i] * p.lat;
      atLon[i] += row[i] * p.lon;
    }
  }
  const lat = solve3(ata, atLat);
  const lon = solve3(ata, atLon);
  return (x, y) => ({ lat: lat[0] * x + lat[1] * y + lat[2], lon: lon[0] * x + lon[1] * y + lon[2] });
}

const EARTH_RADIUS = 6371008.8;
const rad = (d: number): number => (d * Math.PI) / 180;

/** Distance over the earth's surface, on a sphere of the mean radius. */
export function greatCircle(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS * Math.asin(Math.min(1, Math.sqrt(h)));
}

export interface GeoMeasure {
  coordinates: Array<{ lat: number; lon: number }>;
  /** Along the points, in meters. */
  meters: number;
  /** Inside them, in square meters, when there are at least three. */
  squareMeters?: number;
}

/** Measures between page points on a map. */
export function measureGeo(doc: PdfDocument, pageIndex: number, points: number[]): GeoMeasure {
  if (points.length < 4 || points.length % 2) throw new Error('Give at least two points, as x and y pairs');
  const x = points[0];
  const y = points[1];
  const v = listGeoViewports(doc, pageIndex).find((m) => x >= m.bbox.x0 && x <= m.bbox.x1 && y >= m.bbox.y0 && y <= m.bbox.y1);
  if (!v) throw new Error('That point is not on a map');
  const toGeo = pageToGeo(v);
  const coordinates: GeoMeasure['coordinates'] = [];
  for (let i = 0; i + 1 < points.length; i += 2) coordinates.push(toGeo(points[i], points[i + 1]));
  let meters = 0;
  for (let i = 1; i < coordinates.length; i++) meters += greatCircle(coordinates[i - 1], coordinates[i]);
  let squareMeters: number | undefined;
  if (coordinates.length >= 3) {
    // Flattened around the middle of the shape, which is close at the size of a map's features.
    const lat0 = coordinates.reduce((n, c) => n + c.lat, 0) / coordinates.length;
    const flat = coordinates.map((c) => ({ x: rad(c.lon) * EARTH_RADIUS * Math.cos(rad(lat0)), y: rad(c.lat) * EARTH_RADIUS }));
    let twice = 0;
    flat.forEach((a, i) => {
      const b = flat[(i + 1) % flat.length];
      twice += a.x * b.y - b.x * a.y;
    });
    squareMeters = Math.abs(twice) / 2;
  }
  return { coordinates, meters, squareMeters };
}
