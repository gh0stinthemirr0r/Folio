"""Flattens PDFs that have transparency with Folio, and compares in Ghostscript how each draws before and after.
Usage: python tools/flatten_check.py <pdf folder> <folio cli> <gs> <pydeps> <work folder> [limit] [dpi]
"""
import glob, json, os, subprocess, sys

folder, cli, gs, pydeps, work = sys.argv[1:6]
limit = int(sys.argv[6]) if len(sys.argv) > 6 else 60
dpi = int(sys.argv[7]) if len(sys.argv) > 7 else 72
sys.path.insert(0, pydeps)
from PIL import Image, ImageChops

os.makedirs(work, exist_ok=True)

def draw(path, out):
    subprocess.run([gs, '-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-dUseCropBox', '-dFirstPage=1', '-dLastPage=1', f'-r{dpi}', '-dGraphicsAlphaBits=4', '-dTextAlphaBits=4', '-sDEVICE=png16m', f'-sOutputFile={out}', path], check=True, capture_output=True, timeout=120)

def cli_json(*args):
    r = subprocess.run(['node', cli, *args], capture_output=True, text=True, encoding='utf8', errors='replace', timeout=240)
    return r

rows = []
for pdf in sorted(glob.glob(os.path.join(folder, '*.pdf'))):
    if len(rows) >= limit:
        break
    if os.path.getsize(pdf) > 2_000_000:
        continue
    name = os.path.splitext(os.path.basename(pdf))[0]
    try:
        report = cli_json('production', 'transparency', pdf)
        data = json.loads(report.stdout)
    except Exception:
        continue
    first = next((p for p in data if p.get('pageIndex') == 0), None)
    if not first or not first.get('objects'):
        continue
    out = os.path.join(work, name + '.pdf')
    try:
        r = cli_json('production', 'flatten', pdf, '--pages', '1', '--dpi', '150', '-o', out)
    except subprocess.TimeoutExpired:
        rows.append({'file': name, 'refused': 'took too long'})
        print(json.dumps(rows[-1]), flush=True)
        continue
    if r.returncode != 0 or not os.path.exists(out):
        rows.append({'file': name, 'refused': (r.stderr or r.stdout)[-160:]})
        print(json.dumps(rows[-1]), flush=True)
        continue
    after = json.loads(cli_json('production', 'transparency', out).stdout)
    left = next((p for p in after if p.get('pageIndex') == 0), {}).get('objects', 0)
    a = os.path.join(work, name + '-a.png')
    b = os.path.join(work, name + '-b.png')
    try:
        draw(pdf, a)
        draw(out, b)
    except Exception:
        rows.append({'file': name, 'skipped': 'gs refuses it', 'left': left})
        continue
    if not os.path.exists(a) or not os.path.exists(b):
        continue
    ia = Image.open(a).convert('RGB')
    ib = Image.open(b).convert('RGB').resize(ia.size)
    h = ImageChops.difference(ia, ib).convert('L').histogram()
    off = round(sum(h[48:]) / sum(h) * 100, 3)
    rows.append({'file': name, 'off': off, 'left': left, 'objects': first.get('objects')})
    print(json.dumps(rows[-1]), flush=True)
drawn = [r for r in rows if 'off' in r]
print('Flattened and drawn:', len(drawn), 'close (under 1%):', sum(1 for r in drawn if r['off'] < 1), 'with transparency left:', sum(1 for r in rows if r.get('left')), 'refused:', sum(1 for r in rows if 'refused' in r), 'worst:', sorted((r['off'] for r in drawn), reverse=True)[:8])
