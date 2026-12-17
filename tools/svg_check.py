"""Draws an SVG file in a real browser and through Folio, and compares the pictures.
Usage: python tools/svg_check.py <file.svg> <folio cli> <browser> <pydeps> <work folder>
"""
import os, subprocess, sys

svg, cli, browser, pydeps, work = sys.argv[1:6]
sys.path.insert(0, pydeps)
from PIL import Image, ImageChops

os.makedirs(work, exist_ok=True)
# The browser draws the drawing on a page of its own size.
page = os.path.join(work, 'page.html')
with open(svg, encoding='utf8') as f:
    body = f.read()
with open(page, 'w', encoding='utf8') as f:
    f.write('<!doctype html><html><body style="margin:0;background:#fff">' + body + '</body></html>')
theirs = os.path.join(work, 'browser.png')
subprocess.run([browser, '--headless=new', '--disable-gpu', '--no-first-run', f'--user-data-dir={os.path.join(work, "profile")}', '--window-size=600,600', '--hide-scrollbars', f'--screenshot={theirs}', 'file:///' + os.path.abspath(page).replace('\\', '/')], capture_output=True, timeout=60)
pdf = os.path.join(work, 'folio.pdf')
subprocess.run(['node', cli, 'create', 'from-file', '--file', svg, '--file-name', 'drawing.svg', '-o', pdf], check=True, capture_output=True)
subprocess.run(['node', cli, 'export', 'png', pdf, '--dpi', '96', '-o', os.path.join(work, 'folio.png')], check=True, capture_output=True)
mine = ['folio.png']
a = Image.open(theirs).convert('RGB')
b = Image.open(os.path.join(work, mine[0])).convert('RGB').resize(a.size)
d = ImageChops.difference(a, b).convert('L')
hist = d.histogram()
print('Pixels more than a fifth off:', round(sum(hist[48:]) / sum(hist) * 100, 2), '%')
sheet = Image.new('RGB', (a.width * 3 + 20, a.height), 'gray')
sheet.paste(a, (0, 0))
sheet.paste(b, (a.width + 10, 0))
sheet.paste(ImageChops.difference(a, b), (a.width * 2 + 20, 0))
sheet.save(os.path.join(work, 'sheet.png'))
