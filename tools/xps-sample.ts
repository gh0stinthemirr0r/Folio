// An XPS file with every kind of brush, for comparing what Folio draws with what Windows' own XPS reader draws.
// Usage: node tools/run-ts.mjs tools/xps-sample.ts <out.xps> <font.ttf>
import { readFileSync, writeFileSync } from 'node:fs';
import { strToU8, zipSync } from 'fflate';
import { encodePng } from '@folio/core';

const [out, fontPath] = process.argv.slice(3);
const picture = (() => {
  const data = new Uint8Array(32 * 32 * 3);
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) {
      const i = (y * 32 + x) * 3;
      data[i] = x < 16 ? 220 : 40;
      data[i + 1] = y < 16 ? 180 : 60;
      data[i + 2] = 90;
    }
  }
  return encodePng({ width: 32, height: 32, components: 3, data });
})();

const square = (x: number, y: number, w: number, h: number): string => `M ${x},${y} L ${x + w},${y} ${x + w},${y + h} ${x},${y + h} Z`;
const stops = (list: Array<[string, number]>, owner: string): string => `<${owner}.GradientStops>${list.map(([c, o]) => `<GradientStop Color="${c}" Offset="${o}"/>`).join('')}</${owner}.GradientStops>`;

const page = `<FixedPage Width="816" Height="816" xmlns="http://schemas.microsoft.com/xps/2005/06" xmlns:x="http://schemas.microsoft.com/xps/2005/06/resourcedictionary-key" xml:lang="en-US">
  <FixedPage.Resources><ResourceDictionary>
    <SolidColorBrush x:Key="B0" Color="#FF6030A0"/>
    <PathGeometry x:Key="G0" Figures="M 620,40 L 780,40 780,160 620,160 Z"/>
  </ResourceDictionary></FixedPage.Resources>
  <Path Data="${square(20, 20, 180, 140)}"><Path.Fill><LinearGradientBrush MappingMode="Absolute" SpreadMethod="Pad" StartPoint="20,20" EndPoint="200,160">${stops([['#FF2060C0', 0], ['#FFFFE060', 0.5], ['#FFC02020', 1]], 'LinearGradientBrush')}</LinearGradientBrush></Path.Fill></Path>
  <Path Data="${square(220, 20, 180, 140)}"><Path.Fill><LinearGradientBrush MappingMode="Absolute" SpreadMethod="Repeat" StartPoint="220,20" EndPoint="260,20">${stops([['#FF000000', 0], ['#FFFFFFFF', 1]], 'LinearGradientBrush')}</LinearGradientBrush></Path.Fill></Path>
  <Path Data="${square(420, 20, 180, 140)}"><Path.Fill><LinearGradientBrush MappingMode="Absolute" SpreadMethod="Reflect" StartPoint="420,20" EndPoint="460,20">${stops([['#FFC00000', 0], ['#FFFFFFFF', 1]], 'LinearGradientBrush')}</LinearGradientBrush></Path.Fill></Path>
  <Path Data="{StaticResource G0}" Fill="{StaticResource B0}"/>
  <Path Data="${square(20, 180, 180, 140)}"><Path.Fill><RadialGradientBrush MappingMode="Absolute" SpreadMethod="Pad" Center="110,250" GradientOrigin="80,220" RadiusX="90" RadiusY="70">${stops([['#FFFFFFA0', 0], ['#FFFF8000', 0.6], ['#FF802000', 1]], 'RadialGradientBrush')}</RadialGradientBrush></Path.Fill></Path>
  <Path Data="${square(220, 180, 180, 140)}"><Path.Fill><LinearGradientBrush MappingMode="Absolute" SpreadMethod="Pad" StartPoint="220,0" EndPoint="400,0">${stops([['#FF208040', 0], ['#00208040', 1]], 'LinearGradientBrush')}</LinearGradientBrush></Path.Fill></Path>
  <Path Data="${square(420, 180, 180, 140)}"><Path.Fill><ImageBrush ImageSource="/Resources/picture.png" Viewbox="0,0,32,32" ViewboxUnits="Absolute" Viewport="420,180,180,140" ViewportUnits="Absolute" TileMode="None"/></Path.Fill></Path>
  <Path Data="${square(620, 180, 180, 140)}"><Path.Fill><ImageBrush ImageSource="/Resources/picture.png" Viewbox="0,0,32,32" ViewboxUnits="Absolute" Viewport="620,180,40,40" ViewportUnits="Absolute" TileMode="Tile"/></Path.Fill></Path>
  <Path Data="${square(20, 340, 180, 140)}"><Path.Fill><ImageBrush ImageSource="/Resources/picture.png" Viewbox="0,0,32,32" ViewboxUnits="Absolute" Viewport="20,340,40,40" ViewportUnits="Absolute" TileMode="FlipXY"/></Path.Fill></Path>
  <Path Data="${square(220, 340, 180, 140)}"><Path.Fill><VisualBrush Viewbox="0,0,40,40" ViewboxUnits="Absolute" Viewport="220,340,40,40" ViewportUnits="Absolute" TileMode="Tile"><VisualBrush.Visual><Canvas><Path Data="${square(0, 0, 40, 40)}" Fill="#FFE0F0FF"/><Path Data="M 5,5 L 35,5 20,35 Z" Fill="#FFC02060"/></Canvas></VisualBrush.Visual></VisualBrush></Path.Fill></Path>
  <Path Data="${square(420, 340, 180, 140)}"><Path.Fill><VisualBrush Viewbox="0,0,100,100" ViewboxUnits="Absolute" Viewport="420,340,180,140" ViewportUnits="Absolute" TileMode="None"><VisualBrush.Visual><Canvas><Path Data="${square(0, 0, 100, 100)}" Fill="#FF204060"/><Path Data="M 50,10 A 40,40 0 1 1 49.9,10 Z" Fill="#FFFFD040"/></Canvas></VisualBrush.Visual></VisualBrush></Path.Fill></Path>
  <Path Data="${square(620, 340, 180, 140)}" Fill="#FF2080C0"><Path.OpacityMask><LinearGradientBrush MappingMode="Absolute" SpreadMethod="Pad" StartPoint="620,0" EndPoint="800,0">${stops([['#FF000000', 0], ['#00000000', 1]], 'LinearGradientBrush')}</LinearGradientBrush></Path.OpacityMask></Path>
  <Path Data="M 30,510 L 190,510 190,600 30,600 Z" Stroke="#FF000000" StrokeThickness="4" StrokeDashArray="3 1" StrokeLineJoin="Round"/>
  <Path Data="M 230,510 L 390,600" StrokeThickness="10" StrokeStartLineCap="Round" StrokeEndLineCap="Round"><Path.Stroke><LinearGradientBrush MappingMode="Absolute" SpreadMethod="Pad" StartPoint="230,0" EndPoint="390,0">${stops([['#FFFF0000', 0], ['#FF0000FF', 1]], 'LinearGradientBrush')}</LinearGradientBrush></Path.Stroke></Path>
  <Path Data="${square(420, 510, 180, 90)}" Opacity="0.5" Fill="#FF00A000"/>
  <Path Data="${square(620, 510, 180, 90)}" Fill="#80C00000" RenderTransform="0.9,0.1,-0.1,0.9,60,-30"/>
  <Glyphs FontUri="/Resources/font.ttf" FontRenderingEmSize="28" OriginX="30" OriginY="680" Fill="#FF000000" UnicodeString="Plain words"/>
  <Glyphs FontUri="/Resources/font.ttf" FontRenderingEmSize="28" OriginX="30" OriginY="730" Fill="#FF800000" UnicodeString="Spaced" Indices=",90;,90;,90;,90;,90;,90"/>
  <Glyphs FontUri="/Resources/font.ttf" FontRenderingEmSize="28" OriginX="300" OriginY="730" Fill="#FF000080" StyleSimulations="ItalicSimulation" UnicodeString="Slanted"/>
  <Glyphs FontUri="/Resources/font.ttf" FontRenderingEmSize="28" OriginX="500" OriginY="730" Fill="#FF000000" StyleSimulations="BoldSimulation" UnicodeString="Heavier"/>
  <Canvas RenderTransform="1,0,0,1,500,640" Clip="M 0,0 L 120,0 120,50 0,50 Z" Opacity="0.7"><Path Data="${square(-20, -20, 200, 100)}" Fill="#FF800080"/></Canvas>
</FixedPage>`;

const files: Record<string, Uint8Array> = {
  '[Content_Types].xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="fdseq" ContentType="application/vnd.ms-package.xps-fixeddocumentsequence+xml"/><Default Extension="fdoc" ContentType="application/vnd.ms-package.xps-fixeddocument+xml"/><Default Extension="fpage" ContentType="application/vnd.ms-package.xps-fixedpage+xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="ttf" ContentType="application/vnd.ms-opentype"/></Types>'),
  '_rels/.rels': strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="R0" Type="http://schemas.microsoft.com/xps/2005/06/fixedrepresentation" Target="/FixedDocumentSequence.fdseq"/></Relationships>'),
  'FixedDocumentSequence.fdseq': strToU8('<FixedDocumentSequence xmlns="http://schemas.microsoft.com/xps/2005/06"><DocumentReference Source="/Documents/1/FixedDocument.fdoc"/></FixedDocumentSequence>'),
  'Documents/1/FixedDocument.fdoc': strToU8('<FixedDocument xmlns="http://schemas.microsoft.com/xps/2005/06"><PageContent Source="/Documents/1/Pages/1.fpage"/></FixedDocument>'),
  'Documents/1/Pages/1.fpage': strToU8(page),
  'Documents/1/Pages/_rels/1.fpage.rels': strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="R1" Type="http://schemas.microsoft.com/xps/2005/06/required-resource" Target="/Resources/picture.png"/><Relationship Id="R2" Type="http://schemas.microsoft.com/xps/2005/06/required-resource" Target="/Resources/font.ttf"/></Relationships>'),
  'Resources/picture.png': picture,
  'Resources/font.ttf': new Uint8Array(readFileSync(fontPath)),
};
writeFileSync(out, zipSync(files, { level: 6 }));
