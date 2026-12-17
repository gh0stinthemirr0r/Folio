// Small PDFs for checking print production against independent tools: each has one thing that matters on press.
// Usage: node tools/run-ts.mjs tools/print-samples.ts <folder>
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { N, PdfDict, PdfDocument, fontsOf, newStream, pagesOf, saveDocument } from '@folio/core';

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);

function make(content: string, extra: (d: PdfDocument, res: PdfDict) => void = () => undefined): PdfDocument {
  const d = PdfDocument.create();
  const tree = pagesOf(d);
  const page = tree.addPage([400, 400]).dict;
  const res = tree.resources(page);
  res.set('ExtGState', new PdfDict({
    OP: new PdfDict({ Type: N('ExtGState'), OP: true, op: true, OPM: 1 }),
    OP0: new PdfDict({ Type: N('ExtGState'), OP: true, op: true, OPM: 0 }),
    NO: new PdfDict({ Type: N('ExtGState'), OP: false, op: false }),
    A50: new PdfDict({ Type: N('ExtGState'), ca: 0.5, CA: 0.5 }),
    MUL: new PdfDict({ Type: N('ExtGState'), BM: N('Multiply') }),
  }));
  res.set('Font', new PdfDict({ F1: fontsOf(d).standard('Helvetica-Bold').ref }));
  extra(d, res);
  tree.addContent(page, encode(content));
  return d;
}

const spot = (d: PdfDocument, res: PdfDict, name: string, cmyk: number[]): void => {
  const fn = new PdfDict({ FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: cmyk, N: 1 });
  res.set('ColorSpace', new PdfDict({ Sp: [N('Separation'), N(name), N('DeviceCMYK'), d.alloc(fn)] }));
};

const samples: Record<string, () => PdfDocument> = {
  // Process colors, each plate on its own.
  process: () => make(`1 0 0 0 k 20 300 80 80 re f 0 1 0 0 k 120 300 80 80 re f 0 0 1 0 k 220 300 80 80 re f 0 0 0 1 k 310 300 70 80 re f
0.5 0.25 0.75 0.1 k 20 200 360 80 re f
0 0 0 0.5 K 4 w 40 40 m 360 160 l S
BT /F1 40 Tf 0.3 0.6 0 0 k 30 100 Td (Plates) Tj ET
`),
  // A yellow box over a cyan one, once knocking out and once overprinting, and with both overprint modes.
  overprint: () => make(`1 0 0 0 k 20 220 360 160 re f
1 0 0 0 k 20 20 360 160 re f
0 0 1 0 k 40 260 80 80 re f
/OP gs 0 0 1 0 k 160 260 80 80 re f
/OP0 gs 0 0 1 0 k 280 260 80 80 re f
/NO gs 0 0 0 1 k 40 60 80 80 re f
/OP gs 0 0 0 1 k 160 60 80 80 re f
/OP gs BT /F1 30 Tf 0 1 0 0 k 240 90 Td (OVER) Tj ET
`),
  // A spot color, by itself, in tints, over process, and overprinting.
  spot: () => make(`0 1 0 0 k 20 20 360 160 re f
/Sp cs 1 scn 40 300 80 80 re f
/Sp cs 0.5 scn 160 300 80 80 re f
/Sp cs 0.2 scn 280 300 80 80 re f
/Sp cs 1 scn 40 60 80 80 re f
/OP gs /Sp cs 1 scn 160 60 80 80 re f
`, (d, res) => spot(d, res, 'Folio Orange', [0, 0.6, 1, 0])),
  // Images in CMYK, gray, RGB and a spot, raw.
  images: () => make(`q 160 0 0 160 20 220 cm /C Do Q
q 160 0 0 160 220 220 cm /G Do Q
q 160 0 0 160 220 20 cm /S Do Q
`, (d, res) => {
    const size = 160;
    const picture = (n: number, f: (x: number, y: number, k: number) => number, space: unknown): unknown => {
      const data = new Uint8Array(size * size * n);
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) for (let k = 0; k < n; k++) data[(y * size + x) * n + k] = f(x, y, k);
      return d.alloc(newStream(data, new PdfDict({ Type: N('XObject'), Subtype: N('Image'), Width: size, Height: size, BitsPerComponent: 8, ColorSpace: space as never })));
    };
    const fn = new PdfDict({ FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: [0.2, 0.9, 0, 0], N: 1 });
    res.set('XObject', new PdfDict({
      C: picture(4, (x, y, k) => (k === 0 ? x * 1.5 : k === 1 ? y * 1.5 : k === 2 ? 128 : (x + y) / 2), N('DeviceCMYK')) as never,
      G: picture(1, (x) => x * 1.5, N('DeviceGray')) as never,
      S: picture(1, (x, y) => (x * y) / 100, [N('Separation'), N('Folio Violet'), N('DeviceCMYK'), d.alloc(fn)] as never) as never,
    }));
  }),
  // Transparency over process colors, on plates as in CMYK.
  transparent: () => make(`1 0 0 0 k 20 220 200 160 re f
/A50 gs 0 1 0 0 k 120 180 200 120 re f
/MUL gs 0 0 1 0 k 60 40 200 200 re f
`),
  // Gradients: axial in CMYK, and in a spot.
  gradients: () => make(`q 20 220 360 160 re W n /A sh Q
q 20 20 360 160 re W n /B sh Q
`, (d, res) => {
    const f = (a: number[], b: number[]): PdfDict => new PdfDict({ FunctionType: 2, Domain: [0, 1], C0: a, C1: b, N: 1 });
    res.set('Shading', new PdfDict({
      A: new PdfDict({ ShadingType: 2, ColorSpace: N('DeviceCMYK'), Coords: [20, 0, 380, 0], Function: f([1, 0, 0, 0], [0, 0, 1, 0.2]), Extend: [true, true] }),
      B: new PdfDict({ ShadingType: 2, ColorSpace: [N('Separation'), N('Folio Green'), N('DeviceCMYK'), d.alloc(f([0, 0, 0, 0], [0.8, 0, 0.9, 0]))] as never, Coords: [20, 0, 380, 0], Function: f([0], [1]), Extend: [true, true] }),
    }));
  }),
};

const out = process.argv[process.argv.length - 1];
mkdirSync(out, { recursive: true });
for (const [name, build] of Object.entries(samples)) writeFileSync(join(out, `${name}.pdf`), saveDocument(build()));
console.log(Object.keys(samples).join(' '));
