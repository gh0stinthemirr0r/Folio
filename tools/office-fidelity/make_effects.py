"""A deck of shape effects, made with python-pptx and hand-written XML, exported to PDF by real PowerPoint."""
import os, sys, subprocess
sys.path.insert(0, sys.argv[2])
from pptx import Presentation
from pptx.util import Inches, Pt, Emu
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_SHAPE
from lxml import etree

out = sys.argv[1]
os.makedirs(out, exist_ok=True)
A = 'http://schemas.openxmlformats.org/drawingml/2006/main'

p = Presentation()

def effect(shape, xml):
    spPr = shape._element.spPr
    for old in spPr.findall('{%s}effectLst' % A):
        spPr.remove(old)
    node = etree.fromstring(f'<a:effectLst xmlns:a="{A}">{xml}</a:effectLst>')
    # An effect list follows the fill and line, and comes before 3-D settings.
    pos = len(spPr)
    for i, c in enumerate(spPr):
        if c.tag.endswith('scene3d') or c.tag.endswith('sp3d') or c.tag.endswith('extLst'):
            pos = i
            break
    spPr.insert(pos, node)

def box(s, x, y, kind=MSO_SHAPE.ROUNDED_RECTANGLE, w=1.9, h=1.2, color=(70, 130, 180), text=None):
    sh = s.shapes.add_shape(kind, Inches(x), Inches(y), Inches(w), Inches(h))
    sh.fill.solid(); sh.fill.fore_color.rgb = RGBColor(*color)
    sh.line.fill.background()
    if text:
        sh.text_frame.text = text
    return sh

SHADOW = '<a:outerShdw blurRad="{b}" dist="{d}" dir="{a}" algn="{al}" rotWithShape="0"><a:srgbClr val="000000"><a:alpha val="{o}"/></a:srgbClr></a:outerShdw>'

s = p.slides.add_slide(p.slide_layouts[6])
effect(box(s, .3, .3, text='Blur 8'), SHADOW.format(b=101600, d=38100, a=2700000, al='tl', o=40000))
effect(box(s, 2.6, .3, text='Hard'), SHADOW.format(b=0, d=63500, a=2700000, al='tl', o=60000))
effect(box(s, 4.9, .3, text='Blur 20'), SHADOW.format(b=254000, d=0, a=0, al='ctr', o=50000))
effect(box(s, 7.3, .3, kind=MSO_SHAPE.OVAL, text='Oval'), '<a:outerShdw blurRad="63500" dist="50800" dir="5400000" algn="t" rotWithShape="0"><a:srgbClr val="800000"><a:alpha val="60000"/></a:srgbClr></a:outerShdw>')
effect(box(s, .3, 2.0, kind=MSO_SHAPE.STAR_5_POINT, text='Star'), SHADOW.format(b=50800, d=50800, a=2700000, al='tl', o=50000))
effect(box(s, 2.6, 2.0, text='Glow'), '<a:glow rad="139700"><a:srgbClr val="FFC000"><a:alpha val="60000"/></a:srgbClr></a:glow>')
effect(box(s, 4.9, 2.0, text='Glow small'), '<a:glow rad="63500"><a:srgbClr val="00B050"><a:alpha val="50000"/></a:srgbClr></a:glow>')
effect(box(s, 7.3, 2.0, text='Soft 10'), '<a:softEdge rad="127000"/>')
effect(box(s, .3, 3.8, text='Soft 2.5', color=(200, 80, 60)), '<a:softEdge rad="31750"/>')
effect(box(s, 2.6, 3.8, text='Inner'), '<a:innerShdw blurRad="63500" dist="50800" dir="13500000"><a:srgbClr val="000000"><a:alpha val="50000"/></a:srgbClr></a:innerShdw>')
effect(box(s, 4.9, 3.8, text='Reflect'), '<a:reflection blurRad="6350" stA="50000" endA="300" endPos="55000" dir="5400000" sy="-100000" algn="bl" rotWithShape="0"/>')
effect(box(s, 7.3, 3.8, kind=MSO_SHAPE.OVAL, text='Reflect tight'), '<a:reflection blurRad="6350" stA="52000" endA="300" endPos="35000" dist="38100" dir="5400000" sy="-100000" algn="bl" rotWithShape="0"/>')

s = p.slides.add_slide(p.slide_layouts[6])
def bevel(shape, kind='circle', w=63500, h=25400):
    spPr = shape._element.spPr
    spPr.append(etree.fromstring(f'<a:scene3d xmlns:a="{A}"><a:camera prst="orthographicFront"/><a:lightRig rig="threePt" dir="t"/></a:scene3d>'))
    spPr.append(etree.fromstring(f'<a:sp3d xmlns:a="{A}"><a:bevelT w="{w}" h="{h}" prst="{kind}"/></a:sp3d>'))
bevel(box(s, .3, .3, text='Bevel circle'))
bevel(box(s, 2.6, .3, text='Wide', color=(90, 160, 90)), w=127000, h=63500)
bevel(box(s, 4.9, .3, kind=MSO_SHAPE.OVAL, text='Oval', color=(190, 120, 40)))
bevel(box(s, 7.3, .3, kind=MSO_SHAPE.CHEVRON, text=None, color=(130, 90, 170)))
sh = box(s, .3, 2.0, text='Turned'); sh.rotation = 20
effect(sh, '<a:outerShdw blurRad="76200" dist="50800" dir="2700000" algn="tl" rotWithShape="0"><a:srgbClr val="000000"><a:alpha val="50000"/></a:srgbClr></a:outerShdw>')
sh = box(s, 2.6, 2.0, text='Turned with'); sh.rotation = 20
effect(sh, '<a:outerShdw blurRad="76200" dist="50800" dir="2700000" algn="tl" rotWithShape="1"><a:srgbClr val="000000"><a:alpha val="50000"/></a:srgbClr></a:outerShdw>')
effect(box(s, 4.9, 2.0, text='Scaled'), '<a:outerShdw blurRad="50800" sx="110000" sy="110000" algn="ctr" rotWithShape="0"><a:srgbClr val="000000"><a:alpha val="40000"/></a:srgbClr></a:outerShdw>')
effect(box(s, 7.3, 2.0, text='Perspective'), '<a:outerShdw blurRad="76200" dist="12700" dir="8100000" sy="-23000" kx="800400" algn="bl" rotWithShape="0"><a:srgbClr val="000000"><a:alpha val="20000"/></a:srgbClr></a:outerShdw>')
line = s.shapes.add_connector(1, Inches(.5), Inches(4.2), Inches(2.2), Inches(5.2)); line.line.width = Pt(6); line.line.color.rgb = RGBColor(60, 60, 200)
effect(line, SHADOW.format(b=50800, d=50800, a=2700000, al='tl', o=50000))
nofill = s.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(2.8), Inches(4.0), Inches(1.6), Inches(1.1)); nofill.fill.background(); nofill.line.color.rgb = RGBColor(200, 40, 40); nofill.line.width = Pt(4)
effect(nofill, SHADOW.format(b=38100, d=50800, a=2700000, al='tl', o=60000))
tb = s.shapes.add_textbox(Inches(4.9), Inches(4.0), Inches(4), Inches(1)); tb.text_frame.text = 'Text with a shadow'
run = tb.text_frame.paragraphs[0].runs[0]; run.font.size = Pt(28); run.font.bold = True; run.font.color.rgb = RGBColor(40, 90, 160)
rPr = run._r.get_or_add_rPr()
rPr.append(etree.fromstring(f'<a:effectLst xmlns:a="{A}"><a:outerShdw blurRad="0" dist="38100" dir="2700000" algn="tl"><a:srgbClr val="808080"/></a:outerShdw></a:effectLst>'))

# Plain shapes that take their looks from the theme, whose effect styles have shadows and bevels in this template.
s = p.slides.add_slide(p.slide_layouts[6])
for i, kind in enumerate([MSO_SHAPE.RECTANGLE, MSO_SHAPE.OVAL, MSO_SHAPE.RIGHT_ARROW, MSO_SHAPE.HEXAGON]):
    sh = s.shapes.add_shape(kind, Inches(.3 + i * 2.35), Inches(.5), Inches(2.1), Inches(1.4)); sh.text_frame.text = f'Theme {i + 1}'
for i in range(3):
    sh = s.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Inches(.3 + i * 3.1), Inches(2.5), Inches(2.8), Inches(1.4))
    style = sh._element.find('{http://schemas.openxmlformats.org/presentationml/2006/main}style')
    style.find('{%s}effectRef' % A).set('idx', str(i + 1))
    sh.text_frame.text = f'Effect style {i + 1}'
    style.find('{%s}fillRef' % A).set('idx', '3')

deck = os.path.join(out, 'effects.pptx')
p.save(deck)
q = lambda x: "'" + os.path.abspath(x).replace("'", "''") + "'"
script = f"""
$ErrorActionPreference = 'Stop'
$pp = New-Object -ComObject PowerPoint.Application
try {{
  $pp.AutomationSecurity = 3
  $pres = $pp.Presentations.Open({q(deck)}, -1, 0, 0)
  $pres.SaveAs({q(os.path.join(out, 'effects.office.pdf'))}, 32)
  $pres.Close()
}} finally {{ $pp.Quit() | Out-Null }}
"""
r = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], capture_output=True, timeout=300, text=True, encoding='utf8', errors='replace')
print(r.stdout[-300:], r.stderr[-600:])
print('done')
