"""Metafiles made by real PowerPoint, and Word documents that hold them, each exported to PDF by real Word."""
import os, sys, zipfile, time
sys.path.insert(0, sys.argv[2])
import subprocess
from pptx import Presentation
from pptx.util import Inches, Pt
from pptx.dml.color import RGBColor
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE
from pptx.enum.shapes import MSO_SHAPE

out = sys.argv[1]
os.makedirs(out, exist_ok=True)
deck = os.path.join(out, 'source.pptx')

p = Presentation()
s = p.slides.add_slide(p.slide_layouts[5])
s.shapes.title.text = 'Quarterly results'
d = CategoryChartData(); d.categories = ['North', 'South', 'East', 'West']; d.add_series('2025', (12, 19, 7, 14)); d.add_series('2026', (15, 11, 9, 21))
s.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, Inches(0.5), Inches(1.5), Inches(4.5), Inches(3.5), d)
sh = s.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Inches(5.3), Inches(1.5), Inches(4), Inches(1.2)); sh.fill.gradient(); sh.fill.gradient_angle = 30; sh.text_frame.text = 'Gradient with text'
sh = s.shapes.add_shape(MSO_SHAPE.OVAL, Inches(5.3), Inches(3), Inches(2), Inches(1.5)); sh.fill.solid(); sh.fill.fore_color.rgb = RGBColor(200, 90, 30); sh.text_frame.text = 'Oval'
sh = s.shapes.add_shape(MSO_SHAPE.RIGHT_ARROW, Inches(7.4), Inches(3), Inches(2), Inches(1.5)); sh.fill.solid(); sh.fill.fore_color.rgb = RGBColor(30, 130, 90)
t = s.shapes.add_textbox(Inches(0.5), Inches(5.2), Inches(9), Inches(1)); t.text_frame.text = 'A note in a text box, with enough words to see how spacing comes out across the line.'
t.text_frame.paragraphs[0].runs[0].font.size = Pt(16); t.text_frame.paragraphs[0].runs[0].font.italic = True

s2 = p.slides.add_slide(p.slide_layouts[6])
d = CategoryChartData(); d.categories = ['A', 'B', 'C', 'D', 'E']; d.add_series('Share', (5, 20, 12, 30, 8))
s2.shapes.add_chart(XL_CHART_TYPE.PIE, Inches(0.5), Inches(0.5), Inches(4.5), Inches(4), d)
d = CategoryChartData(); d.categories = ['Jan', 'Feb', 'Mar', 'Apr']; d.add_series('Sales', (3, 5, 4, 8)); d.add_series('Costs', (2, 3, 3, 5))
s2.shapes.add_chart(XL_CHART_TYPE.LINE_MARKERS, Inches(5), Inches(0.5), Inches(4.5), Inches(4), d)
tb = s2.shapes.add_table(2, 3, Inches(1), Inches(5), Inches(8), Inches(1)).table
for i, c in enumerate(['One', 'Two', 'Three']): tb.cell(0, i).text = c
for i, c in enumerate(['1', '2', '3']): tb.cell(1, i).text = c
p.save(deck)

def ps(script, timeout=500):
    r = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], capture_output=True, timeout=timeout, text=True, encoding="utf8", errors="replace")
    if r.returncode != 0:
        print(r.stderr[:800])
    return r.stdout

q = lambda x: "'" + os.path.abspath(x).replace("'", "''") + "'"
print(ps(f"""
$ErrorActionPreference = 'Stop'
$pp = New-Object -ComObject PowerPoint.Application
try {{
  $pp.AutomationSecurity = 3
  $pres = $pp.Presentations.Open({q(deck)}, -1, 0, 0)
  $pres.Slides.Item(1).Export({q(os.path.join(out, 'pp-slide1.emf'))}, 'EMF')
  $pres.Slides.Item(2).Export({q(os.path.join(out, 'pp-slide2.emf'))}, 'EMF')
  $pres.Slides.Item(1).Export({q(os.path.join(out, 'pp-slide1.wmf'))}, 'WMF')
  $pres.Slides.Item(2).Export({q(os.path.join(out, 'pp-slide2.wmf'))}, 'WMF')
  $pres.Close()
}} finally {{ $pp.Quit() | Out-Null }}
"""))

DOC = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>
<w:p><w:r><w:t>Before the picture.</w:t></w:r></w:p>
<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="%d" cy="%d"/><wp:docPr id="1" name="Picture 1"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="p"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId9"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="%d" cy="%d"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
<w:p><w:r><w:t>After the picture.</w:t></w:r></w:p>
<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720" w:header="360" w:footer="360" w:gutter="0"/></w:sectPr></w:body></w:document>"""

def make_docx(picture, name):
    ext = picture.rsplit('.', 1)[1]
    path = os.path.join(out, name + '.docx')
    cx, cy = int(6.8 * 914400), int(5.1 * 914400)
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="emf" ContentType="image/x-emf"/><Default Extension="wmf" ContentType="image/x-wmf"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        z.writestr('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        z.writestr('word/_rels/document.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.%s"/></Relationships>' % ext)
        z.writestr('word/document.xml', DOC % (cx, cy, cx, cy))
        z.write(picture, 'word/media/image1.' + ext)
    return path

sources = []
for extra in sys.argv[3:]:
    for f in sorted(os.listdir(extra)):
        if f.lower().endswith(('.emf', '.wmf')):
            sources.append(os.path.join(extra, f))
for f in sorted(os.listdir(out)):
    if f.lower().endswith(('.emf', '.wmf')):
        sources.append(os.path.join(out, f))

docs = [make_docx(f, os.path.basename(f).replace('.', '_')) for f in sources]
lines = [f"$d = $w.Documents.Open({q(d)}, $false, $true, $false); $d.ExportAsFixedFormat({q(d[:-5] + '.word.pdf')}, 17); $d.Close(0)" for d in docs]
NL = chr(10)
print(ps("$ErrorActionPreference = 'Stop'" + NL + "$w = New-Object -ComObject Word.Application" + NL + "try {" + NL + "  $w.Visible = $false; $w.DisplayAlerts = 0; $w.AutomationSecurity = 3" + NL + "  " + (NL + "  ").join(lines) + NL + "} finally { $w.Quit() | Out-Null }"))
print(len(docs), 'documents')
