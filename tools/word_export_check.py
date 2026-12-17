"""Folio's Word export, as real Word lays it out, beside the PDF it came from: pages, page sizes, the words, and where
each word sits.

Usage: python -I tools/word_export_check.py <pydeps> <output folder> <file.pdf or folder>... [--layout auto|page|flow] [--render <gswin64c>]

For each PDF, Folio's command line exports it to Word, real Word opens that file (by automation, read-only, macros off)
and saves it as PDF, and pdfminer reads both PDFs: how many of the original's words Word's PDF has, and for each word,
how far the same word nearest it on the same page lies. With --render, Ghostscript draws both side by side, the
original on the left of each pair, to look at. Prints one JSON object for each file, then a summary. Needs Microsoft
Word. Only use it on PDFs you trust, since Word opens what is made from them.
"""
import json
import os
import subprocess
import sys
from collections import Counter

pydeps, out_dir = sys.argv[1], os.path.abspath(sys.argv[2])
args = sys.argv[3:]
layout, gs = 'auto', None
if '--layout' in args:
    i = args.index('--layout')
    layout = args[i + 1]
    del args[i:i + 2]
if '--render' in args:
    i = args.index('--render')
    gs = args[i + 1]
    del args[i:i + 2]
sys.path.insert(0, pydeps)
os.environ['FOLIO_PYDEPS'] = pydeps
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import office_compare as oc  # noqa: E402
import pikepdf  # noqa: E402

files = []
for a in args:
    if os.path.isdir(a):
        for base, _, names in os.walk(a):
            files += [os.path.join(base, n) for n in sorted(names) if n.lower().endswith('.pdf')]
    else:
        files.append(a)
os.makedirs(os.path.join(out_dir, 'word'), exist_ok=True)


def origins(path):
    """Each word with its page and where its first letter's origin sits on the baseline, which, unlike the box pdfminer
    gives a letter, does not depend on the font's own idea of its descent."""
    from pdfminer.high_level import extract_pages
    from pdfminer.layout import LTChar, LTTextLine
    out = []
    for page_no, page in enumerate(extract_pages(path)):
        def walk(node):
            for child in node:
                if isinstance(child, LTTextLine):
                    word, start = '', None
                    for ch in child:
                        if isinstance(ch, LTChar) and ch.get_text().strip():
                            if start is None:
                                start = (ch.matrix[4], ch.matrix[5])
                            word += ch.get_text()
                        else:
                            if word:
                                out.append((page_no, word.lower(), start))
                            word, start = '', None
                    if word:
                        out.append((page_no, word.lower(), start))
                elif hasattr(child, '__iter__'):
                    try:
                        walk(child)
                    except TypeError:
                        pass
        walk(page)
    return out


def origin_positions(a, b):
    wa, wb = origins(a), origins(b)
    where = {}
    for p, w, at in wb:
        where.setdefault((p, w), []).append(at)
    d = []
    for p, w, at in wa:
        near = where.get((p, w))
        if near:
            d.append(min(max(abs(at[0] - x), abs(at[1] - y)) for x, y in near))
    if not d:
        return {'matched': 0}
    d.sort()
    return {'matched': len(d), 'of': len(wa), 'median': round(d[len(d) // 2], 2), 'within1pt': round(sum(1 for x in d if x <= 1) / len(d) * 100, 1), 'within3pt': round(sum(1 for x in d if x <= 3) / len(d) * 100, 1)}


def page_sizes(path):
    with pikepdf.open(path) as pdf:
        sizes = []
        for p in pdf.pages:
            box = [float(v) for v in (p.obj.get('/CropBox') or p.mediabox)]
            w, h = box[2] - box[0], box[3] - box[1]
            if int(p.obj.get('/Rotate', 0)) % 180:
                w, h = h, w
            sizes.append((round(w), round(h)))
        return sizes


results = []
for pdf in files:
    name = os.path.splitext(os.path.basename(pdf))[0]
    docx = os.path.join(out_dir, name + '.docx')
    r = subprocess.run(['node', os.path.join(ROOT, 'packages/cli/dist/folio.mjs'), 'export', 'docx', pdf, '--layout', layout, '-o', docx, '--json'], capture_output=True, text=True, encoding='utf8', errors='replace', timeout=900)
    row = {'file': os.path.basename(pdf)}
    if r.returncode or not os.path.exists(docx):
        row['folio'] = (r.stderr or r.stdout)[-300:]
        results.append(row)
        print(json.dumps(row), flush=True)
        continue
    try:
        row['layout'] = json.loads(r.stdout[r.stdout.index('{'):]).get('report', {}).get('layout')
    except (ValueError, AttributeError):
        pass
    o = subprocess.run([sys.executable, '-I', os.path.join(HERE, 'office_open.py'), docx, '--pdf', os.path.join(out_dir, 'word')], capture_output=True, text=True, encoding='utf8', errors='replace', timeout=900)
    word_pdf = os.path.join(out_dir, 'word', name + '.pdf')
    if not os.path.exists(word_pdf):
        row['word'] = o.stdout[-300:] or o.stderr[-300:]
        results.append(row)
        print(json.dumps(row), flush=True)
        continue
    a, b = oc.words(pdf), oc.words(word_pdf)
    total = sum(a.values())
    row['pages'] = [len(page_sizes(pdf)), len(page_sizes(word_pdf))]
    row['sizesMatch'] = all(abs(x[0] - y[0]) <= 1 and abs(x[1] - y[1]) <= 1 for x, y in zip(page_sizes(pdf), page_sizes(word_pdf)))
    row['wordsShared'] = round(sum((a & b).values()) / total * 100, 1) if total else None
    row['positions'] = origin_positions(pdf, word_pdf)
    row['boxPositions'] = oc.positions(pdf, word_pdf)
    if gs:
        oc.side_by_side(pdf, word_pdf, os.path.join(out_dir, name + '.png'), gs)
    results.append(row)
    print(json.dumps(row), flush=True)

done = [r for r in results if 'wordsShared' in r and r['wordsShared'] is not None]
summary = {
    'files': len(results),
    'openedInWord': len([r for r in results if 'pages' in r]),
    'samePages': len([r for r in results if r.get('pages') and r['pages'][0] == r['pages'][1]]),
    'sameSizes': len([r for r in results if r.get('sizesMatch')]),
    'wordsSharedMedian': sorted(r['wordsShared'] for r in done)[len(done) // 2] if done else None,
    'within1ptMedian': sorted(r['positions'].get('within1pt', 0) for r in done)[len(done) // 2] if done else None,
    'within3ptMedian': sorted(r['positions'].get('within3pt', 0) for r in done)[len(done) // 2] if done else None,
}
print(json.dumps({'summary': summary}))
