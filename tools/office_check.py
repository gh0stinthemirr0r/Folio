"""Independent Office validation. Usage: office_check.py <pydeps> read <file> | write <dir>"""
import json, os, sys
sys.path.insert(0, sys.argv[1])
cmd = sys.argv[2]

if cmd == 'read':
    p = sys.argv[3]
    if p.endswith('.docx'):
        import docx
        d = docx.Document(p)
        out = {'paragraphs': [x.text for x in d.paragraphs if x.text.strip()], 'styles': [x.style.name for x in d.paragraphs if x.text.strip()], 'tables': [[[c.text for c in r.cells] for r in t.rows] for t in d.tables], 'images': len(d.inline_shapes)}
    elif p.endswith('.xlsx'):
        import openpyxl
        wb = openpyxl.load_workbook(p)
        out = {'sheets': wb.sheetnames, 'rows': {s: [[c for c in r] for r in wb[s].iter_rows(values_only=True)] for s in wb.sheetnames}}
    else:
        import pptx
        pr = pptx.Presentation(p)
        out = {'slides': len(pr.slides), 'width': pr.slide_width, 'text': [[s.text_frame.text for s in sl.shapes if s.has_text_frame] for sl in pr.slides], 'pictures': sum(1 for sl in pr.slides for s in sl.shapes if s.shape_type == 13)}
    print(json.dumps(out, default=str))
elif cmd == 'write':
    out = sys.argv[3]
    import docx, openpyxl, pptx
    from docx.shared import Pt
    from pptx.util import Inches
    d = docx.Document()
    d.core_properties.title = 'Word Title'
    d.add_heading('Top Heading', level=1)
    p = d.add_paragraph('Plain words and ')
    p.add_run('bold words').bold = True
    p.add_run(' and ')
    p.add_run('italic words').italic = True
    d.add_heading('Second Heading', level=2)
    d.add_paragraph('First item', style='List Bullet')
    d.add_paragraph('Second item', style='List Bullet')
    t = d.add_table(rows=2, cols=3)
    for r, row in enumerate([['Name', 'Qty', 'Price'], ['Widget', '3', '9.50']]):
        for c, v in enumerate(row):
            t.cell(r, c).text = v
    d.add_page_break()
    d.add_paragraph('On the second page.')
    d.save(os.path.join(out, 'in.docx'))
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = 'Budget'
    ws.append(['Item', 'Cost'])
    ws.append(['Paper', 12.5])
    ws.append(['Ink', 40])
    s2 = wb.create_sheet('Notes')
    s2.append(['Hello from sheet two'])
    wb.save(os.path.join(out, 'in.xlsx'))
    pr = pptx.Presentation()
    s = pr.slides.add_slide(pr.slide_layouts[5])
    s.shapes.title.text = 'Slide Title'
    tb = s.shapes.add_textbox(Inches(1), Inches(2), Inches(6), Inches(1))
    tb.text_frame.text = 'A text box on the slide'
    pr.slides.add_slide(pr.slide_layouts[6])
    pr.save(os.path.join(out, 'in.pptx'))
    print('ok')
