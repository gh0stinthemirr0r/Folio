"""Reads the PDF tools/prc_flow.mjs made, with a PRC model on each page, with qpdf (through pikepdf), pypdf and pdfminer: that the file
is sound, and that each page has a 3D annotation whose stream is the PRC model put there, byte for byte, marked as PRC, with a picture
for readers without 3D and a default view; and, read here without Folio, that the view's camera frames the model as its picture does:
the model's positions (from the OBJ the flow wrote) projected through the view's camera to world matrix, as SolidWorks writes them
(columns left, up, forward, then where the camera is), and its parallel projection's scale bound to the picture's smaller side,
land where the picture draws the model.

Usage: python -I tools/prc_pdf_check.py <folder with pikepdf, pypdf and pdfminer> <flow folder> <samples folder>
"""
import hashlib
import json
import os
import sys

deps, flow, samples = sys.argv[1:4]
sys.path.insert(0, deps)
import pikepdf  # noqa: E402
from pikepdf import PdfImage  # noqa: E402
import pypdf  # noqa: E402
from pdfminer.high_level import extract_pages  # noqa: E402


def framing(annot, view, obj):
    """How far, in pixels, the box the picture draws the model in is from where the view's camera puts the model's positions."""
    m = [float(v) for v in view['/C2W']]
    up, forward, eye = m[3:6], m[6:9], m[9:12]
    right = [forward[1] * up[2] - forward[2] * up[1], forward[2] * up[0] - forward[0] * up[2], forward[0] * up[1] - forward[1] * up[0]]
    p = view['/P']
    if str(p.get('/Subtype')) != '/O':
        return f'not a parallel projection: {p.get("/Subtype")}'
    image = annot['/AP']['/N']['/Resources']['/XObject']['/Im0']
    w, h = int(image['/Width']), int(image['/Height'])
    binding = str(p.get('/OB', '/W'))
    size = {'/W': w, '/H': h, '/Min': min(w, h), '/Max': max(w, h)}[binding]
    k = float(p.get('/OS', 1)) * size
    xs, ys = [], []
    for line in open(obj, encoding='utf-8'):
        if line.startswith('v '):
            q = [float(v) for v in line.split()[1:4]]
            d = [q[i] - eye[i] for i in range(3)]
            xs.append(w / 2 + sum(d[i] * right[i] for i in range(3)) * k)
            ys.append(h / 2 - sum(d[i] * up[i] for i in range(3)) * k)
    pic = PdfImage(image).as_pil_image().convert('RGB')
    drawn = pic.point(lambda v: 255 if v < 250 else 0).convert('L').getbbox()
    if not drawn:
        return 'the picture draws nothing'
    want = (min(xs), min(ys), max(xs), max(ys))
    # The picture covers a pixel the model reaches into; its box runs to the far side of the last pixel.
    got = (drawn[0], drawn[1], drawn[2], drawn[3])
    return max(abs(got[0] - want[0]), abs(got[1] - want[1]), abs(got[2] - want[2]), abs(got[3] - want[3]))


pdf = os.path.join(flow, 'models.pdf')
names = json.load(open(os.path.join(flow, 'order.json')))
checks = {}
with pikepdf.open(pdf) as p:
    problems = [str(x) for x in p.check_pdf_syntax()] if hasattr(p, 'check_pdf_syntax') else [str(x) for x in p.check()]
    checks['qpdf finds no problems'] = (not problems, problems[:3])
    found = []
    frames = []
    for page in p.pages:
        for a in page.get('/Annots', []):
            if a.get('/Subtype') == '/3D':
                stream = a['/3DD']
                view = a.get('/3DV')
                found.append({'subtype': str(stream.get('/Subtype')), 'sha256': hashlib.sha256(stream.read_bytes()).hexdigest(), 'poster': '/N' in a.get('/AP', {}), 'view': view is not None and len(view.get('/C2W', [])) == 12})
                frames.append(framing(a, view, os.path.join(flow, f'{names[len(frames)]}.obj')))
want = [hashlib.sha256(open(os.path.join(samples, f'{n}.prc'), 'rb').read()).hexdigest() for n in names]
checks['one 3D annotation a page'] = (len(found) == len(names), len(found))
checks['each stream is its model, byte for byte'] = (all(f['sha256'] == w for f, w in zip(found, want)), sum(f['sha256'] == w for f, w in zip(found, want)))
checks['each is marked PRC'] = (all(f['subtype'] == '/PRC' for f in found), None)
checks['each has a picture and a default view'] = (all(f['poster'] and f['view'] for f in found), None)
checks['each default view frames the model as its picture does, within 2.5 pixels (points and lines are drawn a little more than a pixel wide)'] = (all(isinstance(f, float) and f <= 2.5 for f in frames), ', '.join(f'{n} {f:.2f}' if isinstance(f, float) else f'{n}: {f}' for n, f in zip(names, frames)))
r = pypdf.PdfReader(pdf)
n3d = sum(1 for pg in r.pages for a in (pg.get('/Annots') or []) if a.get_object().get('/Subtype') == '/3D')
checks['pypdf reads every page and annotation'] = (len(r.pages) == len(names) and n3d == len(names), f'{len(r.pages)} pages, {n3d} annotations')
checks['pdfminer reads every page'] = (sum(1 for _ in extract_pages(pdf)) == len(names), None)
failed = 0
for k, (ok, detail) in checks.items():
    failed += 0 if ok else 1
    print(f"{'PASS' if ok else 'FAIL'}  {k}{'' if detail is None else f': {detail}'}")
sys.exit(1 if failed else 0)
