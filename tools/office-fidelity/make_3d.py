"""Writes a PowerPoint file of 3-D effects to set Folio beside real PowerPoint: a 3-D column chart, a 3-D pie, and shapes
with depth seen from oblique, isometric and straight-on cameras. Made here with python-pptx, so safe to open in Office.

Usage: python -I tools/office-fidelity/make_3d.py <pydeps> <out.pptx>
"""
import sys

sys.path.insert(0, sys.argv[1])
from lxml import etree
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE, XL_LEGEND_POSITION
from pptx.enum.shapes import MSO_SHAPE
from pptx.util import Emu, Inches, Pt

A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
prs = Presentation()
prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)
blank = prs.slide_layouts[6]

slide = prs.slides.add_slide(blank)
data = CategoryChartData()
data.categories = ['North', 'South', 'East', 'West']
data.add_series('2024', (4.3, 2.5, 3.5, 4.5))
data.add_series('2025', (2.4, 4.4, 1.8, 2.8))
data.add_series('2026', (2.0, 2.0, 3.0, 5.0))
chart = slide.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, Inches(0.5), Inches(0.5), Inches(6), Inches(6.5), data).chart
chart.has_legend = True
chart.legend.position = XL_LEGEND_POSITION.BOTTOM
pie = CategoryChartData()
pie.categories = ['Rent', 'Food', 'Travel', 'Other']
pie.add_series('Spending', (45, 25, 18, 12))
chart2 = slide.shapes.add_chart(XL_CHART_TYPE.PIE, Inches(7), Inches(0.5), Inches(5.8), Inches(6.5), pie).chart
chart2.has_legend = True
C = 'http://schemas.openxmlformats.org/drawingml/2006/chart'


def make_3d(ch, kind, rot_x, rot_y):
    """python-pptx writes only flat charts, so the chart is turned into its 3-D kind as Office's schema has it."""
    space = ch._chartSpace
    plot = space.find(f'.//{{{C}}}plotArea')
    node = plot.find(f'{{{C}}}{kind}Chart')
    node.tag = f'{{{C}}}{kind}3DChart'
    # Elements the 3-D kinds do not have.
    for name in ('overlap', 'firstSliceAng', 'serLines'):
        for el in node.findall(f'{{{C}}}{name}'):
            node.remove(el)
    view = etree.Element(f'{{{C}}}view3D')
    for tag, val in (('rotX', rot_x), ('rotY', rot_y), ('rAngAx', 1)):
        etree.SubElement(view, f'{{{C}}}{tag}', val=str(val))
    plot.addprevious(view)


make_3d(chart, 'bar', 15, 20)
make_3d(chart2, 'pie', 30, 0)

slide = prs.slides.add_slide(blank)


def depth(shape, camera, extrusion_pt, rot=None):
    spPr = shape._element.spPr
    scene = etree.SubElement(spPr, f'{{{A}}}scene3d')
    cam = etree.SubElement(scene, f'{{{A}}}camera', prst=camera)
    if rot:
        etree.SubElement(cam, f'{{{A}}}rot', lat=str(rot[0] * 60000), lon=str(rot[1] * 60000), rev='0')
    etree.SubElement(scene, f'{{{A}}}lightRig', rig='threePt', dir='t')
    sp3d = etree.SubElement(spPr, f'{{{A}}}sp3d', extrusionH=str(int(extrusion_pt * 12700)))
    clr = etree.SubElement(sp3d, f'{{{A}}}extrusionClr')
    etree.SubElement(clr, f'{{{A}}}srgbClr', val='1F3864')


for i, (camera, label) in enumerate([('obliqueTopRight', 'Oblique, top right'), ('obliqueBottomLeft', 'Oblique, bottom left'), ('orthographicFront', 'Straight on')]):
    box = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(0.8 + i * 4.2), Inches(1.5), Inches(2.6), Inches(1.8))
    box.fill.solid()
    box.fill.fore_color.rgb = __import__('pptx.dml.color', fromlist=['RGBColor']).RGBColor(0x44, 0x72, 0xC4)
    box.line.fill.background()
    box.text_frame.text = label
    depth(box, camera, 36)
tri = slide.shapes.add_shape(MSO_SHAPE.ISOSCELES_TRIANGLE, Inches(2), Inches(4.4), Inches(2.4), Inches(2.2))
tri.fill.solid()
tri.fill.fore_color.rgb = __import__('pptx.dml.color', fromlist=['RGBColor']).RGBColor(0xED, 0x7D, 0x31)
tri.line.fill.background()
depth(tri, 'obliqueTopLeft', 30)
prs.save(sys.argv[2])
print('wrote', sys.argv[2])
