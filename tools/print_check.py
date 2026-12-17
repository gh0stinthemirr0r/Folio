"""Holds what came out of a printer driver to the PDF that was printed. Run on the file Microsoft Print to PDF (or any
PDF printer) wrote: the words are read with pdfminer.six, the fonts and pages with pikepdf, and both files are drawn by
Ghostscript and compared pixel by pixel. None of these shares code with Folio.

Usage: python -I tools/print_check.py <pydeps> <gswin64c> <original.pdf> <printed.pdf> <work folder> [pages per sheet]

With several pages per sheet, or a booklet, the words are compared as a whole, not page by page, and no pixels.
"""
import json, os, re, subprocess, sys

pydeps, gs, original, printed, work = sys.argv[1:6]
per_sheet = int(sys.argv[6]) if len(sys.argv) > 6 else 1
sys.path.insert(0, pydeps)
import pikepdf
from pdfminer.high_level import extract_text
from PIL import Image, ImageChops

os.makedirs(work, exist_ok=True)


def words(path, page=None):
    text = extract_text(path, page_numbers=None if page is None else [page])
    return re.findall(r"[A-Za-z0-9][A-Za-z0-9'.-]*", text)


def fonts_and_images(path):
    out = []
    with pikepdf.open(path) as pdf:
        for p in pdf.pages:
            res = p.obj.get('/Resources', {})
            fonts = res.get('/Font', {})
            embedded = 0
            for _, f in fonts.items():
                fd = f.get('/FontDescriptor')
                if fd is None and f.get('/DescendantFonts') is not None:
                    fd = f.get('/DescendantFonts')[0].get('/FontDescriptor')
                if fd is not None and any(k in fd for k in ('/FontFile', '/FontFile2', '/FontFile3')):
                    embedded += 1
            xo = res.get('/XObject', {})
            images = sum(1 for _, v in xo.items() if v.get('/Subtype') == '/Image')
            box = [round(float(x), 1) for x in p.mediabox]
            out.append({'size': [round(box[2] - box[0], 1), round(box[3] - box[1], 1)], 'fonts': len(fonts), 'embeddedFonts': embedded, 'images': images})
    return out


a_pages = fonts_and_images(original)
b_pages = fonts_and_images(printed)
report = {'originalPages': len(a_pages), 'printedPages': len(b_pages), 'printed': b_pages}
wa = words(original)
wb = words(printed)
sa = {}
for w in wa:
    sa[w] = sa.get(w, 0) + 1
shared = 0
for w in wb:
    if sa.get(w, 0) > 0:
        sa[w] -= 1
        shared += 1
report['wordsOriginal'] = len(wa)
report['wordsPrinted'] = len(wb)
report['wordsShared'] = round(shared / max(1, len(wa)) * 100, 2)
if per_sheet == 1 and len(a_pages) == len(b_pages):
    dpi = 72
    for which, path in (('a', original), ('b', printed)):
        subprocess.run([gs, '-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-dUseCropBox', '-sDEVICE=png16m', f'-r{dpi}', '-dTextAlphaBits=4', '-dGraphicsAlphaBits=4', f'-sOutputFile={os.path.join(work, which)}-%d.png', path], check=True, capture_output=True, timeout=600)
    pixels = []
    for i in range(1, len(a_pages) + 1):
        a = Image.open(os.path.join(work, f'a-{i}.png')).convert('L')
        b = Image.open(os.path.join(work, f'b-{i}.png')).convert('L')
        if a.size != b.size:
            b = b.resize(a.size)
        d = ImageChops.difference(a, b)
        hist = d.histogram()
        pixels.append(round(sum(hist[51:]) / max(1, sum(hist)) * 100, 3))
        if i == 1 or pixels[-1] >= max(pixels):
            sheet = Image.new('L', (a.width * 3 + 20, a.height), 128)
            sheet.paste(a, (0, 0))
            sheet.paste(b, (a.width + 10, 0))
            sheet.paste(d, (a.width * 2 + 20, 0))
            sheet.save(os.path.join(work, f'sheet-{i}.png'))
    report['pixelsOffByPage'] = pixels
print(json.dumps(report))
