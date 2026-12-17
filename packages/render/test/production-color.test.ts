import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { addFontResource, fontsOf, IccProfile, N, PdfDict, PdfDocument, addLayer, aliasInks, applyJobOptions, checkInkLimit, convertColors, findTextTags, iccDeviceLink, iccTransform, importLayer, jobOptionsToOptimize, labToXyz, listInks, listLayers, mergeLayers, newStream, pagesOf, readJobOptions, readJobTicket, saveDocument, srgbIccProfile, xyzToLab } from '@folio/core';

// ------------------------------------------------------------------ profiles to test with

function u32(v: number): number[] {
  return [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
}
const u16 = (v: number): number[] => [(v >> 8) & 255, v & 255];
const s15 = (v: number): number[] => u32(Math.round(v * 65536) >>> 0);
const tag = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));

const textTag = (text: string): number[] => {
  const out = [...tag('desc'), 0, 0, 0, 0, ...u32(text.length + 1), ...tag(text), 0, ...new Array(78).fill(0)];
  return out;
};
const xyzTag = (x: number, y: number, z: number): number[] => [...tag('XYZ '), 0, 0, 0, 0, ...s15(x), ...s15(y), ...s15(z)];
const gammaTag = (g: number): number[] => [...tag('curv'), 0, 0, 0, 0, ...u32(1), ...u16(Math.round(g * 256)), 0, 0];
const paraTag = (g: number): number[] => [...tag('para'), 0, 0, 0, 0, ...u16(0), 0, 0, ...s15(g)];

function profile(space: string, pcs: string, cls: string, version: number, tags: Array<[string, number[]]>): Uint8Array {
  const table: number[] = [...u32(tags.length)];
  let at = 128 + 4 + tags.length * 12;
  const body: number[] = [];
  for (const [name, data] of tags) {
    table.push(...tag(name), ...u32(at), ...u32(data.length));
    const padded = [...data, ...new Array((4 - (data.length % 4)) % 4).fill(0)];
    body.push(...padded);
    at += padded.length;
  }
  const header = new Array<number>(128).fill(0);
  header.splice(0, 4, ...u32(at));
  header[8] = version;
  header[9] = 0x10;
  header.splice(12, 4, ...tag(cls));
  header.splice(16, 4, ...tag(space));
  header.splice(20, 4, ...tag(pcs));
  header.splice(36, 4, ...tag('acsp'));
  // The white of the connection space, as every profile states it.
  header.splice(68, 12, ...s15(0.9642), ...s15(1), ...s15(0.8249));
  return new Uint8Array([...header, ...table, ...body]);
}

const whiteTag = (): number[] => xyzTag(0.9642, 1, 0.8249);

/** A device of three lights, with colors worked out by a small model of how inks would lay down the other way. */
const inkToLab = (r: number, g: number, bl: number): [number, number, number] => {
  const [c, m, y] = [1 - r, 1 - g, 1 - bl];
  const L = 95 - 35 * c - 40 * m - 12 * y + 12 * c * m + 6 * m * y + 4 * c * y;
  const a = 0 - 40 * c + 70 * m - 8 * y - 12 * c * m + 6 * m * y;
  const b = 3 - 45 * c - 8 * m + 85 * y + 10 * c * m - 16 * m * y - 8 * c * y;
  return [Math.max(0, L), a, b];
};

/** An 8-bit or 16-bit table from device to Lab, and an approximate one back, in the older form. */
function legacyLuts(kind: 'mft1' | 'mft2'): Array<[string, number[]]> {
  const size = kind === 'mft1' ? 1 : 2;
  const put = (v: number): number[] => (size === 1 ? [Math.max(0, Math.min(255, Math.round(v * 255)))] : u16(Math.max(0, Math.min(65535, Math.round(v * 65535)))));
  const encodeLab = ([L, a, b]: [number, number, number]): number[] =>
    kind === 'mft1' ? [...put(L / 100), ...put((a + 128) / 255), ...put((b + 128) / 255)] : [...put((L * 652.8) / 65535), ...put(((a + 128) * 256) / 65535), ...put(((b + 128) * 256) / 65535)];
  const header = (inputs: number, outputs: number, grid: number): number[] => {
    const head = [...tag(kind), 0, 0, 0, 0, inputs, outputs, grid, 0];
    for (const v of [1, 0, 0, 0, 1, 0, 0, 0, 1]) head.push(...s15(v));
    if (kind === 'mft2') head.push(...u16(5), ...u16(5));
    return head;
  };
  // A curve on each side, so that the tables around the grid matter too.
  const curve = (f: (x: number) => number, entries: number): number[] => Array.from({ length: entries }, (_, i) => put(f(i / (entries - 1)))).flat();
  const entries = kind === 'mft1' ? 256 : 5;
  const a2b = header(3, 3, 7);
  for (let i = 0; i < 3; i++) a2b.push(...curve((x) => x ** 1.1, entries));
  for (let c = 0; c < 7; c++) for (let m = 0; m < 7; m++) for (let y = 0; y < 7; y++) a2b.push(...encodeLab(inkToLab((c / 6) ** 1.1, (m / 6) ** 1.1, (y / 6) ** 1.1)));
  for (let i = 0; i < 3; i++) a2b.push(...curve((x) => x, entries));
  const b2a = header(3, 3, 9);
  for (let i = 0; i < 3; i++) b2a.push(...curve((x) => x, entries));
  for (let l = 0; l < 9; l++) {
    for (let a = 0; a < 9; a++) {
      for (let b = 0; b < 9; b++) {
        // Lab positions, on the scale of this kind of table.
        const L = kind === 'mft1' ? (l / 8) * 100 : ((l / 8) * 65535) / 652.8;
        const A = kind === 'mft1' ? (a / 8) * 255 - 128 : ((a / 8) * 65535) / 256 - 128;
        const B = kind === 'mft1' ? (b / 8) * 255 - 128 : ((b / 8) * 65535) / 256 - 128;
        const c = Math.max(0, Math.min(1, (95 - L) / 80 - A / 200 - B / 300));
        const m = Math.max(0, Math.min(1, (95 - L) / 80 + A / 150));
        const y = Math.max(0, Math.min(1, (95 - L) / 120 + B / 120));
        b2a.push(...put(1 - c), ...put(1 - m), ...put(1 - y));
      }
    }
  }
  for (let i = 0; i < 3; i++) b2a.push(...curve((x) => x ** 0.95, entries));
  return [['A2B0', a2b], ['A2B1', a2b], ['B2A0', b2a], ['B2A1', b2a]];
}

/** The newer form, with parametric curves, a matrix and grids of both precisions. */
function newerLuts(): Array<[string, number[]]> {
  const aligned = (b: number[]): number[] => [...b, ...new Array((4 - (b.length % 4)) % 4).fill(0)];
  const threeCurves = (g: number): number[] => aligned(paraTag(g)).concat(aligned(paraTag(g)), aligned(paraTag(g)));
  const encodeLab = (L: number, a: number, b: number): number[] => [...u16(Math.max(0, Math.min(65535, Math.round((L / 100) * 65535)))), ...u16(Math.max(0, Math.min(65535, Math.round(((a + 128) / 255) * 65535)))), ...u16(Math.max(0, Math.min(65535, Math.round(((b + 128) / 255) * 65535))))];
  const clut: number[] = [...[7, 7, 7], ...new Array(13).fill(0), 2, 0, 0, 0];
  for (let c = 0; c < 7; c++) for (let m = 0; m < 7; m++) for (let y = 0; y < 7; y++) clut.push(...encodeLab(...inkToLab(c / 6, m / 6, y / 6)));
  const aCurves = threeCurves(1.2);
  const bCurves = threeCurves(1);
  const mCurves = threeCurves(1);
  const matrix: number[] = [];
  for (const v of [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]) matrix.push(...s15(v));
  const head = (t: string, offsets: number[]): number[] => {
    const out = [...tag(t), 0, 0, 0, 0, 3, 3, 0, 0];
    for (const o of offsets) out.push(...u32(o));
    return out;
  };
  const bAt = 32;
  const matrixAt = bAt + bCurves.length;
  const mAt = matrixAt + matrix.length;
  const clutAt = mAt + mCurves.length;
  const aAt = clutAt + aligned(clut).length;
  const a2b = [...head('mAB ', [bAt, matrixAt, mAt, clutAt, aAt]), ...bCurves, ...matrix, ...mCurves, ...aligned(clut), ...aCurves];
  // Back the other way, with 8-bit values in the grid.
  const back: number[] = [...[9, 9, 9], ...new Array(13).fill(0), 1, 0, 0, 0];
  for (let l = 0; l < 9; l++) {
    for (let a = 0; a < 9; a++) {
      for (let b = 0; b < 9; b++) {
        const L = (l / 8) * 100;
        const A = (a / 8) * 255 - 128;
        const B = (b / 8) * 255 - 128;
        const c = Math.max(0, Math.min(1, (95 - L) / 80 - A / 200 - B / 300));
        const m = Math.max(0, Math.min(1, (95 - L) / 80 + A / 150));
        const y = Math.max(0, Math.min(1, (95 - L) / 120 + B / 120));
        back.push(Math.round((1 - c) * 255), Math.round((1 - m) * 255), Math.round((1 - y) * 255));
      }
    }
  }
  const bCurves2 = threeCurves(1);
  const clutAt2 = 32 + bCurves2.length;
  const aAt2 = clutAt2 + aligned(back).length;
  const b2a = [...head('mBA ', [32, 0, 0, clutAt2, aAt2]), ...bCurves2, ...aligned(back), ...threeCurves(0.9)];
  return [['A2B0', a2b], ['A2B1', a2b], ['B2A0', b2a], ['B2A1', b2a]];
}

const matrixProfile = (gamma: number): Uint8Array =>
  profile('RGB ', 'XYZ ', 'mntr', 4, [
    ['desc', textTag('Test RGB')],
    ['wtpt', whiteTag()],
    ['rXYZ', xyzTag(0.6097, 0.3111, 0.0195)],
    ['gXYZ', xyzTag(0.2053, 0.6257, 0.0609)],
    ['bXYZ', xyzTag(0.1492, 0.0632, 0.7446)],
    ['rTRC', paraTag(gamma)],
    ['gTRC', gammaTag(gamma)],
    ['bTRC', paraTag(gamma)],
  ]);
const grayProfile = (): Uint8Array => profile('GRAY', 'XYZ ', 'mntr', 2, [['desc', textTag('Test gray')], ['wtpt', whiteTag()], ['kTRC', gammaTag(2.2)]]);
const lutProfile = (kind: 'mft1' | 'mft2', version = 2): Uint8Array => profile('RGB ', 'Lab ', 'prtr', version, [['desc', textTag(`Test ${kind}`)], ['wtpt', whiteTag()], ...legacyLuts(kind)]);
const newerProfile = (): Uint8Array => profile('RGB ', 'Lab ', 'prtr', 4, [['desc', textTag('Test newer')], ['wtpt', whiteTag()], ...newerLuts()]);

/** A CMYK profile from a three-ink model with black added, in the older form that presses use. */
function cmykProfile(): Uint8Array {
  const put = (v: number): number[] => u16(Math.max(0, Math.min(65535, Math.round(v * 65535))));
  const encodeLab = ([L, a, b]: [number, number, number]): number[] => [...put((L * 652.8) / 65535), ...put(((a + 128) * 256) / 65535), ...put(((b + 128) * 256) / 65535)];
  const header = (inputs: number, outputs: number, grid: number): number[] => {
    const head = [...tag('mft2'), 0, 0, 0, 0, inputs, outputs, grid, 0];
    for (const v of [1, 0, 0, 0, 1, 0, 0, 0, 1]) head.push(...s15(v));
    head.push(...u16(2), ...u16(2));
    return head;
  };
  const line = [0, 65535].flatMap((v) => u16(v));
  const a2b = header(4, 3, 5);
  for (let i = 0; i < 4; i++) a2b.push(...line);
  for (let c = 0; c < 5; c++) {
    for (let m = 0; m < 5; m++) {
      for (let y = 0; y < 5; y++) {
        for (let k = 0; k < 5; k++) {
          const [L, a, b] = inkToLab(1 - c / 4, 1 - m / 4, 1 - y / 4);
          const keep = 1 - (k / 4) * 0.92;
          a2b.push(...encodeLab([Math.max(4, L * keep), a * keep, b * keep]));
        }
      }
    }
  }
  for (let i = 0; i < 3; i++) a2b.push(...line);
  const b2a = header(3, 4, 9);
  for (let i = 0; i < 3; i++) b2a.push(...line);
  for (let l = 0; l < 9; l++) {
    for (let a = 0; a < 9; a++) {
      for (let b = 0; b < 9; b++) {
        const L = ((l / 8) * 65535) / 652.8;
        const A = ((a / 8) * 65535) / 256 - 128;
        const B = ((b / 8) * 65535) / 256 - 128;
        const k = Math.max(0, Math.min(1, (60 - L) / 56));
        const light = 60 + (L > 60 ? L - 60 : 0);
        const c = Math.max(0, Math.min(1, (95 - light) / 80 - A / 200 - B / 300));
        const m = Math.max(0, Math.min(1, (95 - light) / 80 + A / 150));
        const y = Math.max(0, Math.min(1, (95 - light) / 120 + B / 120));
        b2a.push(...put(c), ...put(m), ...put(y), ...put(k));
      }
    }
  }
  for (let i = 0; i < 4; i++) b2a.push(...line);
  return profile('CMYK', 'Lab ', 'prtr', 2, [['desc', textTag('Test press')], ['wtpt', whiteTag()], ['A2B0', a2b], ['A2B1', a2b], ['B2A0', b2a], ['B2A1', b2a]]);
}

// ------------------------------------------------------------------ against LittleCMS

const pydeps = process.env.FOLIO_PYDEPS;
const hasLcms = !!pydeps && spawnSync('python', ['-c', 'from PIL import ImageCms'], { env: { ...process.env, PYTHONPATH: pydeps } }).status === 0;
const dir = mkdtempSync(join(tmpdir(), 'folio-icc-'));
const save = (name: string, bytes: Uint8Array): string => {
  const p = join(dir, name);
  writeFileSync(p, bytes);
  return p;
};

function littleCms(source: string, target: string, intent: string, bpc: boolean, colors: number[][]): number[][] {
  const r = spawnSync('python', [resolve(__dirname, '../../../tools/icc_check.py'), source, target, intent, bpc ? '1' : '0'], { input: JSON.stringify({ colors }), encoding: 'utf8' });
  if (r.status) throw new Error(r.stderr);
  return JSON.parse(r.stdout).colors;
}

const rgbGrid: number[][] = [];
for (const r of [0, 40, 90, 128, 180, 255]) for (const g of [0, 64, 128, 200, 255]) for (const b of [0, 50, 128, 210, 255]) rgbGrid.push([r, g, b]);
const cmykGrid: number[][] = [];
for (const c of [0, 64, 128, 192, 255]) for (const m of [0, 128, 255]) for (const y of [0, 128, 255]) for (const k of [0, 64, 128, 255]) cmykGrid.push([c, m, y, k]);

function worstAgainstLcms(sourceBytes: Uint8Array, targetBytes: Uint8Array, grid: number[][], intent: 'relative' | 'perceptual' | 'absolute' | 'saturation', bpc: boolean): number {
  const a = save(`a-${Math.random()}.icc`, sourceBytes);
  const b = save(`b-${Math.random()}.icc`, targetBytes);
  const want = littleCms(a, b, intent, bpc, grid);
  const f = iccTransform(new IccProfile(sourceBytes), new IccProfile(targetBytes), { intent, blackPointCompensation: bpc });
  let worst = 0;
  grid.forEach((c, i) => {
    f(c.map((v) => v / 255)).forEach((v, k) => {
      worst = Math.max(worst, Math.abs(v * 255 - want[i][k]));
    });
  });
  return worst;
}

describe('ICC color', () => {
  it('reads what a profile says about itself', () => {
    const p = new IccProfile(matrixProfile(2.2));
    expect([p.colorSpace, p.pcs, p.deviceClass, p.version, p.components, p.description]).toEqual(['RGB ', 'XYZ ', 'mntr', 4, 3, 'Test RGB']);
    expect(new IccProfile(lutProfile('mft2')).description).toBe('Test mft2');
    expect(() => new IccProfile(new Uint8Array(200))).toThrow(/not an ICC profile/);
    const srgb = new IccProfile(srgbIccProfile());
    expect(srgb.toXyz([1, 1, 1])[1]).toBeCloseTo(1, 2);
    // Neutral gray stays neutral going round through a matrix profile.
    const round = iccTransform(srgb, srgb)([0.5, 0.5, 0.5]);
    for (const v of round) expect(v).toBeCloseTo(0.5, 3);
  });

  it('converts Lab and XYZ both ways', () => {
    const lab = xyzToLab(labToXyz([52, 30, -40]));
    expect(lab[0]).toBeCloseTo(52, 6);
    expect(lab[1]).toBeCloseTo(30, 6);
    expect(lab[2]).toBeCloseTo(-40, 6);
  });

  it('does not run past the data in a damaged profile', () => {
    const good = lutProfile('mft2');
    // A table that says it is far larger than the file.
    const bad = good.slice();
    const view = new DataView(bad.buffer);
    const count = view.getUint32(128);
    for (let i = 0; i < count; i++) if (String.fromCharCode(...bad.subarray(132 + i * 12, 136 + i * 12)) === 'A2B0') view.setUint32(132 + i * 12 + 8, 0x7fffffff);
    expect(() => new IccProfile(bad)).toThrow(/damaged/);
  });

  it.runIf(hasLcms).each([
    ['8-bit tables', () => lutProfile('mft1')],
    ['16-bit tables', () => lutProfile('mft2')],
    ['the newer pipeline', () => newerProfile()],
  ] as Array<[string, () => Uint8Array]>)('agrees with LittleCMS on %s', (_name, make) => {
    const device = make();
    const rgb = matrixProfile(2.2);
    for (const intent of ['relative', 'perceptual'] as const) {
      expect(worstAgainstLcms(rgb, device, rgbGrid, intent, false)).toBeLessThan(1.1);
      expect(worstAgainstLcms(device, rgb, rgbGrid, intent, false)).toBeLessThan(1.1);
    }
  });

  it.runIf(hasLcms)('agrees with LittleCMS on matrix and gray profiles, and black point compensation', () => {
    const a = matrixProfile(2.2);
    const b = matrixProfile(1.8);
    const press = cmykProfile();
    expect(worstAgainstLcms(a, b, rgbGrid, 'relative', false)).toBeLessThan(1.1);
    expect(worstAgainstLcms(a, press, rgbGrid, 'relative', false)).toBeLessThan(1.1);
    expect(worstAgainstLcms(a, press, rgbGrid, 'relative', true)).toBeLessThan(1.6);
    expect(worstAgainstLcms(a, press, rgbGrid, 'absolute', false)).toBeLessThan(1.1);
    expect(worstAgainstLcms(press, a, cmykGrid, 'relative', false)).toBeLessThan(1.1);
    expect(worstAgainstLcms(press, a, cmykGrid, 'relative', true)).toBeLessThan(1.6);
    expect(worstAgainstLcms(press, a, cmykGrid, 'saturation', false)).toBeLessThan(1.1);
    expect(worstAgainstLcms(grayProfile(), a, [[0], [30], [128], [200], [255]], 'relative', false)).toBeLessThan(1.1);
  });

  const windowsDir = 'C:/Windows/System32/spool/drivers/color/';
  const hasWindowsProfiles = existsSync(`${windowsDir}RSWOP.icm`) && hasLcms;
  it.runIf(hasWindowsProfiles).each([['relative', false], ['relative', true], ['perceptual', false], ['saturation', false], ['absolute', false]] as Array<['relative', boolean]>)('agrees with LittleCMS on a real press profile, %s, compensation %s', (intent, bpc) => {
    const swop = readFileSync(`${windowsDir}RSWOP.icm`);
    const srgb = readFileSync(`${windowsDir}sRGB Color Space Profile.icm`);
    expect(worstAgainstLcms(srgb, swop, rgbGrid, intent, bpc)).toBeLessThan(1);
    expect(worstAgainstLcms(swop, srgb, cmykGrid, intent, bpc)).toBeLessThan(1);
    // The grid for pictures stays close to the exact answer.
    const link = iccDeviceLink(new IccProfile(srgb), new IccProfile(swop), { intent, blackPointCompensation: bpc });
    const exact = iccTransform(new IccProfile(srgb), new IccProfile(swop), { intent, blackPointCompensation: bpc });
    let sum = 0;
    let count = 0;
    for (const c of rgbGrid) {
      const x = c.map((v) => v / 255);
      link(x).forEach((v, i) => {
        sum += Math.abs(v - exact(x)[i]) * 255;
        count++;
      });
    }
    expect(sum / count).toBeLessThan(0.5);
  });
});

describe('Convert Colors with a profile', () => {
  const page = (content: string, setup?: (doc: PdfDocument, res: PdfDict) => void): PdfDocument => {
    const doc = PdfDocument.create();
    const tree = pagesOf(doc);
    const p = tree.addPage([200, 200]);
    tree.setContentBytes(p.dict, new TextEncoder().encode(content));
    setup?.(doc, tree.resources(p.dict));
    return PdfDocument.load(saveDocument(doc));
  };
  const contentOf = (doc: PdfDocument): string => new TextDecoder().decode(pagesOf(doc).contentBytes(pagesOf(doc).page(0).dict));

  it('sends colors through the profile, and keeps pure black pure', () => {
    const press = cmykProfile();
    const doc = page('0 0 0 rg 10 10 50 50 re f 0.8 0.2 0.1 rg 70 10 50 50 re f 0.5 g 130 10 50 50 re f');
    const stats = convertColors(doc, { target: 'DeviceCMYK', profile: press, preserveBlack: true, blackPointCompensation: false });
    expect(stats.colorsChanged).toBe(3);
    const text = contentOf(doc);
    expect(text).toContain('0 0 0 1 k');
    const srgb = new IccProfile(srgbIccProfile());
    const want = iccTransform(srgb, new IccProfile(press))([0.8, 0.2, 0.1]).map((v) => Number(v.toFixed(2)));
    const found = /([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) k\s+70 10/.exec(text)!;
    for (let i = 0; i < 4; i++) expect(Number(found[i + 1])).toBeCloseTo(want[i], 1);
  });

  it('leaves CMYK alone without a profile for it, and converts it with one', () => {
    const press = cmykProfile();
    const doc = page('0.1 0.2 0.3 0.4 k 10 10 50 50 re f');
    expect(convertColors(doc, { target: 'DeviceCMYK', profile: press }).colorsChanged).toBe(0);
    expect(contentOf(doc)).toContain('.1 .2 .3 .4 k'.replace(/\./g, '0.'));
    const again = page('0.1 0.2 0.3 0.4 k 10 10 50 50 re f');
    expect(convertColors(again, { target: 'DeviceCMYK', profile: press, assumeCmyk: press, intent: 'relative' }).colorsChanged).toBe(1);
  });

  it('uses a color\'s own profile, and turns pictures with their masks kept', () => {
    const press = cmykProfile();
    const rgb = matrixProfile(1.8);
    const doc = page('/C cs 0.4 0.5 0.6 scn 10 10 50 50 re f q 100 0 0 100 90 90 cm /I Do Q', (d, res) => {
      const icc = d.alloc(newStream(rgb, new PdfDict({ N: 3 })));
      res.set('ColorSpace', new PdfDict({ C: [N('ICCBased'), icc] }));
      const samples = new Uint8Array(4 * 4 * 3);
      for (let i = 0; i < samples.length; i += 3) samples.set([200, 40, 10], i);
      const mask = d.alloc(newStream(new Uint8Array(16).fill(128), new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: 4, Height: 4, ColorSpace: N('DeviceGray'), BitsPerComponent: 8 })));
      const img = d.alloc(newStream(samples, new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: 4, Height: 4, ColorSpace: [N('ICCBased'), icc], BitsPerComponent: 8, SMask: mask })));
      res.set('XObject', new PdfDict({ I: img }));
    });
    const stats = convertColors(doc, { target: 'DeviceCMYK', profile: press, outputIntent: true });
    expect(stats.imagesChanged).toBe(1);
    const expected = iccTransform(new IccProfile(rgb), new IccProfile(press))([0.4, 0.5, 0.6]);
    const found = /([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) k\s+10 10 50 50 re/.exec(contentOf(doc))!;
    for (let i = 0; i < 4; i++) expect(Number(found[i + 1])).toBeCloseTo(expected[i], 1);
    const reloaded = PdfDocument.load(saveDocument(doc));
    const tree = pagesOf(reloaded);
    const xo = reloaded.dictOf(tree.resources(tree.page(0).dict).get('XObject'))!;
    const name = [...xo.map.keys()][0];
    const image = reloaded.resolve(xo.get(name)) as { dict: PdfDict };
    expect(reloaded.nameOf(image.dict.get('ColorSpace'))).toBe('DeviceCMYK');
    expect(image.dict.has('SMask')).toBe(true);
    const samples = reloaded.streamData(image as never);
    expect(samples.length).toBe(4 * 4 * 4);
    const pixel = iccTransform(new IccProfile(rgb), new IccProfile(press))([200 / 255, 40 / 255, 10 / 255]).map((v) => v * 255);
    for (let i = 0; i < 4; i++) expect(Math.abs(samples[i] - pixel[i])).toBeLessThan(3);
    const intents = reloaded.arrayOf(reloaded.catalog.get('OutputIntents'))!;
    expect(reloaded.textOf(reloaded.dictOf(intents[0])!.get('Info'))).toBe('Test press');
  });

  it('refuses a profile for the wrong kind of device', () => {
    const doc = page('1 0 0 rg 0 0 10 10 re f');
    expect(() => convertColors(doc, { target: 'DeviceCMYK', profile: matrixProfile(2.2) })).toThrow(/needs a profile/);
  });
});

describe('inks', () => {
  it('maps one spot ink to another, on every plate that names it', () => {
    const doc = PdfDocument.create();
    const tree = pagesOf(doc);
    const p = tree.addPage([100, 100]);
    const tint = new PdfDict({ FunctionType: 2, Domain: [0, 1], N: 1, C0: [0, 0, 0, 0], C1: [0, 1, 1, 0] });
    tree.resources(p.dict).set('ColorSpace', new PdfDict({
      A: [N('Separation'), N('PANTONE 185 C'), N('DeviceCMYK'), doc.alloc(tint)],
      B: [N('DeviceN'), [N('PANTONE 185 C'), N('Gold')], N('DeviceCMYK'), doc.alloc(new PdfDict({ FunctionType: 4, Domain: [0, 1, 0, 1], Range: [0, 1, 0, 1, 0, 1, 0, 1] }))],
    }));
    tree.setContentBytes(p.dict, new TextEncoder().encode('/A cs 1 scn 0 0 10 10 re f'));
    const loaded = PdfDocument.load(saveDocument(doc));
    expect(aliasInks(loaded, { 'PANTONE 185 C': 'Red' })).toBe(2);
    const again = PdfDocument.load(saveDocument(loaded));
    const names = listInks(again).map((i) => i.name);
    expect(names).toContain('Red');
    expect(names).not.toContain('PANTONE 185 C');
    expect(aliasInks(again, {})).toBe(0);
  });

  it('counts pictures in the total ink check', () => {
    const doc = PdfDocument.create();
    const tree = pagesOf(doc);
    const p = tree.addPage([100, 100]);
    const heavy = new Uint8Array(100 * 4);
    for (let i = 0; i < 100; i++) heavy.set([255, 255, 255, 255], i * 4);
    const light = new Uint8Array(100 * 4);
    const add = (name: string, data: Uint8Array, extra: Record<string, unknown> = {}): void => {
      const img = doc.alloc(newStream(data, new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: 10, Height: 10, ColorSpace: N('DeviceCMYK'), BitsPerComponent: 8, ...extra })));
      const res = tree.resources(p.dict);
      const xo = doc.dictOf(res.get('XObject')) ?? new PdfDict();
      xo.set(name, img);
      res.set('XObject', xo);
    };
    add('H', heavy);
    tree.setContentBytes(p.dict, new TextEncoder().encode('q 50 0 0 50 0 0 cm /H Do Q'));
    let r = checkInkLimit(PdfDocument.load(saveDocument(doc)), 300);
    expect(r.highest).toBe(400);
    expect(r.findings[0]).toMatchObject({ kind: 'image', total: 400 });
    // Decode can turn the same bytes the other way, as CMYK JPEG files do.
    add('H', heavy, { Decode: [1, 0, 1, 0, 1, 0, 1, 0] });
    r = checkInkLimit(PdfDocument.load(saveDocument(doc)), 300);
    expect(r.highest).toBe(0);
    add('H', light);
    expect(checkInkLimit(PdfDocument.load(saveDocument(doc)), 300).findings).toEqual([]);
  });
});

describe('job settings', () => {
  it('reads what a JDF ticket asks for', () => {
    const t = readJobTicket(`<?xml version="1.0"?><JDF xmlns="http://www.CIP4.org/JDFSchema_1_1" JobID="Annual report" Type="Combined" Types="DigitalPrinting Stitching" Status="Waiting"><ResourcePool><RunList Class="Parameter"><LayoutElement><FileSpec URL="./report%20final.pdf"/></LayoutElement></RunList><Media Class="Consumable" Dimension="612 792"/><DigitalPrintingParams Class="Parameter" Sides="TwoSidedHeadToHead"/><ColorantControl Class="Parameter"><ColorantParams><SeparationSpec Name="Cyan"/><SeparationSpec Name="Black"/></ColorantParams></ColorantControl><Component Class="Quantity" Amount="250"/></ResourcePool></JDF>`);
    expect(t).toMatchObject({ jobName: 'Annual report', types: ['DigitalPrinting', 'Stitching'], files: ['report final.pdf'], quantity: 250, sides: 'TwoSidedHeadToHead', colorants: ['Cyan', 'Black'], media: { width: 612, height: 792 }, binding: 'Stitching', status: 'Waiting' });
    expect(() => readJobTicket('<other/>')).toThrow(/not a JDF/);
  });

  const SETTINGS = `<<
  /CompatibilityLevel 1.6
  /ColorImageResolution 150
  /ColorImageDownsampleThreshold 1.5
  /DownsampleColorImages true
  /GrayImageResolution 200
  /DownsampleGrayImages true
  /MonoImageResolution 600
  /DownsampleMonoImages false
  /AutoFilterColorImages true
  /ColorACSImageDict << /QFactor 0.76 /HSamples [2 1 1 2] /VSamples [2 1 1 2] >>
  /GrayImageDict << /QFactor 0.4 >>
  /EmbedAllFonts true
  /SubsetFonts true
  /ColorConversionStrategy /sRGB
  /Optimize true
>> setdistillerparams
<< /HWResolution [600 600] >> setpagedevice`;

  it('reads a Distiller settings file, and says what can be done with it', () => {
    const o = readJobOptions(SETTINGS);
    expect(o).toMatchObject({ compatibility: '1.6', colorDpi: 150, grayDpi: 200, monoDpi: 600, downsampleColor: true, downsampleGray: true, downsampleMono: false, embedFonts: true, subsetFonts: true, colorConversion: 'sRGB', optimize: true, colorQuality: 75, grayQuality: 85 });
    const optimize = jobOptionsToOptimize(o);
    expect(optimize.colorImages).toMatchObject({ targetDpi: 150, aboveDpi: 225, jpegQuality: 75, convertLosslessToJpeg: true });
    expect(optimize.monoImages).toBeUndefined();
    expect(optimize.objectStreams).toBe(true);
    expect(optimize.linearize).toBe(true);
    expect(() => readJobOptions('nothing to see')).toThrow(/joboptions/);
    const doc = PdfDocument.create();
    const tree = pagesOf(doc);
    const p = tree.addPage([100, 100]);
    tree.setContentBytes(p.dict, new TextEncoder().encode('0 1 0 0 k 0 0 10 10 re f'));
    const r = applyJobOptions(saveDocument(doc), o);
    expect(r.applied).toEqual(expect.arrayContaining(['color pictures to 150 dpi', 'colors to sRGB', 'fast web view', 'compatibility level 1.6']));
    expect(new TextDecoder().decode(r.bytes.subarray(0, 8))).toBe('%PDF-1.6');
    const out = PdfDocument.load(r.bytes);
    expect(new TextDecoder().decode(pagesOf(out).contentBytes(pagesOf(out).page(0).dict))).toMatch(/ rg/);
  });
});

describe('layers', () => {
  const twoLayers = (): { doc: PdfDocument; a: string; b: string } => {
    const doc = PdfDocument.create();
    const tree = pagesOf(doc);
    const p = tree.addPage([100, 100]);
    const a = addLayer(doc, 'A');
    const b = addLayer(doc, 'B');
    tree.resources(p.dict).set('Properties', new PdfDict({ One: a, Two: b }));
    tree.setContentBytes(p.dict, new TextEncoder().encode('/OC /One BDC 0 0 10 10 re f EMC /OC /Two BDC 20 20 10 10 re f EMC'));
    return { doc, a: String(a.num), b: String(b.num) };
  };

  it('folds layers into one, so that they show and hide together', () => {
    const { doc, a, b } = twoLayers();
    expect(mergeLayers(doc, [a, b], a)).toBe(1);
    const again = PdfDocument.load(saveDocument(doc));
    expect(listLayers(again).map((l) => l.name)).toEqual(['A']);
    const tree = pagesOf(again);
    const props = again.dictOf(tree.resources(tree.page(0).dict).get('Properties'))!;
    expect(String((props.get('Two') as { num: number }).num)).toBe(listLayers(again)[0].id);
    expect(String((props.get('One') as { num: number }).num)).toBe(listLayers(again)[0].id);
    expect(() => mergeLayers(again, ['1'], '99999')).toThrow(/not in this document/);
  });

  it('brings a page of another file in as a layer', () => {
    const { doc } = twoLayers();
    const other = PdfDocument.create();
    const page = pagesOf(other).addPage([100, 100]);
    pagesOf(other).setContentBytes(page.dict, new TextEncoder().encode('1 0 0 rg 0 0 50 50 re f'));
    const id = importLayer(doc, PdfDocument.load(saveDocument(other)), { name: 'Imported', pageIndex: 0, visible: false });
    const again = PdfDocument.load(saveDocument(doc));
    const layer = listLayers(again).find((l) => l.id === id)!;
    expect(layer).toMatchObject({ name: 'Imported', visible: false });
    const tree = pagesOf(again);
    const xo = again.dictOf(tree.resources(tree.page(0).dict).get('XObject'))!;
    const form = again.resolve([...xo.map.values()][0]) as { dict: PdfDict };
    expect(String((form.dict.get('OC') as { num: number }).num)).toBe(id);
  });
});

describe('text tag options', () => {
  it('reads sizes, labels and whether a field is required', () => {
    const doc = PdfDocument.create();
    const tree = pagesOf(doc);
    const p = tree.addPage([612, 792]);
    const font = fontsOf(doc).standard('Helvetica');
    const res = addFontResource(doc, p.dict, font);
    const lines = [
      '{{Sig_es_:signer1:signature:dimension(width=200,height=40)}}',
      '{{*Title_es_:signer2:text:label("Job title")}}',
      '{{Date_es_:signer1:date}}',
      '{{Notes_es_:signer1:text:optional}}',
    ];
    let content = '';
    lines.forEach((text, i) => {
      content += `BT /${res} 8 Tf 40 ${700 - i * 40} Td (${text}) Tj ET\n`;
    });
    tree.setContentBytes(p.dict, new TextEncoder().encode(content));
    const fields = findTextTags(PdfDocument.load(saveDocument(doc)));
    expect(fields).toHaveLength(4);
    expect(fields[0]).toMatchObject({ signer: 1, kind: 'signature' });
    expect(fields[0].rect.x1 - fields[0].rect.x0).toBeCloseTo(200, 3);
    expect(fields[0].rect.y1 - fields[0].rect.y0).toBeCloseTo(40, 3);
    expect(fields[1]).toMatchObject({ signer: 2, kind: 'text', label: 'Job title', required: true });
    expect(fields[3].required).toBe(false);
  });
});
