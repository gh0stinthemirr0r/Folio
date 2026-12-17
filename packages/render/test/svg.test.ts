// SVG drawings, checked by what comes out on the page. Only drawing elements are read, so the last test here is
// about everything else a file could try to do.
import { describe, it, expect } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { PdfDocument, drawSvgOnPage, encodePng, extractPageText, pagesOf, saveDocument, svgToPdf, xpsToPdf } from '@folio/core';
import { openPdf, renderPage } from '../src/index';

async function picture(doc: PdfDocument, scale = 1): Promise<(x: number, y: number) => [number, number, number]> {
  const pdf = await openPdf(saveDocument(doc));
  const r = await renderPage(pdf, 0, 72 * scale);
  return (x, y) => {
    const px = Math.round(x * scale);
    const py = Math.round(y * scale);
    const i = (py * r.width + px) * 4;
    return [r.data[i], r.data[i + 1], r.data[i + 2]];
  };
}

const svg = (body: string, size = 100): string => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}pt" height="${size}pt" viewBox="0 0 ${size} ${size}">${body}</svg>`;

describe('SVG drawings', () => {
  it('draws the plain shapes in the right places, top down as SVG runs', async () => {
    const at = await picture(svgToPdf(svg('<rect x="0" y="0" width="50" height="20" fill="#ff0000"/><circle cx="75" cy="25" r="20" fill="rgb(0,128,0)"/><ellipse cx="25" cy="70" rx="20" ry="10" fill="blue"/><polygon points="60,60 95,60 95,95" fill="gold"/>')));
    expect(at(10, 10)).toEqual([255, 0, 0]);
    expect(at(10, 30)).toEqual([255, 255, 255]);
    expect(at(75, 25)).toEqual([0, 128, 0]);
    expect(at(25, 70)).toEqual([0, 0, 255]);
    expect(at(90, 70)).toEqual([255, 215, 0]);
    expect(at(65, 90)).toEqual([255, 255, 255]);
  });

  it('follows paths, with arcs, curves and each shorthand', async () => {
    const at = await picture(svgToPdf(svg('<path d="M10 10 h30 v30 h-30 z" fill="#000"/><path d="M60 40 A20 20 0 0 1 100 40 Z" fill="#f00"/><path d="M10 60 Q 30 100 50 60 T 90 60 Z" fill="#0f0"/>')));
    expect(at(20, 20)).toEqual([0, 0, 0]);
    expect(at(45, 20)).toEqual([255, 255, 255]);
    // The arc bulges upward from its chord.
    expect(at(80, 25)).toEqual([255, 0, 0]);
    expect(at(80, 42)).toEqual([255, 255, 255]);
    expect(at(30, 70)).toEqual([0, 255, 0]);
    // The shorthand curve mirrors the one before it, so it bends the other way.
    expect(at(70, 50)).toEqual([0, 255, 0]);
  });

  it('applies transforms, from the outside in', async () => {
    const at = await picture(svgToPdf(svg('<g transform="translate(50,50)"><rect transform="rotate(45)" x="-10" y="-10" width="20" height="20" fill="#00f"/></g><g transform="scale(2)"><rect x="2" y="2" width="5" height="5" fill="#f00"/></g>')));
    // A square turned on its corner reaches farther along the axes than its side.
    expect(at(50, 37)).toEqual([0, 0, 255]);
    expect(at(39, 39)).toEqual([255, 255, 255]);
    expect(at(10, 10)).toEqual([255, 0, 0]);
    expect(at(16, 16)).toEqual([255, 255, 255]);
  });

  it('strokes with widths, dashes and joins, and inherits looks from groups', async () => {
    const at = await picture(svgToPdf(svg('<g stroke="#000" stroke-width="6" fill="none"><line x1="10" y1="10" x2="90" y2="10"/><rect x="20" y="30" width="60" height="20"/></g><line x1="0" y1="80" x2="100" y2="80" stroke="#f00" stroke-width="4" stroke-dasharray="10 10"/>')));
    expect(at(50, 10)).toEqual([0, 0, 0]);
    expect(at(50, 16)).toEqual([255, 255, 255]);
    expect(at(20, 40)).toEqual([0, 0, 0]);
    expect(at(50, 40)).toEqual([255, 255, 255]);
    expect(at(5, 80)).toEqual([255, 0, 0]);
    expect(at(15, 80)).toEqual([255, 255, 255]);
  });

  it('blends with opacity, and reads style attributes', async () => {
    const at = await picture(svgToPdf(svg('<rect width="100" height="100" fill="#fff"/><rect x="0" y="0" width="50" height="50" style="fill:#000;fill-opacity:0.5"/><rect x="50" y="50" width="50" height="50" fill="#000" opacity="0.25"/>')));
    const half = at(25, 25);
    expect(Math.abs(half[0] - 128)).toBeLessThan(3);
    const quarter = at(75, 75);
    expect(Math.abs(quarter[0] - 191)).toBeLessThan(3);
  });

  it('fills with gradients', async () => {
    const at = await picture(svgToPdf(svg('<defs><linearGradient id="a" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stop-color="#000"/><stop offset="1" stop-color="#fff"/></linearGradient><radialGradient id="b"><stop offset="0%" stop-color="#f00"/><stop offset="100%" stop-color="#00f"/></radialGradient></defs><rect x="0" y="0" width="100" height="40" fill="url(#a)"/><circle cx="50" cy="70" r="28" fill="url(#b)"/>')));
    expect(at(5, 20)[0]).toBeLessThan(30);
    expect(at(95, 20)[0]).toBeGreaterThan(225);
    expect(Math.abs(at(50, 20)[0] - 128)).toBeLessThan(12);
    expect(at(50, 70)[0]).toBeGreaterThan(220);
    expect(at(50, 44)[2]).toBeGreaterThan(160);
  });

  it('writes text the right way up, where it can be found', async () => {
    const doc = svgToPdf(svg('<text x="10" y="30" font-size="14" font-family="Helvetica" fill="#000">Hello there</text><text x="90" y="60" font-size="12" text-anchor="end" font-weight="bold">Right<tspan fill="#f00"> side</tspan></text>', 200));
    const page = extractPageText(doc, pagesOf(doc).page(0).dict, 0);
    const words = page.lines.map((l) => l.text).join(' ');
    expect(words).toContain('Hello there');
    expect(words).toContain('Right');
    const hello = page.lines.find((l) => l.text.includes('Hello'))!;
    // Baseline 30 down from the top of a 200 point page, and text upright rather than mirrored.
    expect(hello.rect.y0).toBeGreaterThan(160);
    expect(hello.rect.y1).toBeLessThan(185);
    expect(Math.abs(hello.angle)).toBeLessThan(1);
  });

  it('fits the view box into the space it is given, on a page already there', async () => {
    const doc = PdfDocument.create();
    pagesOf(doc).addPage([200, 200]);
    drawSvgOnPage(doc, 0, '<svg viewBox="0 0 10 10"><rect width="10" height="10" fill="#0f0"/></svg>', { x: 50, y: 100, w: 100, h: 50 });
    const at = await picture(doc);
    // Fifty points tall, so fifty wide, centered in the hundred it was given, and clear of the rest.
    expect(at(100, 75)).toEqual([0, 255, 0]);
    expect(at(60, 75)).toEqual([255, 255, 255]);
    expect(at(100, 110)).toEqual([255, 255, 255]);
  });

  it('takes its page size from the file', () => {
    const size = (s: string): number[] => {
      const b = pagesOf(svgToPdf(s)).mediaBox(pagesOf(svgToPdf(s)).page(0).dict);
      return [b.x1 - b.x0, b.y1 - b.y0];
    };
    expect(size('<svg width="2in" height="1in"/>')).toEqual([144, 72]);
    expect(size('<svg width="100" height="200"/>')).toEqual([75, 150]);
    expect(size('<svg viewBox="0 0 400 300"/>')).toEqual([300, 225]);
    expect(() => svgToPdf('<html><body/></html>')).toThrow(/not an SVG/);
  });

  it('does nothing but draw, whatever the file holds', () => {
    const doc = svgToPdf(svg(`
      <script>fetch('https://example.com/steal')</script>
      <foreignObject width="100" height="100"><iframe xmlns="http://www.w3.org/1999/xhtml" src="https://example.com"></iframe></foreignObject>
      <image href="https://example.com/x.png" width="50" height="50"/>
      <use href="https://example.com/other.svg#a"/>
      <a href="javascript:alert(1)"><rect width="10" height="10" fill="#000"/></a>
      <rect width="10" height="10" onclick="alert(1)" fill="url(https://example.com/x)"/>
      <style>@import url(https://example.com/x.css);</style>`));
    const bytes = new TextDecoder('latin1').decode(saveDocument(doc));
    expect(bytes).not.toContain('example.com');
    expect(bytes).not.toContain('javascript');
    expect(bytes).not.toContain('alert');
    const annots = doc.arrayOf(pagesOf(doc).page(0).dict.get('Annots'));
    expect(annots ?? []).toEqual([]);
  });

  it('survives nesting and numbers meant to cause trouble', () => {
    let deep = '<rect width="1" height="1"/>';
    for (let i = 0; i < 200; i++) deep = `<g>${deep}</g>`;
    expect(() => svgToPdf(svg(deep))).not.toThrow();
    expect(() => svgToPdf(svg('<path d="M NaN 10 L 1e999 -"/><rect width="-5" height="1e9"/><circle r="-1"/><polygon points="a,b c"/>'))).not.toThrow();
  });
});

describe('what drawings reuse and combine', () => {
  it('draws what use points to, and symbols with their view boxes', async () => {
    const at = await picture(svgToPdf(svg('<defs><rect id="r" width="20" height="20" fill="#f00"/><symbol id="s" viewBox="0 0 10 10"><rect width="10" height="10" fill="#00f"/></symbol></defs><use href="#r" x="10" y="10"/><use xlink:href="#r" x="60" y="10" fill="#0f0"/><use href="#s" x="10" y="60" width="30" height="30"/>')));
    expect(at(20, 20)).toEqual([255, 0, 0]);
    expect(at(70, 20)).toEqual([255, 0, 0]);
    expect(at(25, 75)).toEqual([0, 0, 255]);
    expect(at(50, 50)).toEqual([255, 255, 255]);
  });

  it('does not draw what points at itself forever', () => {
    expect(() => svgToPdf(svg('<g id="a"><use href="#a"/><rect width="5" height="5"/></g>'))).not.toThrow();
  });

  it('reads style sheets, by tag, class and id, with the usual order of who wins', async () => {
    const at = await picture(svgToPdf(svg('<style>rect { fill: #f00 } .b { fill: #00f } #c { fill: #0f0 }</style><rect width="20" height="20"/><rect class="b" x="30" width="20" height="20"/><rect class="b" id="c" x="60" width="20" height="20"/><rect class="b" y="40" width="20" height="20" style="fill:#000"/><rect fill="#fff" x="30" y="40" width="20" height="20"/>')));
    expect(at(10, 10)).toEqual([255, 0, 0]);
    expect(at(40, 10)).toEqual([0, 0, 255]);
    expect(at(70, 10)).toEqual([0, 255, 0]);
    expect(at(10, 50)).toEqual([0, 0, 0]);
    // A presentation attribute is weaker than any rule.
    expect(at(40, 50)).toEqual([255, 0, 0]);
  });

  it('clips by clip paths', async () => {
    const at = await picture(svgToPdf(svg('<defs><clipPath id="c"><circle cx="50" cy="50" r="30"/></clipPath></defs><rect width="100" height="100" fill="#f00" clip-path="url(#c)"/>')));
    expect(at(50, 50)).toEqual([255, 0, 0]);
    expect(at(5, 5)).toEqual([255, 255, 255]);
    expect(at(25, 25)).toEqual([255, 255, 255]);
  });

  it('fades by masks', async () => {
    const at = await picture(svgToPdf(svg('<defs><mask id="m"><rect width="50" height="100" fill="#fff"/><rect x="50" width="25" height="100" fill="#808080"/></mask></defs><rect width="100" height="100" fill="#000" mask="url(#m)"/>')));
    expect(at(25, 50)).toEqual([0, 0, 0]);
    expect(Math.abs(at(60, 50)[0] - 127)).toBeLessThan(12);
    expect(at(90, 50)).toEqual([255, 255, 255]);
  });

  it('fills with patterns', async () => {
    const at = await picture(svgToPdf(svg('<defs><pattern id="p" width="20" height="20" patternUnits="userSpaceOnUse"><rect width="10" height="20" fill="#f00"/><rect x="10" width="10" height="20" fill="#00f"/></pattern></defs><rect width="100" height="60" fill="url(#p)"/>')));
    expect(at(5, 30)).toEqual([255, 0, 0]);
    expect(at(15, 30)).toEqual([0, 0, 255]);
    expect(at(25, 30)).toEqual([255, 0, 0]);
    expect(at(35, 30)).toEqual([0, 0, 255]);
    expect(at(50, 80)).toEqual([255, 255, 255]);
  });

  it('places markers at the ends of a line, turned to follow it', async () => {
    const at = await picture(svgToPdf(svg('<defs><marker id="a" markerWidth="10" markerHeight="10" refX="0" refY="5" orient="auto" markerUnits="userSpaceOnUse"><rect y="0" width="10" height="10" fill="#f00"/></marker></defs><line x1="20" y1="20" x2="20" y2="70" stroke="#000" stroke-width="2" marker-end="url(#a)"/>')));
    // Pointing down the page, the marker runs on from the end of the line.
    expect(at(20, 75)).toEqual([255, 0, 0]);
    expect(at(24, 75)).toEqual([255, 0, 0]);
    expect(at(20, 85)).toEqual([255, 255, 255]);
  });

  it('draws pictures held in the file, and leaves out those from elsewhere', async () => {
    const png = encodePng({ width: 1, height: 1, components: 3, data: new Uint8Array([0, 200, 0]) });
    const data = btoa(String.fromCharCode(...png));
    const at = await picture(svgToPdf(svg(`<image href="data:image/png;base64,${data}" x="10" y="10" width="30" height="30"/><image href="http://example.com/a.png" x="60" y="10" width="30" height="30"/>`)));
    expect(at(25, 25)).toEqual([0, 200, 0]);
    expect(at(75, 25)).toEqual([255, 255, 255]);
  });

  it('takes gradients in user space, moved, inherited, on strokes and fading', async () => {
    const at = await picture(svgToPdf(svg(`<defs>
      <linearGradient id="base"><stop offset="0" stop-color="#000"/><stop offset="1" stop-color="#fff"/></linearGradient>
      <linearGradient id="a" href="#base" gradientUnits="userSpaceOnUse" x1="0" x2="100" y1="0" y2="0"/>
      <linearGradient id="b" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stop-color="#f00" stop-opacity="1"/><stop offset="1" stop-color="#f00" stop-opacity="0"/></linearGradient>
    </defs>
    <rect width="50" height="20" fill="url(#a)"/>
    <rect y="30" width="100" height="20" fill="url(#b)"/>
    <line x1="0" y1="70" x2="100" y2="70" stroke="url(#a)" stroke-width="10"/>`)));
    // Half way across the whole hundred, even though this rectangle stops there.
    expect(Math.abs(at(49, 10)[0] - 125)).toBeLessThan(14);
    expect(at(5, 40)[1]).toBeLessThan(40);
    expect(at(95, 40)[1]).toBeGreaterThan(215);
    expect(at(95, 70)[0]).toBeGreaterThan(215);
    expect(at(5, 70)[0]).toBeLessThan(40);
  });

  it('casts shadows and blurs with filters', async () => {
    const at = await picture(svgToPdf(svg('<defs><filter id="s"><feDropShadow dx="10" dy="10" stdDeviation="0" flood-color="#00f"/></filter><filter id="b"><feGaussianBlur stdDeviation="5"/></filter></defs><rect x="10" y="10" width="20" height="20" fill="#f00" filter="url(#s)"/><rect x="60" y="60" width="20" height="20" fill="#000" filter="url(#b)"/>')));
    expect(at(20, 20)).toEqual([255, 0, 0]);
    expect(at(35, 35)[2]).toBeGreaterThan(200);
    expect(at(35, 35)[0]).toBeLessThan(60);
    // A blur has no hard edge left.
    expect(at(70, 70)[0]).toBeLessThan(90);
    expect(at(60, 70)[0]).toBeGreaterThan(90);
    expect(at(60, 70)[0]).toBeLessThan(170);
  });
});

describe('XPS brushes', () => {
  const page = (body: string): Uint8Array => zipSync({
    'FixedDocument.fdoc': strToU8('<FixedDocument xmlns="http://schemas.microsoft.com/xps/2005/06"><PageContent Source="1.fpage"/></FixedDocument>'),
    '1.fpage': strToU8(`<FixedPage Width="100" Height="100" xmlns="http://schemas.microsoft.com/xps/2005/06" xmlns:x="http://schemas.microsoft.com/xps/2005/06/resourcedictionary-key">${body}</FixedPage>`),
  });
  const box = 'M 0,0 L 100,0 100,100 0,100 Z';
  const stops = (owner: string, list: string): string => `<${owner}.GradientStops>${list}</${owner}.GradientStops>`;
  const draw = async (body: string): Promise<(x: number, y: number) => number[]> => {
    const { doc, warnings } = xpsToPdf(page(body));
    expect(warnings).toEqual([]);
    const at = await picture(doc, 1);
    // A hundred ninety-sixths of an inch is seventy-five points.
    return (x, y) => at(x * 0.75, y * 0.75);
  };

  it('fills with a gradient, and fades by one', async () => {
    const at = await draw(`<Path Data="${box}"><Path.Fill><LinearGradientBrush MappingMode="Absolute" SpreadMethod="Pad" StartPoint="0,0" EndPoint="100,0">${stops('LinearGradientBrush', '<GradientStop Color="#FF000000" Offset="0"/><GradientStop Color="#00000000" Offset="1"/>')}</LinearGradientBrush></Path.Fill></Path>`);
    expect(at(5, 50)[0]).toBeLessThan(40);
    expect(Math.abs(at(50, 50)[0] - 128)).toBeLessThan(20);
    expect(at(95, 50)[0]).toBeGreaterThan(215);
  });

  it('repeats a gradient, and reflects it', async () => {
    const stopList = stops('LinearGradientBrush', '<GradientStop Color="#FF000000" Offset="0"/><GradientStop Color="#FFFFFFFF" Offset="1"/>');
    const repeat = await draw(`<Path Data="${box}"><Path.Fill><LinearGradientBrush MappingMode="Absolute" SpreadMethod="Repeat" StartPoint="0,0" EndPoint="20,0">${stopList}</LinearGradientBrush></Path.Fill></Path>`);
    expect(repeat(2, 50)[0]).toBeLessThan(60);
    expect(repeat(22, 50)[0]).toBeLessThan(60);
    expect(repeat(18, 50)[0]).toBeGreaterThan(190);
    const reflect = await draw(`<Path Data="${box}"><Path.Fill><LinearGradientBrush MappingMode="Absolute" SpreadMethod="Reflect" StartPoint="0,0" EndPoint="20,0">${stopList}</LinearGradientBrush></Path.Fill></Path>`);
    expect(reflect(22, 50)[0]).toBeGreaterThan(190);
    expect(reflect(38, 50)[0]).toBeLessThan(60);
  });

  it('fills with a radial gradient, stretched to its two radii', async () => {
    const at = await draw(`<Path Data="${box}"><Path.Fill><RadialGradientBrush MappingMode="Absolute" SpreadMethod="Pad" Center="50,50" GradientOrigin="50,50" RadiusX="50" RadiusY="25">${stops('RadialGradientBrush', '<GradientStop Color="#FFFFFFFF" Offset="0"/><GradientStop Color="#FF000000" Offset="1"/>')}</RadialGradientBrush></Path.Fill></Path>`);
    expect(at(50, 50)[0]).toBeGreaterThan(230);
    expect(at(50, 80)[0]).toBeLessThan(20);
    expect(at(80, 50)[0]).toBeGreaterThan(70);
  });

  it('tiles a drawing, and uses resources by key', async () => {
    const at = await draw(`<FixedPage.Resources><ResourceDictionary><SolidColorBrush x:Key="B" Color="#FF00FF00"/><PathGeometry x:Key="G" Figures="M 0,80 L 100,80 100,100 0,100 Z"/></ResourceDictionary></FixedPage.Resources>
      <Path Data="M 0,0 L 100,0 100,60 0,60 Z"><Path.Fill><VisualBrush Viewbox="0,0,20,20" Viewport="0,0,20,20" TileMode="Tile"><VisualBrush.Visual><Canvas><Path Data="M 0,0 L 10,0 10,20 0,20 Z" Fill="#FFFF0000"/><Path Data="M 10,0 L 20,0 20,20 10,20 Z" Fill="#FF0000FF"/></Canvas></VisualBrush.Visual></VisualBrush></Path.Fill></Path>
      <Path Data="{StaticResource G}" Fill="{StaticResource B}"/>`);
    expect(at(5, 30)).toEqual([255, 0, 0]);
    expect(at(15, 30)).toEqual([0, 0, 255]);
    expect(at(25, 30)).toEqual([255, 0, 0]);
    expect(at(50, 90)).toEqual([0, 255, 0]);
    expect(at(50, 70)).toEqual([255, 255, 255]);
  });

  it('fades by an opacity mask', async () => {
    const at = await draw(`<Path Data="${box}" Fill="#FF000000"><Path.OpacityMask><LinearGradientBrush MappingMode="Absolute" SpreadMethod="Pad" StartPoint="0,0" EndPoint="100,0">${stops('LinearGradientBrush', '<GradientStop Color="#FF000000" Offset="0"/><GradientStop Color="#00000000" Offset="1"/>')}</LinearGradientBrush></Path.OpacityMask></Path>`);
    expect(at(5, 50)[0]).toBeLessThan(40);
    expect(at(95, 50)[0]).toBeGreaterThan(215);
  });
});
