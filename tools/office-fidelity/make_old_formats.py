"""New-style files made with independent libraries, saved in the old formats by real Office, with Office's own PDFs."""
import os, sys, subprocess
sys.path.insert(0, sys.argv[2])
from pptx import Presentation
from pptx.util import Inches, Pt
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_SHAPE, MSO_CONNECTOR
from pptx.enum.text import PP_ALIGN, MSO_ANCHOR
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE
from PIL import Image, ImageDraw
import docx
from docx.shared import Pt as DPt, Inches as DInches, RGBColor as DRgb
from docx.enum.text import WD_ALIGN_PARAGRAPH
import openpyxl
from openpyxl.styles import Font, PatternFill, Border, Side, Alignment
from openpyxl.chart import BarChart, LineChart, PieChart, Reference
from openpyxl.drawing.image import Image as XlImage

out = sys.argv[1]
os.makedirs(out, exist_ok=True)
LOREM = 'The quarterly review covers revenue, costs and hiring across the three regions, with sales growing in the second half while support costs held steady. '

img_path = os.path.join(out, 'pic.png')
im = Image.new('RGB', (240, 160), (230, 240, 250)); d = ImageDraw.Draw(im); d.ellipse((40, 20, 200, 140), fill=(200, 80, 60)); d.rectangle((10, 10, 60, 60), fill=(60, 140, 90)); im.save(img_path)

# ------------------------------------------------------------------ PowerPoint
p = Presentation()
s = p.slides.add_slide(p.slide_layouts[0]); s.shapes.title.text = 'Annual results'; s.placeholders[1].text = 'Prepared for the board'
s = p.slides.add_slide(p.slide_layouts[1]); s.shapes.title.text = 'Bullets from the master'
tf = s.placeholders[1].text_frame; tf.text = 'First point on the slide'
for t, lvl in [('A sub point one level down', 1), ('Another sub point', 1), ('Back at the top level', 0), ('Deeper still', 2)]:
    q = tf.add_paragraph(); q.text = t; q.level = lvl
s = p.slides.add_slide(p.slide_layouts[5]); s.shapes.title.text = 'Drawn shapes'
for i, (kind, color) in enumerate([(MSO_SHAPE.RECTANGLE, (200, 60, 60)), (MSO_SHAPE.OVAL, (60, 160, 90)), (MSO_SHAPE.ROUNDED_RECTANGLE, (60, 90, 180)), (MSO_SHAPE.RIGHT_ARROW, (230, 150, 40)), (MSO_SHAPE.ISOSCELES_TRIANGLE, (130, 70, 160)), (MSO_SHAPE.STAR_5_POINT, (200, 170, 30))]):
    sh = s.shapes.add_shape(kind, Inches(.4 + (i % 3) * 3.1), Inches(1.5 + (i // 3) * 2.2), Inches(2.7), Inches(1.8)); sh.fill.solid(); sh.fill.fore_color.rgb = RGBColor(*color); sh.line.color.rgb = RGBColor(40, 40, 40); sh.line.width = Pt(1.5); sh.text_frame.text = f'Shape {i + 1}'
    sh.text_frame.paragraphs[0].alignment = PP_ALIGN.CENTER; sh.text_frame.vertical_anchor = MSO_ANCHOR.MIDDLE
s = p.slides.add_slide(p.slide_layouts[5]); s.shapes.title.text = 'Pictures and lines'
s.shapes.add_picture(img_path, Inches(.5), Inches(1.6), Inches(3.6), Inches(2.4))
c = s.shapes.add_connector(MSO_CONNECTOR.STRAIGHT, Inches(4.5), Inches(1.8), Inches(9), Inches(4)); c.line.width = Pt(3); c.line.color.rgb = RGBColor(0, 100, 200)
t = s.shapes.add_textbox(Inches(4.5), Inches(4.2), Inches(4.5), Inches(1.5)); t.text_frame.word_wrap = True; t.text_frame.text = 'A text box with several words in it, set in a face and a size of its own, in italics.'
r = t.text_frame.paragraphs[0].runs[0]; r.font.size = Pt(18); r.font.name = 'Georgia'; r.font.italic = True; r.font.color.rgb = RGBColor(120, 40, 40)
s = p.slides.add_slide(p.slide_layouts[5]); s.shapes.title.text = 'A table and a chart'
tb = s.shapes.add_table(3, 3, Inches(.5), Inches(1.5), Inches(4.2), Inches(1.5)).table
for i in range(3):
    for j in range(3):
        tb.cell(i, j).text = f'R{i}C{j}'
d = CategoryChartData(); d.categories = ['A', 'B', 'C']; d.add_series('S1', (4, 7, 3)); d.add_series('S2', (2, 5, 6))
s.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, Inches(5), Inches(1.5), Inches(4.5), Inches(3.5), d)
deck = os.path.join(out, 'deck-src.pptx'); p.save(deck)

# A second deck with a colored master.
p2 = Presentation()
m = p2.slide_master
temp = p2.slides.add_slide(p2.slide_layouts[6]); bar = temp.shapes.add_shape(MSO_SHAPE.RECTANGLE, 0, 0, p2.slide_width, Inches(.5)); bar.fill.solid(); bar.fill.fore_color.rgb = RGBColor(20, 60, 120); bar.line.fill.background(); m.shapes._spTree.append(bar._element)
m.background.fill.solid(); m.background.fill.fore_color.rgb = RGBColor(240, 245, 250)
s = p2.slides.add_slide(p2.slide_layouts[1]); s.shapes.title.text = 'On a colored master'; s.placeholders[1].text = 'With a bar across the top from the master, and its background.'
s = p2.slides.add_slide(p2.slide_layouts[6])
s.background.fill.solid(); s.background.fill.fore_color.rgb = RGBColor(250, 230, 200)
tb2 = s.shapes.add_textbox(Inches(1), Inches(1), Inches(6), Inches(1)); tb2.text_frame.text = 'A slide with its own background'
deck2 = os.path.join(out, 'master-src.pptx'); p2.save(deck2)

# ------------------------------------------------------------------ Word
d = docx.Document()
sec = d.sections[0]
sec.header.paragraphs[0].text = 'Header text on every page'; sec.footer.paragraphs[0].text = 'Footer text'; sec.footer.paragraphs[0].alignment = WD_ALIGN_PARAGRAPH.RIGHT
d.add_heading('Annual report', 0)
d.add_heading('Summary', 1)
for i in range(4):
    d.add_paragraph(LOREM * 3)
pp = d.add_paragraph(); r = pp.add_run('Bold '); r.bold = True; r = pp.add_run('italic '); r.italic = True; r = pp.add_run('underlined '); r.underline = True; r = pp.add_run('colored and larger'); r.font.color.rgb = DRgb(180, 40, 40); r.font.size = DPt(16)
pp = d.add_paragraph('Centered paragraph with spacing.'); pp.alignment = WD_ALIGN_PARAGRAPH.CENTER; pp.paragraph_format.space_before = DPt(18); pp.paragraph_format.space_after = DPt(18)
pp = d.add_paragraph('An indented paragraph that runs long enough to wrap so the indent can be seen on the second line as well as the first one here. ' * 2); pp.paragraph_format.left_indent = DInches(.75); pp.paragraph_format.first_line_indent = DInches(.3)
d.add_heading('Lists', 1)
for t in ['First item', 'Second item', 'Third item']: d.add_paragraph(t, style='List Bullet')
for t in ['Step one', 'Step two', 'Step three']: d.add_paragraph(t, style='List Number')
d.add_heading('Table', 1)
tb = d.add_table(rows=4, cols=3); tb.style = 'Table Grid'
for i in range(4):
    for j in range(3):
        tb.cell(i, j).text = f'Row {i} col {j}'
d.add_heading('Picture', 1)
d.add_picture(img_path, width=DInches(3))
d.add_page_break()
d.add_heading('Second part', 1)
for i in range(3): d.add_paragraph(LOREM * 4)
doc = os.path.join(out, 'report-src.docx'); d.save(doc)

# ------------------------------------------------------------------ Excel
b = openpyxl.Workbook(); w = b.active; w.title = 'Budget'
head = PatternFill('solid', fgColor='1F4E78'); thin = Side(style='thin', color='808080')
for c, name in enumerate(['Item', 'Q1', 'Q2', 'Q3', 'Q4', 'Total'], 1):
    cell = w.cell(1, c, name); cell.font = Font(bold=True, color='FFFFFF'); cell.fill = head; cell.alignment = Alignment(horizontal='center'); cell.border = Border(bottom=thin)
for r, row in enumerate([('Rent', 1200, 1200, 1250, 1250), ('Payroll', 8200, 8400, 8450, 8700), ('Travel', 310.5, 420.25, 150, 610), ('Software', 99, 99, 149, 149)], 2):
    w.cell(r, 1, row[0]).font = Font(italic=True)
    for c, v in enumerate(row[1:], 2):
        cell = w.cell(r, c, v); cell.number_format = '#,##0.00'; cell.border = Border(left=thin, right=thin, top=thin, bottom=thin)
    t = w.cell(r, 6, f'=SUM(B{r}:E{r})'); t.number_format = '#,##0.00'; t.font = Font(bold=True, color='C00000'); t.fill = PatternFill('solid', fgColor='FFF2CC')
w.column_dimensions['A'].width = 22
w.row_dimensions[1].height = 24
w.merge_cells('A7:F7'); w['A7'] = 'A merged note across the table'; w['A7'].alignment = Alignment(horizontal='center', vertical='center'); w['A7'].fill = PatternFill('solid', fgColor='DDEBF7')
w['A9'] = 'Wrapped text in a narrow cell that goes on'; w['A9'].alignment = Alignment(wrap_text=True); w['B9'] = 0.256; w['B9'].number_format = '0.0%'; w['C9'] = 45000; w['C9'].number_format = 'yyyy-mm-dd'; w['D9'] = True
w.oddHeader.center.text = 'Budget sheet'; w.oddFooter.right.text = 'Page &P'
w.page_setup.orientation = 'landscape'
xi = XlImage(img_path); xi.width, xi.height = 200, 133; w.add_image(xi, 'H2')
ch = BarChart(); ch.title = 'By quarter'; ch.add_data(Reference(w, min_col=2, max_col=5, min_row=1, max_row=5), titles_from_data=True); ch.set_categories(Reference(w, min_col=1, min_row=2, max_row=5)); ch.width, ch.height = 14, 8; w.add_chart(ch, 'A11')
w2 = b.create_sheet('Series')
for i in range(1, 25):
    w2.cell(i, 1, f'P{i}'); w2.cell(i, 2, i * i); w2.cell(i, 3, 100 - i)
lc = LineChart(); lc.title = 'Lines'; lc.add_data(Reference(w2, min_col=2, max_col=3, min_row=1, max_row=24)); lc.width, lc.height = 12, 7; w2.add_chart(lc, 'E2')
pc = PieChart(); pc.title = 'Share'; pc.add_data(Reference(w2, min_col=2, min_row=1, max_row=5)); pc.set_categories(Reference(w2, min_col=1, min_row=1, max_row=5)); pc.width, pc.height = 8, 7; w2.add_chart(pc, 'E18')
w3 = b.create_sheet('Hidden'); w3['A1'] = 'Not printed'; w3.sheet_state = 'hidden'
book = os.path.join(out, 'book-src.xlsx'); b.save(book)

q = lambda x: "'" + os.path.abspath(x).replace("'", "''") + "'"
def ps(script):
    r = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], capture_output=True, timeout=600, text=True, encoding='utf8', errors='replace')
    print(r.stdout[-400:], r.stderr[-800:])
ps(f"""
$ErrorActionPreference = 'Stop'
$pp = New-Object -ComObject PowerPoint.Application
try {{
  $pp.AutomationSecurity = 3
  foreach ($n in @('deck', 'master')) {{
    $src = Join-Path {q(out)} "$n-src.pptx"
    $pres = $pp.Presentations.Open($src, -1, 0, 0)
    $pres.SaveAs((Join-Path {q(out)} "$n.ppt"), 1)
    $pres.SaveAs((Join-Path {q(out)} "$n.office.pdf"), 32)
    $pres.Close()
  }}
}} finally {{ $pp.Quit() | Out-Null }}
""")
ps(f"""
$ErrorActionPreference = 'Stop'
$w = New-Object -ComObject Word.Application
try {{
  $w.Visible = $false; $w.DisplayAlerts = 0; $w.AutomationSecurity = 3
  $d = $w.Documents.Open({q(doc)}, $false, $false, $false)
  $d.SaveAs2({q(os.path.join(out, 'report.doc'))}, 0)
  $d.Close(0)
  $d = $w.Documents.Open({q(os.path.join(out, 'report.doc'))}, $false, $true, $false)
  $d.ExportAsFixedFormat({q(os.path.join(out, 'report.office.pdf'))}, 17)
  $d.Close(0)
}} finally {{ $w.Quit() | Out-Null }}
""")
ps(f"""
$ErrorActionPreference = 'Stop'
$x = New-Object -ComObject Excel.Application
try {{
  $x.Visible = $false; $x.DisplayAlerts = $false; $x.AutomationSecurity = 3
  $b = $x.Workbooks.Open({q(book)})
  $b.SaveAs({q(os.path.join(out, 'book.xls'))}, 56)
  $b.Close($false)
  $b = $x.Workbooks.Open({q(os.path.join(out, 'book.xls'))}, 0, $true)
  $b.ExportAsFixedFormat(0, {q(os.path.join(out, 'book.office.pdf'))})
  $b.Close($false)
}} finally {{ $x.Quit() | Out-Null }}
""")
print(sorted(os.listdir(out)))
